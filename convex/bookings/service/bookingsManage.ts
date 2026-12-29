// Phase 3/7 bookings management domain service: owns booking detail and list
// read models (line/material projection with cost and moderation privacy),
// staff assignment, legacy status updates + lifecycle transitions, detail
// edits (bounded text/form validation, attachment claims/release, moderation
// enqueue), `booking.updated` outbox emission, and audit rows. Convex
// endpoints in ../bookings.ts stay thin authz/validator wrappers over these
// functions.
//
// Other-domain reads/writes (event types, file records, identity profiles and
// memberships, and moderation targets) route through the provider context
// service APIs; only bookings/bookingLines/bookingMaterials table access lives
// here.
import { ConvexError } from "convex/values";
import { validateForm } from "../../../shared/forms";
import { evaluatePolicy, hasPlatformPrivilege } from "../../../shared/policy";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { FILE_CATEGORIES } from "../../constants";
import {
  bookingModerationTexts,
  enqueueTargetModeration,
  MODERATION_LIMITS,
  normalizeBoundedText,
  sameTextList,
} from "../../content/service";
import { getEventTypeById } from "../../events/service";
import {
  claimGatewayFileIds,
  releaseGatewayFileClaims,
} from "../../filesGateway/service";
import {
  getMembership,
  getProfileById,
  isProfileSuspendedProfile,
} from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import { resolveScanLimit, resolveSortOrder } from "../../lib/invariants";
import type { ModerationStatus } from "../../lib/moderationState";
import { emitDomainEvent } from "../../outbox/service";
import {
  type BookingActorKind,
  type BookingStatus,
  type TransitionBookingResult,
  transitionBooking,
} from "./lifecycle";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

const MAX_BOOKING_SCAN = 5000;
const MAX_OCCURRENCE_BOOKING_SCAN = 2000;

/**
 * Hard cap on child rows per parent booking/line relationship (booking lines,
 * line materials, booking payments, booking payment intents). Mutation/creation
 * guards and cascades enforce this cap fail-closed to protect ledger writes,
 * while read models (`getBooking`, `getBookingDetails`, and payment/intent list
 * pages) return bounded pages with honest `+1` look-ahead `truncated` flags or
 * continuation cursors and money aggregates stream via `paymentMath.ts`.
 */
export const MAX_BOOKING_CHILD_ROWS = 1000;

/**
 * Hard cap for org/mode/reference uniqueness and replay scans over payments.
 * Larger than the child-row cap because voided/legacy rows can accumulate for
 * a reused reference; overflow still fails closed.
 */
export const MAX_BOOKING_REFERENCE_ROWS = 2000;

/** Page size of the non-staff `listBookings` scan (matches the staff cap). */
export const MAX_BOOKING_LIST_PAGE_SIZE = 200;

/**
 * Absolute scan bound for the non-staff, status-filtered `listBookings`
 * keyset scan over `by_org_participant`. The scan reads batches of
 * `MAX_BOOKING_LIST_PAGE_SIZE` newest-first rows and collects matching
 * statuses until the page is full or rows are exhausted; scanning more than
 * this many participant rows fails closed instead of walking an unbounded
 * history in a single query.
 */
export const MAX_PARTICIPANT_BOOKING_SCAN = 10000;

function isActiveStaffTierMembership(
  membership: Doc<"memberships"> | null,
  privileges: ReadonlyArray<string> | undefined,
): boolean {
  if (membership?.status !== "active") return false;
  return evaluatePolicy(
    {
      actorStatus: "active",
      orgRole: membership.role,
      relationship: "none",
      platformAdmin: hasPlatformPrivilege(privileges, "platform.admin"),
    },
    "session.manage",
  ).allowed;
}

const BOOKING_STATUS_ORDER = [
  "pending",
  "approved",
  "rejected",
  "completed",
  "cancelled",
  "paid",
  "claimed",
] as const;

function compareBookingsNewestFirst(
  a: Doc<"bookings">,
  b: Doc<"bookings">,
): number {
  if (a._creationTime !== b._creationTime) {
    return b._creationTime - a._creationTime;
  }
  return a._id < b._id ? 1 : a._id > b._id ? -1 : 0;
}

function normalizeLegacyBookingStatus(status: string): BookingStatus {
  const normalized = status.trim().toLowerCase();
  if (
    normalized === "pending" ||
    normalized === "approved" ||
    normalized === "rejected" ||
    normalized === "completed" ||
    normalized === "cancelled" ||
    normalized === "paid" ||
    normalized === "claimed"
  ) {
    return normalized;
  }
  throw new ConvexError(`Unknown booking status: ${status}`);
}

/**
 * Load a booking by id. When an `organizationId` is supplied the read is
 * organization-scoped and returns `null` for missing or foreign bookings;
 * without it the raw booking row (or `null`) is returned. Accepts either
 * `(ctx, bookingId, organizationId?)` or `(ctx, { bookingId, organizationId? })`.
 * Cross-domain callers should use this source helper instead of reading the
 * `bookings` table directly.
 */
export async function getBookingById(
  ctx: DbCtx,
  bookingId: Id<"bookings">,
  organizationId?: Id<"organizations">,
): Promise<Doc<"bookings"> | null>;
export async function getBookingById(
  ctx: DbCtx,
  args: {
    bookingId: Id<"bookings">;
    organizationId?: Id<"organizations">;
  },
): Promise<Doc<"bookings"> | null>;
export async function getBookingById(
  ctx: DbCtx,
  bookingOrArgs:
    | Id<"bookings">
    | {
        bookingId: Id<"bookings">;
        organizationId?: Id<"organizations">;
      },
  organizationId?: Id<"organizations">,
): Promise<Doc<"bookings"> | null> {
  const bookingId =
    typeof bookingOrArgs === "string" ? bookingOrArgs : bookingOrArgs.bookingId;
  const scopedOrganizationId =
    typeof bookingOrArgs === "string"
      ? organizationId
      : (organizationId ?? bookingOrArgs.organizationId);
  const booking = await ctx.db.get("bookings", bookingId);
  if (!booking) return null;
  if (
    scopedOrganizationId !== undefined &&
    booking.organizationId !== scopedOrganizationId
  ) {
    return null;
  }
  return booking;
}

/**
 * Load a booking by id scoped to an organization. Throws
 * `Booking not found in this organization` when missing or belonging to a
 * different organization. Cross-domain callers should use this source helper
 * instead of reading the `bookings` table directly.
 */
export async function loadBooking(
  ctx: DbCtx,
  bookingId: Id<"bookings">,
  organizationId: Id<"organizations">,
): Promise<Doc<"bookings">>;
export async function loadBooking(
  ctx: DbCtx,
  args: {
    bookingId: Id<"bookings">;
    organizationId: Id<"organizations">;
  },
): Promise<Doc<"bookings">>;
export async function loadBooking(
  ctx: DbCtx,
  bookingOrArgs:
    | Id<"bookings">
    | {
        bookingId: Id<"bookings">;
        organizationId: Id<"organizations">;
      },
  organizationId?: Id<"organizations">,
): Promise<Doc<"bookings">> {
  const bookingId =
    typeof bookingOrArgs === "string" ? bookingOrArgs : bookingOrArgs.bookingId;
  const scopedOrganizationId =
    typeof bookingOrArgs === "string"
      ? organizationId
      : bookingOrArgs.organizationId;
  if (scopedOrganizationId === undefined) {
    throw new ConvexError("Booking not found in this organization");
  }
  const booking = await getBookingById(ctx, {
    bookingId,
    organizationId: scopedOrganizationId,
  });
  if (!booking) {
    throw new ConvexError("Booking not found in this organization");
  }
  return booking;
}

/** Arguments for {@link listBookingDocsByOrg}. */
export interface ListBookingDocsByOrgArgs {
  organizationId: Id<"organizations">;
  /** Optional exact status filter; selects the org+status index prefix. */
  status?: Doc<"bookings">["status"];
  /** Sort direction over the queried index; defaults to ascending. */
  order?: "asc" | "desc";
  /** Requested row cap in `[1, ${MAX_BOOKING_SCAN}]`; defaults to max. */
  limit?: number;
  /** Opaque pagination cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

/** Bounded booking scan result with optional continuation cursor. */
export interface ListBookingDocsByOrgResult {
  rows: Array<Doc<"bookings">>;
  truncated: boolean;
  /** Continuation cursor when `truncated` is true. */
  nextCursor?: string;
}

/**
 * Bounded booking page paired with conservative raw-read telemetry used by
 * reconciliation's byte/read budget (raw rows include lookahead rows sliced
 * off the page and rows that subsequent organization/status filtering skips).
 */
export interface ListBookingDocsByOrgWithStatsResult
  extends ListBookingDocsByOrgResult {
  /** Raw booking documents read from the index for this page. */
  rawScanned: number;
  /** Conservative estimated bytes read for those raw documents. */
  rawBytes: number;
}

interface BookingPageCursor {
  status: Doc<"bookings">["status"];
  creationTime: number;
  id: Id<"bookings">;
}

function decodeBookingPageCursor(raw: string): BookingPageCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConvexError("Invalid booking page cursor");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConvexError("Invalid booking page cursor");
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.status !== "string" ||
    typeof obj.creationTime !== "number" ||
    !Number.isFinite(obj.creationTime) ||
    typeof obj.id !== "string"
  ) {
    throw new ConvexError("Invalid booking page cursor");
  }
  return {
    status: obj.status as Doc<"bookings">["status"],
    creationTime: obj.creationTime,
    id: obj.id as Id<"bookings">,
  };
}

function encodeBookingPageCursor(booking: Doc<"bookings">): string {
  return JSON.stringify({
    status: booking.status,
    creationTime: booking._creationTime,
    id: booking._id,
  });
}

const DOCUMENT_READ_OVERHEAD_BYTES = 1024;

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function estimateConvexValueBytes(value: unknown): number {
  if (value === undefined) return 0;
  if (value === null) return 1;
  if (typeof value === "boolean") return 1;
  if (typeof value === "number" || typeof value === "bigint") return 9;
  if (typeof value === "string") return 2 + utf8ByteLength(value);
  if (Array.isArray(value)) {
    let size = 2;
    for (const item of value) size += estimateConvexValueBytes(item);
    return size;
  }
  if (typeof value === "object") {
    let size = 2;
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        size += utf8ByteLength(key) + 1 + estimateConvexValueBytes(entry);
      }
    }
    return size;
  }
  return 9;
}

/**
 * Conservative per-document byte estimate for raw rows read by pagination
 * helpers. Adds fixed overhead headroom for system fields/index metadata so
 * callers can enforce a byte-aware transaction budget below Convex's 16 MiB
 * read limit.
 */
function estimateRawRowsBytes(rows: ReadonlyArray<unknown>): number {
  let total = 0;
  for (const row of rows) {
    total += estimateConvexValueBytes(row) + DOCUMENT_READ_OVERHEAD_BYTES;
  }
  return total;
}

/**
 * Bounded raw booking doc scan for an organization through `by_org_status`,
 * with optional exact status filtering and index order. Returns at most
 * `limit` rows past `cursor` (status/creationTime/id keyset) plus
 * `truncated: true` and `nextCursor` when more rows exist past the cap.
 * Without a status filter, cursor pages seek the cursor's status bucket and
 * the remaining status buckets separately so earlier rows in the cursor's
 * bucket are not rescanned on every page.
 * Cross-domain callers (admin inbox, reporting, exports, reconciliation)
 * should use this instead of querying the `bookings` table directly and must
 * honor `truncated` (surface it, fail closed, or paginate).
 */
export async function listBookingDocsByOrg(
  ctx: DbCtx,
  args: ListBookingDocsByOrgArgs,
): Promise<ListBookingDocsByOrgResult> {
  const page = await listBookingDocsByOrgWithStats(ctx, args);
  return {
    rows: page.rows,
    truncated: page.truncated,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}

/**
 * Same bounded booking page as {@link listBookingDocsByOrg} plus raw scanned
 * row/byte telemetry for reconciliation's byte-aware budget. Raw telemetry
 * counts every fetched document including lookahead rows and filtered rows
 * before the page slice, not only the returned `rows`.
 */
export async function listBookingDocsByOrgWithStats(
  ctx: DbCtx,
  args: ListBookingDocsByOrgArgs,
): Promise<ListBookingDocsByOrgWithStatsResult> {
  const limit = resolveScanLimit(args.limit, MAX_BOOKING_SCAN);
  const order = resolveSortOrder(args.order);
  const asc = order === "asc";
  const status = args.status;
  const cursor =
    args.cursor !== undefined ? decodeBookingPageCursor(args.cursor) : null;
  let raw: Array<Doc<"bookings">>;
  let rawScanned = 0;
  let rawBytes = 0;
  if (status !== undefined || cursor === null) {
    raw = await ctx.db
      .query("bookings")
      .withIndex("by_org_status", (q) => {
        const base = q.eq("organizationId", args.organizationId);
        if (status !== undefined) {
          const withStatus = base.eq("status", status);
          if (cursor === null) return withStatus;
          return asc
            ? withStatus.gte("_creationTime", cursor.creationTime)
            : withStatus.lte("_creationTime", cursor.creationTime);
        }
        return base;
      })
      .order(order)
      // Keyset cursor tie-break skips same-key rows after the cursor;
      // the index range already seeks to the cursor key.
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => {
        if (cursor === null) return true;
        if (asc) {
          return q.or(
            q.gt(q.field("status"), cursor.status),
            q.and(
              q.eq(q.field("status"), cursor.status),
              q.or(
                q.gt(q.field("_creationTime"), cursor.creationTime),
                q.and(
                  q.eq(q.field("_creationTime"), cursor.creationTime),
                  q.gt(q.field("_id"), cursor.id),
                ),
              ),
            ),
          );
        }
        return q.or(
          q.lt(q.field("status"), cursor.status),
          q.and(
            q.eq(q.field("status"), cursor.status),
            q.or(
              q.lt(q.field("_creationTime"), cursor.creationTime),
              q.and(
                q.eq(q.field("_creationTime"), cursor.creationTime),
                q.lt(q.field("_id"), cursor.id),
              ),
            ),
          ),
        );
      })
      .take(limit + 1);
    rawScanned = raw.length;
    rawBytes = estimateRawRowsBytes(raw);
  } else {
    // Unfiltered status order walks the org's status buckets lexically. A
    // status-wide range (`gte`/`lte status`) would re-scan every earlier row
    // in the cursor's bucket on each page (quadratic read volume), so seek
    // the two phases separately and combine them in index order:
    //   1. same status bucket from the cursor creation-time boundary, with a
    //      keyset tie-break skipping rows at or before the cursor id;
    //   2. remaining status buckets strictly past the cursor status.
    const sameStatus = await ctx.db
      .query("bookings")
      .withIndex("by_org_status", (q) => {
        const withStatus = q
          .eq("organizationId", args.organizationId)
          .eq("status", cursor.status);
        return asc
          ? withStatus.gte("_creationTime", cursor.creationTime)
          : withStatus.lte("_creationTime", cursor.creationTime);
      })
      .order(order)
      // Keyset cursor tie-break skips same-key rows after the cursor;
      // the index range already seeks to the cursor key.
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => {
        if (asc) {
          return q.or(
            q.gt(q.field("_creationTime"), cursor.creationTime),
            q.and(
              q.eq(q.field("_creationTime"), cursor.creationTime),
              q.gt(q.field("_id"), cursor.id),
            ),
          );
        }
        return q.or(
          q.lt(q.field("_creationTime"), cursor.creationTime),
          q.and(
            q.eq(q.field("_creationTime"), cursor.creationTime),
            q.lt(q.field("_id"), cursor.id),
          ),
        );
      })
      .take(limit + 1);
    rawScanned = sameStatus.length;
    rawBytes = estimateRawRowsBytes(sameStatus);
    if (sameStatus.length > limit) {
      raw = sameStatus;
    } else {
      const remaining = limit - sameStatus.length;
      const laterStatuses = await ctx.db
        .query("bookings")
        .withIndex("by_org_status", (q) => {
          const base = q.eq("organizationId", args.organizationId);
          return asc
            ? base.gt("status", cursor.status)
            : base.lt("status", cursor.status);
        })
        .order(order)
        .take(remaining + 1);
      rawScanned += laterStatuses.length;
      rawBytes += estimateRawRowsBytes(laterStatuses);
      raw = [...sameStatus, ...laterStatuses];
    }
  }
  const truncated = raw.length > limit;
  const rows = truncated ? raw.slice(0, limit) : raw;
  const last = rows[rows.length - 1];
  return {
    rows,
    truncated,
    ...(truncated && last !== undefined
      ? { nextCursor: encodeBookingPageCursor(last) }
      : {}),
    rawScanned,
    rawBytes,
  };
}

/** Arguments for {@link listBookingDocsByOccurrence}. */
export interface ListBookingDocsByOccurrenceArgs {
  occurrenceId: Id<"occurrences">;
  /** When provided, rows are filtered to this organization. */
  organizationId?: Id<"organizations">;
  /** Sort direction over the queried index; defaults to ascending. */
  order?: "asc" | "desc";
  /** Requested row cap in `[1, ${MAX_OCCURRENCE_BOOKING_SCAN}]`. */
  limit?: number;
}

/**
 * Bounded raw booking doc scan for one occurrence through `by_occurrence`,
 * optionally filtered to an organization. Returns `{ rows, truncated }` using
 * the same cap contract as the events/catalog source helpers so callers can
 * fail closed with their own error messages. Cross-domain callers (events,
 * calendar, admin inbox, outbox) should use this instead of querying the
 * `bookings` table directly.
 */
export async function listBookingDocsByOccurrence(
  ctx: DbCtx,
  args: ListBookingDocsByOccurrenceArgs,
): Promise<{ rows: Array<Doc<"bookings">>; truncated: boolean }> {
  const limit = resolveScanLimit(args.limit, MAX_OCCURRENCE_BOOKING_SCAN);
  const order = resolveSortOrder(args.order);
  const raw = await ctx.db
    .query("bookings")
    .withIndex("by_occurrence", (q) => q.eq("occurrenceId", args.occurrenceId))
    .order(order)
    .take(limit + 1);
  const truncated = raw.length > limit;
  const rows = truncated ? raw.slice(0, limit) : raw;
  return {
    rows:
      args.organizationId === undefined
        ? rows
        : rows.filter(
            (booking) => booking.organizationId === args.organizationId,
          ),
    truncated,
  };
}

/** Alias for {@link listBookingDocsByOccurrence}. */
export const listBookingsByOccurrence = listBookingDocsByOccurrence;

/** Arguments for {@link listPaymentDocsPageByBooking}. */
export interface ListPaymentDocsPageByBookingArgs {
  organizationId: Id<"organizations">;
  bookingId: Id<"bookings">;
  /** Requested row cap in `[1, ${MAX_BOOKING_SCAN}]`; defaults to max. */
  limit?: number;
  /** Opaque pagination cursor from a previous page's `nextCursor`. */
  cursor?: string;
  /** Sort direction over `by_booking`; defaults to ascending. */
  order?: "asc" | "desc";
}

/** Bounded payment page result with optional continuation cursor. */
export interface ListPaymentDocsPageByBookingResult {
  rows: Array<Doc<"payments">>;
  truncated: boolean;
  /** Continuation cursor when `truncated` is true. */
  nextCursor?: string;
}

/** Payment page plus conservative raw-read telemetry for budgeting. */
export interface ListPaymentDocsPageByBookingWithStatsResult
  extends ListPaymentDocsPageByBookingResult {
  /** Raw payment documents read from `by_booking` (foreign rows + lookahead). */
  rawScanned: number;
  /** Conservative estimated bytes read for those raw documents. */
  rawBytes: number;
}

interface PaymentPageCursor {
  order: "asc" | "desc";
  creationTime: number;
  id: Id<"payments">;
}

function decodePaymentPageCursor(
  raw: string,
  expectedOrder: "asc" | "desc",
): PaymentPageCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConvexError("Invalid payment page cursor");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConvexError("Invalid payment page cursor");
  }
  const obj = parsed as Record<string, unknown>;
  if (
    Object.keys(obj).length !== 3 ||
    (obj.order !== "asc" && obj.order !== "desc") ||
    obj.order !== expectedOrder ||
    typeof obj.creationTime !== "number" ||
    !Number.isFinite(obj.creationTime) ||
    typeof obj.id !== "string" ||
    obj.id.length === 0
  ) {
    throw new ConvexError("Invalid payment page cursor");
  }
  return {
    order: obj.order,
    creationTime: obj.creationTime,
    id: obj.id as Id<"payments">,
  };
}

function encodePaymentPageCursor(
  payment: Doc<"payments">,
  order: "asc" | "desc",
): string {
  return JSON.stringify({
    order,
    creationTime: payment._creationTime,
    id: payment._id,
  });
}

/**
 * Bounded paginated scan of payments for one booking through `by_booking`,
 * filtered to the requested organization, with optional continuation cursor.
 * Cursors encode `order` and advance in creation-time/id keyset order even
 * when a page contains only foreign-organization rows; reusing a cursor with
 * a mismatched `order` is rejected. Used by reconciliation to inspect payment
 * ledgers past a single page cap.
 */
export async function listPaymentDocsPageByBooking(
  ctx: DbCtx,
  args: ListPaymentDocsPageByBookingArgs,
): Promise<ListPaymentDocsPageByBookingResult> {
  const page = await listPaymentDocsPageByBookingWithStats(ctx, args);
  return {
    rows: page.rows,
    truncated: page.truncated,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}

/**
 * Same paginated booking payment ledger page as
 * {@link listPaymentDocsPageByBooking} plus raw scan telemetry: `rawScanned`
 * and `rawBytes` count every document fetched from `by_booking` including
 * lookahead rows and foreign-organization rows filtered out of `rows`, so
 * callers cannot undercharge scans dominated by foreign rows.
 */
export async function listPaymentDocsPageByBookingWithStats(
  ctx: DbCtx,
  args: ListPaymentDocsPageByBookingArgs,
): Promise<ListPaymentDocsPageByBookingWithStatsResult> {
  const limit = resolveScanLimit(args.limit, MAX_BOOKING_SCAN);
  const order = resolveSortOrder(args.order);
  const asc = order === "asc";
  const cursor =
    args.cursor !== undefined
      ? decodePaymentPageCursor(args.cursor, order)
      : null;
  const raw = await ctx.db
    .query("payments")
    .withIndex("by_booking", (q) => {
      const base = q.eq("bookingId", args.bookingId);
      if (cursor === null) return base;
      return asc
        ? base.gte("_creationTime", cursor.creationTime)
        : base.lte("_creationTime", cursor.creationTime);
    })
    .order(order)
    // Keyset cursor tie-break skips same-key rows after the cursor;
    // the index range already seeks to the cursor key.
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) => {
      if (cursor === null) return true;
      if (asc) {
        return q.or(
          q.gt(q.field("_creationTime"), cursor.creationTime),
          q.and(
            q.eq(q.field("_creationTime"), cursor.creationTime),
            q.gt(q.field("_id"), cursor.id),
          ),
        );
      }
      return q.or(
        q.lt(q.field("_creationTime"), cursor.creationTime),
        q.and(
          q.eq(q.field("_creationTime"), cursor.creationTime),
          q.lt(q.field("_id"), cursor.id),
        ),
      );
    })
    .take(limit + 1);
  const rawScanned = raw.length;
  const rawBytes = estimateRawRowsBytes(raw);
  const truncated = raw.length > limit;
  const rows = truncated ? raw.slice(0, limit) : raw;
  const last = rows[rows.length - 1];
  return {
    rows: rows.filter(
      (payment) => payment.organizationId === args.organizationId,
    ),
    truncated,
    ...(truncated && last !== undefined
      ? { nextCursor: encodePaymentPageCursor(last, order) }
      : {}),
    rawScanned,
    rawBytes,
  };
}

/** Arguments for {@link applyBookingModerationState}. */
export interface ApplyBookingModerationStateArgs {
  bookingId: Id<"bookings">;
  moderationStatus: ModerationStatus;
  /**
   * Written on every call; pass `undefined` (or omit) to clear the stored
   * moderation category.
   */
  moderationCategory?: string | undefined;
  /**
   * Pass `moderationTaskId: undefined` explicitly to clear the task pointer;
   * omit the property to leave it untouched (matching moderation queue
   * result/failure patches).
   */
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  /** When provided, the patch only applies to the org-owned booking. */
  organizationId?: Id<"organizations">;
}

/**
 * Apply a moderation status/category (and optionally a task pointer) to an
 * existing booking. Returns `false` when the booking is missing or an
 * `organizationId` was supplied and does not match. Explicitly passing
 * `moderationTaskId: undefined` clears the task pointer; omitting the property
 * leaves it unchanged. Cross-domain boundary helper for the moderation queue.
 */
export async function applyBookingModerationState(
  ctx: Pick<MutationCtx, "db">,
  args: ApplyBookingModerationStateArgs,
): Promise<boolean> {
  const booking = await ctx.db.get("bookings", args.bookingId);
  if (!booking) return false;
  if (
    args.organizationId !== undefined &&
    booking.organizationId !== args.organizationId
  ) {
    return false;
  }
  const patch: {
    moderationStatus: ModerationStatus;
    moderationCategory: string | undefined;
    moderationTaskId?: Id<"moderationTasks"> | undefined;
  } = {
    moderationStatus: args.moderationStatus,
    moderationCategory: args.moderationCategory,
  };
  if (Object.hasOwn(args, "moderationTaskId")) {
    patch.moderationTaskId = args.moderationTaskId;
  }
  await ctx.db.patch("bookings", booking._id, patch);
  return true;
}

/**
 * Clear a booking's moderation task pointer when it still references the
 * given task. Returns `true` when the pointer was cleared. Cross-domain
 * boundary helper for moderation task deletion/retention.
 */
export async function clearBookingModerationTaskReference(
  ctx: Pick<MutationCtx, "db">,
  args: {
    bookingId: Id<"bookings">;
    moderationTaskId: Id<"moderationTasks">;
    organizationId?: Id<"organizations">;
  },
): Promise<boolean> {
  const booking = await ctx.db.get("bookings", args.bookingId);
  if (!booking || booking.moderationTaskId !== args.moderationTaskId) {
    return false;
  }
  if (
    args.organizationId !== undefined &&
    booking.organizationId !== args.organizationId
  ) {
    return false;
  }
  await ctx.db.patch("bookings", booking._id, {
    moderationTaskId: undefined,
  });
  return true;
}

/** Allowlisted booking material row DTO for `getBooking`. */
export interface BookingLineMaterialDto {
  _id: Id<"bookingMaterials">;
  _creationTime: number;
  organizationId: Id<"organizations">;
  bookingLineId: Id<"bookingLines">;
  materialId: Id<"catalogMaterials">;
  quantityMilli: number;
  unitPriceCents: number;
  lineCostCents: number;
  /** Internal unit cost, included only for staff-tier viewers. */
  costPerUnitCents?: number;
}

/** Allowlisted booking line row DTO for `getBooking`. */
export interface BookingLineDto {
  _id: Id<"bookingLines">;
  _creationTime: number;
  organizationId: Id<"organizations">;
  bookingId: Id<"bookings">;
  itemId: string;
  variantName?: string;
  kind?: "flat" | "time";
  description: string;
  startsAt: number;
  endsAt: number;
  resourceId?: Id<"catalogResources">;
  quantity: number;
  setupFeeCents: number;
  timeCostCents: number;
  materialCostCents: number;
  lineTotalCents: number;
  rateCents: number;
  unitName: string;
  durationMinutes: number;
  materials: Array<BookingLineMaterialDto>;
}

/** Allowlisted booking summary DTO returned by `listBookings`. */
export interface BookingSummaryDto {
  _id: Id<"bookings">;
  _creationTime: number;
  organizationId: Id<"organizations">;
  kind: Doc<"bookings">["kind"];
  eventTypeId?: Id<"eventTypes">;
  occurrenceId?: Id<"occurrences">;
  participantProfileId: Id<"userProfile">;
  assignedStaffProfileId?: Id<"userProfile">;
  title: string;
  status: Doc<"bookings">["status"];
  totalCents: number;
  totalPaidCents: number;
  stockAllocated: boolean;
  stockConsumed?: boolean;
  fulfillmentMode?: Doc<"bookings">["fulfillmentMode"];
  materialMode?: Doc<"bookings">["materialMode"];
  pricingVariant?: string;
  createdAt?: number;
  archivalDeadline?: number;
  /** Staff-tier-only moderation metadata; task pointers are never exposed. */
  moderationStatus?: Doc<"bookings">["moderationStatus"];
  moderationCategory?: string;
}

/** Allowlisted booking detail DTO returned by `getBooking`. */
export interface BookingDetailDto extends BookingSummaryDto {
  description: string;
  notes: string;
  lines: Array<BookingLineDto>;
  /** True when lines or any line's materials exceeded the bounded read cap. */
  truncated: boolean;
}

function compareDtoRowsAsc(
  a: { _creationTime: number; _id: string },
  b: { _creationTime: number; _id: string },
): number {
  return a._creationTime - b._creationTime || a._id.localeCompare(b._id);
}

function buildBookingSummaryDto(
  booking: Doc<"bookings">,
  viewerIsStaff: boolean,
): BookingSummaryDto {
  return {
    _id: booking._id,
    _creationTime: booking._creationTime,
    organizationId: booking.organizationId,
    kind: booking.kind,
    title: booking.title,
    status: booking.status,
    participantProfileId: booking.participantProfileId,
    totalCents: booking.totalCents,
    totalPaidCents: booking.totalPaidCents,
    stockAllocated: booking.stockAllocated,
    ...(booking.eventTypeId !== undefined
      ? { eventTypeId: booking.eventTypeId }
      : {}),
    ...(booking.occurrenceId !== undefined
      ? { occurrenceId: booking.occurrenceId }
      : {}),
    ...(booking.assignedStaffProfileId !== undefined
      ? { assignedStaffProfileId: booking.assignedStaffProfileId }
      : {}),
    ...(booking.stockConsumed !== undefined
      ? { stockConsumed: booking.stockConsumed }
      : {}),
    ...(booking.fulfillmentMode !== undefined
      ? { fulfillmentMode: booking.fulfillmentMode }
      : {}),
    ...(booking.materialMode !== undefined
      ? { materialMode: booking.materialMode }
      : {}),
    ...(booking.pricingVariant !== undefined
      ? { pricingVariant: booking.pricingVariant }
      : {}),
    ...(booking.createdAt !== undefined
      ? { createdAt: booking.createdAt }
      : {}),
    ...(booking.archivalDeadline !== undefined
      ? { archivalDeadline: booking.archivalDeadline }
      : {}),
    ...(viewerIsStaff && booking.moderationStatus !== undefined
      ? { moderationStatus: booking.moderationStatus }
      : {}),
    ...(viewerIsStaff && booking.moderationCategory !== undefined
      ? { moderationCategory: booking.moderationCategory }
      : {}),
  };
}

function buildBookingLineMaterialDto(
  row: Doc<"bookingMaterials">,
  viewerIsStaff: boolean,
): BookingLineMaterialDto {
  return {
    _id: row._id,
    _creationTime: row._creationTime,
    organizationId: row.organizationId,
    bookingLineId: row.bookingLineId,
    materialId: row.materialId,
    quantityMilli: row.quantityMilli,
    unitPriceCents: row.unitPriceCents,
    lineCostCents: row.lineCostCents,
    ...(viewerIsStaff && row.costPerUnitCents !== undefined
      ? { costPerUnitCents: row.costPerUnitCents }
      : {}),
  };
}

function buildBookingLineDto(
  line: Doc<"bookingLines">,
  materials: Array<Doc<"bookingMaterials">>,
  viewerIsStaff: boolean,
): BookingLineDto {
  return {
    _id: line._id,
    _creationTime: line._creationTime,
    organizationId: line.organizationId,
    bookingId: line.bookingId,
    itemId: line.itemId,
    description: line.description,
    startsAt: line.startsAt,
    endsAt: line.endsAt,
    quantity: line.quantity,
    setupFeeCents: line.setupFeeCents,
    timeCostCents: line.timeCostCents,
    materialCostCents: line.materialCostCents,
    lineTotalCents: line.lineTotalCents,
    rateCents: line.rateCents,
    unitName: line.unitName,
    durationMinutes: line.durationMinutes,
    ...(line.variantName !== undefined
      ? { variantName: line.variantName }
      : {}),
    ...(line.kind !== undefined ? { kind: line.kind } : {}),
    ...(line.resourceId !== undefined ? { resourceId: line.resourceId } : {}),
    materials: materials.map((row) =>
      buildBookingLineMaterialDto(row, viewerIsStaff),
    ),
  };
}

/** Arguments for {@link getBooking}. */
export interface GetBookingArgs {
  booking: Doc<"bookings">;
  /** Staff tier from authz policy (`actorIsStaffTier`). */
  viewerIsStaff: boolean;
}

/**
 * Project a strict allowlist booking detail DTO for an authenticated viewer
 * after endpoint policy checks: explicit booking/line/material fields only,
 * deterministic line/material ordering, staff-only internal `costPerUnitCents`
 * and moderation status/category, honest `+1` look-ahead `truncated` flag
 * instead of failing closed on legacy over-cap child rows, and no internal
 * pointers or raw payloads.
 */
export async function getBooking(
  ctx: Pick<QueryCtx, "db">,
  args: GetBookingArgs,
): Promise<BookingDetailDto> {
  const { booking } = args;
  // Allow up to MAX child visible rows plus internal secondary-resource
  // occupancy rows (bounded by event-type resource joins) without leaking or
  // undercounting visible rows; corrupt foreign-org children are skipped too.
  const maxRawChildRows = MAX_BOOKING_CHILD_ROWS * 2 + 1;
  const rawLines = await ctx.db
    .query("bookingLines")
    .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
    .take(maxRawChildRows);
  const visibleLines = rawLines.filter(
    (line) =>
      line.organizationId === booking.organizationId &&
      line.occupancySourceLineId === undefined,
  );
  let truncated =
    rawLines.length >= maxRawChildRows ||
    visibleLines.length > MAX_BOOKING_CHILD_ROWS;
  const lines = visibleLines.slice(0, MAX_BOOKING_CHILD_ROWS);
  const sortedLines = [...lines].sort(compareDtoRowsAsc);
  const linesDto: Array<BookingLineDto> = [];
  for (const line of sortedLines) {
    const rawMaterials = await ctx.db
      .query("bookingMaterials")
      .withIndex("by_line", (q) => q.eq("bookingLineId", line._id))
      .take(maxRawChildRows);
    const visibleMaterials = rawMaterials.filter(
      (row) => row.organizationId === booking.organizationId,
    );
    const materialsTruncated =
      rawMaterials.length >= maxRawChildRows ||
      visibleMaterials.length > MAX_BOOKING_CHILD_ROWS;
    if (materialsTruncated) truncated = true;
    const materials = visibleMaterials.slice(0, MAX_BOOKING_CHILD_ROWS);
    const sortedMaterials = [...materials].sort(compareDtoRowsAsc);
    linesDto.push(
      buildBookingLineDto(line, sortedMaterials, args.viewerIsStaff),
    );
  }
  return {
    ...buildBookingSummaryDto(booking, args.viewerIsStaff),
    description: booking.description,
    notes: booking.notes,
    lines: linesDto,
    truncated,
  };
}

/** Arguments for {@link listBookings}. */
export interface ListBookingsArgs {
  organizationId: Id<"organizations">;
  viewerProfileId: Id<"userProfile">;
  status?: string;
  viewerIsStaffTier: boolean;
}

/**
 * List bookings visible to an authenticated viewer after endpoint policy
 * checks as strict allowlist summary DTOs. Staff tier gets up to 200 org
 * bookings merged newest-first across all status buckets (or one
 * exact-status bucket); other viewers get only their own participant bookings
 * newest-first with moderation metadata omitted, filtered by exact status
 * string when provided. The non-staff status filter keyset-scans
 * `by_org_participant` newest-first in batches of 200 (cursor on
 * `_creationTime`/`_id`) collecting matching rows until 200 are collected or
 * rows are exhausted, so an older matching booking is not hidden behind 200
 * newer non-matching rows; scanning past
 * {@link MAX_PARTICIPANT_BOOKING_SCAN} rows fails closed.
 */
export async function listBookings(
  ctx: Pick<QueryCtx, "db">,
  args: ListBookingsArgs,
): Promise<Array<BookingSummaryDto>> {
  const isStaffTier = args.viewerIsStaffTier;
  if (isStaffTier) {
    if (args.status !== undefined) {
      const status = BOOKING_STATUS_ORDER.find((s) => s === args.status);
      if (!status) return [];
      const rows = await ctx.db
        .query("bookings")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", args.organizationId).eq("status", status),
        )
        .order("desc")
        .take(200);
      return [...rows]
        .sort(compareBookingsNewestFirst)
        .map((booking) => buildBookingSummaryDto(booking, true));
    }
    // No status filter: newest-first across every status bucket. Querying
    // by_org_status without a status equality walks lexically by status and
    // would truncate other statuses behind 200 rows of one status.
    const perStatus = await Promise.all(
      BOOKING_STATUS_ORDER.map((status) =>
        ctx.db
          .query("bookings")
          .withIndex("by_org_status", (q) =>
            q.eq("organizationId", args.organizationId).eq("status", status),
          )
          .order("desc")
          .take(200),
      ),
    );
    return perStatus
      .flat()
      .sort(compareBookingsNewestFirst)
      .slice(0, 200)
      .map((booking) => buildBookingSummaryDto(booking, true));
  }
  if (args.status === undefined) {
    const rows = await ctx.db
      .query("bookings")
      .withIndex("by_org_participant", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("participantProfileId", args.viewerProfileId),
      )
      .order("desc")
      .take(MAX_BOOKING_LIST_PAGE_SIZE);
    return [...rows]
      .sort(compareBookingsNewestFirst)
      .map((booking) => buildBookingSummaryDto(booking, false));
  }
  // Status-filtered: keyset-batch newest-first over by_org_participant
  // instead of taking the newest 200 rows and filtering in memory (which hid
  // older matching bookings behind 200 newer non-matching ones). Batches of
  // 200 advance a (_creationTime, _id) cursor; scanning more than
  // MAX_PARTICIPANT_BOOKING_SCAN rows fails closed.
  const status = args.status;
  const collected: Array<Doc<"bookings">> = [];
  let scanned = 0;
  let cursor: { creationTime: number; id: Id<"bookings"> } | null = null;
  while (collected.length < MAX_BOOKING_LIST_PAGE_SIZE) {
    if (scanned >= MAX_PARTICIPANT_BOOKING_SCAN) {
      throw new ConvexError(
        "Too many participant bookings to filter by status",
      );
    }
    const currentCursor: { creationTime: number; id: Id<"bookings"> } | null =
      cursor;
    const batch: Array<Doc<"bookings">> = await ctx.db
      .query("bookings")
      .withIndex("by_org_participant", (q) => {
        const base = q
          .eq("organizationId", args.organizationId)
          .eq("participantProfileId", args.viewerProfileId);
        return currentCursor === null
          ? base
          : base.lte("_creationTime", currentCursor.creationTime);
      })
      .order("desc")
      // Keyset cursor tie-break skips rows at/before the cursor id;
      // the index range already seeks to the cursor key.
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => {
        if (currentCursor === null) return true;
        return q.or(
          q.lt(q.field("_creationTime"), currentCursor.creationTime),
          q.and(
            q.eq(q.field("_creationTime"), currentCursor.creationTime),
            q.lt(q.field("_id"), currentCursor.id),
          ),
        );
      })
      .take(MAX_BOOKING_LIST_PAGE_SIZE);
    if (batch.length === 0) break;
    scanned += batch.length;
    for (const booking of batch) {
      if (
        booking.status === status &&
        collected.length < MAX_BOOKING_LIST_PAGE_SIZE
      ) {
        collected.push(booking);
      }
    }
    const last = batch[batch.length - 1];
    if (last === undefined) break;
    cursor = { creationTime: last._creationTime, id: last._id };
    if (batch.length < MAX_BOOKING_LIST_PAGE_SIZE) break;
  }
  return [...collected]
    .sort(compareBookingsNewestFirst)
    .map((booking) => buildBookingSummaryDto(booking, false));
}

/** Arguments for {@link assignStaff}. */
export interface AssignStaffArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  bookingId: Id<"bookings">;
  staffProfileId: Id<"userProfile">;
}

/**
 * Assign an active, non-suspended staff-tier org member to a booking after
 * endpoint policy checks. Rejects assigning the booking's participant,
 * suspended profiles, missing profiles, and non-active or non-staff-tier
 * memberships; patches the booking and writes a `booking.assigned` audit row.
 */
export async function assignStaff(
  ctx: Pick<MutationCtx, "db">,
  args: AssignStaffArgs,
): Promise<void> {
  const booking = await loadBooking(ctx, args.bookingId, args.organizationId);
  if (args.staffProfileId === booking.participantProfileId) {
    throw new ConvexError("Cannot assign a booking to its participant");
  }
  const assigneeProfile = await getProfileById(ctx, args.staffProfileId);
  if (isProfileSuspendedProfile(assigneeProfile)) {
    throw new ConvexError("Assignee account is suspended");
  }
  const membership = await getMembership(
    ctx,
    args.organizationId,
    args.staffProfileId,
  );
  const assigneeIsStaffTier = isActiveStaffTierMembership(
    membership,
    assigneeProfile?.privileges,
  );
  if (!assigneeIsStaffTier) {
    throw new ConvexError("Assignee must be an active staff-tier member");
  }
  await ctx.db.patch("bookings", booking._id, {
    assignedStaffProfileId: args.staffProfileId,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "booking.assigned",
    targetType: "booking",
    targetId: booking._id,
    details: args.staffProfileId,
  });
}

/** Arguments for {@link updateBookingStatus}. */
export interface UpdateBookingStatusArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  booking: Doc<"bookings">;
  actorKind: BookingActorKind;
  actorIsOrgAdmin: boolean;
  status?: string;
  makerId?: Id<"userProfile"> | null;
}

/** Result of {@link updateBookingStatus}. */
export interface UpdateBookingStatusResult {
  from: BookingStatus;
  to: BookingStatus;
  changed: boolean;
  registrationStatus: string | null;
}

/**
 * Staff booking update after endpoint policy checks: optionally assigns,
 * reassigns, or unassigns the maker (validating participant/suspension/active
 * staff-tier membership and auditing `booking.assigned`), then optionally
 * normalizes a legacy-cased status alias and runs the lifecycle transition
 * engine. Returns the from/to statuses, whether anything changed (including
 * assignment), and the lifecycle registration status.
 */
export async function updateBookingStatus(
  ctx: Pick<MutationCtx, "db">,
  args: UpdateBookingStatusArgs,
): Promise<UpdateBookingStatusResult> {
  const { booking } = args;
  const from = booking.status;
  let makerChanged = false;
  if (args.makerId !== undefined) {
    if (args.makerId === null) {
      if (booking.assignedStaffProfileId !== undefined) {
        await ctx.db.patch("bookings", booking._id, {
          assignedStaffProfileId: undefined,
        });
        makerChanged = true;
        await writeAudit(ctx, {
          organizationId: args.organizationId,
          actorProfileId: args.actorProfileId,
          action: "booking.assigned",
          targetType: "booking",
          targetId: booking._id,
          details: "unassigned",
        });
      }
    } else {
      if (args.makerId === booking.participantProfileId) {
        throw new ConvexError("Cannot assign a booking to its participant");
      }
      const assignee = await getProfileById(ctx, args.makerId);
      if (!assignee) throw new ConvexError("Assignee profile not found");
      if (isProfileSuspendedProfile(assignee)) {
        throw new ConvexError("Assignee account is suspended");
      }
      const membership = await getMembership(
        ctx,
        args.organizationId,
        args.makerId,
      );
      const makerIsStaffTier = isActiveStaffTierMembership(
        membership,
        assignee.privileges,
      );
      if (!makerIsStaffTier) {
        throw new ConvexError("Assignee must be an active staff-tier member");
      }
      if (booking.assignedStaffProfileId !== args.makerId) {
        await ctx.db.patch("bookings", booking._id, {
          assignedStaffProfileId: args.makerId,
        });
        makerChanged = true;
        await writeAudit(ctx, {
          organizationId: args.organizationId,
          actorProfileId: args.actorProfileId,
          action: "booking.assigned",
          targetType: "booking",
          targetId: booking._id,
          details: args.makerId,
        });
      }
    }
  }
  if (args.status === undefined) {
    const fresh = await ctx.db.get("bookings", booking._id);
    return {
      from,
      to: fresh?.status ?? booking.status,
      changed: makerChanged,
      registrationStatus: null,
    };
  }
  const to = normalizeLegacyBookingStatus(args.status);
  const fresh = await ctx.db.get("bookings", booking._id);
  if (!fresh) throw new ConvexError("Booking not found in this organization");
  if (fresh.status === to) {
    return {
      from,
      to: fresh.status,
      changed: makerChanged,
      registrationStatus: null,
    };
  }
  const transitioned = await transitionBooking(ctx, {
    booking: fresh,
    to,
    actorKind: args.actorKind,
    actorProfileId: args.actorProfileId,
    actorIsOrgAdmin: args.actorIsOrgAdmin,
  });
  return {
    from: transitioned.from,
    to: transitioned.to,
    changed: transitioned.changed || makerChanged,
    registrationStatus: transitioned.registrationStatus,
  };
}

/** Arguments for {@link updateBookingDetails}. */
export interface UpdateBookingDetailsArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  /** Staff tier from authz policy (`actorIsStaffTier`). */
  actorIsStaffTier: boolean;
  actorIsPlatformAdmin: boolean;
  bookingId: Id<"bookings">;
  title?: string;
  description?: string;
  notes?: string;
  formResponses?: string;
  materialMode?: "provide-own" | "buy-from-lab";
  fulfillmentMode?: "self-service" | "full-service";
  attachmentFileIds?: Array<Id<"fileRecords">>;
}

/**
 * Edit mutable booking details (bounded text, validated registration form
 * responses, material/fulfillment modes, and gateway-claimed attachments with
 * MIME allow-list + old-claim release) as the own-booking participant while
 * pending or as a staff-tier actor. Rejects closed bookings and non-pending
 * participant edits, patches only changed fields, re-queues moderation when
 * moderation texts changed, emits `booking.updated`, and audits the changed
 * keys. Returns early with no writes when the patch is empty.
 */
export async function updateBookingDetails(
  ctx: MutationCtx,
  args: UpdateBookingDetailsArgs,
): Promise<void> {
  const booking = await loadBooking(ctx, args.bookingId, args.organizationId);
  const validEventType = booking.eventTypeId
    ? await getEventTypeById(ctx, {
        organizationId: args.organizationId,
        eventTypeId: booking.eventTypeId,
      })
    : null;
  const isSelf = booking.participantProfileId === args.actorProfileId;
  const isStaffTier = args.actorIsStaffTier;
  if (!isSelf && !isStaffTier) {
    throw new ConvexError("Forbidden: insufficient-role");
  }
  if (!isStaffTier && booking.status !== "pending") {
    throw new ConvexError("Participants can only edit bookings while pending");
  }
  if (
    booking.status === "claimed" ||
    booking.status === "cancelled" ||
    booking.status === "rejected"
  ) {
    throw new ConvexError("Booking is closed");
  }
  const patch: Partial<Doc<"bookings">> = {};
  if (args.title !== undefined) {
    patch.title = normalizeBoundedText(
      args.title,
      "title",
      MODERATION_LIMITS.maxTitleLength,
    );
  }
  if (args.description !== undefined) {
    patch.description = normalizeBoundedText(
      args.description,
      "description",
      MODERATION_LIMITS.maxDescriptionLength,
    );
  }
  if (args.notes !== undefined) {
    patch.notes = normalizeBoundedText(
      args.notes,
      "notes",
      MODERATION_LIMITS.maxNotesLength,
    );
  }
  if (args.formResponses !== undefined) {
    const boundedRaw = normalizeBoundedText(
      args.formResponses,
      "formResponses",
      MODERATION_LIMITS.maxFormResponsesLength,
    );
    if (validEventType?.formFields && validEventType.formFields.length > 0) {
      let parsed: unknown = {};
      if (boundedRaw) {
        try {
          parsed = JSON.parse(boundedRaw) as unknown;
        } catch {
          throw new ConvexError("formResponses must be valid JSON");
        }
      }
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        throw new ConvexError(
          "Invalid registration form: formResponses must be a JSON object",
        );
      }
      const result = validateForm(
        validEventType.formFields,
        parsed as Record<string, unknown>,
      );
      if (!result.valid) {
        const first = result.errors[0];
        throw new ConvexError(
          `Invalid registration form: ${first?.message ?? "validation failed"}`,
        );
      }
      patch.formResponses = normalizeBoundedText(
        JSON.stringify(result.cleaned),
        "formResponses",
        MODERATION_LIMITS.maxFormResponsesLength,
      );
    } else {
      patch.formResponses = boundedRaw;
    }
  }
  if (args.materialMode !== undefined) {
    patch.materialMode = args.materialMode;
  }
  if (args.fulfillmentMode !== undefined) {
    patch.fulfillmentMode = args.fulfillmentMode;
  }
  if (args.attachmentFileIds !== undefined) {
    const fileIds = [...new Set(args.attachmentFileIds)];
    const allowedMimes = validEventType?.fileTypes?.length
      ? validEventType.fileTypes.flatMap(
          (category) => FILE_CATEGORIES[category] ?? [category],
        )
      : null;
    const claimed = await claimGatewayFileIds(ctx, {
      fileIds,
      claimedByType: "booking",
      claimedById: String(booking._id),
      actorProfileId: args.actorProfileId,
      allowedUploaderProfileIds: [
        ...new Set([args.actorProfileId, booking.participantProfileId]),
      ],
      actorIsPlatformAdmin: args.actorIsPlatformAdmin,
      organizationId: args.organizationId,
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
    const nextFileIds = claimed.map((entry) => entry.fileId);
    const previousFileIds = booking.attachmentFileIds ?? [];
    const removedFileIds = previousFileIds.filter(
      (oldId) => !nextFileIds.includes(oldId),
    );
    if (removedFileIds.length > 0) {
      await releaseGatewayFileClaims(ctx, {
        fileIds: removedFileIds,
        claimedByType: "booking",
        claimedById: String(booking._id),
      });
    }
    patch.attachmentFileIds = nextFileIds;
  }
  if (Object.keys(patch).length === 0) return;
  await ctx.db.patch("bookings", booking._id, patch);
  const finalBooking = { ...booking, ...patch };
  if (
    !sameTextList(
      bookingModerationTexts(booking),
      bookingModerationTexts(finalBooking),
    )
  ) {
    await enqueueTargetModeration(ctx, {
      organizationId: args.organizationId,
      targetType: "booking",
      targetId: booking._id,
      texts: bookingModerationTexts(finalBooking),
    });
  }
  await emitDomainEvent(ctx, {
    organizationId: args.organizationId,
    aggregateType: "booking",
    aggregateId: booking._id,
    eventType: "booking.updated",
    payload: {
      bookingId: booking._id,
      changed: Object.keys(patch),
      actorProfileId: args.actorProfileId,
    },
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "booking.updated",
    targetType: "booking",
    targetId: booking._id,
    details: Object.keys(patch).join(","),
  });
}

/** Arguments for {@link transitionBookingStatus}. */
export interface TransitionBookingStatusArgs {
  booking: Doc<"bookings">;
  to: BookingStatus;
  actorKind: BookingActorKind;
  actorProfileId: Id<"userProfile">;
  actorIsOrgAdmin: boolean;
}

/**
 * Apply a booking lifecycle transition for an authenticated actor after
 * endpoint policy/relationship checks, delegating to the lifecycle engine
 * with the resolved actor kind and org-admin flag.
 */
export async function transitionBookingStatus(
  ctx: Pick<MutationCtx, "db">,
  args: TransitionBookingStatusArgs,
): Promise<TransitionBookingResult> {
  return await transitionBooking(ctx, {
    booking: args.booking,
    to: args.to,
    actorKind: args.actorKind,
    actorProfileId: args.actorProfileId,
    actorIsOrgAdmin: args.actorIsOrgAdmin,
  });
}
