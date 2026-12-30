// Bookings line domain service: owns bookingLines/bookingMaterials table
import { ConvexError } from "convex/values";
import { mulDivRoundHalfUp } from "../../../shared/money";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { applyStockDelta, getMaterialById } from "../../catalog/service";
import {
  getEventTypeById,
  getOccurrenceById,
  listEventTypeResourceDocs,
} from "../../events/service";
import { assertBoundedRows } from "../../lib/boundedRows";
import {
  assertEpochMs,
  resolveScanLimit,
  resolveSortOrder,
  sliceLookaheadPage,
} from "../../lib/invariants";
import { writeBookingAudit } from "./bookingAudit";
import {
  getBookingById,
  listBookingDocsByOccurrence,
  loadBooking,
  MAX_BOOKING_CHILD_ROWS,
} from "./bookingsManage";
import { stockReference } from "./lifecycle";
import { assertLineWindow } from "./lineWindowGuards";
import {
  requireSafeCents,
  safeAddCents,
  safeMoneyCall,
  safeMulCents,
} from "./moneyGuards";
import { reservedIntentCents as loadReservedIntentCents } from "./paymentIntents";
import { sumCommittedPaymentsByBooking } from "./paymentMath";
import {
  assertResourceCapacityFits,
  loadAvailableResource,
  loadResourceOccupancy,
  MAX_CAPACITY_WINDOWS,
} from "./resourceCapacity";
import {
  assertAttachedResourcesCovered,
  coverageFromLines,
  loadAttachedEventResourceIds,
} from "./resourceCoverage";
import {
  flatAmountForSelection,
  loadBookingPriceBook,
  timeCostCentsFor,
  timeTermsForSelection,
} from "./servicePricing";

const MAX_BOOKING_LINE_SCAN = 2000;
const MAX_BOOKING_MATERIAL_SCAN = 2000;
const BOOKING_LINE_WINDOW_OPTIONS = {
  timestampMessage:
    "startsAt and endsAt must be epoch-ms safe integers within Date range",
  durationOutOfRange: "Booking line duration must not exceed 31 days",
} as const;
const TERMINAL_BOOKING_STATUSES = new Set<Doc<"bookings">["status"]>([
  "completed",
  "paid",
  "claimed",
  "cancelled",
  "rejected",
]);
type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type WriteCtx = Pick<MutationCtx, "db">;
export type BookingLineResult = Doc<"bookingLines"> & {
  lineId: Id<"bookingLines">;
};
export interface AddBookingLineArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  bookingId: Id<"bookings">;
  startsAt: number;
  endsAt: number;
  resourceId?: Id<"catalogResources"> | null;
  allowPastBooking?: boolean;
}
export interface UpdateBookingLineArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  bookingId: Id<"bookings">;
  lineId: Id<"bookingLines">;
  startsAt?: number;
  endsAt?: number;
  resourceId?: Id<"catalogResources"> | null;
  allowPastBooking?: boolean;
}
export interface UpdateBookingLinePricingArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  bookingId: Id<"bookings">;
  lineId: Id<"bookingLines">;
  setupFeeCents: number;
  rateCents: number;
  unitName: string;
  materialsUsed?: Array<{
    materialId: Id<"catalogMaterials">;
    quantityMilli: number;
  }>;
}
export type UpdateBookingLinePricingResult = BookingLineResult & {
  materials: Array<Doc<"bookingMaterials">>;
  totalCents: number;
};
export interface DeleteBookingLineArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  bookingId: Id<"bookings">;
  lineId: Id<"bookingLines">;
}
export interface DeleteBookingLineResult {
  deleted: true;
  totalCents: number;
}
function fail(message: string): never {
  throw new ConvexError(message);
}
export async function getBookingLineById(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations">; lineId: Id<"bookingLines"> },
): Promise<Doc<"bookingLines"> | null> {
  const line = await ctx.db.get("bookingLines", args.lineId);
  if (!line || line.organizationId !== args.organizationId) return null;
  return line;
}
function assertEditablePricedLine(line: Doc<"bookingLines">): void {
  if (line.occupancySourceLineId !== undefined) {
    fail("Internal resource occupancy rows cannot be edited directly");
  }
}
async function loadEditableBookingLine(
  ctx: WriteCtx,
  booking: Doc<"bookings">,
  lineId: Id<"bookingLines">,
): Promise<Doc<"bookingLines">> {
  const line = await ctx.db.get("bookingLines", lineId);
  if (
    !line ||
    line.organizationId !== booking.organizationId ||
    line.bookingId !== booking._id
  ) {
    fail("Booking line not found for this booking");
  }
  assertEditablePricedLine(line);
  return line;
}
async function listOccupancyRowsForSourceLine(
  ctx: WriteCtx,
  organizationId: Id<"organizations">,
  bookingId: Id<"bookings">,
  sourceLineId: Id<"bookingLines">,
): Promise<Array<Doc<"bookingLines">>> {
  const raw = await ctx.db
    .query("bookingLines")
    .withIndex("by_occupancy_source", (q) =>
      q.eq("occupancySourceLineId", sourceLineId),
    )
    .take(MAX_BOOKING_CHILD_ROWS + 1);
  const { rows, truncated } = sliceLookaheadPage(raw, MAX_BOOKING_CHILD_ROWS);
  if (truncated) {
    fail(
      `Booking resource occupancy rows exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
    );
  }
  return rows.filter(
    (row) =>
      row.organizationId === organizationId && row.bookingId === bookingId,
  );
}
async function assertServiceBookingResourceCoverage(
  ctx: WriteCtx,
  booking: Doc<"bookings">,
): Promise<void> {
  if (booking.kind !== "service_job" || booking.eventTypeId === undefined) {
    return;
  }
  const attachedResourceIds = await loadAttachedEventResourceIds(
    ctx,
    booking.eventTypeId,
  );
  if (attachedResourceIds.length === 0) return;
  const linesScan = await listBookingLineDocsByBooking(ctx, {
    organizationId: booking.organizationId,
    bookingId: booking._id,
  });
  if (linesScan.truncated) {
    fail("Too many booking lines to validate service resource coverage");
  }
  assertAttachedResourcesCovered(
    attachedResourceIds,
    coverageFromLines(linesScan.rows, booking.organizationId),
  );
}
export async function listBookingLinesByBooking(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations">; bookingId: Id<"bookings"> },
): Promise<Array<Doc<"bookingLines">>> {
  const rows = assertBoundedRows(
    await ctx.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", args.bookingId))
      .take(MAX_BOOKING_CHILD_ROWS + 1),
    MAX_BOOKING_CHILD_ROWS,
    "Booking lines for booking",
  );
  return rows.filter((line) => line.organizationId === args.organizationId);
}
/** List raw booking material rows for a booking line scoped to an organization. */
export async function listBookingMaterialsByLine(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingLineId: Id<"bookingLines">;
  },
): Promise<Array<Doc<"bookingMaterials">>> {
  const rows = assertBoundedRows(
    await ctx.db
      .query("bookingMaterials")
      .withIndex("by_line", (q) => q.eq("bookingLineId", args.bookingLineId))
      .take(MAX_BOOKING_CHILD_ROWS + 1),
    MAX_BOOKING_CHILD_ROWS,
    "Booking materials for line",
  );
  return rows.filter((row) => row.organizationId === args.organizationId);
}
function resolveLineWindowBounds(
  rawStart: number | undefined,
  rawEnd: number | undefined,
): { rangeStart: number | undefined; rangeEndExclusive: number | undefined } {
  if (rawStart !== undefined) assertEpochMs(rawStart, "rangeStart");
  if (rawEnd !== undefined) assertEpochMs(rawEnd, "rangeEndExclusive");
  if (rawStart !== undefined && rawEnd !== undefined && rawStart >= rawEnd) {
    fail("rangeStart must be before rangeEndExclusive");
  }
  return { rangeStart: rawStart, rangeEndExclusive: rawEnd };
}
export interface ListBookingLineDocsByBookingArgs {
  bookingId: Id<"bookings">;
  organizationId?: Id<"organizations">;
  order?: "asc" | "desc";
  limit?: number;
}
export async function listBookingLineDocsByBooking(
  ctx: DbCtx,
  args: ListBookingLineDocsByBookingArgs,
): Promise<{ rows: Array<Doc<"bookingLines">>; truncated: boolean }> {
  const limit = resolveScanLimit(args.limit, MAX_BOOKING_LINE_SCAN);
  const raw = await ctx.db
    .query("bookingLines")
    .withIndex("by_booking", (q) => q.eq("bookingId", args.bookingId))
    .order(resolveSortOrder(args.order))
    .take(limit + 1);
  const { rows, truncated } = sliceLookaheadPage(raw, limit);
  return {
    rows:
      args.organizationId === undefined
        ? rows
        : rows.filter((line) => line.organizationId === args.organizationId),
    truncated,
  };
}
export interface ListBookingLineDocsByOrgWindowArgs {
  organizationId: Id<"organizations">;
  rangeStart?: number;
  rangeEndExclusive?: number;
  window?: { startTime: number; endTime: number };
  order?: "asc" | "desc";
  limit?: number;
}
export async function listBookingLineDocsByOrgWindow(
  ctx: DbCtx,
  args: ListBookingLineDocsByOrgWindowArgs,
): Promise<{ rows: Array<Doc<"bookingLines">>; truncated: boolean }> {
  const limit = resolveScanLimit(args.limit, MAX_BOOKING_LINE_SCAN);
  const { rangeStart, rangeEndExclusive } = resolveLineWindowBounds(
    args.rangeStart ?? args.window?.startTime,
    args.rangeEndExclusive ?? args.window?.endTime,
  );
  const raw = await ctx.db
    .query("bookingLines")
    .withIndex("by_org_start", (q) => {
      const base = q.eq("organizationId", args.organizationId);
      if (rangeStart !== undefined && rangeEndExclusive !== undefined) {
        return base
          .gte("startsAt", rangeStart)
          .lt("startsAt", rangeEndExclusive);
      }
      if (rangeStart !== undefined) return base.gte("startsAt", rangeStart);
      if (rangeEndExclusive !== undefined) {
        return base.lt("startsAt", rangeEndExclusive);
      }
      return base;
    })
    .order(resolveSortOrder(args.order))
    .take(limit + 1);
  return sliceLookaheadPage(raw, limit);
}
export interface ListBookingLineDocsByResourceWindowArgs {
  organizationId: Id<"organizations">;
  resourceId: Id<"catalogResources">;
  rangeStart?: number;
  rangeEndExclusive?: number;
  window?: { startTime: number; endTime: number };
  order?: "asc" | "desc";
  limit?: number;
}
export async function listBookingLineDocsByResourceWindow(
  ctx: DbCtx,
  args: ListBookingLineDocsByResourceWindowArgs,
): Promise<{ rows: Array<Doc<"bookingLines">>; truncated: boolean }> {
  const limit = resolveScanLimit(args.limit, MAX_BOOKING_LINE_SCAN);
  const { rangeStart, rangeEndExclusive } = resolveLineWindowBounds(
    args.rangeStart ?? args.window?.startTime,
    args.rangeEndExclusive ?? args.window?.endTime,
  );
  const raw = await ctx.db
    .query("bookingLines")
    .withIndex("by_resource_start", (q) => {
      const base = q.eq("resourceId", args.resourceId);
      if (rangeStart !== undefined && rangeEndExclusive !== undefined) {
        return base
          .gte("startsAt", rangeStart)
          .lt("startsAt", rangeEndExclusive);
      }
      if (rangeStart !== undefined) return base.gte("startsAt", rangeStart);
      if (rangeEndExclusive !== undefined) {
        return base.lt("startsAt", rangeEndExclusive);
      }
      return base;
    })
    .order(resolveSortOrder(args.order))
    .take(limit + 1);
  const { rows, truncated } = sliceLookaheadPage(raw, limit);
  return {
    rows: rows.filter((line) => line.organizationId === args.organizationId),
    truncated,
  };
}
export const listBookingLinesByResourceWindow =
  listBookingLineDocsByResourceWindow;
export interface ListActiveBookingLinesForResourceWindowArgs {
  organizationId: Id<"organizations">;
  resourceId: Id<"catalogResources">;
  rangeStart?: number;
  rangeEndExclusive?: number;
  window?: { startTime: number; endTime: number };
  excludeLineIds?:
    | ReadonlySet<Id<"bookingLines">>
    | ReadonlyArray<Id<"bookingLines">>;
  order?: "asc" | "desc";
  limit?: number;
}
export async function listActiveBookingLinesForResourceWindow(
  ctx: DbCtx,
  args: ListActiveBookingLinesForResourceWindowArgs,
): Promise<{ rows: Array<Doc<"bookingLines">>; truncated: boolean }> {
  const scan = await listBookingLineDocsByResourceWindow(ctx, args);
  const excluded =
    args.excludeLineIds instanceof Set
      ? args.excludeLineIds
      : new Set(args.excludeLineIds ?? []);
  const activeCache = new Map<Id<"bookings">, boolean>();
  const rows: Array<Doc<"bookingLines">> = [];
  for (const line of scan.rows) {
    if (excluded.has(line._id)) continue;
    let active = activeCache.get(line.bookingId);
    if (active === undefined) {
      const booking = await getBookingById(ctx, {
        bookingId: line.bookingId,
        organizationId: args.organizationId,
      });
      active =
        booking !== null &&
        booking.status !== "cancelled" &&
        booking.status !== "rejected";
      activeCache.set(line.bookingId, active);
    }
    if (active) rows.push(line);
  }
  return { rows, truncated: scan.truncated };
}
type ReschedulableLine = Pick<
  Doc<"bookingLines">,
  "_id" | "organizationId" | "bookingId" | "startsAt" | "endsAt" | "unitName"
>;
export interface MoveBookingLinesForOccurrenceRescheduleArgs {
  organizationId: Id<"organizations">;
  startsAt: number;
  endsAt: number;
  lineIds?: ReadonlyArray<Id<"bookingLines">>;
  movingLines?: ReadonlyArray<ReschedulableLine>;
  occurrenceId?: Id<"occurrences">;
  previousStartsAt?: number;
  previousEndsAt?: number;
}
async function loadRescheduleLinesByIds(
  ctx: WriteCtx,
  organizationId: Id<"organizations">,
  lineIds: ReadonlyArray<Id<"bookingLines">>,
): Promise<Array<ReschedulableLine>> {
  const resolved: Array<ReschedulableLine> = [];
  for (const lineId of lineIds) {
    const line = await ctx.db.get("bookingLines", lineId);
    if (!line || line.organizationId !== organizationId) {
      fail("Booking line not found in this organization");
    }
    resolved.push(line);
  }
  return resolved;
}
async function loadOccurrenceRescheduleLines(
  ctx: WriteCtx,
  organizationId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
  previousStartsAt: number,
  previousEndsAt: number,
): Promise<Array<ReschedulableLine>> {
  const resolved: Array<ReschedulableLine> = [];
  const bookingsScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId,
    organizationId,
    limit: MAX_CAPACITY_WINDOWS,
  });
  if (bookingsScan.truncated) {
    fail("Too many linked bookings to validate this occurrence update");
  }
  for (const booking of bookingsScan.rows) {
    if (booking.status === "cancelled" || booking.status === "rejected") {
      continue;
    }
    const linesScan = await listBookingLineDocsByBooking(ctx, {
      bookingId: booking._id,
      organizationId,
      limit: MAX_CAPACITY_WINDOWS,
    });
    if (linesScan.truncated) {
      fail("Too many linked booking lines to validate this occurrence update");
    }
    for (const line of linesScan.rows) {
      if (
        line.startsAt === previousStartsAt &&
        line.endsAt === previousEndsAt
      ) {
        resolved.push(line);
      }
    }
  }
  return resolved;
}
export async function moveBookingLinesForOccurrenceReschedule(
  ctx: WriteCtx,
  args: MoveBookingLinesForOccurrenceRescheduleArgs,
): Promise<{ movedLineIds: Array<Id<"bookingLines">>; movedCount: number }> {
  assertLineWindow(args.startsAt, args.endsAt, BOOKING_LINE_WINDOW_OPTIONS);
  let candidates: Array<ReschedulableLine>;
  if (args.movingLines && args.movingLines.length > 0) {
    for (const line of args.movingLines) {
      if (line.organizationId !== args.organizationId) {
        fail("Booking line not found in this organization");
      }
    }
    candidates = [...args.movingLines];
  } else if (args.lineIds && args.lineIds.length > 0) {
    candidates = await loadRescheduleLinesByIds(
      ctx,
      args.organizationId,
      args.lineIds,
    );
  } else if (
    args.occurrenceId !== undefined &&
    args.previousStartsAt !== undefined &&
    args.previousEndsAt !== undefined
  ) {
    candidates = await loadOccurrenceRescheduleLines(
      ctx,
      args.organizationId,
      args.occurrenceId,
      args.previousStartsAt,
      args.previousEndsAt,
    );
  } else {
    candidates = [];
  }
  const seen = new Set<Id<"bookingLines">>();
  const moving = candidates.filter((line) => {
    if (seen.has(line._id)) return false;
    seen.add(line._id);
    return true;
  });
  if (moving.some((line) => line.unitName !== "unit")) {
    fail("Cannot reschedule an occurrence with linked time-based bookings");
  }
  const durationMinutes = (args.endsAt - args.startsAt) / 60_000;
  const movedLineIds: Array<Id<"bookingLines">> = [];
  for (const line of moving) {
    await ctx.db.patch("bookingLines", line._id, {
      startsAt: args.startsAt,
      endsAt: args.endsAt,
      durationMinutes,
    });
    movedLineIds.push(line._id);
  }
  return { movedLineIds, movedCount: movedLineIds.length };
}
export interface ListBookingMaterialsByOrgMaterialArgs {
  organizationId: Id<"organizations">;
  materialId: Id<"catalogMaterials">;
  limit?: number;
}
export async function listBookingMaterialsByOrgMaterial(
  ctx: DbCtx,
  args: ListBookingMaterialsByOrgMaterialArgs,
): Promise<{ rows: Array<Doc<"bookingMaterials">>; truncated: boolean }> {
  const limit = resolveScanLimit(args.limit, MAX_BOOKING_MATERIAL_SCAN);
  const raw = await ctx.db
    .query("bookingMaterials")
    .withIndex("by_org_material", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("materialId", args.materialId),
    )
    .take(limit + 1);
  return sliceLookaheadPage(raw, limit);
}
export const listBookingMaterialDocsByOrgMaterial =
  listBookingMaterialsByOrgMaterial;
/** Alias for {@link listBookingMaterialsByOrgMaterial}. */
export const listBookingMaterialDocsByMaterial =
  listBookingMaterialsByOrgMaterial;
function assertBookingLinesEditable(booking: Doc<"bookings">): void {
  if (booking.stockConsumed) {
    fail("Cannot modify booking lines after stock has been consumed");
  }
  if (TERMINAL_BOOKING_STATUSES.has(booking.status)) {
    fail(`Cannot modify booking lines for a ${booking.status} booking`);
  }
}
function requirePositiveQuantity(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    fail("Booking line quantity must be a positive integer");
  }
  return value;
}
function assertNotPast(startsAt: number, allowPastBooking?: boolean): void {
  if (!allowPastBooking && startsAt < Date.now()) {
    fail("Cannot book a date or time in the past.");
  }
}
function assertDistinctLineMaterialsWithinCap(
  materials: ReadonlyArray<{ materialId: Id<"catalogMaterials"> }>,
): number {
  const distinctCount = new Set(materials.map((m) => m.materialId)).size;
  if (distinctCount > MAX_BOOKING_CHILD_ROWS) {
    fail(
      `Booking line materials exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
    );
  }
  return distinctCount;
}
async function countBookingMaterialRowsExcludingLine(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
  excludeLineId: Id<"bookingLines">,
): Promise<number> {
  const lines = assertBoundedRows(
    await ctx.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
      .take(MAX_BOOKING_CHILD_ROWS + 1),
    MAX_BOOKING_CHILD_ROWS,
    "Booking lines for booking",
  );
  let total = 0;
  for (const line of lines) {
    if (line._id === excludeLineId) continue;
    if (line.organizationId !== booking.organizationId) continue;
    const rows = assertBoundedRows(
      await ctx.db
        .query("bookingMaterials")
        .withIndex("by_line", (q) => q.eq("bookingLineId", line._id))
        .take(MAX_BOOKING_CHILD_ROWS + 1),
      MAX_BOOKING_CHILD_ROWS,
      "Booking materials for line",
    );
    total += rows.filter(
      (row) => row.organizationId === booking.organizationId,
    ).length;
    if (total > MAX_BOOKING_CHILD_ROWS) return total;
  }
  return total;
}
async function loadEventTypeForBooking(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<Doc<"eventTypes"> | null> {
  if (!booking.eventTypeId) return null;
  return await getEventTypeById(ctx, {
    organizationId: booking.organizationId,
    eventTypeId: booking.eventTypeId,
  });
}
async function validateResourceForLine(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    bookingId?: Id<"bookings">;
    bookingOccurrenceId?: Id<"occurrences">;
    eventTypeId: Id<"eventTypes"> | undefined;
    resourceId: Id<"catalogResources">;
    startsAt: number;
    endsAt: number;
    quantity: number;
    excludeLineId?: Id<"bookingLines">;
  },
): Promise<void> {
  const resource = await loadAvailableResource(ctx, {
    organizationId: args.organizationId,
    resourceId: args.resourceId,
  });
  if (args.eventTypeId) {
    const joinScan = await listEventTypeResourceDocs(ctx, {
      eventTypeId: args.eventTypeId,
    });
    if (joinScan.truncated) {
      fail("Too many event type resources to validate resource availability");
    }
    if (
      joinScan.rows.length > 0 &&
      !joinScan.rows.some((join) => join.resourceId === args.resourceId)
    ) {
      fail("Resource is not available for this service.");
    }
  }
  const occurrence =
    args.bookingOccurrenceId !== undefined
      ? await getOccurrenceById(ctx, {
          organizationId: args.organizationId,
          occurrenceId: args.bookingOccurrenceId,
        })
      : null;
  const activeOccurrence =
    occurrence?.status === "scheduled" &&
    occurrence.resourceIds.includes(resource._id)
      ? occurrence
      : null;
  const occupancy = await loadResourceOccupancy(ctx, {
    organizationId: args.organizationId,
    resourceId: resource._id,
    windowStart: args.startsAt,
    windowEnd: args.endsAt,
    ...(args.excludeLineId !== undefined
      ? { excludeLineId: args.excludeLineId }
      : {}),
    ownedOccurrence:
      activeOccurrence !== null
        ? {
            _id: activeOccurrence._id,
            startsAt: activeOccurrence.startsAt,
            endsAt: activeOccurrence.endsAt,
          }
        : null,
  });
  const candidateCredit =
    activeOccurrence !== null &&
    args.bookingId !== undefined &&
    !occupancy.creditedBookings.has(args.bookingId) &&
    args.startsAt === activeOccurrence.startsAt &&
    args.endsAt === activeOccurrence.endsAt &&
    args.quantity > 0
      ? 1
      : 0;
  assertResourceCapacityFits(
    resource,
    [...occupancy.lines, ...occupancy.occurrences],
    args.startsAt,
    args.endsAt,
    Math.max(0, args.quantity - candidateCredit),
  );
}
function lineKind(line: Doc<"bookingLines">): "flat" | "time" {
  if (line.kind === "flat" || line.kind === "time") return line.kind;
  return line.unitName !== "unit" || line.rateCents > 0 ? "time" : "flat";
}
function throwAggregateOverflow(error: unknown, message: string): never {
  if (
    error instanceof Error &&
    error.message.includes("exceeds safe integer range")
  ) {
    fail(message);
  }
  throw error;
}
async function committedPaymentNetCents(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<number> {
  try {
    return await sumCommittedPaymentsByBooking(ctx, {
      bookingId: booking._id,
      organizationId: booking.organizationId,
    });
  } catch (error) {
    return throwAggregateOverflow(
      error,
      "Committed payment net exceeds safe integer range",
    );
  }
}
async function reservedIntentCentsForBooking(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<number> {
  try {
    return await loadReservedIntentCents(ctx, {
      bookingId: booking._id,
      organizationId: booking.organizationId,
      now: Date.now(),
    });
  } catch (error) {
    return throwAggregateOverflow(
      error,
      "reserved payment intents exceeds safe integer range",
    );
  }
}
async function recomputeBookingTotal(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<number> {
  const lines = assertBoundedRows(
    await ctx.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
      .take(MAX_BOOKING_CHILD_ROWS + 1),
    MAX_BOOKING_CHILD_ROWS,
    "Booking lines for total recomputation",
  );
  const total = lines.reduce(
    (sum, line) => safeAddCents(sum, line.lineTotalCents, "booking total"),
    0,
  );
  if (!Number.isSafeInteger(total) || total < 0) {
    fail("Booking total exceeds safe integer range");
  }
  const committed = await committedPaymentNetCents(ctx, booking);
  const reserved = await reservedIntentCentsForBooking(ctx, booking);
  let floor = Math.max(booking.totalPaidCents, committed);
  if (reserved > 0) {
    floor = Math.max(
      floor,
      safeAddCents(Math.max(0, committed), reserved, "reserved payment floor"),
    );
  }
  if (total < floor) {
    fail(
      "Booking total cannot be less than the amount already paid or reserved",
    );
  }
  await ctx.db.patch("bookings", booking._id, { totalCents: total });
  return total;
}
async function adjustAllocatedMaterial(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
  materialId: Id<"catalogMaterials">,
  oldQuantityMilli: number,
  newQuantityMilli: number,
  actorProfileId: Id<"userProfile">,
): Promise<void> {
  if (oldQuantityMilli === newQuantityMilli) return;
  const material = await getMaterialById(ctx, {
    organizationId: booking.organizationId,
    materialId,
  });
  if (!material) fail("Material not found in this organization");
  const finalRef = await stockReference(
    ctx,
    materialId,
    `booking:${booking._id}:material:${materialId}`,
  );
  const deltaMilli = oldQuantityMilli - newQuantityMilli;
  await applyStockDelta(ctx, {
    material,
    deltaMilli,
    reason: deltaMilli < 0 ? "usage" : "restore",
    actorProfileId,
    referenceId: `${finalRef}:${deltaMilli < 0 ? "allocate" : "release"}`,
  });
}
async function auditLineMutation(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    action: string;
    lineId: Id<"bookingLines">;
    details: string;
  },
): Promise<void> {
  await writeBookingAudit(
    ctx,
    args.organizationId,
    args.actorProfileId,
    args.action,
    "bookingLine",
    args.lineId,
    args.details,
  );
}
export async function addBookingLine(
  ctx: WriteCtx,
  args: AddBookingLineArgs,
): Promise<BookingLineResult> {
  const booking = await loadBooking(ctx, args.bookingId, args.organizationId);
  assertBookingLinesEditable(booking);
  assertLineWindow(args.startsAt, args.endsAt, BOOKING_LINE_WINDOW_OPTIONS);
  assertNotPast(args.startsAt, args.allowPastBooking);
  const existingLines = assertBoundedRows(
    await ctx.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
      .take(MAX_BOOKING_CHILD_ROWS + 1),
    MAX_BOOKING_CHILD_ROWS,
    "Booking lines for booking",
  );
  if (existingLines.length >= MAX_BOOKING_CHILD_ROWS) {
    fail(`Booking lines exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`);
  }
  const eventType = await loadEventTypeForBooking(ctx, booking);
  if (!eventType?.priceBookId) {
    fail("Booking requires an event type with an active price book");
  }
  const priceBook = await loadBookingPriceBook(ctx, {
    organizationId: args.organizationId,
    priceBookId: eventType.priceBookId,
    pricingVariant: booking.pricingVariant,
    requireActive: false,
  });
  const resourceId = args.resourceId ?? undefined;
  if (resourceId) {
    await validateResourceForLine(ctx, {
      organizationId: args.organizationId,
      bookingId: booking._id,
      bookingOccurrenceId: booking.occurrenceId,
      eventTypeId: eventType._id,
      resourceId,
      startsAt: args.startsAt,
      endsAt: args.endsAt,
      quantity: 1,
    });
  }
  const durationMs = args.endsAt - args.startsAt;
  let setupFeeCents: number;
  let timeCostCents = 0;
  let rateCents = 0;
  let unitName = "unit";
  if (priceBook.kernelItem.kind === "time") {
    const terms = timeTermsForSelection(priceBook);
    rateCents = terms.rateCents;
    unitName = terms.unitName;
    setupFeeCents =
      booking.fulfillmentMode === "self-service"
        ? 0
        : requireSafeCents(terms.setupFeeCents, "setupFeeCents");
    timeCostCents = timeCostCentsFor({ rateCents, unitName, durationMs });
  } else {
    setupFeeCents = requireSafeCents(
      flatAmountForSelection(priceBook),
      "amountCents",
    );
  }
  const lineTotalCents = safeAddCents(
    safeAddCents(setupFeeCents, timeCostCents, "lineTotalCents"),
    0,
    "lineTotalCents",
  );
  const lineId = await ctx.db.insert("bookingLines", {
    organizationId: args.organizationId,
    bookingId: booking._id,
    itemId: priceBook.primaryItemId,
    variantName: priceBook.normalizedVariant ?? undefined,
    kind: priceBook.kernelItem.kind,
    description: eventType.name,
    startsAt: args.startsAt,
    endsAt: args.endsAt,
    resourceId,
    quantity: 1,
    setupFeeCents,
    timeCostCents,
    materialCostCents: 0,
    lineTotalCents,
    rateCents,
    unitName,
    durationMinutes: durationMs / 60_000,
  });
  await assertServiceBookingResourceCoverage(ctx, booking);
  const totalCents = await recomputeBookingTotal(ctx, booking);
  await auditLineMutation(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "bookingLine.added",
    lineId,
    details: `booking=${booking._id} total=${totalCents}`,
  });
  const line = await ctx.db.get("bookingLines", lineId);
  if (!line) fail("Booking line insert failed");
  return { ...line, lineId: line._id };
}
export async function updateBookingLine(
  ctx: WriteCtx,
  args: UpdateBookingLineArgs,
): Promise<BookingLineResult> {
  const booking = await loadBooking(ctx, args.bookingId, args.organizationId);
  assertBookingLinesEditable(booking);
  const line = await loadEditableBookingLine(ctx, booking, args.lineId);
  const quantity = requirePositiveQuantity(line.quantity);
  const nextStartsAt = args.startsAt ?? line.startsAt;
  const nextEndsAt = args.endsAt ?? line.endsAt;
  const windowChanged =
    nextStartsAt !== line.startsAt || nextEndsAt !== line.endsAt;
  const resourceChanged =
    args.resourceId !== undefined &&
    (args.resourceId ?? undefined) !== line.resourceId;
  if (!windowChanged && !resourceChanged) return { ...line, lineId: line._id };
  assertLineWindow(nextStartsAt, nextEndsAt, BOOKING_LINE_WINDOW_OPTIONS);
  if (windowChanged) assertNotPast(nextStartsAt, args.allowPastBooking);
  const occupancyRows = await listOccupancyRowsForSourceLine(
    ctx,
    args.organizationId,
    booking._id,
    line._id,
  );
  if (occupancyRows.length > 0 && resourceChanged) {
    fail(
      "Cannot change the resource of a line with attached resource occupancy rows",
    );
  }
  if (windowChanged) {
    for (const occupancyRow of occupancyRows) {
      if (!occupancyRow.resourceId) {
        fail("Internal resource occupancy row is missing its resource");
      }
      await validateResourceForLine(ctx, {
        organizationId: args.organizationId,
        bookingId: booking._id,
        bookingOccurrenceId: booking.occurrenceId,
        eventTypeId: booking.eventTypeId,
        resourceId: occupancyRow.resourceId,
        startsAt: nextStartsAt,
        endsAt: nextEndsAt,
        quantity: occupancyRow.quantity,
        excludeLineId: occupancyRow._id,
      });
    }
  }
  const nextResourceId =
    args.resourceId === undefined
      ? line.resourceId
      : (args.resourceId ?? undefined);
  if (nextResourceId && (resourceChanged || windowChanged)) {
    await validateResourceForLine(ctx, {
      organizationId: args.organizationId,
      bookingId: booking._id,
      bookingOccurrenceId: booking.occurrenceId,
      eventTypeId: booking.eventTypeId,
      resourceId: nextResourceId,
      startsAt: nextStartsAt,
      endsAt: nextEndsAt,
      quantity: line.quantity,
      excludeLineId: line._id,
    });
  }
  const durationMs = nextEndsAt - nextStartsAt;
  let timeCostCents = line.timeCostCents;
  if (windowChanged && lineKind(line) === "time") {
    const perUnitTime = timeCostCentsFor({
      rateCents: line.rateCents,
      unitName: line.unitName,
      durationMs,
    });
    timeCostCents = requireSafeCents(
      safeMulCents(perUnitTime, quantity, "timeCostCents"),
      "timeCostCents",
    );
  }
  const lineTotalCents = safeAddCents(
    safeAddCents(line.setupFeeCents, timeCostCents, "lineTotalCents"),
    line.materialCostCents,
    "lineTotalCents",
  );
  await ctx.db.patch("bookingLines", line._id, {
    startsAt: nextStartsAt,
    endsAt: nextEndsAt,
    resourceId: nextResourceId,
    durationMinutes: durationMs / 60_000,
    setupFeeCents: line.setupFeeCents,
    timeCostCents,
    lineTotalCents,
  });
  for (const occupancyRow of occupancyRows) {
    await ctx.db.patch("bookingLines", occupancyRow._id, {
      startsAt: nextStartsAt,
      endsAt: nextEndsAt,
    });
  }
  await assertServiceBookingResourceCoverage(ctx, booking);
  const totalCents = await recomputeBookingTotal(ctx, booking);
  await auditLineMutation(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "bookingLine.updated",
    lineId: line._id,
    details: `booking=${booking._id} total=${totalCents}`,
  });
  const fresh = await ctx.db.get("bookingLines", line._id);
  if (!fresh) fail("Booking line vanished");
  return { ...fresh, lineId: fresh._id };
}
interface NewMaterialRow {
  materialId: Id<"catalogMaterials">;
  quantityMilli: number;
  unitPriceCents: number;
  costPerUnitCents: number | undefined;
  lineCostCents: number;
}
function computeManualPricingTerms(
  args: UpdateBookingLinePricingArgs,
  line: Doc<"bookingLines">,
  quantity: number,
) {
  const perUnitSetupFeeCents = requireSafeCents(
    args.setupFeeCents,
    "setupFeeCents",
  );
  const setupFeeCents = requireSafeCents(
    safeMulCents(perUnitSetupFeeCents, quantity, "setupFeeCents"),
    "setupFeeCents",
  );
  const inputRateCents = requireSafeCents(args.rateCents, "rateCents");
  if (lineKind(line) === "flat") {
    if (args.unitName !== "unit") {
      fail("Flat booking lines cannot use a time unit");
    }
    if (inputRateCents !== 0)
      fail("Flat booking lines cannot have a time rate");
    return { setupFeeCents, rateCents: 0, unitName: "unit", timeCostCents: 0 };
  }
  const perUnitTimeCostCents = timeCostCentsFor({
    rateCents: inputRateCents,
    unitName: args.unitName,
    durationMs: line.endsAt - line.startsAt,
  });
  const timeCostCents = requireSafeCents(
    safeMulCents(perUnitTimeCostCents, quantity, "timeCostCents"),
    "timeCostCents",
  );
  return {
    setupFeeCents,
    rateCents: inputRateCents,
    unitName: args.unitName,
    timeCostCents,
  };
}
async function loadBoundedLineMaterials(
  ctx: Pick<MutationCtx, "db">,
  lineId: Id<"bookingLines">,
  overflowMessage: string,
): Promise<Array<Doc<"bookingMaterials">>> {
  return assertBoundedRows(
    await ctx.db
      .query("bookingMaterials")
      .withIndex("by_line", (q) => q.eq("bookingLineId", lineId))
      .take(MAX_BOOKING_CHILD_ROWS + 1),
    MAX_BOOKING_CHILD_ROWS,
    overflowMessage,
  );
}
function sumMaterialQuantities(
  rows: ReadonlyArray<
    Pick<Doc<"bookingMaterials">, "materialId" | "quantityMilli">
  >,
): Map<Id<"catalogMaterials">, number> {
  const quantities = new Map<Id<"catalogMaterials">, number>();
  for (const row of rows) {
    quantities.set(
      row.materialId,
      (quantities.get(row.materialId) ?? 0) + row.quantityMilli,
    );
  }
  return quantities;
}
async function buildNewMaterialRows(
  ctx: WriteCtx,
  organizationId: Id<"organizations">,
  materialsUsed: ReadonlyArray<{
    materialId: Id<"catalogMaterials">;
    quantityMilli: number;
  }>,
): Promise<{
  rows: Array<NewMaterialRow>;
  distinctCount: number;
  materialCostCents: number;
}> {
  const distinctCount = assertDistinctLineMaterialsWithinCap(materialsUsed);
  const seen = new Set<Id<"catalogMaterials">>();
  const rows: Array<NewMaterialRow> = [];
  let materialTotal = 0;
  for (const entry of materialsUsed) {
    if (seen.has(entry.materialId)) fail("Duplicate material in materialsUsed");
    seen.add(entry.materialId);
    const quantityMilli = requireSafeCents(
      entry.quantityMilli,
      "quantityMilli",
    );
    const material = await getMaterialById(ctx, {
      organizationId,
      materialId: entry.materialId,
    });
    if (!material) fail("Material not found in this organization");
    const unitPriceCents = requireSafeCents(
      material.unitPriceCents ?? 0,
      "unitPriceCents",
    );
    const product = safeMulCents(
      unitPriceCents,
      quantityMilli,
      "material cost",
    );
    const lineCostCents = safeMoneyCall(() =>
      mulDivRoundHalfUp(product, 1, 1000),
    );
    if (!Number.isSafeInteger(lineCostCents) || lineCostCents < 0) {
      fail("lineCostCents exceeds safe integer range");
    }
    materialTotal = safeAddCents(
      materialTotal,
      lineCostCents,
      "materialCostCents",
    );
    rows.push({
      materialId: material._id,
      quantityMilli,
      unitPriceCents,
      costPerUnitCents: material.costPerUnitCents,
      lineCostCents,
    });
  }
  return {
    rows,
    distinctCount,
    materialCostCents: requireSafeCents(materialTotal, "materialCostCents"),
  };
}
function materialQuantitiesChanged(
  oldQuantities: ReadonlyMap<Id<"catalogMaterials">, number>,
  newQuantities: ReadonlyMap<Id<"catalogMaterials">, number>,
): boolean {
  if (oldQuantities.size !== newQuantities.size) return true;
  for (const [id, oldQuantity] of oldQuantities) {
    if (newQuantities.get(id) !== oldQuantity) return true;
  }
  return false;
}
export async function updateBookingLinePricing(
  ctx: WriteCtx,
  args: UpdateBookingLinePricingArgs,
): Promise<UpdateBookingLinePricingResult> {
  const booking = await loadBooking(ctx, args.bookingId, args.organizationId);
  assertBookingLinesEditable(booking);
  const line = await loadEditableBookingLine(ctx, booking, args.lineId);
  const quantity = requirePositiveQuantity(line.quantity);
  const terms = computeManualPricingTerms(args, line, quantity);
  const existingMaterials = await loadBoundedLineMaterials(
    ctx,
    line._id,
    "Booking materials for line pricing",
  );
  const oldQuantities = sumMaterialQuantities(existingMaterials);
  let materialCostCents = existingMaterials.reduce(
    (sum, row) => safeAddCents(sum, row.lineCostCents, "materialCostCents"),
    0,
  );
  let newRows: Array<NewMaterialRow> | null = null;
  let distinctNewMaterialCount: number | null = null;
  if (args.materialsUsed !== undefined) {
    const built = await buildNewMaterialRows(
      ctx,
      args.organizationId,
      args.materialsUsed,
    );
    newRows = built.rows;
    distinctNewMaterialCount = built.distinctCount;
    materialCostCents = built.materialCostCents;
  }
  if (newRows !== null && distinctNewMaterialCount !== null) {
    const otherMaterialRows = await countBookingMaterialRowsExcludingLine(
      ctx,
      booking,
      line._id,
    );
    if (otherMaterialRows + distinctNewMaterialCount > MAX_BOOKING_CHILD_ROWS) {
      fail(
        `Booking material rows exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
      );
    }
  }
  const newQuantities = new Map<Id<"catalogMaterials">, number>();
  if (newRows) {
    for (const row of newRows) {
      newQuantities.set(row.materialId, row.quantityMilli);
    }
  } else {
    for (const [id, qty] of oldQuantities) newQuantities.set(id, qty);
  }
  const materialsChanged =
    newRows !== null && materialQuantitiesChanged(oldQuantities, newQuantities);
  if (booking.stockConsumed && materialsChanged) {
    fail("Cannot change materials after stock has been consumed");
  }
  if (materialsChanged && booking.stockAllocated && !booking.stockConsumed) {
    const ids = new Set<Id<"catalogMaterials">>([
      ...oldQuantities.keys(),
      ...newQuantities.keys(),
    ]);
    for (const materialId of ids) {
      await adjustAllocatedMaterial(
        ctx,
        booking,
        materialId,
        oldQuantities.get(materialId) ?? 0,
        newQuantities.get(materialId) ?? 0,
        args.actorProfileId,
      );
    }
  }
  const lineTotalCents = safeAddCents(
    safeAddCents(terms.setupFeeCents, terms.timeCostCents, "lineTotalCents"),
    materialCostCents,
    "lineTotalCents",
  );
  if (newRows) {
    for (const row of existingMaterials) {
      await ctx.db.delete("bookingMaterials", row._id);
    }
    for (const row of newRows) {
      await ctx.db.insert("bookingMaterials", {
        organizationId: args.organizationId,
        bookingLineId: line._id,
        materialId: row.materialId,
        quantityMilli: row.quantityMilli,
        unitPriceCents: row.unitPriceCents,
        costPerUnitCents: row.costPerUnitCents,
        lineCostCents: row.lineCostCents,
      });
    }
  }
  await ctx.db.patch("bookingLines", line._id, {
    setupFeeCents: terms.setupFeeCents,
    rateCents: terms.rateCents,
    unitName: terms.unitName,
    timeCostCents: terms.timeCostCents,
    materialCostCents,
    lineTotalCents,
  });
  const totalCents = await recomputeBookingTotal(ctx, booking);
  await auditLineMutation(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "bookingLine.pricingUpdated",
    lineId: line._id,
    details: `booking=${booking._id} lineTotal=${lineTotalCents} total=${totalCents}`,
  });
  const fresh = await ctx.db.get("bookingLines", line._id);
  if (!fresh) fail("Booking line vanished");
  const freshMaterials = await loadBoundedLineMaterials(
    ctx,
    line._id,
    "Booking materials for line pricing result",
  );
  return { ...fresh, lineId: fresh._id, materials: freshMaterials, totalCents };
}
export async function deleteBookingLine(
  ctx: WriteCtx,
  args: DeleteBookingLineArgs,
): Promise<DeleteBookingLineResult> {
  const booking = await loadBooking(ctx, args.bookingId, args.organizationId);
  assertBookingLinesEditable(booking);
  const line = await loadEditableBookingLine(ctx, booking, args.lineId);
  const occupancyRows = await listOccupancyRowsForSourceLine(
    ctx,
    args.organizationId,
    booking._id,
    line._id,
  );
  const materialRows = await loadBoundedLineMaterials(
    ctx,
    line._id,
    "Booking materials for line deletion",
  );
  if (booking.stockAllocated && !booking.stockConsumed) {
    for (const row of materialRows) {
      if (row.quantityMilli <= 0) continue;
      const material = await getMaterialById(ctx, {
        organizationId: booking.organizationId,
        materialId: row.materialId,
      });
      if (!material) continue;
      const finalRef = await stockReference(
        ctx,
        row.materialId,
        `booking:${booking._id}:material:${row.materialId}`,
      );
      await applyStockDelta(ctx, {
        material,
        deltaMilli: row.quantityMilli,
        reason: "restore",
        actorProfileId: args.actorProfileId,
        referenceId: `${finalRef}:release`,
      });
    }
  }
  for (const row of materialRows) {
    await ctx.db.delete("bookingMaterials", row._id);
  }
  for (const occupancyRow of occupancyRows) {
    await ctx.db.delete("bookingLines", occupancyRow._id);
  }
  await ctx.db.delete("bookingLines", line._id);
  await assertServiceBookingResourceCoverage(ctx, booking);
  const totalCents = await recomputeBookingTotal(ctx, booking);
  await auditLineMutation(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "bookingLine.deleted",
    lineId: line._id,
    details: `booking=${booking._id} total=${totalCents}`,
  });
  return { deleted: true, totalCents };
}
