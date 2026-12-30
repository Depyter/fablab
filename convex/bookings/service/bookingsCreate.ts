// Bookings creation domain service: owns booking creation for the generic
// create-booking endpoint (frozen line quotes, optional occurrence seat,
// resource capacity validation, idempotency, claims, outbox, audit, moderation)
// and the priced service-booking endpoint (flat event and time service_job
// paths with price-book variant selection, materials, attachment claims,
// registration, outbox, audit, moderation). Convex endpoints in ../bookings.ts
// stay thin authz/validator wrappers over these functions.
//
// Other-domain reads/writes route through provider context service APIs:
// events (event types/occurrences/registrations), catalog (price books/
// resources/materials), files gateway (records/claims), identity (profiles/
// memberships), and content moderation. Only bookings/bookingLines/
// bookingMaterials table access belongs to this service.
import { ConvexError } from "convex/values";
import {
  canFitQuantity,
  isWeekdayAllowed,
  type QuantifiedWindow,
} from "../../../shared/availability";
import { mulDivRoundHalfUp, safeMulMoney } from "../../../shared/money";
import { quotePriceBook } from "../../../shared/pricingEngine";
import { wallPartsAt } from "../../../shared/zonedTime";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import {
  getMaterialById,
  getPriceBookById,
  getResourceById,
  listPriceBookRows,
  toKernelBook,
} from "../../catalog/service";
import { FILE_CATEGORIES } from "../../constants";
import {
  bookingModerationTexts,
  enqueueTargetModeration,
  MODERATION_LIMITS,
  normalizeBoundedText,
} from "../../content/service";
import {
  createRegistrationRecord,
  getEventTypeById,
  getOccurrenceById,
  listOccurrenceDocsByOrgWindow,
  listOccurrenceDocsByTypeWindow,
  listRegistrationsForOccurrenceParticipant,
} from "../../events/service";
import { claimGatewayFileIds } from "../../filesGateway/service";
import {
  getMembership,
  getProfileById,
  isProfileSuspendedProfile,
} from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import { MAX_DATE_MS } from "../../lib/invariants";
import { isModerationVisible } from "../../lib/moderationState";
import { emitDomainEvent } from "../../outbox/service";
import { MAX_BOOKING_CHILD_ROWS } from "./bookingsManage";
import {
  assertLineWindow,
  DAY_MS,
  MAX_LINE_DURATION_MS,
} from "./lineWindowGuards";
import {
  requireSafeCents,
  safeAddCents,
  safeMoneyCall,
  safeMulCents,
} from "./moneyGuards";
import {
  assertAttachedResourcesCovered,
  coverageFromLines,
  loadAttachedEventResourceIds,
} from "./resourceCoverage";
import {
  type LoadedBookingPriceBook,
  loadBookingPriceBook,
  pricingVariantForStorage,
  timeTermsForSelection,
} from "./servicePricing";

const MAX_CAPACITY_WINDOWS = 1000;
const MAX_OVERLAP_LINES = 1000;

/** Material selection input for `createBooking` lines. */
export interface BookingMaterialLineInput {
  materialId: Id<"catalogMaterials">;
  quantityMilli: number;
}

/** Booking line input for `createBooking`. */
export interface CreateBookingLineInput {
  itemId: string;
  variant?: string;
  quantity?: number;
  startsAt: number;
  endsAt: number;
  resourceId?: Id<"catalogResources">;
  materials?: Array<BookingMaterialLineInput>;
}

/** Args for `createBooking`. */
export interface CreateBookingArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsStaffTier: boolean;
  kind: "event" | "service_job" | "resource_booking";
  eventTypeId?: Id<"eventTypes">;
  occurrenceId?: Id<"occurrences">;
  participantProfileId?: Id<"userProfile">;
  title: string;
  description: string;
  notes?: string;
  formResponses?: string;
  clientRequestId?: string;
  lines: Array<CreateBookingLineInput>;
}

/** Result of `createBooking`. */
export interface CreateBookingResult {
  bookingId: Id<"bookings">;
  totalCents: number;
  registrationStatus: string | null;
  deduplicated?: boolean;
}

/** Args for `createBookingFromService`. */
export interface CreateBookingFromServiceArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsStaffTier: boolean;
  actorIsPlatformAdmin: boolean;
  eventTypeId: Id<"eventTypes">;
  name: string;
  description: string;
  notes: string;
  fulfillmentMode: "self-service" | "full-service";
  material: "provide-own" | "buy-from-lab";
  materialIds?: Array<Id<"catalogMaterials">>;
  pricing: string;
  fileIds?: Array<Id<"fileRecords">>;
  formResponses?: string | Record<string, unknown>;
  booking: {
    startTime: number;
    endTime: number;
    date?: number;
  };
  occurrenceId?: Id<"occurrences">;
  clientRequestId?: string;
}

/** Result of `createBookingFromService`. */
export interface CreateBookingFromServiceResult {
  bookingId: Id<"bookings">;
  totalCents: number;
  registrationStatus: string | null;
  deduplicated?: boolean;
}

/**
 * Creation cardinality guard, checked before any write so an oversized
 * request persists nothing. The cap is `MAX_BOOKING_CHILD_ROWS` (1000), the
 * same bound the read paths enforce per booking (lines) and per line
 * (materials): an accepted booking therefore stays readable instead of
 * failing closed in `getBooking`/detail projections. Counts are distinct-id
 * counts -- the rows that would actually be inserted (duplicate materials in
 * a generic line are rejected separately; service bookings de-duplicate
 * `materialIds`/`fileIds` before inserting).
 */
function assertBookingCreationCardinality(args: {
  lineCount: number;
  distinctMaterialIdsPerLine: ReadonlyArray<number>;
  distinctFileIds?: number;
}): void {
  if (args.lineCount > MAX_BOOKING_CHILD_ROWS) {
    throw new ConvexError(
      `Booking lines exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
    );
  }
  let totalMaterialRows = 0;
  for (const distinctCount of args.distinctMaterialIdsPerLine) {
    if (distinctCount > MAX_BOOKING_CHILD_ROWS) {
      throw new ConvexError(
        `Booking line materials exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
      );
    }
    totalMaterialRows += distinctCount;
    if (totalMaterialRows > MAX_BOOKING_CHILD_ROWS) {
      throw new ConvexError(
        `Booking material rows exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
      );
    }
  }
  if (
    args.distinctFileIds !== undefined &&
    args.distinctFileIds > MAX_BOOKING_CHILD_ROWS
  ) {
    throw new ConvexError(
      `Booking files exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
    );
  }
}

function weekdayAtTimestamp(timestamp: number, timeZone: string): number {
  const wall = wallPartsAt(timestamp, timeZone);
  return new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay();
}

function assertAvailableDayForEventType(
  eventType: Doc<"eventTypes">,
  startsAt: number,
): void {
  if (!eventType.availableDays?.length) return;
  const weekday = weekdayAtTimestamp(startsAt, eventType.timeZone);
  if (!isWeekdayAllowed(weekday, eventType.availableDays)) {
    throw new ConvexError(
      "Selected date falls on an unavailable day for this service.",
    );
  }
}

async function resolveClientRequestBooking(
  ctx: { db: MutationCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    clientRequestId: string;
  },
): Promise<Doc<"bookings"> | null> {
  const exact = await ctx.db
    .query("bookings")
    .withIndex("by_org_creator_client_request", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("createdByProfileId", args.actorProfileId)
        .eq("clientRequestId", args.clientRequestId),
    )
    .first();
  if (exact) return exact;
  const rows = await ctx.db
    .query("bookings")
    .withIndex("by_org_client_request", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("clientRequestId", args.clientRequestId),
    )
    .take(20);
  const legacy = rows.find((row) => row.createdByProfileId === undefined);
  if (legacy) {
    if (legacy.participantProfileId !== args.actorProfileId) {
      throw new ConvexError(
        "clientRequestId is already used by another booking",
      );
    }
    return legacy;
  }
  if (rows.length > 0) {
    throw new ConvexError("clientRequestId is already used by another booking");
  }
  return null;
}

async function registrationStatusForParticipant(
  ctx: { db: MutationCtx["db"] },
  booking: Doc<"bookings">,
  participantProfileId: Id<"userProfile">,
): Promise<string | null> {
  const occurrenceId = booking.occurrenceId;
  if (!occurrenceId) return null;
  const registrations = await listRegistrationsForOccurrenceParticipant(ctx, {
    occurrenceId,
    participantProfileId,
  });
  return registrations.find((r) => r.status !== "cancelled")?.status ?? null;
}

function quoteBookingLine(
  kernelBook: ReturnType<typeof toKernelBook>,
  args: {
    itemId: string;
    variant?: string | null;
    quantity?: number;
    durationMs: number;
    materials?: Array<{ unitPriceCents: number; quantityMilli: number }>;
  },
) {
  const quote = quotePriceBook(kernelBook, {
    selections: [
      {
        itemId: args.itemId,
        variant: args.variant ?? undefined,
        quantity: args.quantity,
        durationMs: args.durationMs,
        ...(args.materials !== undefined ? { materials: args.materials } : {}),
      },
    ],
  });
  const line = quote.lines[0];
  if (!line) throw new ConvexError("Pricing failed for booking line");
  return line;
}

function safeQuote(
  kernelBook: ReturnType<typeof toKernelBook>,
  args: {
    itemId: string;
    variant?: string | null;
    durationMs: number;
  },
) {
  try {
    return quoteBookingLine(kernelBook, {
      itemId: args.itemId,
      variant: args.variant,
      quantity: 1,
      durationMs: args.durationMs,
    });
  } catch (e) {
    if (e instanceof ConvexError) throw e;
    throw new ConvexError(
      `Pricing failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

async function validateResourceCapacityForWindow(
  ctx: { db: MutationCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
    window: { startTime: number; endTime: number };
    unitsToValidate: number;
    skipCapacityWhenZero?: boolean;
    ownedOccurrenceId?: Id<"occurrences">;
    priorWindows?: ReadonlyArray<QuantifiedWindow>;
    bookingMetaCache: Map<
      Id<"bookings">,
      { status: string; occurrenceId?: Id<"occurrences"> } | null
    >;
  },
): Promise<void> {
  const resource = await getResourceById(ctx, {
    organizationId: args.organizationId,
    resourceId: args.resourceId,
  });
  if (!resource) {
    throw new ConvexError("Resource not found in this organization");
  }
  if (resource.status !== "available") {
    throw new ConvexError(`Resource ${resource.name} is ${resource.status}`);
  }
  if (args.skipCapacityWhenZero && args.unitsToValidate <= 0) {
    return;
  }
  const existingLines = await ctx.db
    .query("bookingLines")
    .withIndex("by_resource_start", (q) =>
      q
        .eq("resourceId", resource._id)
        .gte("startsAt", args.window.startTime - 32 * DAY_MS)
        .lt("startsAt", args.window.endTime),
    )
    .take(MAX_CAPACITY_WINDOWS + 1);
  if (existingLines.length > MAX_CAPACITY_WINDOWS) {
    throw new ConvexError(
      "Too many resource bookings to validate capacity for this window",
    );
  }
  const quantified: QuantifiedWindow[] = [];
  // The occurrence owns one unit per resource; absorb it at most once per
  // (bookingId, resourceId), not once per linked booking line.
  const occurrenceCreditedBookings = new Set<Id<"bookings">>();
  for (const existingLine of existingLines) {
    if (existingLine.organizationId !== args.organizationId) continue;
    if (
      existingLine.startsAt >= args.window.endTime ||
      existingLine.endsAt <= args.window.startTime
    ) {
      continue;
    }
    let ownerMeta = args.bookingMetaCache.get(existingLine.bookingId);
    if (ownerMeta === undefined) {
      const owner = await ctx.db.get("bookings", existingLine.bookingId);
      ownerMeta =
        owner && owner.organizationId === args.organizationId
          ? { status: owner.status, occurrenceId: owner.occurrenceId }
          : null;
      args.bookingMetaCache.set(existingLine.bookingId, ownerMeta);
    }
    if (
      ownerMeta === null ||
      ownerMeta.status === "cancelled" ||
      ownerMeta.status === "rejected"
    ) {
      continue;
    }
    if (
      args.ownedOccurrenceId !== undefined &&
      ownerMeta.occurrenceId === args.ownedOccurrenceId &&
      existingLine.startsAt === args.window.startTime &&
      existingLine.endsAt === args.window.endTime &&
      existingLine.quantity > 0 &&
      !occurrenceCreditedBookings.has(existingLine.bookingId)
    ) {
      occurrenceCreditedBookings.add(existingLine.bookingId);
      const excess = existingLine.quantity - 1;
      if (excess > 0) {
        quantified.push({
          startTime: existingLine.startsAt,
          endTime: existingLine.endsAt,
          quantity: excess,
        });
      }
      continue;
    }
    quantified.push({
      startTime: existingLine.startsAt,
      endTime: existingLine.endsAt,
      quantity: existingLine.quantity,
    });
  }
  for (const priorWindow of args.priorWindows ?? []) {
    quantified.push(priorWindow);
  }
  const occurrenceScan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
    rangeStart: args.window.startTime - 32 * DAY_MS,
    rangeEndExclusive: args.window.endTime,
    limit: MAX_CAPACITY_WINDOWS,
  });
  if (occurrenceScan.truncated) {
    throw new ConvexError(
      "Too many occurrence windows to validate resource capacity",
    );
  }
  for (const o of occurrenceScan.rows) {
    if (
      o.status === "scheduled" &&
      o.resourceIds.includes(resource._id) &&
      o.startsAt < args.window.endTime &&
      args.window.startTime < o.endsAt
    ) {
      quantified.push({
        startTime: o.startsAt,
        endTime: o.endsAt,
        quantity: 1,
      });
    }
  }
  if (
    !canFitQuantity(
      quantified,
      args.window,
      args.unitsToValidate,
      resource.quantityTotal,
    )
  ) {
    throw new ConvexError(
      `Resource ${resource.name} is over capacity for the requested window`,
    );
  }
}

async function assertNoOverlappingBookingLines(
  ctx: { db: MutationCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
    startTime: number;
    endTime: number;
  },
): Promise<void> {
  // Window-scoped scan over booking lines using the org+startsAt index. A
  // line can start up to MAX_LINE_DURATION_MS before the requested start and
  // still overlap it. Overflow is an explicit error rather than a silent cap.
  const lines = await ctx.db
    .query("bookingLines")
    .withIndex("by_org_start", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .gte("startsAt", args.startTime - MAX_LINE_DURATION_MS)
        .lt("startsAt", args.endTime),
    )
    .take(MAX_OVERLAP_LINES + 1);
  if (lines.length > MAX_OVERLAP_LINES) {
    throw new ConvexError(
      "Too many booking lines in this window to verify availability",
    );
  }
  const bookingCache = new Map<Id<"bookings">, Doc<"bookings"> | null>();
  for (const line of lines) {
    if (line.organizationId !== args.organizationId) continue;
    if (line.startsAt >= args.endTime || line.endsAt <= args.startTime) {
      continue;
    }
    let booking = bookingCache.get(line.bookingId);
    if (booking === undefined) {
      booking = await ctx.db.get("bookings", line.bookingId);
      bookingCache.set(line.bookingId, booking);
    }
    if (!booking || booking.organizationId !== args.organizationId) continue;
    if (booking.eventTypeId !== args.eventTypeId) continue;
    if (booking.status === "cancelled" || booking.status === "rejected") {
      continue;
    }
    throw new ConvexError("This timeslot is already booked.");
  }
}

interface PreparedLineMaterial {
  material: Doc<"catalogMaterials">;
  quantityMilli: number;
  unitPriceCents: number;
  lineCostCents: number;
}

interface PreparedLine {
  organizationId: Id<"organizations">;
  itemId: string;
  variant?: string;
  kind: "flat" | "time";
  quantity: number;
  startsAt: number;
  endsAt: number;
  resourceId?: Id<"catalogResources">;
  setupFeeCents: number;
  timeCostCents: number;
  materialCostCents: number;
  lineTotalCents: number;
  rateCents: number;
  unitName: string;
  durationMinutes: number;
  materials: Array<PreparedLineMaterial>;
}

type BookingMetaCache = Map<
  Id<"bookings">,
  { status: string; occurrenceId?: Id<"occurrences"> } | null
>;

const BOOKING_STATUS = "pending";

function assertBookableEventType(
  eventType: Doc<"eventTypes">,
  args: { isStaffTier: boolean; privateMessage?: string },
): void {
  if (eventType.status !== "active") {
    throw new ConvexError("Event type is archived");
  }
  if (eventType.availability === "unavailable") {
    throw new ConvexError("Service is currently unavailable for booking.");
  }
  if (!isModerationVisible(eventType.moderationStatus)) {
    throw new ConvexError("Event type is not available");
  }
  if (eventType.visibility === "private" && !args.isStaffTier) {
    throw new ConvexError(
      args.privateMessage ?? "Forbidden: this event type is private",
    );
  }
}

async function loadBookableEventType(
  ctx: { db: MutationCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
    isStaffTier: boolean;
    missingMessage?: string;
    privateMessage?: string;
  },
): Promise<Doc<"eventTypes">> {
  const eventType = await getEventTypeById(ctx, {
    organizationId: args.organizationId,
    eventTypeId: args.eventTypeId,
  });
  if (!eventType) {
    throw new ConvexError(
      args.missingMessage ?? "Event type not found in this organization",
    );
  }
  assertBookableEventType(eventType, {
    isStaffTier: args.isStaffTier,
    ...(args.privateMessage !== undefined
      ? { privateMessage: args.privateMessage }
      : {}),
  });
  return eventType;
}

async function resolveDedupedClientRequest(
  ctx: { db: MutationCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    clientRequestId: string | undefined;
  },
): Promise<CreateBookingResult | null> {
  if (!args.clientRequestId) return null;
  const existing = await resolveClientRequestBooking(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    clientRequestId: args.clientRequestId,
  });
  if (!existing) return null;
  const registrationStatus = await registrationStatusForParticipant(
    ctx,
    existing,
    existing.participantProfileId,
  );
  return {
    bookingId: existing._id,
    totalCents: existing.totalCents,
    registrationStatus,
    deduplicated: true,
  };
}

async function resolveCreateBookingParticipant(
  ctx: { db: MutationCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    actorIsStaffTier: boolean;
    participantProfileId?: Id<"userProfile">;
  },
): Promise<Id<"userProfile">> {
  const participantProfileId = args.participantProfileId ?? args.actorProfileId;
  if (participantProfileId !== args.actorProfileId && !args.actorIsStaffTier) {
    throw new ConvexError(
      "Forbidden: only staff can book for another participant",
    );
  }
  const participantMembership = await getMembership(
    ctx,
    args.organizationId,
    participantProfileId,
  );
  if (participantMembership?.status !== "active") {
    throw new ConvexError(
      "Participant is not an active member of this organization",
    );
  }
  const participantProfile = await getProfileById(ctx, participantProfileId);
  if (!participantProfile) {
    throw new ConvexError("Participant profile not found");
  }
  if (isProfileSuspendedProfile(participantProfile)) {
    throw new ConvexError("Participant account is suspended");
  }
  return participantProfileId;
}

async function resolveCreateBookingEventContext(
  ctx: { db: MutationCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    kind: CreateBookingArgs["kind"];
    eventTypeId?: Id<"eventTypes">;
    occurrenceId?: Id<"occurrences">;
    isStaffTier: boolean;
  },
): Promise<{
  eventType: Doc<"eventTypes"> | null;
  occurrence: Doc<"occurrences"> | null;
}> {
  let eventType: Doc<"eventTypes"> | null = null;
  let occurrence: Doc<"occurrences"> | null = null;
  if (args.eventTypeId) {
    eventType = await loadBookableEventType(ctx, {
      organizationId: args.organizationId,
      eventTypeId: args.eventTypeId,
      isStaffTier: args.isStaffTier,
    });
  }
  if (args.occurrenceId) {
    occurrence = await getOccurrenceById(ctx, {
      organizationId: args.organizationId,
      occurrenceId: args.occurrenceId,
    });
    if (!occurrence) {
      throw new ConvexError("Occurrence not found in this organization");
    }
    if (args.kind !== "event") {
      throw new ConvexError("occurrenceId is only valid for event bookings");
    }
    if (occurrence.status !== "scheduled") {
      throw new ConvexError("Occurrence is not open for registration");
    }
    if (occurrence.startsAt <= Date.now()) {
      throw new ConvexError("Occurrence has already started");
    }
    if (args.eventTypeId && occurrence.eventTypeId !== args.eventTypeId) {
      throw new ConvexError(
        "Occurrence does not belong to the given event type",
      );
    }
    eventType = await loadBookableEventType(ctx, {
      organizationId: args.organizationId,
      eventTypeId: occurrence.eventTypeId,
      isStaffTier: args.isStaffTier,
      missingMessage: "Event type not found",
      privateMessage: "Forbidden: this event is private",
    });
  }
  return { eventType, occurrence };
}

async function loadCreateBookingKernelBook(
  ctx: { db: MutationCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    eventType: Doc<"eventTypes"> | null;
    lineCount: number;
  },
): Promise<ReturnType<typeof toKernelBook> | null> {
  if (args.eventType?.priceBookId) {
    if (args.lineCount === 0) {
      throw new ConvexError(
        "Priced bookings require at least one booking line",
      );
    }
    const book = await getPriceBookById(ctx, {
      organizationId: args.organizationId,
      priceBookId: args.eventType.priceBookId,
    });
    if (book?.status !== "active") {
      throw new ConvexError("Event type price book is unavailable");
    }
    const rows = await listPriceBookRows(ctx, book._id);
    return toKernelBook(book, rows);
  }
  if (args.lineCount > 0) {
    throw new ConvexError(
      "Priced booking lines require an event type with an active price book",
    );
  }
  return null;
}

async function loadCreateBookingAttachedResources(
  ctx: { db: MutationCtx["db"] },
  args: {
    eventType: Doc<"eventTypes"> | null;
    kind: CreateBookingArgs["kind"];
    occurrenceId: Id<"occurrences"> | undefined;
  },
): Promise<Array<Id<"catalogResources">>> {
  const enforceCoverage =
    args.eventType !== null &&
    (args.kind !== "event" || args.occurrenceId === undefined);
  if (!enforceCoverage || !args.eventType) return [];
  return await loadAttachedEventResourceIds(ctx, args.eventType._id);
}

interface CreateBookingLineState {
  ctx: MutationCtx;
  organizationId: Id<"organizations">;
  occurrenceId: Id<"occurrences"> | undefined;
  occurrence: Doc<"occurrences"> | null;
  eventType: Doc<"eventTypes"> | null;
  kernelBook: ReturnType<typeof toKernelBook> | null;
  attachedResourceSet: ReadonlySet<Id<"catalogResources">>;
  quantifiedByResource: Map<Id<"catalogResources">, QuantifiedWindow[]>;
  occurrenceCreditUsed: Set<Id<"catalogResources">>;
  bookingMetaCache: BookingMetaCache;
}

async function prepareCreateBookingLineMaterials(
  ctx: MutationCtx,
  organizationId: Id<"organizations">,
  materialsInput: ReadonlyArray<BookingMaterialLineInput> | undefined,
): Promise<Array<PreparedLineMaterial>> {
  const seenMaterials = new Set<Id<"catalogMaterials">>();
  for (const material of materialsInput ?? []) {
    if (
      !Number.isSafeInteger(material.quantityMilli) ||
      material.quantityMilli < 1
    ) {
      throw new ConvexError(
        "Material quantityMilli must be a positive integer",
      );
    }
    if (seenMaterials.has(material.materialId)) {
      throw new ConvexError("Duplicate material in booking line");
    }
    seenMaterials.add(material.materialId);
  }
  const materials: Array<PreparedLineMaterial> = [];
  for (const materialInput of materialsInput ?? []) {
    const material = await getMaterialById(ctx, {
      organizationId,
      materialId: materialInput.materialId,
    });
    if (!material) {
      throw new ConvexError("Material not found in this organization");
    }
    const unitPriceCents = material.unitPriceCents ?? 0;
    const lineCostCents = safeMoneyCall(() =>
      mulDivRoundHalfUp(
        safeMulMoney(
          unitPriceCents,
          materialInput.quantityMilli,
          "material cost",
        ),
        1,
        1000,
      ),
    );
    materials.push({
      material,
      quantityMilli: materialInput.quantityMilli,
      unitPriceCents,
      lineCostCents,
    });
  }
  return materials;
}

function resolveCreateBookingLineRate(
  kernelItem: ReturnType<typeof toKernelBook>["items"][number],
  variantName: string | undefined,
): { rateCents: number; unitName: string } {
  if (kernelItem.kind !== "time") {
    return { rateCents: 0, unitName: "unit" };
  }
  const variant = variantName
    ? kernelItem.variants?.find((entry) => entry.name === variantName)
    : undefined;
  return {
    rateCents: variant ? variant.timeRateCents : kernelItem.timeRateCents,
    unitName: variant?.unitName ?? kernelItem.unitName,
  };
}

async function prepareCreateBookingLine(
  state: CreateBookingLineState,
  line: CreateBookingLineInput,
): Promise<PreparedLine> {
  const { ctx, organizationId } = state;
  assertLineWindow(line.startsAt, line.endsAt, {
    timestampMessage:
      "Booking line timestamps must be epoch-ms safe integers within Date range",
    endNotAfterStart: "Booking line end must be after start",
    durationOutOfRange: "Booking line duration is out of range",
    durationTooLong: "Booking line duration must not exceed 31 days",
  });
  const durationMs = line.endsAt - line.startsAt;
  if (line.startsAt < Date.now()) {
    throw new ConvexError("Cannot book a date or time in the past.");
  }
  if (
    line.quantity !== undefined &&
    (!Number.isSafeInteger(line.quantity) || line.quantity < 1)
  ) {
    throw new ConvexError("Booking line quantity must be a positive integer");
  }
  if (
    state.occurrence &&
    (line.startsAt !== state.occurrence.startsAt ||
      line.endsAt !== state.occurrence.endsAt)
  ) {
    throw new ConvexError(
      "Booking line window must match the occurrence window",
    );
  }
  const durationMinutes = durationMs / 60_000;
  if (
    line.resourceId &&
    state.attachedResourceSet.size > 0 &&
    !state.attachedResourceSet.has(line.resourceId)
  ) {
    throw new ConvexError("Resource is not available for this service.");
  }
  const materials = await prepareCreateBookingLineMaterials(
    ctx,
    organizationId,
    line.materials,
  );
  const occurrenceOwnsResource =
    !!state.occurrenceId &&
    !!state.occurrence &&
    !!line.resourceId &&
    state.occurrence.resourceIds.includes(line.resourceId);
  const requestedQty = line.quantity ?? 1;
  let validatedUnits = requestedQty;
  if (line.resourceId) {
    const credit =
      occurrenceOwnsResource && !state.occurrenceCreditUsed.has(line.resourceId)
        ? 1
        : 0;
    if (credit > 0) {
      state.occurrenceCreditUsed.add(line.resourceId);
    }
    validatedUnits = requestedQty - credit;
    await validateResourceCapacityForWindow(ctx, {
      organizationId,
      resourceId: line.resourceId,
      window: { startTime: line.startsAt, endTime: line.endsAt },
      unitsToValidate: validatedUnits,
      skipCapacityWhenZero: occurrenceOwnsResource,
      ownedOccurrenceId: occurrenceOwnsResource
        ? state.occurrence?._id
        : undefined,
      priorWindows: state.quantifiedByResource.get(line.resourceId),
      bookingMetaCache: state.bookingMetaCache,
    });
  }
  if (!state.kernelBook) {
    throw new ConvexError("No price book available for line pricing");
  }
  const kernelItem = state.kernelBook.items.find(
    (item) => item.id === line.itemId,
  );
  if (!kernelItem) {
    throw new ConvexError(`Unknown price item: ${line.itemId}`);
  }
  if (line.variant && line.variant !== "Default") {
    const variantExists = (kernelItem.variants ?? []).some(
      (variant) => variant.name === line.variant,
    );
    if (!variantExists) {
      throw new ConvexError(
        `Unknown price variant ${line.variant} for item ${line.itemId}`,
      );
    }
  }
  if (state.eventType && kernelItem.kind === "time") {
    assertAvailableDayForEventType(state.eventType, line.startsAt);
    if (!state.occurrenceId) {
      await assertNoOverlappingBookingLines(ctx, {
        organizationId,
        eventTypeId: state.eventType._id,
        startTime: line.startsAt,
        endTime: line.endsAt,
      });
    }
  }
  let quotedLine: ReturnType<typeof quotePriceBook>["lines"][number];
  try {
    quotedLine = quoteBookingLine(state.kernelBook, {
      itemId: line.itemId,
      variant: line.variant,
      quantity: line.quantity,
      durationMs,
      materials: materials.map((material) => ({
        unitPriceCents: material.unitPriceCents,
        quantityMilli: material.quantityMilli,
      })),
    });
  } catch (e) {
    throw new ConvexError(
      `Pricing failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (line.resourceId) {
    const prior = state.quantifiedByResource.get(line.resourceId) ?? [];
    prior.push({
      startTime: line.startsAt,
      endTime: line.endsAt,
      quantity: validatedUnits,
    });
    state.quantifiedByResource.set(line.resourceId, prior);
  }
  // Quote base/time components are per-unit; booking line rows store
  // quantity-scaled component totals so setup + time + materials sums to
  // lineTotalCents. Material cost is already the total for the selection.
  const setupFeeCents = safeMulCents(
    quotedLine.baseFeeCents,
    quotedLine.quantity,
    "setupFeeCents",
  );
  const timeCostCents = safeMulCents(
    quotedLine.timeCostCents,
    quotedLine.quantity,
    "timeCostCents",
  );
  const materialCostCents = requireSafeCents(
    quotedLine.materialCostCents,
    "materialCostCents",
  );
  const lineTotalCents = requireSafeCents(
    quotedLine.lineTotalCents,
    "lineTotalCents",
  );
  if (
    safeAddCents(
      safeAddCents(setupFeeCents, timeCostCents, "lineTotalCents"),
      materialCostCents,
      "lineTotalCents",
    ) !== lineTotalCents
  ) {
    throw new ConvexError(
      "Booking line components do not match the quoted line total",
    );
  }
  const normalizedVariant =
    line.variant && line.variant !== "Default" ? line.variant : undefined;
  const { rateCents, unitName } = resolveCreateBookingLineRate(
    kernelItem,
    normalizedVariant,
  );
  return {
    organizationId,
    itemId: line.itemId,
    variant: line.variant,
    kind: kernelItem.kind,
    quantity: quotedLine.quantity,
    startsAt: line.startsAt,
    endsAt: line.endsAt,
    resourceId: line.resourceId,
    setupFeeCents,
    timeCostCents,
    materialCostCents,
    lineTotalCents,
    rateCents,
    unitName,
    durationMinutes,
    materials,
  };
}

interface FinalizeBookingCreatedArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  bookingId: Id<"bookings">;
  kind: CreateBookingArgs["kind"];
  totalCents: number;
  registrationStatus: string | null;
  participantProfileId: Id<"userProfile">;
  moderationTexts: {
    title: string;
    description: string;
    notes: string;
    formResponses: string | undefined;
  };
}

async function finalizeBookingCreated(
  ctx: MutationCtx,
  args: FinalizeBookingCreatedArgs,
): Promise<CreateBookingResult> {
  await emitDomainEvent(ctx, {
    organizationId: args.organizationId,
    aggregateType: "booking",
    aggregateId: args.bookingId,
    eventType: "booking.created",
    payload: {
      bookingId: args.bookingId,
      kind: args.kind,
      totalCents: args.totalCents,
      registrationStatus: args.registrationStatus,
    },
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "booking.created",
    targetType: "booking",
    targetId: args.bookingId,
    details: `${args.kind} total=${args.totalCents} participant=${args.participantProfileId}`,
  });
  await enqueueTargetModeration(ctx, {
    organizationId: args.organizationId,
    targetType: "booking",
    targetId: args.bookingId,
    texts: bookingModerationTexts(args.moderationTexts),
  });
  return {
    bookingId: args.bookingId,
    totalCents: args.totalCents,
    registrationStatus: args.registrationStatus,
  };
}

async function insertPreparedBooking(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    kind: CreateBookingArgs["kind"];
    eventTypeId: Id<"eventTypes"> | undefined;
    occurrenceId: Id<"occurrences"> | undefined;
    participantProfileId: Id<"userProfile">;
    title: string;
    description: string;
    notes: string;
    formResponses: string | undefined;
    clientRequestId: string | undefined;
    totalCents: number;
    prepared: ReadonlyArray<PreparedLine>;
  },
): Promise<Id<"bookings">> {
  const bookingId = await ctx.db.insert("bookings", {
    organizationId: args.organizationId,
    kind: args.kind,
    eventTypeId: args.eventTypeId,
    occurrenceId: args.occurrenceId,
    participantProfileId: args.participantProfileId,
    title: args.title,
    description: args.description,
    notes: args.notes,
    status: BOOKING_STATUS,
    formResponses: args.formResponses,
    clientRequestId: args.clientRequestId,
    createdByProfileId: args.actorProfileId,
    totalCents: args.totalCents,
    totalPaidCents: 0,
    stockAllocated: false,
  });
  for (const line of args.prepared) {
    const lineId = await ctx.db.insert("bookingLines", {
      organizationId: args.organizationId,
      bookingId,
      itemId: line.itemId,
      variantName: line.variant,
      kind: line.kind,
      description: line.itemId,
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
    });
    for (const material of line.materials) {
      await ctx.db.insert("bookingMaterials", {
        organizationId: args.organizationId,
        bookingLineId: lineId,
        materialId: material.material._id,
        quantityMilli: material.quantityMilli,
        unitPriceCents: material.unitPriceCents,
        costPerUnitCents: material.material.costPerUnitCents,
        lineCostCents: material.lineCostCents,
      });
    }
  }
  return bookingId;
}

/**
 * Create a booking (event, service_job, or resource_booking) with frozen
 * quoted lines, optional occurrence registration/seat reservation, resource
 * capacity validation, idempotent clientRequestId replay scoped to the
 * creator, stock-aware material snapshots, `booking.created` outbox + audit,
 * and queued text moderation. Returns the new booking id, total, and
 * registration status (or the deduplicated existing result).
 */
export async function createBooking(
  ctx: MutationCtx,
  args: CreateBookingArgs,
): Promise<CreateBookingResult> {
  assertBookingCreationCardinality({
    lineCount: args.lines.length,
    distinctMaterialIdsPerLine: args.lines.map(
      (line) =>
        new Set((line.materials ?? []).map((material) => material.materialId))
          .size,
    ),
  });
  const orgId = args.organizationId;
  const actorProfileId = args.actorProfileId;
  const title = normalizeBoundedText(
    args.title,
    "title",
    MODERATION_LIMITS.maxTitleLength,
  );
  const description = normalizeBoundedText(
    args.description,
    "description",
    MODERATION_LIMITS.maxDescriptionLength,
  );
  const notes =
    args.notes !== undefined
      ? normalizeBoundedText(
          args.notes,
          "notes",
          MODERATION_LIMITS.maxNotesLength,
        )
      : "";
  const formResponses =
    args.formResponses !== undefined
      ? normalizeBoundedText(
          args.formResponses,
          "formResponses",
          MODERATION_LIMITS.maxFormResponsesLength,
        )
      : undefined;
  const clientRequestId = args.clientRequestId?.trim() || undefined;

  const deduped = await resolveDedupedClientRequest(ctx, {
    organizationId: orgId,
    actorProfileId,
    clientRequestId,
  });
  if (deduped) return deduped;

  const participantProfileId = await resolveCreateBookingParticipant(ctx, {
    organizationId: orgId,
    actorProfileId,
    actorIsStaffTier: args.actorIsStaffTier,
    ...(args.participantProfileId !== undefined
      ? { participantProfileId: args.participantProfileId }
      : {}),
  });
  const { eventType, occurrence } = await resolveCreateBookingEventContext(
    ctx,
    {
      organizationId: orgId,
      kind: args.kind,
      ...(args.eventTypeId !== undefined
        ? { eventTypeId: args.eventTypeId }
        : {}),
      ...(args.occurrenceId !== undefined
        ? { occurrenceId: args.occurrenceId }
        : {}),
      isStaffTier: args.actorIsStaffTier,
    },
  );
  const kernelBook = await loadCreateBookingKernelBook(ctx, {
    organizationId: orgId,
    eventType,
    lineCount: args.lines.length,
  });
  const serviceAttachedResourceIds = await loadCreateBookingAttachedResources(
    ctx,
    {
      eventType,
      kind: args.kind,
      occurrenceId: args.occurrenceId,
    },
  );
  const lineState: CreateBookingLineState = {
    ctx,
    organizationId: orgId,
    occurrenceId: args.occurrenceId,
    occurrence,
    eventType,
    kernelBook,
    attachedResourceSet: new Set(serviceAttachedResourceIds),
    quantifiedByResource: new Map<Id<"catalogResources">, QuantifiedWindow[]>(),
    occurrenceCreditUsed: new Set<Id<"catalogResources">>(),
    bookingMetaCache: new Map(),
  };
  const prepared: Array<PreparedLine> = [];
  for (const line of args.lines) {
    prepared.push(await prepareCreateBookingLine(lineState, line));
  }
  if (serviceAttachedResourceIds.length > 0) {
    assertAttachedResourcesCovered(
      serviceAttachedResourceIds,
      coverageFromLines(prepared, orgId),
    );
  }
  const totalCents = prepared.reduce(
    (sum, line) => safeAddCents(sum, line.lineTotalCents, "booking total"),
    0,
  );

  const bookingId = await insertPreparedBooking(ctx, {
    organizationId: orgId,
    actorProfileId,
    kind: args.kind,
    eventTypeId: args.eventTypeId ?? eventType?._id,
    occurrenceId: args.occurrenceId,
    participantProfileId,
    title,
    description,
    notes,
    formResponses,
    clientRequestId,
    totalCents,
    prepared,
  });

  let registrationStatus: string | null = null;
  if (occurrence && eventType) {
    const created = await createRegistrationRecord(ctx, {
      occurrence,
      eventType,
      participantProfileId,
      formResponses,
      actorProfileId,
      bookingId,
    });
    registrationStatus = created.status;
  }

  return await finalizeBookingCreated(ctx, {
    organizationId: orgId,
    actorProfileId,
    bookingId,
    kind: args.kind,
    totalCents,
    registrationStatus,
    participantProfileId,
    moderationTexts: { title, description, notes, formResponses },
  });
}

function normalizeServiceFormResponses(raw: unknown): string | undefined {
  if (typeof raw === "string") {
    return normalizeBoundedText(
      raw,
      "formResponses",
      MODERATION_LIMITS.maxFormResponsesLength,
    );
  }
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ConvexError("formResponses must be a string or JSON object");
  }
  return normalizeBoundedText(
    JSON.stringify(raw),
    "formResponses",
    MODERATION_LIMITS.maxFormResponsesLength,
  );
}

async function loadServiceMaterialDocs(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  materialIds: ReadonlyArray<Id<"catalogMaterials">> | undefined,
): Promise<Array<Doc<"catalogMaterials">>> {
  const materialDocs: Array<Doc<"catalogMaterials">> = [];
  for (const materialId of new Set(materialIds ?? [])) {
    const material = await getMaterialById(ctx, {
      organizationId,
      materialId,
    });
    if (!material) {
      throw new ConvexError("Material not found in this organization");
    }
    materialDocs.push(material);
  }
  return materialDocs;
}

function allowedMimesForEventType(
  eventType: Doc<"eventTypes">,
): Array<string> | null {
  return eventType.fileTypes?.length
    ? eventType.fileTypes.flatMap(
        (category) => FILE_CATEGORIES[category] ?? [category],
      )
    : null;
}

async function insertServiceLineMaterials(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    materialDocs: ReadonlyArray<Doc<"catalogMaterials">>;
    lineId: Id<"bookingLines">;
  },
): Promise<void> {
  for (const material of args.materialDocs) {
    await ctx.db.insert("bookingMaterials", {
      organizationId: args.organizationId,
      bookingLineId: args.lineId,
      materialId: material._id,
      quantityMilli: 0,
      unitPriceCents: material.unitPriceCents ?? 0,
      costPerUnitCents: material.costPerUnitCents,
      lineCostCents: 0,
    });
  }
}

async function claimAndAttachServiceFiles(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    fileIds: ReadonlyArray<Id<"fileRecords">>;
    allowedMimes: ReadonlyArray<string> | null;
    actorProfileId: Id<"userProfile">;
    actorIsPlatformAdmin: boolean;
  },
): Promise<void> {
  if (args.fileIds.length === 0) return;
  const claimed = await claimGatewayFileIds(ctx, {
    fileIds: args.fileIds,
    claimedByType: "booking",
    claimedById: String(args.bookingId),
    actorProfileId: args.actorProfileId,
    allowedUploaderProfileIds: [args.actorProfileId],
    actorIsPlatformAdmin: args.actorIsPlatformAdmin,
    organizationId: args.organizationId,
  });
  if (args.allowedMimes) {
    for (const entry of claimed) {
      if (!args.allowedMimes.includes(entry.mimeType)) {
        throw new ConvexError(
          `File type "${entry.mimeType}" is not allowed for this service.`,
        );
      }
    }
  }
  await ctx.db.patch("bookings", args.bookingId, {
    attachmentFileIds: claimed.map((entry) => entry.fileId),
  });
}

interface ServiceBookingCreationContext {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsPlatformAdmin: boolean;
  eventType: Doc<"eventTypes">;
  occurrenceId: Id<"occurrences"> | undefined;
  name: string;
  description: string;
  notes: string;
  formResponses: string | undefined;
  clientRequestId: string | undefined;
  fulfillmentMode: "self-service" | "full-service";
  material: "provide-own" | "buy-from-lab";
  pricingVariant: string | undefined;
  startTime: number;
  endTime: number;
  durationMinutes: number;
  priceBook: LoadedBookingPriceBook;
  materialDocs: Array<Doc<"catalogMaterials">>;
  fileIds: Array<Id<"fileRecords">>;
  allowedMimes: Array<string> | null;
}

function serviceModerationTexts(
  context: ServiceBookingCreationContext,
): FinalizeBookingCreatedArgs["moderationTexts"] {
  return {
    title: context.name,
    description: context.description,
    notes: context.notes,
    formResponses: context.formResponses,
  };
}

async function resolveFlatServiceOccurrence(
  ctx: { db: MutationCtx["db"] },
  context: ServiceBookingCreationContext,
): Promise<Doc<"occurrences">> {
  let occurrence: Doc<"occurrences"> | null = null;
  if (context.occurrenceId !== undefined) {
    occurrence = await getOccurrenceById(ctx, {
      organizationId: context.organizationId,
      occurrenceId: context.occurrenceId,
    });
    if (!occurrence || occurrence.eventTypeId !== context.eventType._id) {
      throw new ConvexError(
        "Occurrence not found for this event type in this organization",
      );
    }
    if (occurrence.startsAt !== context.startTime) {
      throw new ConvexError(
        "Occurrence does not match the requested start time",
      );
    }
    if (occurrence.status !== "scheduled") {
      throw new ConvexError("Occurrence is not open for registration");
    }
  } else {
    const candidatesScan = await listOccurrenceDocsByTypeWindow(ctx, {
      eventTypeId: context.eventType._id,
      rangeStart: context.startTime,
      ...(context.startTime < MAX_DATE_MS
        ? { rangeEndExclusive: context.startTime + 1 }
        : {}),
    });
    if (candidatesScan.truncated) {
      throw new ConvexError(
        "Too many occurrences to resolve the selected event time",
      );
    }
    occurrence =
      candidatesScan.rows.find(
        (row) =>
          row.organizationId === context.organizationId &&
          row.status === "scheduled" &&
          row.startsAt === context.startTime,
      ) ?? null;
    if (!occurrence) {
      throw new ConvexError(
        "No scheduled occurrence found for the selected event time",
      );
    }
  }
  if (occurrence.startsAt <= Date.now()) {
    throw new ConvexError("Occurrence has already started");
  }
  if (occurrence.endsAt !== context.endTime) {
    throw new ConvexError(
      "Booking end time does not match the scheduled occurrence end time",
    );
  }
  return occurrence;
}

async function createFlatServiceBooking(
  ctx: MutationCtx,
  context: ServiceBookingCreationContext,
): Promise<CreateBookingFromServiceResult> {
  const occurrence = await resolveFlatServiceOccurrence(ctx, context);
  const quotedLine = safeQuote(context.priceBook.kernelBook, {
    itemId: context.priceBook.primaryItemId,
    variant: context.priceBook.normalizedVariant,
    durationMs: context.endTime - context.startTime,
  });
  const setupFeeCents = requireSafeCents(
    quotedLine.baseFeeCents,
    "setupFeeCents",
  );
  const lineTotalCents = requireSafeCents(
    quotedLine.lineTotalCents,
    "lineTotalCents",
  );
  const totalCents = lineTotalCents;
  const bookingId = await ctx.db.insert("bookings", {
    organizationId: context.organizationId,
    kind: "event",
    eventTypeId: context.eventType._id,
    occurrenceId: occurrence._id,
    participantProfileId: context.actorProfileId,
    title: context.name,
    description: context.description,
    notes: context.notes,
    status: BOOKING_STATUS,
    formResponses: context.formResponses,
    clientRequestId: context.clientRequestId,
    createdByProfileId: context.actorProfileId,
    totalCents,
    totalPaidCents: 0,
    stockAllocated: false,
    stockConsumed: false,
    fulfillmentMode: context.fulfillmentMode,
    materialMode: context.material,
    pricingVariant: context.pricingVariant,
  });
  const lineId = await ctx.db.insert("bookingLines", {
    organizationId: context.organizationId,
    bookingId,
    itemId: context.priceBook.primaryItemId,
    variantName: context.priceBook.normalizedVariant ?? undefined,
    kind: "flat",
    description: context.eventType.name,
    startsAt: context.startTime,
    endsAt: context.endTime,
    quantity: 1,
    setupFeeCents,
    timeCostCents: 0,
    materialCostCents: 0,
    lineTotalCents,
    rateCents: 0,
    unitName: "unit",
    durationMinutes: context.durationMinutes,
  });
  await insertServiceLineMaterials(ctx, {
    organizationId: context.organizationId,
    materialDocs: context.materialDocs,
    lineId,
  });
  await claimAndAttachServiceFiles(ctx, {
    organizationId: context.organizationId,
    bookingId,
    fileIds: context.fileIds,
    allowedMimes: context.allowedMimes,
    actorProfileId: context.actorProfileId,
    actorIsPlatformAdmin: context.actorIsPlatformAdmin,
  });
  const created = await createRegistrationRecord(ctx, {
    occurrence,
    eventType: context.eventType,
    participantProfileId: context.actorProfileId,
    formResponses: context.formResponses,
    actorProfileId: context.actorProfileId,
    bookingId,
  });
  return await finalizeBookingCreated(ctx, {
    organizationId: context.organizationId,
    actorProfileId: context.actorProfileId,
    bookingId,
    kind: "event",
    totalCents,
    registrationStatus: created.status,
    participantProfileId: context.actorProfileId,
    moderationTexts: serviceModerationTexts(context),
  });
}

async function createTimeServiceBooking(
  ctx: MutationCtx,
  context: ServiceBookingCreationContext,
): Promise<CreateBookingFromServiceResult> {
  const { organizationId, eventType, startTime, endTime } = context;
  if (context.occurrenceId !== undefined) {
    throw new ConvexError("occurrenceId is only valid for event bookings");
  }
  if (startTime < Date.now()) {
    throw new ConvexError("Cannot book a date or time in the past.");
  }
  await assertNoOverlappingBookingLines(ctx, {
    organizationId,
    eventTypeId: eventType._id,
    startTime,
    endTime,
  });
  const attachedResourceIds = await loadAttachedEventResourceIds(
    ctx,
    eventType._id,
  );
  const serviceBookingMetaCache: BookingMetaCache = new Map();
  for (const resourceId of attachedResourceIds) {
    await validateResourceCapacityForWindow(ctx, {
      organizationId,
      resourceId,
      window: { startTime, endTime },
      unitsToValidate: 1,
      bookingMetaCache: serviceBookingMetaCache,
    });
  }
  const primaryResourceId = attachedResourceIds[0];
  const occupancyResourceIds = attachedResourceIds.slice(1);
  assertBookingCreationCardinality({
    lineCount: 1 + occupancyResourceIds.length,
    distinctMaterialIdsPerLine: [],
  });
  const terms = timeTermsForSelection(context.priceBook);
  const quotedLine = safeQuote(context.priceBook.kernelBook, {
    itemId: context.priceBook.primaryItemId,
    variant: context.priceBook.normalizedVariant,
    durationMs: endTime - startTime,
  });
  const setupFeeCents = requireSafeCents(
    context.fulfillmentMode === "self-service" ? 0 : quotedLine.baseFeeCents,
    "setupFeeCents",
  );
  const timeCostCents = requireSafeCents(
    quotedLine.timeCostCents,
    "timeCostCents",
  );
  const lineTotalCents = safeAddCents(
    setupFeeCents,
    timeCostCents,
    "lineTotalCents",
  );
  const totalCents = lineTotalCents;
  const bookingId = await ctx.db.insert("bookings", {
    organizationId,
    kind: "service_job",
    eventTypeId: eventType._id,
    participantProfileId: context.actorProfileId,
    title: context.name,
    description: context.description,
    notes: context.notes,
    status: BOOKING_STATUS,
    formResponses: context.formResponses,
    clientRequestId: context.clientRequestId,
    createdByProfileId: context.actorProfileId,
    totalCents,
    totalPaidCents: 0,
    stockAllocated: false,
    stockConsumed: false,
    fulfillmentMode: context.fulfillmentMode,
    materialMode: context.material,
    pricingVariant: context.pricingVariant,
  });
  const lineId = await ctx.db.insert("bookingLines", {
    organizationId,
    bookingId,
    itemId: context.priceBook.primaryItemId,
    variantName: context.priceBook.normalizedVariant ?? undefined,
    kind: "time",
    description: eventType.name,
    startsAt: startTime,
    endsAt: endTime,
    ...(primaryResourceId !== undefined
      ? { resourceId: primaryResourceId }
      : {}),
    quantity: 1,
    setupFeeCents,
    timeCostCents,
    materialCostCents: 0,
    lineTotalCents,
    rateCents: terms.rateCents,
    unitName: terms.unitName,
    durationMinutes: context.durationMinutes,
  });
  // Secondary event-type resources are persisted as internal zero-priced
  // occupancy rows so every capacity/availability scan sees the full resource
  // footprint while the priced line and booking totals stay unchanged.
  for (const resourceId of occupancyResourceIds) {
    const resource = await getResourceById(ctx, {
      organizationId,
      resourceId,
    });
    await ctx.db.insert("bookingLines", {
      organizationId,
      bookingId,
      itemId: context.priceBook.primaryItemId,
      description: `Resource occupancy: ${resource?.name ?? resourceId}`,
      startsAt: startTime,
      endsAt: endTime,
      resourceId,
      quantity: 1,
      setupFeeCents: 0,
      timeCostCents: 0,
      materialCostCents: 0,
      lineTotalCents: 0,
      rateCents: 0,
      unitName: "unit",
      durationMinutes: 0,
      occupancySourceLineId: lineId,
    });
  }
  await insertServiceLineMaterials(ctx, {
    organizationId,
    materialDocs: context.materialDocs,
    lineId,
  });
  await claimAndAttachServiceFiles(ctx, {
    organizationId,
    bookingId,
    fileIds: context.fileIds,
    allowedMimes: context.allowedMimes,
    actorProfileId: context.actorProfileId,
    actorIsPlatformAdmin: context.actorIsPlatformAdmin,
  });
  return await finalizeBookingCreated(ctx, {
    organizationId,
    actorProfileId: context.actorProfileId,
    bookingId,
    kind: "service_job",
    totalCents,
    registrationStatus: null,
    participantProfileId: context.actorProfileId,
    moderationTexts: serviceModerationTexts(context),
  });
}

/**
 * Create a priced service booking as the caller (either a flat event booking
 * matched to a scheduled occurrence/approval or a time-based service_job).
 * Validates bounded text/form responses, creator-scoped clientRequestId replay
 * and form validation, event-type visibility/availability, price-book pricing
 * and variant selection, allowed attachment MIME types and gateway claims,
 * materials, duplicate/overlap windows, and occurrence linkage; then inserts
 * the booking, line, material rows, optional registration, emits
 * `booking.created`, audits, and queues text moderation.
 */
export async function createBookingFromService(
  ctx: MutationCtx,
  args: CreateBookingFromServiceArgs,
): Promise<CreateBookingFromServiceResult> {
  // One line is inserted, carrying the de-duplicated materials as rows.
  assertBookingCreationCardinality({
    lineCount: 1,
    distinctMaterialIdsPerLine: [new Set(args.materialIds ?? []).size],
    distinctFileIds: new Set(args.fileIds ?? []).size,
  });
  const orgId = args.organizationId;
  const actorProfileId = args.actorProfileId;
  const name = normalizeBoundedText(
    args.name,
    "name",
    MODERATION_LIMITS.maxTitleLength,
  );
  const description = normalizeBoundedText(
    args.description,
    "description",
    MODERATION_LIMITS.maxDescriptionLength,
  );
  const notes = normalizeBoundedText(
    args.notes,
    "notes",
    MODERATION_LIMITS.maxNotesLength,
  );
  const clientRequestId =
    args.clientRequestId !== undefined
      ? args.clientRequestId.trim() || undefined
      : undefined;
  const formResponses = normalizeServiceFormResponses(args.formResponses);

  const deduped = await resolveDedupedClientRequest(ctx, {
    organizationId: orgId,
    actorProfileId,
    clientRequestId,
  });
  if (deduped) return deduped;

  const eventType = await loadBookableEventType(ctx, {
    organizationId: orgId,
    eventTypeId: args.eventTypeId,
    isStaffTier: args.actorIsStaffTier,
    missingMessage: "Event type not found in this organization",
    privateMessage: "Forbidden: this event type is private",
  });
  const { startTime, endTime } = args.booking;
  assertLineWindow(startTime, endTime, {
    startField: "booking startTime",
    endField: "booking endTime",
    timestampMessage:
      "booking startTime and endTime must be epoch-ms safe integers within Date range",
    endNotAfterStart: "End time must be after start time.",
    durationOutOfRange: "Booking duration must not exceed 31 days",
    durationTooLong: "Booking duration must not exceed 31 days",
  });
  const requestedDurationMs = endTime - startTime;

  const priceBook = await loadBookingPriceBook(ctx, {
    organizationId: orgId,
    priceBookId: eventType.priceBookId,
    pricingVariant: args.pricing,
    requireActive: true,
  });
  if (priceBook.kernelItem.kind === "time") {
    assertAvailableDayForEventType(eventType, startTime);
  }

  const fileIds = [...new Set(args.fileIds ?? [])];
  const allowedMimes = allowedMimesForEventType(eventType);
  const materialDocs = await loadServiceMaterialDocs(
    ctx,
    orgId,
    args.materialIds,
  );
  const context: ServiceBookingCreationContext = {
    organizationId: orgId,
    actorProfileId,
    actorIsPlatformAdmin: args.actorIsPlatformAdmin,
    eventType,
    occurrenceId: args.occurrenceId,
    name,
    description,
    notes,
    formResponses,
    clientRequestId,
    fulfillmentMode: args.fulfillmentMode,
    material: args.material,
    pricingVariant: pricingVariantForStorage(args.pricing),
    startTime,
    endTime,
    durationMinutes: requestedDurationMs / 60_000,
    priceBook,
    materialDocs,
    fileIds,
    allowedMimes,
  };
  if (priceBook.kernelItem.kind === "flat") {
    return await createFlatServiceBooking(ctx, context);
  }
  return await createTimeServiceBooking(ctx, context);
}
