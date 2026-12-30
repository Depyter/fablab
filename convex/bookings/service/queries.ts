// Bookings read-model domain service: owns booking detail DTO projection
// (event type/service pricing, frozen lines/materials, resources, occurrence
// windows, payments/receipt, attachment files, chat locators, and legacy
// project-ui compatibility aliases), assigned-booking id listing, and booking
// conversation lookup. Convex endpoints in ../queries.ts stay thin
// authz/validator wrappers over these functions; other domains should call the
// exported query helpers instead of reading these tables directly.
//
// Cross-domain reads route through the events, catalog, identity, comms, and
// files-gateway service APIs; only bookings-domain tables are read directly.
import { unitToMinutes } from "../../../shared/money";
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { getMaterialById, getResourceById } from "../../catalog/service";
import { getConversationLocatorForEntity } from "../../comms/service";
import {
  getEventTypeById,
  getOccurrenceById,
  listEventTypeMaterialDocs,
  listEventTypeResourceDocs,
} from "../../events/service";
import {
  getEligibleStorageUrl,
  resolveFileRef,
  resolveFileRefForStorageId,
} from "../../filesGateway/service";
import { getProfileById } from "../../identity/service";
import {
  compareByCreationAsc,
  compareByCreationDesc,
} from "../../lib/invariants";
import { loadBooking, MAX_BOOKING_CHILD_ROWS } from "./bookingsManage";
import { buildPaymentDto, type PaymentDto } from "./paymentDto";
import { scanBookingPaymentLedger } from "./paymentMath";
import {
  buildServiceCategoryDto,
  type LoadedBookingPriceBook,
  loadBookingPriceBook,
} from "./servicePricing";

type DbCtx = Pick<QueryCtx, "db">;
type ReadCtx = Pick<QueryCtx, "db" | "storage">;

const MAX_ASSIGNED_BOOKING_IDS = 500;

/** Relationship value used for `booking.read` policy decisions. */
export type BookingRelationship = "owner" | "assignee" | "none";

type FileResolveCtx = Parameters<typeof resolveFileRef>[0];

/** Privacy-safe attached booking file DTO (never exposes raw storage ids). */
export interface BookingFileDto {
  fileId: Id<"fileRecords">;
  url: string;
  originalName: string;
  mimeType: string;
  status: Doc<"fileRecords">["status"];
  moderationStatus: Doc<"fileRecords">["moderationStatus"];
}

/** Conversation/thread locator for a booking-linked chat room. */
export interface BookingConversationLocator {
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads"> | null;
}

/** Arguments for `getBookingDetailsForViewer`. */
export interface GetBookingDetailsForViewerArgs {
  organizationId: Id<"organizations">;
  booking: Doc<"bookings">;
  viewerProfileId: Id<"userProfile">;
  /** Staff tier from authz policy: exposes internal costs and client email. */
  viewerIsStaff: boolean;
}

/**
 * Resolve the actor's relationship to a booking for policy evaluation:
 * `owner` when the actor is the participant, `assignee` when assigned staff,
 * otherwise `none`.
 */
export function bookingRelationshipFor(
  actorProfileId: Id<"userProfile">,
  booking: Pick<
    Doc<"bookings">,
    "participantProfileId" | "assignedStaffProfileId"
  >,
): BookingRelationship {
  if (booking.participantProfileId === actorProfileId) return "owner";
  if (booking.assignedStaffProfileId === actorProfileId) return "assignee";
  return "none";
}

/**
 * Load a booking by id scoped to an organization. Throws
 * `Booking not found in this organization` when missing or owned by another
 * organization. Cross-domain callers should use this source helper instead of
 * reading the `bookings` table directly.
 */
export async function getBookingForOrganization(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
  },
): Promise<Doc<"bookings">> {
  return await loadBooking(ctx, args.bookingId, args.organizationId);
}

async function resolveEligibleFiles(
  ctx: FileResolveCtx,
  fileIds: ReadonlyArray<Id<"fileRecords">>,
  expectedOrganizationId: Id<"organizations">,
): Promise<Array<BookingFileDto>> {
  const out: Array<BookingFileDto> = [];
  const seen = new Set<string>();
  for (const fileId of fileIds) {
    const ref = await resolveFileRef(ctx, fileId, { expectedOrganizationId });
    if (
      !ref ||
      seen.has(ref.fileId) ||
      ref.status === "flagged" ||
      ref.moderationStatus === "flagged" ||
      !ref.url
    ) {
      continue;
    }
    seen.add(ref.fileId);
    out.push({
      fileId: ref.fileId,
      url: ref.url,
      originalName: ref.originalName,
      mimeType: ref.mimeType,
      status: ref.status,
      moderationStatus: ref.moderationStatus,
    });
  }
  return out;
}

async function resolveSafeProfilePicUrl(
  ctx: ReadCtx,
  storageId: Id<"_storage"> | undefined,
): Promise<string | null> {
  // Eligibility and the storage read are owned by the files gateway
  // (`getEligibleStorageUrl`); bookings never touches `ctx.storage`.
  return await getEligibleStorageUrl(ctx, { storageId });
}

function legacyReceiptMode(mode: Doc<"payments">["mode"]): string {
  if (mode === "bank") return "bank transfer";
  if (mode === "other") return "others";
  return mode;
}

/**
 * Locate the comms conversation and first thread linked to a booking within an
 * organization. Returns `null` when no linked conversation exists (threadId is
 * `null` when the conversation has no thread yet). Cross-domain callers should
 * use this helper instead of querying comms conversations/threads directly.
 */
export async function getBookingConversationForBooking(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
  },
): Promise<BookingConversationLocator | null> {
  return await getConversationLocatorForEntity(ctx, {
    organizationId: args.organizationId,
    linkedType: "booking",
    linkedId: String(args.bookingId),
  });
}

/**
 * List booking ids assigned to a staff profile inside an organization via the
 * `by_assigned_staff` index in ascending order, bounded to 500 rows.
 * Cross-domain callers should use this helper instead of querying the
 * `bookings` table directly.
 */
export async function listAssignedBookingIdsForOrganization(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    staffProfileId: Id<"userProfile">;
  },
): Promise<Array<Id<"bookings">>> {
  const rows = await ctx.db
    .query("bookings")
    .withIndex("by_assigned_staff", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("assignedStaffProfileId", args.staffProfileId),
    )
    .order("asc")
    .take(MAX_ASSIGNED_BOOKING_IDS);
  return rows.map((row) => row._id);
}

interface BookingLineMaterialDetailDto {
  _id: Id<"bookingMaterials">;
  _creationTime: number;
  organizationId: Id<"organizations">;
  bookingLineId: Id<"bookingLines">;
  materialId: Id<"catalogMaterials">;
  quantityMilli: number;
  unitPriceCents: number;
  lineCostCents: number;
  costPerUnitCents?: number | null;
  name: string;
  unit: string;
  imageUrl: string | null;
}

interface BookingResourceDetailsDto {
  _id: Id<"catalogResources">;
  name: string;
  category: string;
  type: string;
  status: string;
  description: string;
}

interface BookingLineDetailDto {
  _id: Id<"bookingLines">;
  _creationTime: number;
  organizationId: Id<"organizations">;
  bookingId: Id<"bookings">;
  itemId: string;
  variantName: string | undefined;
  description: string;
  startsAt: number;
  endsAt: number;
  resourceId: Id<"catalogResources"> | undefined;
  quantity: number;
  setupFeeCents: number;
  timeCostCents: number;
  materialCostCents: number;
  lineTotalCents: number;
  rateCents: number;
  unitName: string;
  durationMinutes: number;
  resourceDetails: BookingResourceDetailsDto | null;
  materials: Array<BookingLineMaterialDetailDto>;
}

async function loadBookingEventTypeContext(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    booking: Doc<"bookings">;
  },
): Promise<{
  validEventType: Doc<"eventTypes"> | null;
  loadedPriceBook: LoadedBookingPriceBook | null;
}> {
  const validEventType = args.booking.eventTypeId
    ? await getEventTypeById(ctx, {
        organizationId: args.organizationId,
        eventTypeId: args.booking.eventTypeId,
      })
    : null;
  let loadedPriceBook: LoadedBookingPriceBook | null = null;
  if (validEventType?.priceBookId) {
    try {
      loadedPriceBook = await loadBookingPriceBook(ctx, {
        organizationId: args.organizationId,
        priceBookId: validEventType.priceBookId,
        requireActive: false,
      });
    } catch {
      loadedPriceBook = null;
    }
  }
  return { validEventType, loadedPriceBook };
}

async function loadBookingLinesAndMaterials(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    booking: Doc<"bookings">;
    viewerIsStaff: boolean;
  },
): Promise<{
  sortedLineDocs: Array<Doc<"bookingLines">>;
  lines: Array<BookingLineDetailDto>;
  linesTruncated: boolean;
  materialsTruncated: boolean;
}> {
  const { organizationId, booking } = args;
  const rawLineDocs = await ctx.db
    .query("bookingLines")
    .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
    .take(MAX_BOOKING_CHILD_ROWS + 1);
  const linesTruncated = rawLineDocs.length > MAX_BOOKING_CHILD_ROWS;
  const lineDocs = linesTruncated
    ? rawLineDocs.slice(0, MAX_BOOKING_CHILD_ROWS)
    : rawLineDocs;
  // Internal occupancy rows (secondary event-type resources) participate in
  // capacity/availability scans but are not customer-visible pricing lines.
  const visibleLineDocs = lineDocs.filter(
    (line) => line.occupancySourceLineId === undefined,
  );
  const sortedLineDocs = [...visibleLineDocs].sort(
    (a, b) => a.startsAt - b.startsAt || compareByCreationAsc(a, b),
  );

  const resourceCache = new Map<
    Id<"catalogResources">,
    BookingResourceDetailsDto | null
  >();
  const loadResourceDetails = async (resourceId: Id<"catalogResources">) => {
    if (resourceCache.has(resourceId)) {
      return resourceCache.get(resourceId) ?? null;
    }
    const doc = await getResourceById(ctx, { organizationId, resourceId });
    const value = doc
      ? {
          _id: doc._id,
          name: doc.name,
          category: doc.category,
          type: doc.type,
          status: doc.status,
          description: doc.description,
        }
      : null;
    resourceCache.set(resourceId, value);
    return value;
  };
  const materialCache = new Map<
    Id<"catalogMaterials">,
    Doc<"catalogMaterials"> | null
  >();
  const loadMaterial = async (materialId: Id<"catalogMaterials">) => {
    if (materialCache.has(materialId)) {
      return materialCache.get(materialId) ?? null;
    }
    const value = await getMaterialById(ctx, { organizationId, materialId });
    materialCache.set(materialId, value);
    return value;
  };
  const materialImageUrlCache = new Map<
    Id<"catalogMaterials">,
    string | null
  >();
  const loadMaterialImageUrl = async (
    material: Doc<"catalogMaterials"> | null,
  ) => {
    if (!material?.imageFileId) return null;
    if (materialImageUrlCache.has(material._id)) {
      return materialImageUrlCache.get(material._id) ?? null;
    }
    let url: string | null = null;
    try {
      const ref = await resolveFileRefForStorageId(ctx, material.imageFileId, {
        expectedOrganizationId: organizationId,
      });
      if (
        ref &&
        ref.status !== "flagged" &&
        ref.moderationStatus !== "flagged" &&
        typeof ref.url === "string" &&
        ref.url.length > 0
      ) {
        url = ref.url;
      }
    } catch {
      url = null;
    }
    materialImageUrlCache.set(material._id, url);
    return url;
  };

  const lines: Array<BookingLineDetailDto> = [];
  let materialsTruncated = false;
  for (const line of sortedLineDocs) {
    if (line.organizationId !== organizationId) continue;
    const rawMaterialRows = await ctx.db
      .query("bookingMaterials")
      .withIndex("by_line", (q) => q.eq("bookingLineId", line._id))
      .take(MAX_BOOKING_CHILD_ROWS + 1);
    const lineMaterialsTruncated =
      rawMaterialRows.length > MAX_BOOKING_CHILD_ROWS;
    if (lineMaterialsTruncated) materialsTruncated = true;
    const materialRows = lineMaterialsTruncated
      ? rawMaterialRows.slice(0, MAX_BOOKING_CHILD_ROWS)
      : rawMaterialRows;
    const materialsDto: Array<BookingLineMaterialDetailDto> = [];
    for (const row of materialRows) {
      if (row.organizationId !== organizationId) continue;
      const material = await loadMaterial(row.materialId);
      const dto: BookingLineMaterialDetailDto = {
        _id: row._id,
        _creationTime: row._creationTime,
        organizationId: row.organizationId,
        bookingLineId: row.bookingLineId,
        materialId: row.materialId,
        quantityMilli: row.quantityMilli,
        unitPriceCents: row.unitPriceCents,
        lineCostCents: row.lineCostCents,
        name: material?.name ?? "Unknown Material",
        unit: material?.unit ?? "units",
        imageUrl: await loadMaterialImageUrl(material),
      };
      if (args.viewerIsStaff) {
        dto.costPerUnitCents = row.costPerUnitCents ?? null;
      }
      materialsDto.push(dto);
    }
    lines.push({
      _id: line._id,
      _creationTime: line._creationTime,
      organizationId: line.organizationId,
      bookingId: line.bookingId,
      itemId: line.itemId,
      variantName: line.variantName,
      description: line.description,
      startsAt: line.startsAt,
      endsAt: line.endsAt,
      resourceId: line.resourceId,
      quantity: line.quantity,
      setupFeeCents: line.setupFeeCents,
      timeCostCents: line.timeCostCents,
      materialCostCents: line.materialCostCents,
      lineTotalCents: line.lineTotalCents,
      rateCents: line.rateCents,
      unitName: line.unitName,
      durationMinutes: line.durationMinutes,
      resourceDetails: line.resourceId
        ? await loadResourceDetails(line.resourceId)
        : null,
      materials: materialsDto,
    });
  }
  return { sortedLineDocs, lines, linesTruncated, materialsTruncated };
}

async function projectPricingAndService(
  ctx: DbCtx,
  args: {
    booking: Doc<"bookings">;
    validEventType: Doc<"eventTypes"> | null;
    loadedPriceBook: LoadedBookingPriceBook | null;
    sortedLineDocs: ReadonlyArray<Doc<"bookingLines">>;
    lines: ReadonlyArray<BookingLineDetailDto>;
  },
) {
  const { booking, validEventType, loadedPriceBook, sortedLineDocs, lines } =
    args;
  // Pricing kind / type: prefer the frozen line kind so later edits to the
  // live price item cannot change historical bookings; fall back to the live
  // price book/booking kind for legacy line rows.
  let pricingKind: "flat" | "time" | null = null;
  for (const line of sortedLineDocs) {
    if (line.kind === "flat" || line.kind === "time") {
      pricingKind = line.kind;
      break;
    }
  }
  if (!pricingKind && loadedPriceBook) {
    for (const line of sortedLineDocs) {
      const itemRows = loadedPriceBook.rows.filter(
        (row) => row.itemId === line.itemId,
      );
      const selected =
        (line.variantName
          ? itemRows.find((row) => row.variantName === line.variantName)
          : undefined) ??
        itemRows.find((row) => !row.variantName) ??
        itemRows[0];
      if (selected) {
        pricingKind = selected.kind;
        break;
      }
    }
    if (!pricingKind) pricingKind = loadedPriceBook.kernelItem.kind;
  }
  const bookingType: "WORKSHOP" | "FABRICATION" =
    pricingKind === "flat"
      ? "WORKSHOP"
      : pricingKind === "time"
        ? "FABRICATION"
        : booking.kind === "event"
          ? "WORKSHOP"
          : "FABRICATION";

  let eventTypeMaterialIds: Array<Id<"catalogMaterials">> = [];
  let eventTypeResourceIds: Array<Id<"catalogResources">> = [];
  let eventTypeLinksTruncated = false;
  if (validEventType) {
    const [materialScan, resourceScan] = await Promise.all([
      listEventTypeMaterialDocs(ctx, { eventTypeId: validEventType._id }),
      listEventTypeResourceDocs(ctx, { eventTypeId: validEventType._id }),
    ]);
    if (materialScan.truncated || resourceScan.truncated) {
      eventTypeLinksTruncated = true;
    }
    eventTypeMaterialIds = materialScan.rows.map((j) => j.materialId);
    eventTypeResourceIds = resourceScan.rows.map((j) => j.resourceId);
  }

  const serviceCategory = loadedPriceBook
    ? buildServiceCategoryDto({
        item: loadedPriceBook.kernelItem,
        availableDays: validEventType?.availableDays,
        materialIds: eventTypeMaterialIds,
      })
    : bookingType === "WORKSHOP"
      ? {
          type: "WORKSHOP" as const,
          amountCents: booking.totalCents,
          amount: booking.totalCents,
          variants: [],
        }
      : {
          type: "FABRICATION" as const,
          availableDays: validEventType?.availableDays ?? [],
          materials: eventTypeMaterialIds,
          setupFeeCents: lines.reduce((s, l) => s + l.setupFeeCents, 0),
          setupFee: lines.reduce((s, l) => s + l.setupFeeCents, 0),
          unitName: lines[0]?.unitName ?? "hour",
          timeRateCents: lines[0]?.rateCents ?? 0,
          timeRate: lines[0]?.rateCents ?? 0,
          variants: [],
        };

  const eventTypeAvailable = validEventType
    ? validEventType.status === "active" &&
      validEventType.availability !== "unavailable"
    : false;
  const service = validEventType
    ? {
        _id: validEventType._id,
        name: validEventType.name,
        status: eventTypeAvailable ? "Available" : "Unavailable",
        resources: eventTypeResourceIds,
        serviceCategory,
      }
    : null;
  const eventTypeDetail = validEventType
    ? {
        _id: validEventType._id,
        name: validEventType.name,
        slug: validEventType.slug,
        description: validEventType.description,
        timeZone: validEventType.timeZone,
        durationMinutes: validEventType.durationMinutes,
        capacity: validEventType.capacity,
        recurrenceFreq: validEventType.recurrenceFreq ?? null,
        recurrenceInterval: validEventType.recurrenceInterval ?? null,
        byWeekday: validEventType.byWeekday ?? null,
        byMonthDay: validEventType.byMonthDay ?? null,
        recurrenceCount: validEventType.recurrenceCount ?? null,
        recurrenceUntil: validEventType.recurrenceUntil ?? null,
        priceBookId: validEventType.priceBookId ?? null,
        visibility: validEventType.visibility,
        category: validEventType.category ?? null,
        tags: validEventType.tags ?? [],
        registrationMode: validEventType.registrationMode ?? "open",
        status: validEventType.status,
        requirements: validEventType.requirements ?? [],
        fileTypes: validEventType.fileTypes ?? [],
        availableDays: validEventType.availableDays ?? [],
        availability: validEventType.availability ?? "available",
        formFields: validEventType.formFields ?? [],
        priceBook: loadedPriceBook
          ? {
              _id: loadedPriceBook.book._id,
              name: loadedPriceBook.book.name,
              currency: loadedPriceBook.book.currency,
              version: loadedPriceBook.book.version,
              status: loadedPriceBook.book.status,
              items: loadedPriceBook.rows.map((row) => ({
                _id: row._id,
                itemId: row.itemId,
                variantName: row.variantName ?? null,
                kind: row.kind,
                amountCents: row.amountCents ?? null,
                setupFeeCents: row.setupFeeCents ?? null,
                timeRateCents: row.timeRateCents ?? null,
                unitName: row.unitName ?? null,
              })),
            }
          : null,
      }
    : null;

  const totalSetup = lines.reduce((sum, l) => sum + l.setupFeeCents, 0);
  const totalTime = lines.reduce((sum, l) => sum + l.timeCostCents, 0);
  const totalMaterial = lines.reduce((sum, l) => sum + l.materialCostCents, 0);
  const linesTotal = lines.reduce((sum, l) => sum + l.lineTotalCents, 0);
  const pricingTotalCents = lines.length > 0 ? linesTotal : booking.totalCents;
  const durationMinutes = lines.reduce((sum, l) => sum + l.durationMinutes, 0);
  const rateCents =
    lines.find((l) => l.rateCents > 0)?.rateCents ?? lines[0]?.rateCents ?? 0;
  const unitName =
    lines.find((l) => l.unitName && l.unitName !== "unit")?.unitName ??
    lines[0]?.unitName ??
    "unit";
  let durationUnits = 0;
  if (
    bookingType === "FABRICATION" &&
    durationMinutes > 0 &&
    unitName !== "unit"
  ) {
    try {
      durationUnits = durationMinutes / unitToMinutes(unitName);
    } catch {
      durationUnits = 0;
    }
  }
  const pricingSnapshot = {
    setupFeeCents: totalSetup,
    timeCostCents: totalTime,
    materialCostCents: totalMaterial,
    totalCents: pricingTotalCents,
    durationMinutes,
    rateCents,
    unitName,
    // Legacy project-ui aliases
    setupFee: totalSetup,
    timeCost: totalTime,
    materialCost: totalMaterial,
    total: pricingTotalCents,
    duration: durationUnits,
    rate: rateCents,
  };
  const totalInvoice = {
    subtotalCents: booking.totalCents,
    taxCents: 0,
    totalCents: booking.totalCents,
    // Legacy project-ui aliases
    subtotal: booking.totalCents,
    tax: 0,
    total: booking.totalCents,
  };
  return {
    bookingType,
    pricingSnapshot,
    totalInvoice,
    service,
    eventTypeDetail,
    eventTypeLinksTruncated,
  };
}

function projectResourceUsages(args: {
  organizationId: Id<"organizations">;
  booking: Doc<"bookings">;
  bookingType: "WORKSHOP" | "FABRICATION";
  sortedLineDocs: ReadonlyArray<Doc<"bookingLines">>;
  lines: ReadonlyArray<BookingLineDetailDto>;
  validEventType: Doc<"eventTypes"> | null;
  viewerIsStaff: boolean;
}) {
  const { organizationId, booking, bookingType, validEventType } = args;
  const dtoLineById = new Map(args.lines.map((line) => [line._id, line]));
  return args.sortedLineDocs
    .filter((line) => line.organizationId === organizationId)
    .map((line) => {
      const dtoLine = dtoLineById.get(line._id);
      const materialsUsed = (dtoLine?.materials ?? []).map((m) => ({
        materialId: m.materialId,
        quantityMilli: m.quantityMilli,
        amountUsed: m.quantityMilli / 1000,
        name: m.name,
        unit: m.unit,
        lineCostCents: m.lineCostCents,
        snapshot: {
          name: m.name,
          unit: m.unit,
          pricePerUnitCents: m.unitPriceCents,
          ...(args.viewerIsStaff
            ? { costPerUnitCents: m.costPerUnitCents ?? null }
            : {}),
        },
      }));
      let usageDurationUnits = 0;
      if (bookingType === "FABRICATION" && line.unitName !== "unit") {
        try {
          usageDurationUnits =
            line.durationMinutes / unitToMinutes(line.unitName);
        } catch {
          usageDurationUnits = 0;
        }
      }
      return {
        _id: line._id,
        lineId: line._id,
        bookingId: line.bookingId,
        projectId: line.bookingId,
        service: booking.eventTypeId ?? null,
        itemId: line.itemId,
        variantName: line.variantName ?? null,
        description: line.description,
        quantity: line.quantity,
        startTime: line.startsAt,
        endTime: line.endsAt,
        resource: line.resourceId ?? null,
        resourceDetails: dtoLine?.resourceDetails ?? null,
        snapshot: {
          name: validEventType?.name ?? line.description,
          costAtTime: line.lineTotalCents,
          unit: bookingType === "WORKSHOP" ? "session" : line.unitName,
        },
        pricingSnapshot: {
          duration: usageDurationUnits,
          rate: line.rateCents,
          timeCost: line.timeCostCents,
          materialCost: line.materialCostCents,
          setupFeePortion: line.setupFeeCents,
          subtotal: line.lineTotalCents,
          unitName: line.unitName,
          pricingVariant: booking.pricingVariant ?? "Default",
          durationMinutes: line.durationMinutes,
          rateCents: line.rateCents,
          timeCostCents: line.timeCostCents,
          materialCostCents: line.materialCostCents,
          setupFeeCents: line.setupFeeCents,
          totalCents: line.lineTotalCents,
        },
        materialsUsed,
      };
    });
}

async function loadBookingPaymentsAndReceipt(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations">; booking: Doc<"bookings"> },
) {
  const { organizationId, booking } = args;
  const rawPaymentDocs = await ctx.db
    .query("payments")
    .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
    .order("asc")
    .take(MAX_BOOKING_CHILD_ROWS + 1);
  const paymentsTruncated = rawPaymentDocs.length > MAX_BOOKING_CHILD_ROWS;
  const paymentDocs = paymentsTruncated
    ? rawPaymentDocs.slice(0, MAX_BOOKING_CHILD_ROWS)
    : rawPaymentDocs;
  const payments: Array<PaymentDto> = [];
  for (const payment of paymentDocs) {
    if (payment.organizationId !== organizationId) continue;
    payments.push(await buildPaymentDto(ctx, payment));
  }
  let latestRecordedPayment = [...payments]
    .filter(
      (payment) => payment.kind === "payment" && payment.status === "recorded",
    )
    .sort(compareByCreationDesc)[0];
  if (paymentsTruncated) {
    // Stream the full payment ledger so receipt stays accurate even when
    // >MAX_BOOKING_CHILD_ROWS void/unverified rows precede the latest receipt.
    const ledger = await scanBookingPaymentLedger(ctx, {
      bookingId: booking._id,
      organizationId,
    });
    latestRecordedPayment = ledger.latestRecordedPayment
      ? await buildPaymentDto(ctx, ledger.latestRecordedPayment)
      : undefined;
  }
  const receipt = latestRecordedPayment
    ? {
        paymentId: latestRecordedPayment._id,
        receiptString: latestRecordedPayment.reference,
        paymentMode: legacyReceiptMode(latestRecordedPayment.mode),
        proof: latestRecordedPayment.proofNote,
        proofNote: latestRecordedPayment.proofNote,
        resolvedFiles: latestRecordedPayment.proofFiles,
        proofFiles: latestRecordedPayment.proofFiles,
        amountCents: latestRecordedPayment.amountCents,
        status: latestRecordedPayment.status,
        mode: latestRecordedPayment.mode,
        reference: latestRecordedPayment.reference,
      }
    : null;
  return { payments, receipt, paymentsTruncated };
}

async function projectBookingClientAndMaker(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    booking: Doc<"bookings">;
    viewerProfileId: Id<"userProfile">;
    viewerIsStaff: boolean;
  },
) {
  const { booking, viewerProfileId, viewerIsStaff: staff } = args;
  const isParticipant = booking.participantProfileId === viewerProfileId;
  const clientProfile = await getProfileById(ctx, booking.participantProfileId);
  const client = {
    _id: booking.participantProfileId,
    name: clientProfile?.name ?? "Unknown Client",
    email: staff || isParticipant ? (clientProfile?.email ?? null) : null,
    pfpUrl: await resolveSafeProfilePicUrl(ctx, clientProfile?.profilePic),
  };
  let assignedMaker: {
    _id: Id<"userProfile">;
    name: string;
    pfpUrl: string | null;
  } | null = null;
  if (booking.assignedStaffProfileId) {
    const maker = await getProfileById(ctx, booking.assignedStaffProfileId);
    if (maker) {
      assignedMaker = {
        _id: maker._id,
        name: maker.name,
        pfpUrl: await resolveSafeProfilePicUrl(ctx, maker.profilePic),
      };
    }
  }
  return { client, assignedMaker };
}

/**
 * Project the full booking detail DTO for an authorized viewer: org-scoped
 * event type and price-book/service-category projections (frozen line kind
 * first, price-book/booking-kind fallback), sorted booking lines with
 * gateway-resolved material image URLs, resource details, occurrence/line
 * time bounds, pricing/resource-usage/invoice snapshots with legacy project-ui
 * aliases, staff-only internal cost fields, client email limited to staff or
 * the participant, safe profile-picture URLs, eligible attachment files,
 * privacy-safe payment DTOs with the latest recorded receipt, and booking chat
 * locators. Callers must have authorized `booking.read` for the booking.
 */
export async function getBookingDetailsForViewer(
  ctx: ReadCtx,
  args: GetBookingDetailsForViewerArgs,
) {
  const {
    organizationId,
    booking,
    viewerProfileId,
    viewerIsStaff: staff,
  } = args;
  const { validEventType, loadedPriceBook } = await loadBookingEventTypeContext(
    ctx,
    { organizationId, booking },
  );
  const { sortedLineDocs, lines, linesTruncated, materialsTruncated } =
    await loadBookingLinesAndMaterials(ctx, {
      organizationId,
      booking,
      viewerIsStaff: staff,
    });

  let occurrence: Doc<"occurrences"> | null = null;
  if (booking.occurrenceId) {
    occurrence = await getOccurrenceById(ctx, {
      organizationId,
      occurrenceId: booking.occurrenceId,
    });
  }
  const bookingStartTime = occurrence
    ? occurrence.startsAt
    : lines.length > 0
      ? Math.min(...lines.map((line) => line.startsAt))
      : null;
  const bookingEndTime = occurrence
    ? occurrence.endsAt
    : lines.length > 0
      ? Math.max(...lines.map((line) => line.endsAt))
      : null;

  const {
    bookingType,
    pricingSnapshot,
    totalInvoice,
    service,
    eventTypeDetail,
    eventTypeLinksTruncated,
  } = await projectPricingAndService(ctx, {
    booking,
    validEventType,
    loadedPriceBook,
    sortedLineDocs,
    lines,
  });
  const resourceUsages = projectResourceUsages({
    organizationId,
    booking,
    bookingType,
    sortedLineDocs,
    lines,
    validEventType,
    viewerIsStaff: staff,
  });
  const { client, assignedMaker } = await projectBookingClientAndMaker(ctx, {
    organizationId,
    booking,
    viewerProfileId,
    viewerIsStaff: staff,
  });
  const attachmentIds = booking.attachmentFileIds ?? [];
  const resolvedFiles = await resolveEligibleFiles(
    ctx,
    attachmentIds,
    organizationId,
  );
  const { payments, receipt, paymentsTruncated } =
    await loadBookingPaymentsAndReceipt(ctx, { organizationId, booking });
  const conversation = await getBookingConversationForBooking(ctx, {
    organizationId,
    bookingId: booking._id,
  });
  const truncated =
    linesTruncated ||
    materialsTruncated ||
    paymentsTruncated ||
    eventTypeLinksTruncated;

  return {
    _id: booking._id,
    bookingId: booking._id,
    title: booking.title,
    name: booking.title,
    description: booking.description,
    notes: booking.notes,
    type: bookingType,
    kind: booking.kind,
    status: booking.status,
    fulfillmentMode: booking.fulfillmentMode ?? "self-service",
    material: booking.materialMode ?? "provide-own",
    pricing: booking.pricingVariant ?? "Default",
    requestedDate: booking.createdAt ?? booking._creationTime,
    createdAt: booking.createdAt ?? booking._creationTime,
    bookingStartTime,
    bookingEndTime,
    totalCents: booking.totalCents,
    totalPaidCents: booking.totalPaidCents,
    totalInvoice,
    pricingSnapshot,
    eventTypeId: booking.eventTypeId ?? null,
    occurrenceId: booking.occurrenceId ?? null,
    participantProfileId: booking.participantProfileId,
    assignedStaffProfileId: booking.assignedStaffProfileId ?? null,
    eventType: eventTypeDetail,
    service,
    client,
    assignedMaker,
    lines,
    resourceUsages,
    files: resolvedFiles,
    resolvedFiles,
    payments,
    receipt,
    conversationId: conversation?.conversationId ?? null,
    threadId: conversation?.threadId ?? null,
    roomId: conversation?.conversationId ?? null,
    archivalDeadline: booking.archivalDeadline ?? null,
    truncated,
    truncation: {
      lines: linesTruncated,
      materials: materialsTruncated,
      payments: paymentsTruncated,
      eventTypeLinks: eventTypeLinksTruncated,
    },
  };
}
