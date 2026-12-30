// Bookings line domain service: owns bookingLines/bookingMaterials table
// access and business rules (frozen line quotes, manual line pricing, invoice
// total = sum of lines with paid/reserved floor, terminal and stock-consumed
// guards, resource capacity/availability validation, allocated-material stock
// deltas, and audit rows). Convex endpoints in ../lines.ts stay thin
// authz/validator wrappers over these functions; other domains should call the
// exported source helpers instead of reading or writing bookingLines/
// bookingMaterials directly.
//
// Cross-domain reads/writes (catalog resources/materials/stock, event
// types/joins/occurrences) route through the catalog and events service APIs;
// bookings/bookingLines/bookingMaterials and same-domain payment tables remain
// owned here.
import { ConvexError } from "convex/values";
import {
  canFitQuantity,
  type QuantifiedWindow,
} from "../../../shared/availability";
import { mulDivRoundHalfUp } from "../../../shared/money";
import { MS_PER_DAY } from "../../../shared/primitives";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import {
  applyStockDelta,
  getMaterialById,
  getResourceById,
} from "../../catalog/service";
import {
  getEventTypeById,
  getOccurrenceById,
  listEventTypeResourceDocs,
  listOccurrenceDocsByOrgWindow,
} from "../../events/service";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import {
  assertEpochMs,
  resolveScanLimit,
  resolveSortOrder,
  sliceLookaheadPage,
} from "../../lib/invariants";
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

const MAX_CAPACITY_WINDOWS = 1000;
const MAX_BOOKING_LINE_SCAN = 2000;
const MAX_BOOKING_MATERIAL_SCAN = 2000;
const TERMINAL_BOOKING_STATUSES = new Set<Doc<"bookings">["status"]>([
  "completed",
  "paid",
  "claimed",
  "cancelled",
  "rejected",
]);

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type WriteCtx = Pick<MutationCtx, "db">;

/** Booking line row plus the compatibility `lineId` alias. */
export type BookingLineResult = Doc<"bookingLines"> & {
  lineId: Id<"bookingLines">;
};

/** Args for adding a frozen-quoted booking line. */
export interface AddBookingLineArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  bookingId: Id<"bookings">;
  startsAt: number;
  endsAt: number;
  resourceId?: Id<"catalogResources"> | null;
  allowPastBooking?: boolean;
}

/** Args for updating a booking line's time window or resource. */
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

/** Args for manually repricing a booking line and its material rows. */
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

/** Result of repricing a booking line, including its fresh material rows. */
export type UpdateBookingLinePricingResult = BookingLineResult & {
  materials: Array<Doc<"bookingMaterials">>;
  totalCents: number;
};

/** Args for deleting a booking line and releasing allocated stock. */
export interface DeleteBookingLineArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  bookingId: Id<"bookings">;
  lineId: Id<"bookingLines">;
}

/** Result of deleting a booking line with the recomputed booking total. */
export interface DeleteBookingLineResult {
  deleted: true;
  totalCents: number;
}

/**
 * Load a booking line by id scoped to an organization.
 *
 * Returns `null` when the line does not exist or belongs to another
 * organization. Cross-domain callers should use this source helper instead of
 * reading the `bookingLines` table directly.
 */
export async function getBookingLineById(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    lineId: Id<"bookingLines">;
  },
): Promise<Doc<"bookingLines"> | null> {
  const line = await ctx.db.get("bookingLines", args.lineId);
  if (!line || line.organizationId !== args.organizationId) {
    return null;
  }
  return line;
}

function assertEditablePricedLine(line: Doc<"bookingLines">): void {
  if (line.occupancySourceLineId !== undefined) {
    throw new ConvexError(
      "Internal resource occupancy rows cannot be edited directly",
    );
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
    throw new ConvexError("Booking line not found for this booking");
  }
  assertEditablePricedLine(line);
  return line;
}

async function listOccupancyRowsForSourceLine(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    sourceLineId: Id<"bookingLines">;
  },
): Promise<Array<Doc<"bookingLines">>> {
  const raw = await ctx.db
    .query("bookingLines")
    .withIndex("by_occupancy_source", (q) =>
      q.eq("occupancySourceLineId", args.sourceLineId),
    )
    .take(MAX_BOOKING_CHILD_ROWS + 1);
  const { rows, truncated } = sliceLookaheadPage(raw, MAX_BOOKING_CHILD_ROWS);
  if (truncated) {
    throw new ConvexError(
      `Booking resource occupancy rows exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
    );
  }
  return rows.filter(
    (row) =>
      row.organizationId === args.organizationId &&
      row.bookingId === args.bookingId,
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
    throw new ConvexError(
      "Too many booking lines to validate service resource coverage",
    );
  }
  assertAttachedResourcesCovered(
    attachedResourceIds,
    coverageFromLines(linesScan.rows, booking.organizationId),
  );
}

/**
 * List raw booking line rows for a booking scoped to an organization, in
 * creation/index order. Cross-domain callers should use this source helper
 * instead of querying the `bookingLines` table directly.
 */
export async function listBookingLinesByBooking(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
  },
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

function resolveLineWindowBounds(args: {
  rangeStart?: number;
  rangeEndExclusive?: number;
  window?: { startTime: number; endTime: number };
}): {
  rangeStart: number | undefined;
  rangeEndExclusive: number | undefined;
} {
  const rangeStart = args.rangeStart ?? args.window?.startTime;
  const rangeEndExclusive = args.rangeEndExclusive ?? args.window?.endTime;
  if (rangeStart !== undefined) {
    assertEpochMs(rangeStart, "rangeStart");
  }
  if (rangeEndExclusive !== undefined) {
    assertEpochMs(rangeEndExclusive, "rangeEndExclusive");
  }
  if (
    rangeStart !== undefined &&
    rangeEndExclusive !== undefined &&
    rangeStart >= rangeEndExclusive
  ) {
    throw new ConvexError("rangeStart must be before rangeEndExclusive");
  }
  return { rangeStart, rangeEndExclusive };
}

/** Arguments for {@link listBookingLineDocsByBooking}. */
export interface ListBookingLineDocsByBookingArgs {
  bookingId: Id<"bookings">;
  /** When provided, rows are filtered to this organization. */
  organizationId?: Id<"organizations">;
  /** Sort direction over the queried index; defaults to ascending. */
  order?: "asc" | "desc";
  /** Requested row cap in `[1, ${MAX_BOOKING_LINE_SCAN}]`; defaults to max. */
  limit?: number;
}

/**
 * Bounded raw booking line doc scan for one booking through `by_booking`,
 * optionally organization-filtered. Returns `{ rows, truncated }` with the
 * standard cap contract so callers can fail closed with their own messages.
 * Cross-domain callers should use this helper instead of querying
 * `bookingLines` directly.
 */
export async function listBookingLineDocsByBooking(
  ctx: DbCtx,
  args: ListBookingLineDocsByBookingArgs,
): Promise<{ rows: Array<Doc<"bookingLines">>; truncated: boolean }> {
  const limit = resolveScanLimit(args.limit, MAX_BOOKING_LINE_SCAN);
  const order = resolveSortOrder(args.order);
  const raw = await ctx.db
    .query("bookingLines")
    .withIndex("by_booking", (q) => q.eq("bookingId", args.bookingId))
    .order(order)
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

/** Arguments for {@link listBookingLineDocsByOrgWindow}. */
export interface ListBookingLineDocsByOrgWindowArgs {
  organizationId: Id<"organizations">;
  /** Inclusive lower bound on startsAt (`startsAt >= rangeStart`). */
  rangeStart?: number;
  /** Exclusive upper bound on startsAt (`startsAt < rangeEndExclusive`). */
  rangeEndExclusive?: number;
  /** Alternative inclusive-start/exclusive-end window object. */
  window?: { startTime: number; endTime: number };
  /** Sort direction over startsAt; defaults to ascending index order. */
  order?: "asc" | "desc";
  /** Requested row cap in `[1, ${MAX_BOOKING_LINE_SCAN}]`; defaults to max. */
  limit?: number;
}

/**
 * Bounded raw booking line doc scan for an organization over a `startsAt`
 * window through `by_org_start`. Bounds are inclusive `rangeStart` and
 * exclusive `rangeEndExclusive`. Returns `{ rows, truncated }` so callers can
 * surface truncation or fail closed. Cross-domain callers (calendar, admin
 * inbox, availability, reporting) should use this instead of querying
 * `bookingLines` directly.
 */
export async function listBookingLineDocsByOrgWindow(
  ctx: DbCtx,
  args: ListBookingLineDocsByOrgWindowArgs,
): Promise<{ rows: Array<Doc<"bookingLines">>; truncated: boolean }> {
  const limit = resolveScanLimit(args.limit, MAX_BOOKING_LINE_SCAN);
  const order = resolveSortOrder(args.order);
  const { rangeStart, rangeEndExclusive } = resolveLineWindowBounds(args);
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
    .order(order)
    .take(limit + 1);
  return sliceLookaheadPage(raw, limit);
}

/** Arguments for {@link listBookingLineDocsByResourceWindow}. */
export interface ListBookingLineDocsByResourceWindowArgs {
  organizationId: Id<"organizations">;
  resourceId: Id<"catalogResources">;
  /** Inclusive lower bound on startsAt (`startsAt >= rangeStart`). */
  rangeStart?: number;
  /** Exclusive upper bound on startsAt (`startsAt < rangeEndExclusive`). */
  rangeEndExclusive?: number;
  /** Alternative inclusive-start/exclusive-end window object. */
  window?: { startTime: number; endTime: number };
  /** Sort direction over startsAt; defaults to ascending index order. */
  order?: "asc" | "desc";
  /** Requested row cap in `[1, ${MAX_BOOKING_LINE_SCAN}]`; defaults to max. */
  limit?: number;
}

/**
 * Bounded raw booking line doc scan for one resource over an optional
 * `startsAt` window through `by_resource_start`, filtered to rows owned by
 * `organizationId`. Returns `{ rows, truncated }`. Used by resource capacity
 * and delete guards; cross-domain callers should not query `bookingLines`
 * directly.
 */
export async function listBookingLineDocsByResourceWindow(
  ctx: DbCtx,
  args: ListBookingLineDocsByResourceWindowArgs,
): Promise<{ rows: Array<Doc<"bookingLines">>; truncated: boolean }> {
  const limit = resolveScanLimit(args.limit, MAX_BOOKING_LINE_SCAN);
  const order = resolveSortOrder(args.order);
  const { rangeStart, rangeEndExclusive } = resolveLineWindowBounds(args);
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
    .order(order)
    .take(limit + 1);
  const { rows, truncated } = sliceLookaheadPage(raw, limit);
  return {
    rows: rows.filter((line) => line.organizationId === args.organizationId),
    truncated,
  };
}

/** Alias for {@link listBookingLineDocsByResourceWindow}. */
export const listBookingLinesByResourceWindow =
  listBookingLineDocsByResourceWindow;

/** Arguments for {@link listActiveBookingLinesForResourceWindow}. */
export interface ListActiveBookingLinesForResourceWindowArgs {
  organizationId: Id<"organizations">;
  resourceId: Id<"catalogResources">;
  /** Inclusive lower bound on startsAt (`startsAt >= rangeStart`). */
  rangeStart?: number;
  /** Exclusive upper bound on startsAt (`startsAt < rangeEndExclusive`). */
  rangeEndExclusive?: number;
  /** Alternative inclusive-start/exclusive-end window object. */
  window?: { startTime: number; endTime: number };
  /** Line ids to omit while scanning (still counted toward the scan cap). */
  excludeLineIds?:
    | ReadonlySet<Id<"bookingLines">>
    | ReadonlyArray<Id<"bookingLines">>;
  /** Sort direction over startsAt; defaults to ascending index order. */
  order?: "asc" | "desc";
  /** Requested row cap in `[1, ${MAX_BOOKING_LINE_SCAN}]`; defaults to max. */
  limit?: number;
}

/**
 * Active booking line rows (organization-owned, with an existing
 * organization-owned booking that is neither `cancelled` nor `rejected`)
 * occupying a resource, window-scoped via `by_resource_start`. Returns
 * `{ rows, truncated }`; callers fail closed when `truncated` is true. Used by
 * events occurrence/reschedule validation and catalog resource capacity/delete
 * guards instead of direct `bookingLines` queries.
 */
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
    if (!active) continue;
    rows.push(line);
  }
  return { rows, truncated: scan.truncated };
}

type ReschedulableLine = Pick<
  Doc<"bookingLines">,
  "_id" | "organizationId" | "bookingId" | "startsAt" | "endsAt" | "unitName"
>;

/** Arguments for {@link moveBookingLinesForOccurrenceReschedule}. */
export interface MoveBookingLinesForOccurrenceRescheduleArgs {
  organizationId: Id<"organizations">;
  /** New inclusive start timestamp for the moved lines. */
  startsAt: number;
  /** New exclusive end timestamp for the moved lines. */
  endsAt: number;
  /** Explicit line ids to move (e.g. lines already validated by caller). */
  lineIds?: ReadonlyArray<Id<"bookingLines">>;
  /** Explicit pre-loaded line docs to move (same-org active occurrence lines). */
  movingLines?: ReadonlyArray<ReschedulableLine>;
  /** Resolve linked active-booking lines matching the previous window. */
  occurrenceId?: Id<"occurrences">;
  previousStartsAt?: number;
  previousEndsAt?: number;
}

function validateExplicitMovingLines(
  organizationId: Id<"organizations">,
  lines: ReadonlyArray<ReschedulableLine>,
): Array<ReschedulableLine> {
  for (const line of lines) {
    if (line.organizationId !== organizationId) {
      throw new ConvexError("Booking line not found in this organization");
    }
  }
  return [...lines];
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
      throw new ConvexError("Booking line not found in this organization");
    }
    resolved.push(line);
  }
  return resolved;
}

async function loadOccurrenceRescheduleLines(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    previousStartsAt: number;
    previousEndsAt: number;
  },
): Promise<Array<ReschedulableLine>> {
  const resolved: Array<ReschedulableLine> = [];
  const bookingsScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId: args.occurrenceId,
    organizationId: args.organizationId,
    limit: MAX_CAPACITY_WINDOWS,
  });
  if (bookingsScan.truncated) {
    throw new ConvexError(
      "Too many linked bookings to validate this occurrence update",
    );
  }
  for (const booking of bookingsScan.rows) {
    if (booking.status === "cancelled" || booking.status === "rejected") {
      continue;
    }
    const linesScan = await listBookingLineDocsByBooking(ctx, {
      bookingId: booking._id,
      organizationId: args.organizationId,
      limit: MAX_CAPACITY_WINDOWS,
    });
    if (linesScan.truncated) {
      throw new ConvexError(
        "Too many linked booking lines to validate this occurrence update",
      );
    }
    for (const line of linesScan.rows) {
      if (
        line.startsAt === args.previousStartsAt &&
        line.endsAt === args.previousEndsAt
      ) {
        resolved.push(line);
      }
    }
  }
  return resolved;
}

async function resolveRescheduleMovingLines(
  ctx: WriteCtx,
  args: MoveBookingLinesForOccurrenceRescheduleArgs,
): Promise<Array<ReschedulableLine>> {
  if (args.movingLines && args.movingLines.length > 0) {
    return validateExplicitMovingLines(args.organizationId, args.movingLines);
  }
  if (args.lineIds && args.lineIds.length > 0) {
    return await loadRescheduleLinesByIds(
      ctx,
      args.organizationId,
      args.lineIds,
    );
  }
  if (
    args.occurrenceId !== undefined &&
    args.previousStartsAt !== undefined &&
    args.previousEndsAt !== undefined
  ) {
    return await loadOccurrenceRescheduleLines(ctx, {
      organizationId: args.organizationId,
      occurrenceId: args.occurrenceId,
      previousStartsAt: args.previousStartsAt,
      previousEndsAt: args.previousEndsAt,
    });
  }
  return [];
}

function dedupeRescheduleLines(
  lines: ReadonlyArray<ReschedulableLine>,
): Array<ReschedulableLine> {
  const seen = new Set<Id<"bookingLines">>();
  const deduped: Array<ReschedulableLine> = [];
  for (const line of lines) {
    if (seen.has(line._id)) continue;
    seen.add(line._id);
    deduped.push(line);
  }
  return deduped;
}

async function patchRescheduleLines(
  ctx: WriteCtx,
  moving: ReadonlyArray<ReschedulableLine>,
  startsAt: number,
  endsAt: number,
): Promise<Array<Id<"bookingLines">>> {
  const durationMinutes = (endsAt - startsAt) / 60_000;
  const movedLineIds: Array<Id<"bookingLines">> = [];
  for (const line of moving) {
    await ctx.db.patch("bookingLines", line._id, {
      startsAt,
      endsAt,
      durationMinutes,
    });
    movedLineIds.push(line._id);
  }
  return movedLineIds;
}

/**
 * Eagerly move flat linked booking lines to an occurrence reschedule window.
 * Accepts explicit `lineIds`/`movingLines` (from occurrence validation) or
 * resolves them from `occurrenceId` + previous window via the booking read
 * helpers. Rejects time-based lines (which would silently lose their frozen
 * quote) before writing, patches `startsAt`/`endsAt`/`durationMinutes` on each
 * matching line, and returns the moved ids/count. No audit/total changes are
 * written here; occurrence reschedule owns its audit and flat totals stay the
 * same.
 */
export async function moveBookingLinesForOccurrenceReschedule(
  ctx: WriteCtx,
  args: MoveBookingLinesForOccurrenceRescheduleArgs,
): Promise<{ movedLineIds: Array<Id<"bookingLines">>; movedCount: number }> {
  assertLineWindow(args.startsAt, args.endsAt);
  const moving = dedupeRescheduleLines(
    await resolveRescheduleMovingLines(ctx, args),
  );
  if (moving.some((line) => line.unitName !== "unit")) {
    throw new ConvexError(
      "Cannot reschedule an occurrence with linked time-based bookings",
    );
  }
  const movedLineIds = await patchRescheduleLines(
    ctx,
    moving,
    args.startsAt,
    args.endsAt,
  );
  return { movedLineIds, movedCount: movedLineIds.length };
}

/** Arguments for {@link listBookingMaterialsByOrgMaterial}. */
export interface ListBookingMaterialsByOrgMaterialArgs {
  organizationId: Id<"organizations">;
  materialId: Id<"catalogMaterials">;
  /** Requested row cap in `[1, ${MAX_BOOKING_MATERIAL_SCAN}]`. */
  limit?: number;
}

/**
 * Bounded raw booking material row scan for one organization+material through
 * `by_org_material`. Returns `{ rows, truncated }`; catalog material delete
 * guards must fail closed when `truncated` is true. Cross-domain callers should
 * use this helper instead of querying `bookingMaterials` directly.
 */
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

/** Alias for {@link listBookingMaterialsByOrgMaterial}. */
export const listBookingMaterialDocsByOrgMaterial =
  listBookingMaterialsByOrgMaterial;

function assertBookingLinesEditable(booking: Doc<"bookings">): void {
  if (booking.stockConsumed) {
    throw new ConvexError(
      "Cannot modify booking lines after stock has been consumed",
    );
  }
  if (TERMINAL_BOOKING_STATUSES.has(booking.status)) {
    throw new ConvexError(
      `Cannot modify booking lines for a ${booking.status} booking`,
    );
  }
}

function requirePositiveQuantity(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ConvexError("Booking line quantity must be a positive integer");
  }
  return value;
}

function assertNotPast(startsAt: number, allowPastBooking?: boolean): void {
  if (!allowPastBooking && startsAt < Date.now()) {
    throw new ConvexError("Cannot book a date or time in the past.");
  }
}

/**
 * Distinct-material cardinality for a single line, capped at
 * `MAX_BOOKING_CHILD_ROWS` -- the same per-line bound the read paths enforce,
 * so a repriced line stays readable. Returns the distinct count (the rows
 * that would be inserted); duplicates are rejected by the caller.
 */
function assertDistinctLineMaterialsWithinCap(
  materials: ReadonlyArray<{ materialId: Id<"catalogMaterials"> }>,
): number {
  const distinctCount = new Set(materials.map((m) => m.materialId)).size;
  if (distinctCount > MAX_BOOKING_CHILD_ROWS) {
    throw new ConvexError(
      `Booking line materials exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
    );
  }
  return distinctCount;
}

/**
 * Total booking material rows on every line except `excludeLineId`, bounded
 * per line by `MAX_BOOKING_CHILD_ROWS` (legacy over-cap lines fail closed).
 * Used to enforce the whole-booking material-row cap before a line's
 * materials are replaced.
 */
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
  const eventTypeId = args.eventTypeId;
  if (eventTypeId) {
    const joinScan = await listEventTypeResourceDocs(ctx, { eventTypeId });
    if (joinScan.truncated) {
      throw new ConvexError(
        "Too many event type resources to validate resource availability",
      );
    }
    const joins = joinScan.rows;
    if (
      joins.length > 0 &&
      !joins.some((join) => join.resourceId === args.resourceId)
    ) {
      throw new ConvexError("Resource is not available for this service.");
    }
  }
  const existingLineRows = await ctx.db
    .query("bookingLines")
    .withIndex("by_resource_start", (q) =>
      q
        .eq("resourceId", resource._id)
        .gte("startsAt", args.startsAt - 32 * MS_PER_DAY)
        .lt("startsAt", args.endsAt),
    )
    .take(MAX_CAPACITY_WINDOWS + 1);
  const { rows: existingLines, truncated: existingLinesTruncated } =
    sliceLookaheadPage(existingLineRows, MAX_CAPACITY_WINDOWS);
  if (existingLinesTruncated) {
    throw new ConvexError(
      "Too many resource bookings to validate capacity for this window",
    );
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
  const bookingMetaCache = new Map<
    Id<"bookings">,
    { status: string; occurrenceId?: Id<"occurrences"> } | null
  >();
  const bookingMeta = async (bookingId: Id<"bookings">) => {
    if (bookingMetaCache.has(bookingId)) {
      return bookingMetaCache.get(bookingId) ?? null;
    }
    const booking = await getBookingById(ctx, {
      bookingId,
      organizationId: args.organizationId,
    });
    const meta = booking
      ? { status: booking.status, occurrenceId: booking.occurrenceId }
      : null;
    bookingMetaCache.set(bookingId, meta);
    return meta;
  };
  const quantified: QuantifiedWindow[] = [];
  const occurrenceCreditedBookings = new Set<Id<"bookings">>();
  for (const line of existingLines) {
    if (line.organizationId !== args.organizationId) continue;
    if (args.excludeLineId && line._id === args.excludeLineId) continue;
    if (line.startsAt >= args.endsAt || line.endsAt <= args.startsAt) continue;
    const owner = await bookingMeta(line.bookingId);
    if (
      owner === null ||
      owner.status === "cancelled" ||
      owner.status === "rejected"
    ) {
      continue;
    }
    if (
      activeOccurrence !== null &&
      owner.occurrenceId === activeOccurrence._id &&
      line.startsAt === activeOccurrence.startsAt &&
      line.endsAt === activeOccurrence.endsAt &&
      line.quantity > 0 &&
      !occurrenceCreditedBookings.has(line.bookingId)
    ) {
      occurrenceCreditedBookings.add(line.bookingId);
      const excess = line.quantity - 1;
      if (excess > 0) {
        quantified.push({
          startTime: line.startsAt,
          endTime: line.endsAt,
          quantity: excess,
        });
      }
      continue;
    }
    quantified.push({
      startTime: line.startsAt,
      endTime: line.endsAt,
      quantity: line.quantity,
    });
  }
  const occurrenceScan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
    rangeStart: args.startsAt - 32 * MS_PER_DAY,
    rangeEndExclusive: args.endsAt,
    limit: MAX_CAPACITY_WINDOWS,
  });
  if (occurrenceScan.truncated) {
    throw new ConvexError(
      "Too many occurrence windows to validate resource capacity",
    );
  }
  for (const occurrence of occurrenceScan.rows) {
    if (
      occurrence.status === "scheduled" &&
      occurrence.resourceIds.includes(resource._id) &&
      occurrence.startsAt < args.endsAt &&
      args.startsAt < occurrence.endsAt
    ) {
      quantified.push({
        startTime: occurrence.startsAt,
        endTime: occurrence.endsAt,
        quantity: 1,
      });
    }
  }
  const candidateCredit =
    activeOccurrence !== null &&
    args.bookingId !== undefined &&
    !occurrenceCreditedBookings.has(args.bookingId) &&
    args.startsAt === activeOccurrence.startsAt &&
    args.endsAt === activeOccurrence.endsAt &&
    args.quantity > 0
      ? 1
      : 0;
  const unitsToValidate = Math.max(0, args.quantity - candidateCredit);
  if (
    !canFitQuantity(
      quantified,
      { startTime: args.startsAt, endTime: args.endsAt },
      unitsToValidate,
      resource.quantityTotal,
    )
  ) {
    throw new ConvexError(
      `Resource ${resource.name} is over capacity for the requested window`,
    );
  }
}

function lineKind(line: Doc<"bookingLines">): "flat" | "time" {
  if (line.kind === "flat" || line.kind === "time") return line.kind;
  // Legacy rows without a frozen kind: infer from frozen pricing fields so
  // later edits to the live price item cannot change how the line reprices.
  return line.unitName !== "unit" || line.rateCents > 0 ? "time" : "flat";
}

/**
 * Re-throw a streamed aggregate overflow with this module's established
 * message (callers/tests match on it); all other errors pass through.
 */
function throwAggregateOverflow(error: unknown, message: string): never {
  if (
    error instanceof Error &&
    error.message.includes("exceeds safe integer range")
  ) {
    throw new ConvexError(message);
  }
  throw error;
}

async function committedPaymentNetCents(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<number> {
  // Streamed committed aggregate: void/unverified history of any size is
  // skipped in batches instead of failing closed at the listing cap. Void
  // rows are ignored; non-void rows net payments minus refunds, scoped to
  // the booking's organization.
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
    throw new ConvexError("Booking total exceeds safe integer range");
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
    throw new ConvexError(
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
  if (!material) {
    throw new ConvexError("Material not found in this organization");
  }
  const base = `booking:${booking._id}:material:${materialId}`;
  const finalRef = await stockReference(ctx, materialId, base);
  const deltaMilli = oldQuantityMilli - newQuantityMilli;
  await applyStockDelta(ctx, {
    material,
    deltaMilli,
    reason: deltaMilli < 0 ? "usage" : "restore",
    actorProfileId,
    referenceId: `${finalRef}:${deltaMilli < 0 ? "allocate" : "release"}`,
  });
}

/**
 * Add a frozen-quoted line to an editable booking. Rejects terminal bookings
 * and bookings whose stock was consumed, validates the line window/past
 * guard, resolves the booking event type's price book, validates any
 * requested resource (status, event-type join, capacity), inserts the line,
 * recomputes the invoice total as the sum of all lines while preserving the
 * paid/reserved floor, and audits `bookingLine.added`.
 */
export async function addBookingLine(
  ctx: WriteCtx,
  args: AddBookingLineArgs,
): Promise<BookingLineResult> {
  const booking = await loadBooking(ctx, args.bookingId, args.organizationId);
  assertBookingLinesEditable(booking);
  assertLineWindow(args.startsAt, args.endsAt);
  assertNotPast(args.startsAt, args.allowPastBooking);
  // Adding a line must keep the booking within the read-path line cap.
  const existingLines = assertBoundedRows(
    await ctx.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
      .take(MAX_BOOKING_CHILD_ROWS + 1),
    MAX_BOOKING_CHILD_ROWS,
    "Booking lines for booking",
  );
  if (existingLines.length >= MAX_BOOKING_CHILD_ROWS) {
    throw new ConvexError(
      `Booking lines exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
    );
  }
  const eventType = await loadEventTypeForBooking(ctx, booking);
  if (!eventType?.priceBookId) {
    throw new ConvexError(
      "Booking requires an event type with an active price book",
    );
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
  const durationMinutes = durationMs / 60_000;
  let setupFeeCents: number;
  let timeCostCents = 0;
  const materialCostCents = 0;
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
    timeCostCents = timeCostCentsFor({
      rateCents,
      unitName,
      durationMs,
    });
  } else {
    setupFeeCents = requireSafeCents(
      flatAmountForSelection(priceBook),
      "amountCents",
    );
  }
  const lineTotalCents = safeAddCents(
    safeAddCents(setupFeeCents, timeCostCents, "lineTotalCents"),
    materialCostCents,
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
    materialCostCents,
    lineTotalCents,
    rateCents,
    unitName,
    durationMinutes,
  });
  await assertServiceBookingResourceCoverage(ctx, booking);
  const totalCents = await recomputeBookingTotal(ctx, booking);
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "bookingLine.added",
    targetType: "bookingLine",
    targetId: lineId,
    details: `booking=${booking._id} total=${totalCents}`,
  });
  const line = await ctx.db.get("bookingLines", lineId);
  if (!line) throw new ConvexError("Booking line insert failed");
  return { ...line, lineId: line._id };
}

/**
 * Update a booking line's time window and/or resource assignment. A request
 * that changes neither returns the existing line unchanged. Window edits
 * validate epoch-ms/length/past guards, reprice time lines from frozen
 * rate/unit/quantity while preserving setup/material snapshots, validate
 * resource availability/capacity (excluding the line itself), recompute the
 * invoice total with the paid/reserved floor, and audit `bookingLine.updated`.
 */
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
  if (!windowChanged && !resourceChanged) {
    return { ...line, lineId: line._id };
  }
  assertLineWindow(nextStartsAt, nextEndsAt);
  if (windowChanged) {
    assertNotPast(nextStartsAt, args.allowPastBooking);
  }
  const occupancyRows = await listOccupancyRowsForSourceLine(ctx, {
    organizationId: args.organizationId,
    bookingId: booking._id,
    sourceLineId: line._id,
  });
  if (occupancyRows.length > 0 && resourceChanged) {
    throw new ConvexError(
      "Cannot change the resource of a line with attached resource occupancy rows",
    );
  }
  if (windowChanged) {
    for (const occupancyRow of occupancyRows) {
      if (!occupancyRow.resourceId) {
        throw new ConvexError(
          "Internal resource occupancy row is missing its resource",
        );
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
  const durationMinutes = durationMs / 60_000;
  const setupFeeCents = line.setupFeeCents;
  let timeCostCents = line.timeCostCents;
  const materialCostCents = line.materialCostCents;
  if (windowChanged) {
    const kind = lineKind(line);
    if (kind === "time") {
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
  }
  const lineTotalCents = safeAddCents(
    safeAddCents(setupFeeCents, timeCostCents, "lineTotalCents"),
    materialCostCents,
    "lineTotalCents",
  );
  await ctx.db.patch("bookingLines", line._id, {
    startsAt: nextStartsAt,
    endsAt: nextEndsAt,
    resourceId: nextResourceId,
    durationMinutes,
    setupFeeCents,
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
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "bookingLine.updated",
    targetType: "bookingLine",
    targetId: line._id,
    details: `booking=${booking._id} total=${totalCents}`,
  });
  const fresh = await ctx.db.get("bookingLines", line._id);
  if (!fresh) throw new ConvexError("Booking line vanished");
  return { ...fresh, lineId: fresh._id };
}

interface NewMaterialRow {
  materialId: Id<"catalogMaterials">;
  quantityMilli: number;
  unitPriceCents: number;
  costPerUnitCents: number | undefined;
  lineCostCents: number;
}

interface ManualPricingTerms {
  setupFeeCents: number;
  rateCents: number;
  unitName: string;
  timeCostCents: number;
}

function computeManualPricingTerms(
  args: UpdateBookingLinePricingArgs,
  line: Doc<"bookingLines">,
  quantity: number,
): ManualPricingTerms {
  const perUnitSetupFeeCents = requireSafeCents(
    args.setupFeeCents,
    "setupFeeCents",
  );
  const setupFeeCents = requireSafeCents(
    safeMulCents(perUnitSetupFeeCents, quantity, "setupFeeCents"),
    "setupFeeCents",
  );
  const inputRateCents = requireSafeCents(args.rateCents, "rateCents");
  const durationMs = line.endsAt - line.startsAt;
  if (lineKind(line) === "flat") {
    if (args.unitName !== "unit") {
      throw new ConvexError("Flat booking lines cannot use a time unit");
    }
    if (inputRateCents !== 0) {
      throw new ConvexError("Flat booking lines cannot have a time rate");
    }
    return { setupFeeCents, rateCents: 0, unitName: "unit", timeCostCents: 0 };
  }
  const unitName = args.unitName;
  const perUnitTimeCostCents = timeCostCentsFor({
    rateCents: inputRateCents,
    unitName,
    durationMs,
  });
  const timeCostCents = requireSafeCents(
    safeMulCents(perUnitTimeCostCents, quantity, "timeCostCents"),
    "timeCostCents",
  );
  return { setupFeeCents, rateCents: inputRateCents, unitName, timeCostCents };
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
    if (seen.has(entry.materialId)) {
      throw new ConvexError("Duplicate material in materialsUsed");
    }
    seen.add(entry.materialId);
    const quantityMilli = requireSafeCents(
      entry.quantityMilli,
      "quantityMilli",
    );
    const material = await getMaterialById(ctx, {
      organizationId,
      materialId: entry.materialId,
    });
    if (!material) {
      throw new ConvexError("Material not found in this organization");
    }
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
      throw new ConvexError("lineCostCents exceeds safe integer range");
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

function buildNewQuantitiesMap(
  newRows: ReadonlyArray<NewMaterialRow> | null,
  oldQuantities: ReadonlyMap<Id<"catalogMaterials">, number>,
): Map<Id<"catalogMaterials">, number> {
  const quantities = new Map<Id<"catalogMaterials">, number>();
  if (newRows) {
    for (const row of newRows) {
      quantities.set(row.materialId, row.quantityMilli);
    }
  } else {
    for (const [id, quantity] of oldQuantities) {
      quantities.set(id, quantity);
    }
  }
  return quantities;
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

async function adjustAllocatedMaterialDeltas(
  ctx: WriteCtx,
  booking: Doc<"bookings">,
  oldQuantities: ReadonlyMap<Id<"catalogMaterials">, number>,
  newQuantities: ReadonlyMap<Id<"catalogMaterials">, number>,
  actorProfileId: Id<"userProfile">,
): Promise<void> {
  const allMaterialIds = new Set<Id<"catalogMaterials">>([
    ...oldQuantities.keys(),
    ...newQuantities.keys(),
  ]);
  for (const materialId of allMaterialIds) {
    await adjustAllocatedMaterial(
      ctx,
      booking,
      materialId,
      oldQuantities.get(materialId) ?? 0,
      newQuantities.get(materialId) ?? 0,
      actorProfileId,
    );
  }
}

async function replaceLineMaterialRows(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    lineId: Id<"bookingLines">;
    existingMaterials: ReadonlyArray<Doc<"bookingMaterials">>;
    newRows: ReadonlyArray<NewMaterialRow>;
  },
): Promise<void> {
  for (const row of args.existingMaterials) {
    await ctx.db.delete("bookingMaterials", row._id);
  }
  for (const row of args.newRows) {
    await ctx.db.insert("bookingMaterials", {
      organizationId: args.organizationId,
      bookingLineId: args.lineId,
      materialId: row.materialId,
      quantityMilli: row.quantityMilli,
      unitPriceCents: row.unitPriceCents,
      costPerUnitCents: row.costPerUnitCents,
      lineCostCents: row.lineCostCents,
    });
  }
}

/**
 * Manually reprice a booking line (staff operation): validates flat/time
 * unit and rate constraints, rounds costs via the verified kernel, computes
 * material costs (round-half-up per row), adjusts allocated material stock
 * deltas when materials change (blocked once stock is consumed), replaces
 * bookingMaterials rows, patches frozen line amounts, recomputes the invoice
 * total with the paid/reserved floor, and audits `bookingLine.pricingUpdated`.
 */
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
    // Whole-booking material cap, checked before any stock delta, delete, or
    // insert below so a rejected reprice persists nothing.
    const otherMaterialRows = await countBookingMaterialRowsExcludingLine(
      ctx,
      booking,
      line._id,
    );
    if (otherMaterialRows + distinctNewMaterialCount > MAX_BOOKING_CHILD_ROWS) {
      throw new ConvexError(
        `Booking material rows exceeds the maximum of ${MAX_BOOKING_CHILD_ROWS} rows`,
      );
    }
  }
  const newQuantities = buildNewQuantitiesMap(newRows, oldQuantities);
  const materialsChanged =
    newRows !== null && materialQuantitiesChanged(oldQuantities, newQuantities);
  if (booking.stockConsumed && materialsChanged) {
    throw new ConvexError(
      "Cannot change materials after stock has been consumed",
    );
  }
  if (materialsChanged && booking.stockAllocated && !booking.stockConsumed) {
    await adjustAllocatedMaterialDeltas(
      ctx,
      booking,
      oldQuantities,
      newQuantities,
      args.actorProfileId,
    );
  }
  const lineTotalCents = safeAddCents(
    safeAddCents(terms.setupFeeCents, terms.timeCostCents, "lineTotalCents"),
    materialCostCents,
    "lineTotalCents",
  );
  if (newRows) {
    await replaceLineMaterialRows(ctx, {
      organizationId: args.organizationId,
      lineId: line._id,
      existingMaterials,
      newRows,
    });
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
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "bookingLine.pricingUpdated",
    targetType: "bookingLine",
    targetId: line._id,
    details: `booking=${booking._id} lineTotal=${lineTotalCents} total=${totalCents}`,
  });
  const fresh = await ctx.db.get("bookingLines", line._id);
  if (!fresh) throw new ConvexError("Booking line vanished");
  const freshMaterials = await loadBoundedLineMaterials(
    ctx,
    line._id,
    "Booking materials for line pricing result",
  );
  return {
    ...fresh,
    lineId: fresh._id,
    materials: freshMaterials,
    totalCents,
  };
}

/**
 * Delete a booking line: returns positive allocated-material quantities to
 * stock when stock is allocated but not yet consumed, deletes its material
 * rows and line, recomputes the invoice total (preserving the paid/reserved
 * floor), and audits `bookingLine.deleted`.
 */
export async function deleteBookingLine(
  ctx: WriteCtx,
  args: DeleteBookingLineArgs,
): Promise<DeleteBookingLineResult> {
  const booking = await loadBooking(ctx, args.bookingId, args.organizationId);
  assertBookingLinesEditable(booking);
  const line = await loadEditableBookingLine(ctx, booking, args.lineId);
  const occupancyRows = await listOccupancyRowsForSourceLine(ctx, {
    organizationId: args.organizationId,
    bookingId: booking._id,
    sourceLineId: line._id,
  });
  const materialRows = assertBoundedRows(
    await ctx.db
      .query("bookingMaterials")
      .withIndex("by_line", (q) => q.eq("bookingLineId", line._id))
      .take(MAX_BOOKING_CHILD_ROWS + 1),
    MAX_BOOKING_CHILD_ROWS,
    "Booking materials for line deletion",
  );
  if (booking.stockAllocated && !booking.stockConsumed) {
    for (const row of materialRows) {
      if (row.quantityMilli <= 0) continue;
      const material = await getMaterialById(ctx, {
        organizationId: booking.organizationId,
        materialId: row.materialId,
      });
      if (!material) {
        continue;
      }
      const base = `booking:${booking._id}:material:${row.materialId}`;
      const finalRef = await stockReference(ctx, row.materialId, base);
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
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "bookingLine.deleted",
    targetType: "bookingLine",
    targetId: line._id,
    details: `booking=${booking._id} total=${totalCents}`,
  });
  return { deleted: true, totalCents };
}
