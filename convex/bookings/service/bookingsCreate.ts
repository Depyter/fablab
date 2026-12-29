// Phase 3/7 bookings creation domain service: owns booking creation for the
// generic create-booking endpoint (frozen line quotes, optional occurrence
// seat, resource capacity validation, idempotency, claims, outbox, audit,
// moderation) and the priced service-booking endpoint (flat event and time
// service_job paths with price-book variant selection, materials, attachment
// claims, registration, outbox, audit, moderation). Convex endpoints in
// ../bookings.ts stay thin authz/validator wrappers over these functions.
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
import {
  assertCents,
  mulDivRoundHalfUp,
  safeAddMoney,
  safeMulMoney,
} from "../../../shared/money";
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
  listEventTypeResourceDocs,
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
import { isModerationVisible } from "../../lib/moderationState";
import { emitDomainEvent } from "../../outbox/service";
import { MAX_BOOKING_CHILD_ROWS } from "./bookingsManage";
import {
  assertAttachedResourcesCovered,
  loadAttachedEventResourceIds,
} from "./resourceCoverage";
import {
  loadBookingPriceBook,
  pricingVariantForStorage,
  timeTermsForSelection,
} from "./servicePricing";

const DAY_MS = 86_400_000;
const MAX_LINE_DURATION_MS = 31 * DAY_MS;
const MAX_CAPACITY_WINDOWS = 1000;
const MAX_OVERLAP_LINES = 1000;
const MAX_EPOCH_MS = 8_640_000_000_000_000;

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

function safeMoneyCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw new ConvexError(e instanceof Error ? e.message : String(e));
  }
}

function safeMulCents(a: number, b: number, label: string): number {
  return safeMoneyCall(() => safeMulMoney(a, b, label));
}

function safeAddCents(a: number, b: number, label: string): number {
  return safeMoneyCall(() => safeAddMoney(a, b, label));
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

function requireSafeCents(value: number, field: string): number {
  try {
    return assertCents(value, field);
  } catch (e) {
    throw new ConvexError(e instanceof Error ? e.message : String(e));
  }
}

function safeQuote(
  kernelBook: ReturnType<typeof toKernelBook>,
  args: {
    itemId: string;
    variant: string | null;
    durationMs: number;
  },
) {
  try {
    const quote = quotePriceBook(kernelBook, {
      selections: [
        {
          itemId: args.itemId,
          variant: args.variant ?? undefined,
          quantity: 1,
          durationMs: args.durationMs,
        },
      ],
    });
    const line = quote.lines[0];
    if (!line) throw new ConvexError("Pricing failed for booking line");
    return line;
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

  if (clientRequestId) {
    const existing = await resolveClientRequestBooking(ctx, {
      organizationId: orgId,
      actorProfileId,
      clientRequestId,
    });
    if (existing) {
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
  }

  const isStaffTier = args.actorIsStaffTier;
  const participantProfileId = args.participantProfileId ?? actorProfileId;
  if (participantProfileId !== actorProfileId && !isStaffTier) {
    throw new ConvexError(
      "Forbidden: only staff can book for another participant",
    );
  }
  const participantMembership = await getMembership(
    ctx,
    orgId,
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

  let eventType: Doc<"eventTypes"> | null = null;
  if (args.eventTypeId) {
    eventType = await getEventTypeById(ctx, {
      organizationId: orgId,
      eventTypeId: args.eventTypeId,
    });
    if (!eventType) {
      throw new ConvexError("Event type not found in this organization");
    }
    if (eventType.status !== "active") {
      throw new ConvexError("Event type is archived");
    }
    if (eventType.availability === "unavailable") {
      throw new ConvexError("Service is currently unavailable for booking.");
    }
    if (!isModerationVisible(eventType.moderationStatus)) {
      throw new ConvexError("Event type is not available");
    }
    if (eventType.visibility === "private" && !isStaffTier) {
      throw new ConvexError("Forbidden: this event type is private");
    }
  }

  let occurrence: Doc<"occurrences"> | null = null;
  if (args.occurrenceId) {
    occurrence = await getOccurrenceById(ctx, {
      organizationId: orgId,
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
    eventType = await getEventTypeById(ctx, {
      organizationId: orgId,
      eventTypeId: occurrence.eventTypeId,
    });
    if (!eventType) {
      throw new ConvexError("Event type not found");
    }
    if (eventType.status !== "active") {
      throw new ConvexError("Event type is archived");
    }
    if (eventType.availability === "unavailable") {
      throw new ConvexError("Service is currently unavailable for booking.");
    }
    if (!isModerationVisible(eventType.moderationStatus)) {
      throw new ConvexError("Event type is not available");
    }
    if (eventType.visibility === "private" && !isStaffTier) {
      throw new ConvexError("Forbidden: this event is private");
    }
  }

  // Pricing: freeze line snapshots from the event type's price book.
  let kernelBook = null as ReturnType<typeof toKernelBook> | null;
  if (eventType?.priceBookId) {
    if (args.lines.length === 0) {
      throw new ConvexError(
        "Priced bookings require at least one booking line",
      );
    }
    const book = await getPriceBookById(ctx, {
      organizationId: orgId,
      priceBookId: eventType.priceBookId,
    });
    if (book?.status !== "active") {
      throw new ConvexError("Event type price book is unavailable");
    }
    const rows = await listPriceBookRows(ctx, book._id);
    kernelBook = toKernelBook(book, rows);
  } else if (args.lines.length > 0) {
    throw new ConvexError(
      "Priced booking lines require an event type with an active price book",
    );
  }

  // Generic createBooking must not bypass service-level attached-resource
  // occupancy: for any non-occurrence-backed booking whose event type has
  // attached resources (service_job, resource_booking, or occurrence-less
  // event), every booked window must explicitly include a line for each
  // attached resource (and lines may not reference unjoined resources).
  const enforceAttachedResourceCoverage =
    eventType !== null &&
    (args.kind !== "event" || args.occurrenceId === undefined);
  let serviceAttachedResourceIds: Array<Id<"catalogResources">> = [];
  if (enforceAttachedResourceCoverage && eventType) {
    serviceAttachedResourceIds = await loadAttachedEventResourceIds(
      ctx,
      eventType._id,
    );
  }
  const serviceAttachedResourceSet = new Set(serviceAttachedResourceIds);
  const coveredResourcesByWindow = new Map<
    string,
    {
      startsAt: number;
      endsAt: number;
      resources: Set<Id<"catalogResources">>;
    }
  >();

  interface PreparedLine {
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
    materials: Array<{
      material: Doc<"catalogMaterials">;
      quantityMilli: number;
      unitPriceCents: number;
      lineCostCents: number;
    }>;
  }
  const prepared: PreparedLine[] = [];
  const preparedQuantifiedByResource = new Map<
    Id<"catalogResources">,
    QuantifiedWindow[]
  >();
  const occurrenceCreditUsed = new Set<Id<"catalogResources">>();
  const bookingMetaCache = new Map<
    Id<"bookings">,
    { status: string; occurrenceId?: Id<"occurrences"> } | null
  >();

  for (const line of args.lines) {
    if (
      !Number.isSafeInteger(line.startsAt) ||
      !Number.isSafeInteger(line.endsAt) ||
      Math.abs(line.startsAt) > MAX_EPOCH_MS ||
      Math.abs(line.endsAt) > MAX_EPOCH_MS
    ) {
      throw new ConvexError(
        "Booking line timestamps must be epoch-ms safe integers within Date range",
      );
    }
    if (line.endsAt <= line.startsAt) {
      throw new ConvexError("Booking line end must be after start");
    }
    const durationMs = line.endsAt - line.startsAt;
    if (!Number.isSafeInteger(durationMs)) {
      throw new ConvexError("Booking line duration is out of range");
    }
    if (durationMs > MAX_LINE_DURATION_MS) {
      throw new ConvexError("Booking line duration must not exceed 31 days");
    }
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
      occurrence &&
      (line.startsAt !== occurrence.startsAt ||
        line.endsAt !== occurrence.endsAt)
    ) {
      throw new ConvexError(
        "Booking line window must match the occurrence window",
      );
    }
    const durationMinutes = durationMs / 60_000;
    const windowKey = `${line.startsAt}:${line.endsAt}`;
    let windowCoverage = coveredResourcesByWindow.get(windowKey);
    if (!windowCoverage) {
      windowCoverage = {
        startsAt: line.startsAt,
        endsAt: line.endsAt,
        resources: new Set<Id<"catalogResources">>(),
      };
      coveredResourcesByWindow.set(windowKey, windowCoverage);
    }
    if (
      line.resourceId &&
      serviceAttachedResourceSet.size > 0 &&
      !serviceAttachedResourceSet.has(line.resourceId)
    ) {
      throw new ConvexError("Resource is not available for this service.");
    }
    if (line.resourceId) windowCoverage.resources.add(line.resourceId);
    const seenMaterials = new Set<Id<"catalogMaterials">>();
    for (const m of line.materials ?? []) {
      if (!Number.isSafeInteger(m.quantityMilli) || m.quantityMilli < 1) {
        throw new ConvexError(
          "Material quantityMilli must be a positive integer",
        );
      }
      if (seenMaterials.has(m.materialId)) {
        throw new ConvexError("Duplicate material in booking line");
      }
      seenMaterials.add(m.materialId);
    }

    const materials: PreparedLine["materials"] = [];
    for (const m of line.materials ?? []) {
      const material = await getMaterialById(ctx, {
        organizationId: orgId,
        materialId: m.materialId,
      });
      if (!material) {
        throw new ConvexError("Material not found in this organization");
      }
      const unitPriceCents = material.unitPriceCents ?? 0;
      const lineCostCents = safeMoneyCall(() =>
        mulDivRoundHalfUp(
          safeMulMoney(unitPriceCents, m.quantityMilli, "material cost"),
          1,
          1000,
        ),
      );
      materials.push({
        material,
        quantityMilli: m.quantityMilli,
        unitPriceCents,
        lineCostCents,
      });
    }

    const occurrenceOwnsResource =
      !!args.occurrenceId &&
      !!occurrence &&
      !!line.resourceId &&
      occurrence.resourceIds.includes(line.resourceId);
    const requestedQty = line.quantity ?? 1;
    let validatedUnits = requestedQty;
    if (line.resourceId) {
      const credit =
        occurrenceOwnsResource && !occurrenceCreditUsed.has(line.resourceId)
          ? 1
          : 0;
      if (credit > 0) {
        occurrenceCreditUsed.add(line.resourceId);
      }
      validatedUnits = requestedQty - credit;
      await validateResourceCapacityForWindow(ctx, {
        organizationId: orgId,
        resourceId: line.resourceId,
        window: { startTime: line.startsAt, endTime: line.endsAt },
        unitsToValidate: validatedUnits,
        skipCapacityWhenZero: occurrenceOwnsResource,
        ownedOccurrenceId: occurrenceOwnsResource ? occurrence?._id : undefined,
        priorWindows: preparedQuantifiedByResource.get(line.resourceId),
        bookingMetaCache,
      });
    }

    if (!kernelBook)
      throw new ConvexError("No price book available for line pricing");
    const kernelItem = kernelBook.items.find((i) => i.id === line.itemId);
    if (!kernelItem) {
      throw new ConvexError(`Unknown price item: ${line.itemId}`);
    }
    if (line.variant && line.variant !== "Default") {
      const variantExists = (kernelItem.variants ?? []).some(
        (v) => v.name === line.variant,
      );
      if (!variantExists) {
        throw new ConvexError(
          `Unknown price variant ${line.variant} for item ${line.itemId}`,
        );
      }
    }
    if (eventType && kernelItem.kind === "time") {
      assertAvailableDayForEventType(eventType, line.startsAt);
      if (!args.occurrenceId) {
        await assertNoOverlappingBookingLines(ctx, {
          organizationId: orgId,
          eventTypeId: eventType._id,
          startTime: line.startsAt,
          endTime: line.endsAt,
        });
      }
    }
    let quote: ReturnType<typeof quotePriceBook>;
    try {
      quote = quotePriceBook(kernelBook, {
        selections: [
          {
            itemId: line.itemId,
            variant: line.variant,
            quantity: line.quantity,
            durationMs,
            materials: materials.map((m) => ({
              unitPriceCents: m.unitPriceCents,
              quantityMilli: m.quantityMilli,
            })),
          },
        ],
      });
    } catch (e) {
      throw new ConvexError(
        `Pricing failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const qLine = quote.lines[0];
    if (!qLine) throw new ConvexError("Pricing failed for booking line");
    if (line.resourceId) {
      const arr = preparedQuantifiedByResource.get(line.resourceId) ?? [];
      arr.push({
        startTime: line.startsAt,
        endTime: line.endsAt,
        quantity: validatedUnits,
      });
      preparedQuantifiedByResource.set(line.resourceId, arr);
    }
    // Quote base/time components are per-unit; booking line rows store
    // quantity-scaled component totals so setup + time + materials sums to
    // lineTotalCents. Material cost is already the total for the selection.
    const setupFeeCents = safeMulCents(
      qLine.baseFeeCents,
      qLine.quantity,
      "setupFeeCents",
    );
    const timeCostCents = safeMulCents(
      qLine.timeCostCents,
      qLine.quantity,
      "timeCostCents",
    );
    const materialCostCents = requireSafeCents(
      qLine.materialCostCents,
      "materialCostCents",
    );
    const lineTotalCents = requireSafeCents(
      qLine.lineTotalCents,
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
    const timeItem = kernelItem.kind === "time" ? kernelItem : null;
    const variant =
      timeItem && normalizedVariant
        ? timeItem.variants?.find((v) => v.name === normalizedVariant)
        : undefined;
    const rateCents = timeItem
      ? variant
        ? variant.timeRateCents
        : timeItem.timeRateCents
      : 0;
    const unitName = timeItem
      ? (variant?.unitName ?? timeItem.unitName)
      : "unit";
    prepared.push({
      itemId: line.itemId,
      variant: line.variant,
      kind: kernelItem.kind,
      quantity: qLine.quantity,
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
    });
  }

  if (serviceAttachedResourceIds.length > 0) {
    assertAttachedResourcesCovered(serviceAttachedResourceIds, [
      ...coveredResourcesByWindow.values(),
    ]);
  }

  const totalCents = prepared.reduce(
    (sum, line) => safeAddCents(sum, line.lineTotalCents, "booking total"),
    0,
  );

  const bookingId = await ctx.db.insert("bookings", {
    organizationId: orgId,
    kind: args.kind,
    eventTypeId: args.eventTypeId ?? eventType?._id,
    occurrenceId: args.occurrenceId,
    participantProfileId,
    title,
    description,
    notes,
    status: "pending",
    formResponses,
    clientRequestId,
    createdByProfileId: actorProfileId,
    totalCents,
    totalPaidCents: 0,
    stockAllocated: false,
  });

  for (const line of prepared) {
    const lineId = await ctx.db.insert("bookingLines", {
      organizationId: orgId,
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
    for (const m of line.materials) {
      await ctx.db.insert("bookingMaterials", {
        organizationId: orgId,
        bookingLineId: lineId,
        materialId: m.material._id,
        quantityMilli: m.quantityMilli,
        unitPriceCents: m.unitPriceCents,
        costPerUnitCents: m.material.costPerUnitCents,
        lineCostCents: m.lineCostCents,
      });
    }
  }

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

  await emitDomainEvent(ctx, {
    organizationId: orgId,
    aggregateType: "booking",
    aggregateId: bookingId,
    eventType: "booking.created",
    payload: { bookingId, kind: args.kind, totalCents, registrationStatus },
  });
  await writeAudit(ctx, {
    organizationId: orgId,
    actorProfileId,
    action: "booking.created",
    targetType: "booking",
    targetId: bookingId,
    details: `${args.kind} total=${totalCents} participant=${participantProfileId}`,
  });
  await enqueueTargetModeration(ctx, {
    organizationId: orgId,
    targetType: "booking",
    targetId: bookingId,
    texts: bookingModerationTexts({
      title,
      description,
      notes,
      formResponses,
    }),
  });
  return { bookingId, totalCents, registrationStatus };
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
  const rawFormResponses: unknown = args.formResponses;
  let formResponses: string | undefined;
  if (typeof rawFormResponses === "string") {
    formResponses = normalizeBoundedText(
      rawFormResponses,
      "formResponses",
      MODERATION_LIMITS.maxFormResponsesLength,
    );
  } else if (rawFormResponses !== undefined) {
    if (
      rawFormResponses === null ||
      typeof rawFormResponses !== "object" ||
      Array.isArray(rawFormResponses)
    ) {
      throw new ConvexError("formResponses must be a string or JSON object");
    }
    formResponses = normalizeBoundedText(
      JSON.stringify(rawFormResponses),
      "formResponses",
      MODERATION_LIMITS.maxFormResponsesLength,
    );
  }
  if (clientRequestId) {
    const existing = await resolveClientRequestBooking(ctx, {
      organizationId: orgId,
      actorProfileId,
      clientRequestId,
    });
    if (existing) {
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
  }

  const eventType = await getEventTypeById(ctx, {
    organizationId: orgId,
    eventTypeId: args.eventTypeId,
  });
  if (!eventType) {
    throw new ConvexError("Event type not found in this organization");
  }
  if (eventType.status !== "active") {
    throw new ConvexError("Event type is archived");
  }
  if (eventType.availability === "unavailable") {
    throw new ConvexError("Service is currently unavailable for booking.");
  }
  if (!isModerationVisible(eventType.moderationStatus)) {
    throw new ConvexError("Event type is not available");
  }
  const isStaffTier = args.actorIsStaffTier;
  if (eventType.visibility === "private" && !isStaffTier) {
    throw new ConvexError("Forbidden: this event type is private");
  }
  const { startTime, endTime } = args.booking;
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(endTime) ||
    Math.abs(startTime) > MAX_EPOCH_MS ||
    Math.abs(endTime) > MAX_EPOCH_MS
  ) {
    throw new ConvexError(
      "booking startTime and endTime must be epoch-ms safe integers within Date range",
    );
  }
  if (endTime <= startTime) {
    throw new ConvexError("End time must be after start time.");
  }
  const requestedDurationMs = endTime - startTime;
  if (
    !Number.isSafeInteger(requestedDurationMs) ||
    requestedDurationMs > MAX_LINE_DURATION_MS
  ) {
    throw new ConvexError("Booking duration must not exceed 31 days");
  }

  const priceBook = await loadBookingPriceBook(ctx, {
    organizationId: orgId,
    priceBookId: eventType.priceBookId,
    pricingVariant: args.pricing,
    requireActive: true,
  });
  const pricingKind = priceBook.kernelItem.kind;
  if (pricingKind === "time") {
    assertAvailableDayForEventType(eventType, startTime);
  }

  const fileIds = [...new Set(args.fileIds ?? [])];
  const allowedMimes = eventType.fileTypes?.length
    ? eventType.fileTypes.flatMap(
        (category) => FILE_CATEGORIES[category] ?? [category],
      )
    : null;

  const materialIds = [...new Set(args.materialIds ?? [])];
  const materialDocs: Array<Doc<"catalogMaterials">> = [];
  for (const materialId of materialIds) {
    const material = await getMaterialById(ctx, {
      organizationId: orgId,
      materialId,
    });
    if (!material) {
      throw new ConvexError("Material not found in this organization");
    }
    materialDocs.push(material);
  }

  const durationMinutes = (endTime - startTime) / 60_000;
  const pricingVariant = pricingVariantForStorage(args.pricing);
  const actorIsPlatformAdmin = args.actorIsPlatformAdmin;
  const claimAndAttachFiles = async (bookingId: Id<"bookings">) => {
    if (fileIds.length === 0) return;
    const claimed = await claimGatewayFileIds(ctx, {
      fileIds,
      claimedByType: "booking",
      claimedById: String(bookingId),
      actorProfileId,
      allowedUploaderProfileIds: [actorProfileId],
      actorIsPlatformAdmin,
      organizationId: orgId,
    });
    if (allowedMimes) {
      for (const entry of claimed) {
        if (!allowedMimes.includes(entry.mimeType)) {
          throw new ConvexError(
            `File type "${entry.mimeType}" is not allowed for this service.`,
          );
        }
      }
    }
    await ctx.db.patch("bookings", bookingId, {
      attachmentFileIds: claimed.map((entry) => entry.fileId),
    });
  };
  const insertLineMaterials = async (lineId: Id<"bookingLines">) => {
    for (const material of materialDocs) {
      await ctx.db.insert("bookingMaterials", {
        organizationId: orgId,
        bookingLineId: lineId,
        materialId: material._id,
        quantityMilli: 0,
        unitPriceCents: material.unitPriceCents ?? 0,
        costPerUnitCents: material.costPerUnitCents,
        lineCostCents: 0,
      });
    }
  };

  if (pricingKind === "flat") {
    let occurrence: Doc<"occurrences"> | null = null;
    if (args.occurrenceId) {
      occurrence = await getOccurrenceById(ctx, {
        organizationId: orgId,
        occurrenceId: args.occurrenceId,
      });
      if (!occurrence || occurrence.eventTypeId !== eventType._id) {
        throw new ConvexError(
          "Occurrence not found for this event type in this organization",
        );
      }
      if (occurrence.startsAt !== startTime) {
        throw new ConvexError(
          "Occurrence does not match the requested start time",
        );
      }
      if (occurrence.status !== "scheduled") {
        throw new ConvexError("Occurrence is not open for registration");
      }
    } else {
      const candidatesScan = await listOccurrenceDocsByTypeWindow(ctx, {
        eventTypeId: eventType._id,
        rangeStart: startTime,
        ...(startTime < MAX_EPOCH_MS
          ? { rangeEndExclusive: startTime + 1 }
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
            row.organizationId === orgId &&
            row.status === "scheduled" &&
            row.startsAt === startTime,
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
    if (occurrence.endsAt !== endTime) {
      throw new ConvexError(
        "Booking end time does not match the scheduled occurrence end time",
      );
    }
    const qLine = safeQuote(priceBook.kernelBook, {
      itemId: priceBook.primaryItemId,
      variant: priceBook.normalizedVariant,
      durationMs: requestedDurationMs,
    });
    const setupFeeCents = requireSafeCents(qLine.baseFeeCents, "setupFeeCents");
    const lineTotalCents = requireSafeCents(
      qLine.lineTotalCents,
      "lineTotalCents",
    );
    const totalCents = lineTotalCents;
    const bookingId = await ctx.db.insert("bookings", {
      organizationId: orgId,
      kind: "event",
      eventTypeId: eventType._id,
      occurrenceId: occurrence._id,
      participantProfileId: actorProfileId,
      title: name,
      description,
      notes,
      status: "pending",
      formResponses,
      clientRequestId,
      createdByProfileId: actorProfileId,
      totalCents,
      totalPaidCents: 0,
      stockAllocated: false,
      stockConsumed: false,
      fulfillmentMode: args.fulfillmentMode,
      materialMode: args.material,
      pricingVariant,
    });
    const lineId = await ctx.db.insert("bookingLines", {
      organizationId: orgId,
      bookingId,
      itemId: priceBook.primaryItemId,
      variantName: priceBook.normalizedVariant ?? undefined,
      kind: "flat",
      description: eventType.name,
      startsAt: startTime,
      endsAt: endTime,
      quantity: 1,
      setupFeeCents,
      timeCostCents: 0,
      materialCostCents: 0,
      lineTotalCents,
      rateCents: 0,
      unitName: "unit",
      durationMinutes,
    });
    await insertLineMaterials(lineId);
    await claimAndAttachFiles(bookingId);
    const created = await createRegistrationRecord(ctx, {
      occurrence,
      eventType,
      participantProfileId: actorProfileId,
      formResponses,
      actorProfileId,
      bookingId,
    });
    await emitDomainEvent(ctx, {
      organizationId: orgId,
      aggregateType: "booking",
      aggregateId: bookingId,
      eventType: "booking.created",
      payload: {
        bookingId,
        kind: "event",
        totalCents,
        registrationStatus: created.status,
      },
    });
    await writeAudit(ctx, {
      organizationId: orgId,
      actorProfileId,
      action: "booking.created",
      targetType: "booking",
      targetId: bookingId,
      details: `event total=${totalCents} participant=${actorProfileId}`,
    });
    await enqueueTargetModeration(ctx, {
      organizationId: orgId,
      targetType: "booking",
      targetId: bookingId,
      texts: bookingModerationTexts({
        title: name,
        description,
        notes,
        formResponses,
      }),
    });
    return {
      bookingId,
      totalCents,
      registrationStatus: created.status,
    };
  }

  if (args.occurrenceId) {
    throw new ConvexError("occurrenceId is only valid for event bookings");
  }
  if (startTime < Date.now()) {
    throw new ConvexError("Cannot book a date or time in the past.");
  }
  await assertNoOverlappingBookingLines(ctx, {
    organizationId: orgId,
    eventTypeId: eventType._id,
    startTime,
    endTime,
  });
  const resourceJoinScan = await listEventTypeResourceDocs(ctx, {
    eventTypeId: eventType._id,
  });
  if (resourceJoinScan.truncated) {
    throw new ConvexError(
      "Too many event type resources to validate resource availability",
    );
  }
  const attachedResourceIds = [
    ...new Set(resourceJoinScan.rows.map((row) => row.resourceId)),
  ];
  const serviceBookingMetaCache = new Map<
    Id<"bookings">,
    { status: string; occurrenceId?: Id<"occurrences"> } | null
  >();
  for (const resourceId of attachedResourceIds) {
    await validateResourceCapacityForWindow(ctx, {
      organizationId: orgId,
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
  const terms = timeTermsForSelection(priceBook);
  const qLine = safeQuote(priceBook.kernelBook, {
    itemId: priceBook.primaryItemId,
    variant: priceBook.normalizedVariant,
    durationMs: requestedDurationMs,
  });
  const setupFeeCents = requireSafeCents(
    args.fulfillmentMode === "self-service" ? 0 : qLine.baseFeeCents,
    "setupFeeCents",
  );
  const timeCostCents = requireSafeCents(qLine.timeCostCents, "timeCostCents");
  const lineTotalCents = safeAddCents(
    setupFeeCents,
    timeCostCents,
    "lineTotalCents",
  );
  const totalCents = lineTotalCents;
  const bookingId = await ctx.db.insert("bookings", {
    organizationId: orgId,
    kind: "service_job",
    eventTypeId: eventType._id,
    participantProfileId: actorProfileId,
    title: name,
    description,
    notes,
    status: "pending",
    formResponses,
    clientRequestId,
    createdByProfileId: actorProfileId,
    totalCents,
    totalPaidCents: 0,
    stockAllocated: false,
    stockConsumed: false,
    fulfillmentMode: args.fulfillmentMode,
    materialMode: args.material,
    pricingVariant,
  });
  const lineId = await ctx.db.insert("bookingLines", {
    organizationId: orgId,
    bookingId,
    itemId: priceBook.primaryItemId,
    variantName: priceBook.normalizedVariant ?? undefined,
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
    durationMinutes,
  });
  // Secondary event-type resources are persisted as internal zero-priced
  // occupancy rows so every capacity/availability scan sees the full resource
  // footprint while the priced line and booking totals stay unchanged. The
  // rows omit `kind`, use `unit`/zero rate/duration, carry zero material rows,
  // and link back to the priced source line for DTO filtering and cascade
  // updates/deletes.
  for (const resourceId of occupancyResourceIds) {
    const resource = await getResourceById(ctx, {
      organizationId: orgId,
      resourceId,
    });
    await ctx.db.insert("bookingLines", {
      organizationId: orgId,
      bookingId,
      itemId: priceBook.primaryItemId,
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
  await insertLineMaterials(lineId);
  await claimAndAttachFiles(bookingId);
  await emitDomainEvent(ctx, {
    organizationId: orgId,
    aggregateType: "booking",
    aggregateId: bookingId,
    eventType: "booking.created",
    payload: {
      bookingId,
      kind: "service_job",
      totalCents,
      registrationStatus: null,
    },
  });
  await writeAudit(ctx, {
    organizationId: orgId,
    actorProfileId,
    action: "booking.created",
    targetType: "booking",
    targetId: bookingId,
    details: `service_job total=${totalCents} participant=${actorProfileId}`,
  });
  await enqueueTargetModeration(ctx, {
    organizationId: orgId,
    targetType: "booking",
    targetId: bookingId,
    texts: bookingModerationTexts({
      title: name,
      description,
      notes,
      formResponses,
    }),
  });
  return { bookingId, totalCents, registrationStatus: null };
}
