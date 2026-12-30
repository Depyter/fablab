// Bookings creation domain service: generic booking creation (frozen line
import { ConvexError } from "convex/values";
import {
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
  listOccurrenceDocsByTypeWindow,
  listRegistrationsForOccurrenceParticipant,
} from "../../events/service";
import { claimGatewayFileIds } from "../../filesGateway/service";
import {
  getMembership,
  getProfileById,
  isProfileSuspendedProfile,
} from "../../identity/service";
import { MAX_DATE_MS } from "../../lib/invariants";
import { isModerationVisible } from "../../lib/moderationState";
import { emitBookingEvent, writeBookingAudit } from "./bookingAudit";
import { MAX_BOOKING_CHILD_ROWS } from "./bookingsManage";
import { assertLineWindow } from "./lineWindowGuards";
import {
  requireSafeCents,
  safeAddCents,
  safeMoneyCall,
  safeMulCents,
} from "./moneyGuards";
import {
  assertNoOverlappingServiceJobLines,
  assertResourceCapacityFits,
  type BookingMetaCache,
  loadAvailableResource,
  loadResourceOccupancy,
} from "./resourceCapacity";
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
export interface BookingMaterialLineInput {
  materialId: Id<"catalogMaterials">;
  quantityMilli: number;
}
export interface CreateBookingLineInput {
  itemId: string;
  variant?: string;
  quantity?: number;
  startsAt: number;
  endsAt: number;
  resourceId?: Id<"catalogResources">;
  materials?: Array<BookingMaterialLineInput>;
}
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
export interface CreateBookingResult {
  bookingId: Id<"bookings">;
  totalCents: number;
  registrationStatus: string | null;
  deduplicated?: boolean;
}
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
  booking: { startTime: number; endTime: number; date?: number };
  occurrenceId?: Id<"occurrences">;
  clientRequestId?: string;
}
export interface CreateBookingFromServiceResult {
  bookingId: Id<"bookings">;
  totalCents: number;
  registrationStatus: string | null;
  deduplicated?: boolean;
}
const BOOKING_STATUS = "pending";
function fail(message: string): never {
  throw new ConvexError(message);
}
function assertBookingCreationCardinality(
  lineCount: number,
  distinctMaterialIdsPerLine: ReadonlyArray<number>,
  distinctFileIds?: number,
): void {
  if (lineCount > MAX_BOOKING_CHILD_ROWS) {
    fail(`Booking lines exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`);
  }
  let totalMaterialRows = 0;
  for (const distinctCount of distinctMaterialIdsPerLine) {
    if (distinctCount > MAX_BOOKING_CHILD_ROWS) {
      fail(
        `Booking line materials exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
      );
    }
    totalMaterialRows += distinctCount;
    if (totalMaterialRows > MAX_BOOKING_CHILD_ROWS) {
      fail(
        `Booking material rows exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
      );
    }
  }
  if (
    distinctFileIds !== undefined &&
    distinctFileIds > MAX_BOOKING_CHILD_ROWS
  ) {
    fail(`Booking files exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`);
  }
}
function assertAvailableDayForEventType(
  eventType: Doc<"eventTypes">,
  startsAt: number,
): void {
  if (!eventType.availableDays?.length) return;
  const wall = wallPartsAt(startsAt, eventType.timeZone);
  const weekday = new Date(
    Date.UTC(wall.year, wall.month - 1, wall.day),
  ).getUTCDay();
  if (!isWeekdayAllowed(weekday, eventType.availableDays)) {
    fail("Selected date falls on an unavailable day for this service.");
  }
}
async function resolveClientRequestBooking(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile">,
  clientRequestId: string,
): Promise<Doc<"bookings"> | null> {
  const exact = await ctx.db
    .query("bookings")
    .withIndex("by_org_creator_client_request", (q) =>
      q
        .eq("organizationId", organizationId)
        .eq("createdByProfileId", actorProfileId)
        .eq("clientRequestId", clientRequestId),
    )
    .first();
  if (exact) return exact;
  const rows = await ctx.db
    .query("bookings")
    .withIndex("by_org_client_request", (q) =>
      q
        .eq("organizationId", organizationId)
        .eq("clientRequestId", clientRequestId),
    )
    .take(20);
  const legacy = rows.find((row) => row.createdByProfileId === undefined);
  if (legacy) {
    if (legacy.participantProfileId !== actorProfileId) {
      fail("clientRequestId is already used by another booking");
    }
    return legacy;
  }
  if (rows.length > 0) {
    fail("clientRequestId is already used by another booking");
  }
  return null;
}
async function resolveDedupedClientRequest(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile">,
  clientRequestId: string | undefined,
): Promise<CreateBookingResult | null> {
  if (!clientRequestId) return null;
  const existing = await resolveClientRequestBooking(
    ctx,
    organizationId,
    actorProfileId,
    clientRequestId,
  );
  if (!existing) return null;
  let registrationStatus: string | null = null;
  if (existing.occurrenceId) {
    const registrations = await listRegistrationsForOccurrenceParticipant(ctx, {
      occurrenceId: existing.occurrenceId,
      participantProfileId: existing.participantProfileId,
    });
    registrationStatus =
      registrations.find((r) => r.status !== "cancelled")?.status ?? null;
  }
  return {
    bookingId: existing._id,
    totalCents: existing.totalCents,
    registrationStatus,
    deduplicated: true,
  };
}
function quoteBookingLine(
  kernelBook: ReturnType<typeof toKernelBook>,
  itemId: string,
  variant: string | null | undefined,
  quantity: number | undefined,
  durationMs: number,
  materials?: Array<{ unitPriceCents: number; quantityMilli: number }>,
) {
  const quote = quotePriceBook(kernelBook, {
    selections: [
      {
        itemId,
        variant: variant ?? undefined,
        quantity,
        durationMs,
        ...(materials !== undefined ? { materials } : {}),
      },
    ],
  });
  const line = quote.lines[0];
  if (!line) fail("Pricing failed for booking line");
  return line;
}
function safeQuote(
  kernelBook: ReturnType<typeof toKernelBook>,
  itemId: string,
  variant: string | null | undefined,
  durationMs: number,
) {
  try {
    return quoteBookingLine(kernelBook, itemId, variant, 1, durationMs);
  } catch (e) {
    if (e instanceof ConvexError) throw e;
    fail(`Pricing failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
async function validateResourceCapacityForWindow(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  resourceId: Id<"catalogResources">,
  startTime: number,
  endTime: number,
  unitsToValidate: number,
  bookingMetaCache: BookingMetaCache,
  ownedOccurrenceId?: Id<"occurrences">,
  priorWindows?: ReadonlyArray<QuantifiedWindow>,
  skipCapacityWhenZero = false,
): Promise<void> {
  const resource = await loadAvailableResource(ctx, {
    organizationId,
    resourceId,
  });
  if (skipCapacityWhenZero && unitsToValidate <= 0) return;
  const occupancy = await loadResourceOccupancy(ctx, {
    organizationId,
    resourceId: resource._id,
    windowStart: startTime,
    windowEnd: endTime,
    ownedOccurrence:
      ownedOccurrenceId !== undefined
        ? { _id: ownedOccurrenceId, startsAt: startTime, endsAt: endTime }
        : null,
    metaCache: bookingMetaCache,
  });
  assertResourceCapacityFits(
    resource,
    [...occupancy.lines, ...(priorWindows ?? []), ...occupancy.occurrences],
    startTime,
    endTime,
    unitsToValidate,
  );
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
function assertBookableEventType(
  eventType: Doc<"eventTypes">,
  isStaffTier: boolean,
  privateMessage?: string,
): void {
  if (eventType.status !== "active") fail("Event type is archived");
  if (eventType.availability === "unavailable") {
    fail("Service is currently unavailable for booking.");
  }
  if (!isModerationVisible(eventType.moderationStatus)) {
    fail("Event type is not available");
  }
  if (eventType.visibility === "private" && !isStaffTier) {
    fail(privateMessage ?? "Forbidden: this event type is private");
  }
}
async function loadBookableEventType(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  isStaffTier: boolean,
  missingMessage?: string,
  privateMessage?: string,
): Promise<Doc<"eventTypes">> {
  const eventType = await getEventTypeById(ctx, {
    organizationId,
    eventTypeId,
  });
  if (!eventType) {
    fail(missingMessage ?? "Event type not found in this organization");
  }
  assertBookableEventType(eventType, isStaffTier, privateMessage);
  return eventType;
}
async function resolveCreateBookingParticipant(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile">,
  actorIsStaffTier: boolean,
  participantProfileId: Id<"userProfile"> | undefined,
): Promise<Id<"userProfile">> {
  const participant = participantProfileId ?? actorProfileId;
  if (participant !== actorProfileId && !actorIsStaffTier) {
    fail("Forbidden: only staff can book for another participant");
  }
  const membership = await getMembership(ctx, organizationId, participant);
  if (membership?.status !== "active") {
    fail("Participant is not an active member of this organization");
  }
  const profile = await getProfileById(ctx, participant);
  if (!profile) fail("Participant profile not found");
  if (isProfileSuspendedProfile(profile)) {
    fail("Participant account is suspended");
  }
  return participant;
}
async function resolveCreateBookingEventContext(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  kind: CreateBookingArgs["kind"],
  eventTypeId: Id<"eventTypes"> | undefined,
  occurrenceId: Id<"occurrences"> | undefined,
  isStaffTier: boolean,
): Promise<{
  eventType: Doc<"eventTypes"> | null;
  occurrence: Doc<"occurrences"> | null;
}> {
  let eventType: Doc<"eventTypes"> | null = null;
  let occurrence: Doc<"occurrences"> | null = null;
  if (eventTypeId) {
    eventType = await loadBookableEventType(
      ctx,
      organizationId,
      eventTypeId,
      isStaffTier,
    );
  }
  if (occurrenceId) {
    occurrence = await getOccurrenceById(ctx, { organizationId, occurrenceId });
    if (!occurrence) fail("Occurrence not found in this organization");
    if (kind !== "event") fail("occurrenceId is only valid for event bookings");
    if (occurrence.status !== "scheduled") {
      fail("Occurrence is not open for registration");
    }
    if (occurrence.startsAt <= Date.now())
      fail("Occurrence has already started");
    if (eventTypeId && occurrence.eventTypeId !== eventTypeId) {
      fail("Occurrence does not belong to the given event type");
    }
    eventType = await loadBookableEventType(
      ctx,
      organizationId,
      occurrence.eventTypeId,
      isStaffTier,
      "Event type not found",
      "Forbidden: this event is private",
    );
  }
  return { eventType, occurrence };
}
async function loadCreateBookingKernelBook(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  eventType: Doc<"eventTypes"> | null,
  lineCount: number,
): Promise<ReturnType<typeof toKernelBook> | null> {
  if (eventType?.priceBookId) {
    if (lineCount === 0) {
      fail("Priced bookings require at least one booking line");
    }
    const book = await getPriceBookById(ctx, {
      organizationId,
      priceBookId: eventType.priceBookId,
    });
    if (book?.status !== "active") fail("Event type price book is unavailable");
    const rows = await listPriceBookRows(ctx, book._id);
    return toKernelBook(book, rows);
  }
  if (lineCount > 0) {
    fail(
      "Priced booking lines require an event type with an active price book",
    );
  }
  return null;
}
async function loadCreateBookingAttachedResources(
  ctx: { db: MutationCtx["db"] },
  eventType: Doc<"eventTypes"> | null,
  kind: CreateBookingArgs["kind"],
  occurrenceId: Id<"occurrences"> | undefined,
): Promise<Array<Id<"catalogResources">>> {
  if (eventType === null) return [];
  if (kind === "event" && occurrenceId !== undefined) return [];
  return await loadAttachedEventResourceIds(ctx, eventType._id);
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
  const seen = new Set<Id<"catalogMaterials">>();
  for (const material of materialsInput ?? []) {
    if (
      !Number.isSafeInteger(material.quantityMilli) ||
      material.quantityMilli < 1
    ) {
      fail("Material quantityMilli must be a positive integer");
    }
    if (seen.has(material.materialId)) {
      fail("Duplicate material in booking line");
    }
    seen.add(material.materialId);
  }
  const materials: Array<PreparedLineMaterial> = [];
  for (const input of materialsInput ?? []) {
    const material = await getMaterialById(ctx, {
      organizationId,
      materialId: input.materialId,
    });
    if (!material) fail("Material not found in this organization");
    const unitPriceCents = material.unitPriceCents ?? 0;
    const lineCostCents = safeMoneyCall(() =>
      mulDivRoundHalfUp(
        safeMulMoney(unitPriceCents, input.quantityMilli, "material cost"),
        1,
        1000,
      ),
    );
    materials.push({
      material,
      quantityMilli: input.quantityMilli,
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
  if (kernelItem.kind !== "time") return { rateCents: 0, unitName: "unit" };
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
  if (line.startsAt < Date.now())
    fail("Cannot book a date or time in the past.");
  if (
    line.quantity !== undefined &&
    (!Number.isSafeInteger(line.quantity) || line.quantity < 1)
  ) {
    fail("Booking line quantity must be a positive integer");
  }
  if (
    state.occurrence &&
    (line.startsAt !== state.occurrence.startsAt ||
      line.endsAt !== state.occurrence.endsAt)
  ) {
    fail("Booking line window must match the occurrence window");
  }
  const durationMinutes = durationMs / 60_000;
  if (
    line.resourceId &&
    state.attachedResourceSet.size > 0 &&
    !state.attachedResourceSet.has(line.resourceId)
  ) {
    fail("Resource is not available for this service.");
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
    if (credit > 0) state.occurrenceCreditUsed.add(line.resourceId);
    validatedUnits = requestedQty - credit;
    await validateResourceCapacityForWindow(
      ctx,
      organizationId,
      line.resourceId,
      line.startsAt,
      line.endsAt,
      validatedUnits,
      state.bookingMetaCache,
      occurrenceOwnsResource ? state.occurrence?._id : undefined,
      state.quantifiedByResource.get(line.resourceId),
      occurrenceOwnsResource,
    );
  }
  if (!state.kernelBook) fail("No price book available for line pricing");
  const kernelItem = state.kernelBook.items.find(
    (item) => item.id === line.itemId,
  );
  if (!kernelItem) fail(`Unknown price item: ${line.itemId}`);
  if (line.variant && line.variant !== "Default") {
    const exists = (kernelItem.variants ?? []).some(
      (variant) => variant.name === line.variant,
    );
    if (!exists) {
      fail(`Unknown price variant ${line.variant} for item ${line.itemId}`);
    }
  }
  if (state.eventType && kernelItem.kind === "time") {
    assertAvailableDayForEventType(state.eventType, line.startsAt);
    if (!state.occurrenceId) {
      await assertNoOverlappingServiceJobLines(ctx, {
        organizationId,
        eventTypeId: state.eventType._id,
        startTime: line.startsAt,
        endTime: line.endsAt,
      });
    }
  }
  let quotedLine: ReturnType<typeof quotePriceBook>["lines"][number];
  try {
    quotedLine = quoteBookingLine(
      state.kernelBook,
      line.itemId,
      line.variant,
      line.quantity,
      durationMs,
      materials.map((m) => ({
        unitPriceCents: m.unitPriceCents,
        quantityMilli: m.quantityMilli,
      })),
    );
  } catch (e) {
    if (e instanceof ConvexError) throw e;
    fail(`Pricing failed: ${e instanceof Error ? e.message : String(e)}`);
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
  // Component totals are quantity-scaled so setup + time + materials matches
  // lineTotalCents.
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
    fail("Booking line components do not match the quoted line total");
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
  await emitBookingEvent(
    ctx,
    args.organizationId,
    args.bookingId,
    "booking.created",
    {
      bookingId: args.bookingId,
      kind: args.kind,
      totalCents: args.totalCents,
      registrationStatus: args.registrationStatus,
    },
  );
  await writeBookingAudit(
    ctx,
    args.organizationId,
    args.actorProfileId,
    "booking.created",
    "booking",
    args.bookingId,
    `${args.kind} total=${args.totalCents} participant=${args.participantProfileId}`,
  );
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
export async function createBooking(
  ctx: MutationCtx,
  args: CreateBookingArgs,
): Promise<CreateBookingResult> {
  assertBookingCreationCardinality(
    args.lines.length,
    args.lines.map(
      (line) => new Set((line.materials ?? []).map((m) => m.materialId)).size,
    ),
  );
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
  const deduped = await resolveDedupedClientRequest(
    ctx,
    orgId,
    actorProfileId,
    clientRequestId,
  );
  if (deduped) return deduped;
  const participantProfileId = await resolveCreateBookingParticipant(
    ctx,
    orgId,
    actorProfileId,
    args.actorIsStaffTier,
    args.participantProfileId,
  );
  const { eventType, occurrence } = await resolveCreateBookingEventContext(
    ctx,
    orgId,
    args.kind,
    args.eventTypeId,
    args.occurrenceId,
    args.actorIsStaffTier,
  );
  const kernelBook = await loadCreateBookingKernelBook(
    ctx,
    orgId,
    eventType,
    args.lines.length,
  );
  const serviceAttachedResourceIds = await loadCreateBookingAttachedResources(
    ctx,
    eventType,
    args.kind,
    args.occurrenceId,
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
    fail("formResponses must be a string or JSON object");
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
    const material = await getMaterialById(ctx, { organizationId, materialId });
    if (!material) fail("Material not found in this organization");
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
  organizationId: Id<"organizations">,
  lineId: Id<"bookingLines">,
  materialDocs: ReadonlyArray<Doc<"catalogMaterials">>,
): Promise<void> {
  for (const material of materialDocs) {
    await ctx.db.insert("bookingMaterials", {
      organizationId,
      bookingLineId: lineId,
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
        fail(`File type "${entry.mimeType}" is not allowed for this service.`);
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
      fail("Occurrence not found for this event type in this organization");
    }
    if (occurrence.startsAt !== context.startTime) {
      fail("Occurrence does not match the requested start time");
    }
    if (occurrence.status !== "scheduled") {
      fail("Occurrence is not open for registration");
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
      fail("Too many occurrences to resolve the selected event time");
    }
    occurrence =
      candidatesScan.rows.find(
        (row) =>
          row.organizationId === context.organizationId &&
          row.status === "scheduled" &&
          row.startsAt === context.startTime,
      ) ?? null;
    if (!occurrence) {
      fail("No scheduled occurrence found for the selected event time");
    }
  }
  if (occurrence.startsAt <= Date.now()) fail("Occurrence has already started");
  if (occurrence.endsAt !== context.endTime) {
    fail("Booking end time does not match the scheduled occurrence end time");
  }
  return occurrence;
}
async function completeServiceBooking(
  ctx: MutationCtx,
  context: ServiceBookingCreationContext,
  bookingId: Id<"bookings">,
  kind: "event" | "service_job",
  totalCents: number,
  lineId: Id<"bookingLines">,
  occurrence: Doc<"occurrences"> | null,
): Promise<CreateBookingFromServiceResult> {
  await insertServiceLineMaterials(
    ctx,
    context.organizationId,
    lineId,
    context.materialDocs,
  );
  await claimAndAttachServiceFiles(ctx, {
    organizationId: context.organizationId,
    bookingId,
    fileIds: context.fileIds,
    allowedMimes: context.allowedMimes,
    actorProfileId: context.actorProfileId,
    actorIsPlatformAdmin: context.actorIsPlatformAdmin,
  });
  let registrationStatus: string | null = null;
  if (occurrence) {
    const created = await createRegistrationRecord(ctx, {
      occurrence,
      eventType: context.eventType,
      participantProfileId: context.actorProfileId,
      formResponses: context.formResponses,
      actorProfileId: context.actorProfileId,
      bookingId,
    });
    registrationStatus = created.status;
  }
  return await finalizeBookingCreated(ctx, {
    organizationId: context.organizationId,
    actorProfileId: context.actorProfileId,
    bookingId,
    kind,
    totalCents,
    registrationStatus,
    participantProfileId: context.actorProfileId,
    moderationTexts: {
      title: context.name,
      description: context.description,
      notes: context.notes,
      formResponses: context.formResponses,
    },
  });
}
async function createServiceBooking(
  ctx: MutationCtx,
  context: ServiceBookingCreationContext,
): Promise<CreateBookingFromServiceResult> {
  const { organizationId, eventType, startTime, endTime } = context;
  const flat = context.priceBook.kernelItem.kind === "flat";
  let occurrence: Doc<"occurrences"> | null = null;
  let primaryResourceId: Id<"catalogResources"> | undefined;
  const occupancyResourceIds: Array<Id<"catalogResources">> = [];
  let setupFeeCents: number;
  let timeCostCents = 0;
  let lineTotalCents: number;
  let rateCents = 0;
  let unitName = "unit";
  if (flat) {
    occurrence = await resolveFlatServiceOccurrence(ctx, context);
    const quotedLine = safeQuote(
      context.priceBook.kernelBook,
      context.priceBook.primaryItemId,
      context.priceBook.normalizedVariant,
      endTime - startTime,
    );
    setupFeeCents = requireSafeCents(quotedLine.baseFeeCents, "setupFeeCents");
    lineTotalCents = requireSafeCents(
      quotedLine.lineTotalCents,
      "lineTotalCents",
    );
  } else {
    if (context.occurrenceId !== undefined) {
      fail("occurrenceId is only valid for event bookings");
    }
    if (startTime < Date.now()) fail("Cannot book a date or time in the past.");
    await assertNoOverlappingServiceJobLines(ctx, {
      organizationId,
      eventTypeId: eventType._id,
      startTime,
      endTime,
    });
    const attachedResourceIds = await loadAttachedEventResourceIds(
      ctx,
      eventType._id,
    );
    const metaCache: BookingMetaCache = new Map();
    for (const resourceId of attachedResourceIds) {
      await validateResourceCapacityForWindow(
        ctx,
        organizationId,
        resourceId,
        startTime,
        endTime,
        1,
        metaCache,
      );
    }
    primaryResourceId = attachedResourceIds[0];
    occupancyResourceIds.push(...attachedResourceIds.slice(1));
    assertBookingCreationCardinality(1 + occupancyResourceIds.length, []);
    const terms = timeTermsForSelection(context.priceBook);
    const quotedLine = safeQuote(
      context.priceBook.kernelBook,
      context.priceBook.primaryItemId,
      context.priceBook.normalizedVariant,
      endTime - startTime,
    );
    setupFeeCents = requireSafeCents(
      context.fulfillmentMode === "self-service" ? 0 : quotedLine.baseFeeCents,
      "setupFeeCents",
    );
    timeCostCents = requireSafeCents(quotedLine.timeCostCents, "timeCostCents");
    lineTotalCents = safeAddCents(
      setupFeeCents,
      timeCostCents,
      "lineTotalCents",
    );
    rateCents = terms.rateCents;
    unitName = terms.unitName;
  }
  const totalCents = lineTotalCents;
  const kind = flat ? "event" : "service_job";
  const bookingId = await ctx.db.insert("bookings", {
    organizationId,
    kind,
    eventTypeId: eventType._id,
    ...(occurrence !== null ? { occurrenceId: occurrence._id } : {}),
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
    ...(flat ? {} : { stockConsumed: false }),
    fulfillmentMode: context.fulfillmentMode,
    materialMode: context.material,
    pricingVariant: context.pricingVariant,
  });
  const lineId = await ctx.db.insert("bookingLines", {
    organizationId,
    bookingId,
    itemId: context.priceBook.primaryItemId,
    variantName: context.priceBook.normalizedVariant ?? undefined,
    kind: flat ? "flat" : "time",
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
    rateCents,
    unitName,
    durationMinutes: context.durationMinutes,
  });
  // Secondary event-type resources are hidden zero-priced occupancy rows so
  // capacity scans see the full footprint while totals stay unchanged.
  for (const resourceId of occupancyResourceIds) {
    const resource = await getResourceById(ctx, { organizationId, resourceId });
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
  return await completeServiceBooking(
    ctx,
    context,
    bookingId,
    kind,
    totalCents,
    lineId,
    occurrence,
  );
}
export async function createBookingFromService(
  ctx: MutationCtx,
  args: CreateBookingFromServiceArgs,
): Promise<CreateBookingFromServiceResult> {
  assertBookingCreationCardinality(
    1,
    [new Set(args.materialIds ?? []).size],
    new Set(args.fileIds ?? []).size,
  );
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
  const clientRequestId = args.clientRequestId?.trim() || undefined;
  const formResponses = normalizeServiceFormResponses(args.formResponses);
  const deduped = await resolveDedupedClientRequest(
    ctx,
    orgId,
    actorProfileId,
    clientRequestId,
  );
  if (deduped) return deduped;
  const eventType = await loadBookableEventType(
    ctx,
    orgId,
    args.eventTypeId,
    args.actorIsStaffTier,
    "Event type not found in this organization",
    "Forbidden: this event type is private",
  );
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
  const priceBook = await loadBookingPriceBook(ctx, {
    organizationId: orgId,
    priceBookId: eventType.priceBookId,
    pricingVariant: args.pricing,
    requireActive: true,
  });
  if (priceBook.kernelItem.kind === "time") {
    assertAvailableDayForEventType(eventType, startTime);
  }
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
    durationMinutes: (endTime - startTime) / 60_000,
    priceBook,
    materialDocs: await loadServiceMaterialDocs(ctx, orgId, args.materialIds),
    fileIds: [...new Set(args.fileIds ?? [])],
    allowedMimes: allowedMimesForEventType(eventType),
  };
  return await createServiceBooking(ctx, context);
}
