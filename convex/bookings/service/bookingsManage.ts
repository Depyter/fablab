// Bookings management domain service: booking detail/list read models, staff
import { ConvexError } from "convex/values";
import { validateForm } from "../../../shared/forms";
import { evaluatePolicy, hasPlatformPrivilege } from "../../../shared/policy";
import { isRecord } from "../../../shared/primitives";
import { internal } from "../../_generated/api";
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
import {
  compareByCreationAsc,
  compareByCreationDesc,
  resolveScanLimit,
  resolveSortOrder,
} from "../../lib/invariants";
import type { ModerationStatus } from "../../lib/moderationState";
import {
  createScopedTimeIdCursorCodec,
  decodeJsonCursorObject,
  decodeLegacyCursorTimeFields,
  normalizeCursorId,
  normalizeCursorIdWithFakeFallback,
  timeIdTieBreakFilter,
  toLookaheadRowsPage,
} from "../../lib/pagination";
import { estimateRowsReadBytes } from "../../lib/readBudget";
import { writeBookingAudit } from "./bookingAudit";
import {
  type BookingActorKind,
  type BookingStatus,
  type TransitionBookingResult,
  transitionBooking,
} from "./lifecycle";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
const MAX_BOOKING_SCAN = 5000;
const MAX_OCCURRENCE_BOOKING_SCAN = 2000;
export const MAX_BOOKING_CHILD_ROWS = 1000;
export const MAX_BOOKING_REFERENCE_ROWS = 2000;
export const MAX_BOOKING_LIST_PAGE_SIZE = 200;
export const MAX_PARTICIPANT_BOOKING_SCAN = 10000;
const BOOKING_PAGE_CURSOR = createScopedTimeIdCursorCodec<"bookings">(
  "Invalid booking page cursor",
);
const PAYMENT_PAGE_CURSOR = createScopedTimeIdCursorCodec<"payments">(
  "Invalid payment page cursor",
);
function fail(message: string): never {
  throw new ConvexError(message);
}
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
const BOOKING_STATUS_SET: ReadonlySet<string> = new Set(BOOKING_STATUS_ORDER);
function isBookingStatus(value: unknown): value is BookingStatus {
  return typeof value === "string" && BOOKING_STATUS_SET.has(value);
}
function normalizeLegacyBookingStatus(status: string): BookingStatus {
  const normalized = status.trim().toLowerCase();
  if (isBookingStatus(normalized)) return normalized;
  fail(`Unknown booking status: ${status}`);
}
export async function getBookingById(
  ctx: DbCtx,
  bookingOrArgs:
    | Id<"bookings">
    | { bookingId: Id<"bookings">; organizationId?: Id<"organizations"> },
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
export async function loadBooking(
  ctx: DbCtx,
  bookingOrArgs:
    | Id<"bookings">
    | { bookingId: Id<"bookings">; organizationId: Id<"organizations"> },
  organizationId?: Id<"organizations">,
): Promise<Doc<"bookings">> {
  const bookingId =
    typeof bookingOrArgs === "string" ? bookingOrArgs : bookingOrArgs.bookingId;
  const scopedOrganizationId =
    typeof bookingOrArgs === "string"
      ? organizationId
      : bookingOrArgs.organizationId;
  if (scopedOrganizationId === undefined) {
    fail("Booking not found in this organization");
  }
  const booking = await getBookingById(ctx, {
    bookingId,
    organizationId: scopedOrganizationId,
  });
  if (!booking) fail("Booking not found in this organization");
  return booking;
}
export interface ListBookingDocsByOrgArgs {
  organizationId: Id<"organizations">;
  status?: Doc<"bookings">["status"];
  order?: "asc" | "desc";
  limit?: number;
  cursor?: string;
}
export interface ListBookingDocsByOrgResult {
  rows: Array<Doc<"bookings">>;
  truncated: boolean;
  nextCursor?: string;
}
export interface ListBookingDocsByOrgWithStatsResult
  extends ListBookingDocsByOrgResult {
  rawScanned: number;
  rawBytes: number;
}
function normalizeCursorIdForTable<TableName extends "bookings" | "payments">(
  ctx: DbCtx,
  table: TableName,
  rawId: string,
  message: string,
): Id<TableName> {
  return normalizeCursorId(
    rawId,
    message,
    typeof ctx.db.normalizeId === "function"
      ? (id) => ctx.db.normalizeId(table, id)
      : undefined,
  );
}
function decodeBookingPageCursor(
  ctx: DbCtx,
  raw: string,
  expectedStatus?: Doc<"bookings">["status"],
): {
  status: Doc<"bookings">["status"];
  creationTime: number;
  id: Id<"bookings">;
} {
  const message = "Invalid booking page cursor";
  const record = decodeJsonCursorObject(raw, message);
  if (!Object.hasOwn(record, "scope")) {
    const keys = Object.keys(record);
    const status = record.status;
    if (
      keys.length < 3 ||
      keys.length > 4 ||
      keys.some(
        (key) =>
          key !== "status" &&
          key !== "creationTime" &&
          key !== "creationTimeFraction" &&
          key !== "id",
      ) ||
      !isBookingStatus(status) ||
      (expectedStatus !== undefined && status !== expectedStatus)
    ) {
      fail(message);
    }
    const rawId = record.id;
    if (typeof rawId !== "string" || rawId.length === 0) fail(message);
    return {
      status,
      creationTime: decodeLegacyCursorTimeFields(record, message),
      id: normalizeCursorIdForTable(ctx, "bookings", rawId, message),
    };
  }
  const status = record.scope;
  if (
    !isBookingStatus(status) ||
    (expectedStatus !== undefined && status !== expectedStatus)
  ) {
    fail(message);
  }
  return {
    status,
    ...BOOKING_PAGE_CURSOR.decodeScoped(raw, status, {
      normalizeId: (id) =>
        normalizeCursorIdForTable(ctx, "bookings", id, message),
    }),
  };
}
function encodeBookingPageCursor(booking: Doc<"bookings">): string {
  return BOOKING_PAGE_CURSOR.encode(booking, booking.status);
}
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
export async function listBookingDocsByOrgWithStats(
  ctx: DbCtx,
  args: ListBookingDocsByOrgArgs,
): Promise<ListBookingDocsByOrgWithStatsResult> {
  const limit = resolveScanLimit(args.limit, MAX_BOOKING_SCAN);
  const order = resolveSortOrder(args.order);
  const asc = order === "asc";
  const status = args.status;
  const cursor =
    args.cursor !== undefined
      ? decodeBookingPageCursor(ctx, args.cursor, args.status)
      : null;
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
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => {
        if (cursor === null) return true;
        const beyond = asc
          ? q.gt(q.field("status"), cursor.status)
          : q.lt(q.field("status"), cursor.status);
        return q.or(
          beyond,
          q.and(
            q.eq(q.field("status"), cursor.status),
            timeIdTieBreakFilter(q, cursor, order),
          ),
        );
      })
      .take(limit + 1);
    rawScanned = raw.length;
    rawBytes = estimateRowsReadBytes(raw);
  } else {
    // Unfiltered status order walks status buckets lexically: seek the cursor
    // bucket separately so earlier rows are never rescanned, then remaining
    // status buckets strictly past the cursor status.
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
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => timeIdTieBreakFilter(q, cursor, order))
      .take(limit + 1);
    rawScanned = sameStatus.length;
    rawBytes = estimateRowsReadBytes(sameStatus);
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
      rawBytes += estimateRowsReadBytes(laterStatuses);
      raw = [...sameStatus, ...laterStatuses];
    }
  }
  return {
    ...toLookaheadRowsPage(raw, limit, encodeBookingPageCursor),
    rawScanned,
    rawBytes,
  };
}
export interface ListBookingDocsByOccurrenceArgs {
  occurrenceId: Id<"occurrences">;
  organizationId?: Id<"organizations">;
  order?: "asc" | "desc";
  limit?: number;
}
export async function listBookingDocsByOccurrence(
  ctx: DbCtx,
  args: ListBookingDocsByOccurrenceArgs,
): Promise<{ rows: Array<Doc<"bookings">>; truncated: boolean }> {
  const limit = resolveScanLimit(args.limit, MAX_OCCURRENCE_BOOKING_SCAN);
  const raw = await ctx.db
    .query("bookings")
    .withIndex("by_occurrence", (q) => q.eq("occurrenceId", args.occurrenceId))
    .order(resolveSortOrder(args.order))
    .take(limit + 1);
  const { rows, truncated } = toLookaheadRowsPage(raw, limit);
  return {
    rows:
      args.organizationId === undefined
        ? rows
        : rows.filter((b) => b.organizationId === args.organizationId),
    truncated,
  };
}
export const listBookingsByOccurrence = listBookingDocsByOccurrence;
export interface ListPaymentDocsPageByBookingArgs {
  organizationId: Id<"organizations">;
  bookingId: Id<"bookings">;
  limit?: number;
  cursor?: string;
  order?: "asc" | "desc";
}
export interface ListPaymentDocsPageByBookingResult {
  rows: Array<Doc<"payments">>;
  truncated: boolean;
  nextCursor?: string;
}
export interface ListPaymentDocsPageByBookingWithStatsResult
  extends ListPaymentDocsPageByBookingResult {
  rawScanned: number;
  rawBytes: number;
}
async function normalizePaymentCursorId(
  ctx: DbCtx,
  bookingId: Id<"bookings">,
  rawId: string,
  message: string,
): Promise<Id<"payments">> {
  const normalizeId =
    typeof ctx.db.normalizeId === "function"
      ? (id: string) => ctx.db.normalizeId("payments", id)
      : undefined;
  // Fake dbs in unit tests may omit `normalizeId`; require the cursor row to
  // exist via `get`/query so forged IDs still fail closed.
  const lookup =
    normalizeId === undefined && typeof ctx.db.query === "function"
      ? async (id: Id<"payments">): Promise<unknown> => {
          if (typeof ctx.db.get === "function") {
            return await ctx.db.get("payments", id);
          }
          try {
            const rows = await ctx.db
              .query("payments")
              .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
              // eslint-disable-next-line @convex-dev/no-filter-in-query
              .filter((q) => q.eq(q.field("_id"), id))
              .take(1);
            return rows[0] ?? null;
          } catch {
            return null;
          }
        }
      : undefined;
  return await normalizeCursorIdWithFakeFallback(rawId, message, {
    ...(normalizeId !== undefined ? { normalizeId } : {}),
    ...(lookup !== undefined ? { lookup } : {}),
  });
}
async function decodePaymentPageCursor(
  ctx: DbCtx,
  bookingId: Id<"bookings">,
  raw: string,
  order: "asc" | "desc",
) {
  const message = "Invalid payment page cursor";
  const record = decodeJsonCursorObject(raw, message);
  if (!Object.hasOwn(record, "scope")) {
    const keys = Object.keys(record);
    const recordOrder = record.order;
    if (
      keys.length < 3 ||
      keys.length > 4 ||
      keys.some(
        (key) =>
          key !== "order" &&
          key !== "creationTime" &&
          key !== "creationTimeFraction" &&
          key !== "id",
      ) ||
      (recordOrder !== "asc" && recordOrder !== "desc") ||
      recordOrder !== order
    ) {
      fail(message);
    }
    const rawId = record.id;
    if (typeof rawId !== "string" || rawId.length === 0) fail(message);
    return {
      creationTime: decodeLegacyCursorTimeFields(record, message),
      id: await normalizePaymentCursorId(ctx, bookingId, rawId, message),
    };
  }
  const cursor = PAYMENT_PAGE_CURSOR.decodeScoped(raw, order);
  return {
    creationTime: cursor.creationTime,
    id: await normalizePaymentCursorId(ctx, bookingId, cursor.id, message),
  };
}
function encodePaymentPageCursor(
  payment: Doc<"payments">,
  order: "asc" | "desc",
): string {
  return PAYMENT_PAGE_CURSOR.encode(payment, order);
}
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
export async function listPaymentDocsPageByBookingWithStats(
  ctx: DbCtx,
  args: ListPaymentDocsPageByBookingArgs,
): Promise<ListPaymentDocsPageByBookingWithStatsResult> {
  const limit = resolveScanLimit(args.limit, MAX_BOOKING_SCAN);
  const order = resolveSortOrder(args.order);
  const asc = order === "asc";
  const cursor =
    args.cursor !== undefined
      ? await decodePaymentPageCursor(ctx, args.bookingId, args.cursor, order)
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
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) =>
      cursor === null ? true : timeIdTieBreakFilter(q, cursor, order),
    )
    .take(limit + 1);
  const page = toLookaheadRowsPage(raw, limit, (payment) =>
    encodePaymentPageCursor(payment, order),
  );
  return {
    ...page,
    rows: page.rows.filter((p) => p.organizationId === args.organizationId),
    rawScanned: raw.length,
    rawBytes: estimateRowsReadBytes(raw),
  };
}
export interface ApplyBookingModerationStateArgs {
  bookingId: Id<"bookings">;
  moderationStatus: ModerationStatus;
  moderationCategory?: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  organizationId?: Id<"organizations">;
}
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
  await ctx.db.patch("bookings", booking._id, { moderationTaskId: undefined });
  return true;
}
export interface BookingLineMaterialDto {
  _id: Id<"bookingMaterials">;
  _creationTime: number;
  organizationId: Id<"organizations">;
  bookingLineId: Id<"bookingLines">;
  materialId: Id<"catalogMaterials">;
  quantityMilli: number;
  unitPriceCents: number;
  lineCostCents: number;
  costPerUnitCents?: number;
}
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
  moderationStatus?: Doc<"bookings">["moderationStatus"];
  moderationCategory?: string;
}
export interface BookingDetailDto extends BookingSummaryDto {
  description: string;
  notes: string;
  lines: Array<BookingLineDto>;
  truncated: boolean;
}
function buildBookingSummaryDto(
  booking: Doc<"bookings">,
  viewerIsStaff: boolean,
): BookingSummaryDto {
  const dto: BookingSummaryDto = {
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
  };
  if (booking.eventTypeId !== undefined) dto.eventTypeId = booking.eventTypeId;
  if (booking.occurrenceId !== undefined)
    dto.occurrenceId = booking.occurrenceId;
  if (booking.assignedStaffProfileId !== undefined) {
    dto.assignedStaffProfileId = booking.assignedStaffProfileId;
  }
  if (booking.stockConsumed !== undefined) {
    dto.stockConsumed = booking.stockConsumed;
  }
  if (booking.fulfillmentMode !== undefined) {
    dto.fulfillmentMode = booking.fulfillmentMode;
  }
  if (booking.materialMode !== undefined)
    dto.materialMode = booking.materialMode;
  if (booking.pricingVariant !== undefined) {
    dto.pricingVariant = booking.pricingVariant;
  }
  if (booking.createdAt !== undefined) dto.createdAt = booking.createdAt;
  if (booking.archivalDeadline !== undefined) {
    dto.archivalDeadline = booking.archivalDeadline;
  }
  if (viewerIsStaff && booking.moderationStatus !== undefined) {
    dto.moderationStatus = booking.moderationStatus;
  }
  if (viewerIsStaff && booking.moderationCategory !== undefined) {
    dto.moderationCategory = booking.moderationCategory;
  }
  return dto;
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
export interface GetBookingArgs {
  booking: Doc<"bookings">;
  viewerIsStaff: boolean;
}
export async function getBooking(
  ctx: Pick<QueryCtx, "db">,
  args: GetBookingArgs,
): Promise<BookingDetailDto> {
  const { booking } = args;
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
  const sortedLines = [...lines].sort(compareByCreationAsc);
  const linesDto: Array<BookingLineDto> = [];
  for (const line of sortedLines) {
    const rawMaterials = await ctx.db
      .query("bookingMaterials")
      .withIndex("by_line", (q) => q.eq("bookingLineId", line._id))
      .take(maxRawChildRows);
    const visibleMaterials = rawMaterials.filter(
      (row) => row.organizationId === booking.organizationId,
    );
    if (
      rawMaterials.length >= maxRawChildRows ||
      visibleMaterials.length > MAX_BOOKING_CHILD_ROWS
    ) {
      truncated = true;
    }
    const materials = visibleMaterials.slice(0, MAX_BOOKING_CHILD_ROWS);
    linesDto.push(
      buildBookingLineDto(
        line,
        [...materials].sort(compareByCreationAsc),
        args.viewerIsStaff,
      ),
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
export interface ListBookingsArgs {
  organizationId: Id<"organizations">;
  viewerProfileId: Id<"userProfile">;
  status?: string;
  viewerIsStaffTier: boolean;
}
export async function listBookings(
  ctx: Pick<QueryCtx, "db">,
  args: ListBookingsArgs,
): Promise<Array<BookingSummaryDto>> {
  const isStaffTier = args.viewerIsStaffTier;
  if (isStaffTier) {
    if (args.status !== undefined) {
      if (!isBookingStatus(args.status)) return [];
      const status = args.status;
      const rows = await ctx.db
        .query("bookings")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", args.organizationId).eq("status", status),
        )
        .order("desc")
        .take(MAX_BOOKING_LIST_PAGE_SIZE);
      return [...rows]
        .sort(compareByCreationDesc)
        .map((booking) => buildBookingSummaryDto(booking, true));
    }
    const perStatus = await Promise.all(
      BOOKING_STATUS_ORDER.map((status) =>
        ctx.db
          .query("bookings")
          .withIndex("by_org_status", (q) =>
            q.eq("organizationId", args.organizationId).eq("status", status),
          )
          .order("desc")
          .take(MAX_BOOKING_LIST_PAGE_SIZE),
      ),
    );
    return perStatus
      .flat()
      .sort(compareByCreationDesc)
      .slice(0, MAX_BOOKING_LIST_PAGE_SIZE)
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
      .sort(compareByCreationDesc)
      .map((booking) => buildBookingSummaryDto(booking, false));
  }
  const status = args.status;
  const collected: Array<Doc<"bookings">> = [];
  let scanned = 0;
  let cursor: { creationTime: number; id: Id<"bookings"> } | null = null;
  while (collected.length < MAX_BOOKING_LIST_PAGE_SIZE) {
    if (scanned >= MAX_PARTICIPANT_BOOKING_SCAN) {
      fail("Too many participant bookings to filter by status");
    }
    const batch: Array<Doc<"bookings">> = await ctx.db
      .query("bookings")
      .withIndex("by_org_participant", (q) => {
        const base = q
          .eq("organizationId", args.organizationId)
          .eq("participantProfileId", args.viewerProfileId);
        return cursor === null
          ? base
          : base.lte("_creationTime", cursor.creationTime);
      })
      .order("desc")
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) =>
        cursor === null ? true : timeIdTieBreakFilter(q, cursor, "desc"),
      )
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
    .sort(compareByCreationDesc)
    .map((booking) => buildBookingSummaryDto(booking, false));
}
export interface AssignStaffArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  bookingId: Id<"bookings">;
  staffProfileId: Id<"userProfile">;
}
async function assertAssignableStaff(
  ctx: Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  booking: Pick<Doc<"bookings">, "_id" | "participantProfileId">,
  staffProfileId: Id<"userProfile">,
): Promise<void> {
  if (staffProfileId === booking.participantProfileId) {
    fail("Cannot assign a booking to its participant");
  }
  const profile = await getProfileById(ctx, staffProfileId);
  if (!profile) fail("Assignee profile not found");
  if (isProfileSuspendedProfile(profile)) fail("Assignee account is suspended");
  const membership = await getMembership(ctx, organizationId, staffProfileId);
  if (!isActiveStaffTierMembership(membership, profile.privileges)) {
    fail("Assignee must be an active staff-tier member");
  }
}
async function assignBookingStaff(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    bookingId: Id<"bookings">;
    staffProfileId: Id<"userProfile"> | null;
  },
): Promise<void> {
  await ctx.db.patch("bookings", args.bookingId, {
    assignedStaffProfileId: args.staffProfileId ?? undefined,
  });
  await writeBookingAudit(
    ctx,
    args.organizationId,
    args.actorProfileId,
    "booking.assigned",
    "booking",
    args.bookingId,
    args.staffProfileId ?? "unassigned",
  );
}
export async function assignStaff(
  ctx: Pick<MutationCtx, "db">,
  args: AssignStaffArgs,
): Promise<void> {
  const booking = await loadBooking(ctx, args.bookingId, args.organizationId);
  await assertAssignableStaff(
    ctx,
    args.organizationId,
    booking,
    args.staffProfileId,
  );
  await assignBookingStaff(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    bookingId: booking._id,
    staffProfileId: args.staffProfileId,
  });
}
export interface UpdateBookingStatusArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  booking: Doc<"bookings">;
  actorKind: BookingActorKind;
  actorIsOrgAdmin: boolean;
  status?: string;
  makerId?: Id<"userProfile"> | null;
}
export interface UpdateBookingStatusResult {
  from: BookingStatus;
  to: BookingStatus;
  changed: boolean;
  registrationStatus: string | null;
}
export async function updateBookingStatus(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  args: UpdateBookingStatusArgs,
): Promise<UpdateBookingStatusResult> {
  const { booking } = args;
  const from = booking.status;
  let makerChanged = false;
  if (args.makerId !== undefined) {
    if (args.makerId === null) {
      if (booking.assignedStaffProfileId !== undefined) {
        await assignBookingStaff(ctx, {
          organizationId: args.organizationId,
          actorProfileId: args.actorProfileId,
          bookingId: booking._id,
          staffProfileId: null,
        });
        makerChanged = true;
      }
    } else {
      await assertAssignableStaff(
        ctx,
        args.organizationId,
        booking,
        args.makerId,
      );
      if (booking.assignedStaffProfileId !== args.makerId) {
        await assignBookingStaff(ctx, {
          organizationId: args.organizationId,
          actorProfileId: args.actorProfileId,
          bookingId: booking._id,
          staffProfileId: args.makerId,
        });
        makerChanged = true;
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
  if (!fresh) fail("Booking not found in this organization");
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
export interface UpdateBookingDetailsArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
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
export async function updateBookingDetails(
  ctx: MutationCtx,
  args: UpdateBookingDetailsArgs,
): Promise<void> {
  const booking = await loadBooking(ctx, args.bookingId, args.organizationId);
  const isSelf = booking.participantProfileId === args.actorProfileId;
  const isStaffTier = args.actorIsStaffTier;
  if (!isSelf && !isStaffTier) fail("Forbidden: insufficient-role");
  if (!isStaffTier && booking.status !== "pending") {
    fail("Participants can only edit bookings while pending");
  }
  if (
    booking.status === "claimed" ||
    booking.status === "cancelled" ||
    booking.status === "rejected"
  ) {
    fail("Booking is closed");
  }
  const validEventType = booking.eventTypeId
    ? await getEventTypeById(ctx, {
        organizationId: args.organizationId,
        eventTypeId: booking.eventTypeId,
      })
    : null;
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
          const rawParsed: unknown = JSON.parse(boundedRaw);
          parsed = rawParsed;
        } catch {
          fail("formResponses must be valid JSON");
        }
      }
      if (!isRecord(parsed)) {
        fail("Invalid registration form: formResponses must be a JSON object");
      }
      const result = validateForm(validEventType.formFields, parsed);
      if (!result.valid) {
        fail(
          `Invalid registration form: ${result.errors[0]?.message ?? "validation failed"}`,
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
  if (args.materialMode !== undefined) patch.materialMode = args.materialMode;
  if (args.fulfillmentMode !== undefined) {
    patch.fulfillmentMode = args.fulfillmentMode;
  }
  if (args.attachmentFileIds !== undefined) {
    const fileIds = [...new Set(args.attachmentFileIds)];
    const allowedMimes = validEventType?.fileTypes?.length
      ? validEventType.fileTypes.flatMap(
          (category: string) => FILE_CATEGORIES[category] ?? [category],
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
          fail(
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
  const changed = Object.keys(patch);
  const auditId = await writeBookingAudit(
    ctx,
    args.organizationId,
    args.actorProfileId,
    "booking.updated",
    "booking",
    booking._id,
    changed.join(","),
  );
  await ctx.scheduler.runAfter(0, internal.bookings.effects.onBookingUpdated, {
    bookingId: booking._id,
    changed,
    actorProfileId: args.actorProfileId,
    token: String(auditId),
  });
}
export interface TransitionBookingStatusArgs {
  booking: Doc<"bookings">;
  to: BookingStatus;
  actorKind: BookingActorKind;
  actorProfileId: Id<"userProfile">;
  actorIsOrgAdmin: boolean;
}
export async function transitionBookingStatus(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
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
