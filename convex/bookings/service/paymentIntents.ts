// Provider payments domain service: owns paymentIntents table access and
import { ConvexError } from "convex/values";
import { assertCents } from "../../../shared/money";
import {
  assertPaymentAmountWithinRemaining,
  canTransitionPaymentIntent,
  paymentModeForProvider,
  providerExternalRef,
} from "../../../shared/paymentProvider";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { getOccurrenceById } from "../../events/service";
import {
  type Actor,
  requireOrganization,
  requirePolicy,
} from "../../lib/authz";
import { resolveScanLimit, resolveSortOrder } from "../../lib/invariants";
import {
  collectFilteredKeysetPage,
  createScopedTimeIdCursorCodec,
  decodeJsonCursorObject,
  decodeLegacyCursorTimeFields,
  normalizeCursorIdWithFakeFallback,
  timeIdTieBreakFilter,
} from "../../lib/pagination";
import { truncateUtf16Safe } from "../../lib/text";
import { writeBookingAudit } from "./bookingAudit";
import { loadBooking, MAX_BOOKING_CHILD_ROWS } from "./bookingsManage";
import {
  isPaymentIntentExpired,
  resolvePaymentScanLimit,
  sumCommittedPaymentsByBooking,
  sumReservedIntentCentsByBooking,
} from "./paymentMath";
import { recordPaymentRecord } from "./payments";

export {
  assertReferenceNotReservedByIntent,
  isPaymentIntentExpired,
} from "./paymentMath";

const PAYMENT_INTENT_TTL_MS = 15 * 60_000;
type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type WriteDbCtx = Pick<MutationCtx, "db">;
export interface PaymentIntentActorCtx extends WriteDbCtx {
  actor: Actor;
}
export interface CreatePaymentIntentResult {
  intentId: Id<"paymentIntents">;
  status: "requiresAction";
  externalRef: string;
}
export interface CancelPaymentIntentResult {
  intentId: Id<"paymentIntents">;
  status: "cancelled";
}
export interface SettlePaymentIntentResult {
  intentId: Id<"paymentIntents">;
  status: "succeeded";
  paymentId: Id<"payments">;
  totalPaidCents: number;
  bookingStatus: string;
  deduplicated: boolean;
}
export interface FailPaymentIntentResult {
  intentId: Id<"paymentIntents">;
  status: "failed";
}
export interface ListPaymentIntentDocsByBookingArgs {
  organizationId: Id<"organizations">;
  bookingId: Id<"bookings">;
  status?: Doc<"paymentIntents">["status"];
  order?: "asc" | "desc";
  limit?: number;
}
export interface ListPaymentIntentDocsPageByBookingArgs
  extends ListPaymentIntentDocsByBookingArgs {
  cursor?: string;
}
export interface ListPaymentIntentDocsPageByBookingResult {
  rows: Array<Doc<"paymentIntents">>;
  items: Array<Doc<"paymentIntents">>;
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}
export async function getPaymentIntentById(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    intentId: Id<"paymentIntents">;
  },
): Promise<Doc<"paymentIntents"> | null> {
  const intent = await ctx.db.get("paymentIntents", args.intentId);
  if (!intent || intent.organizationId !== args.organizationId) {
    return null;
  }
  return intent;
}
const PAYMENT_INTENT_LOOKAHEAD_BATCH = 64;
const PAYMENT_INTENT_PROBE_LIMIT = 32;
const PAYMENT_INTENT_PAGE_CURSOR =
  createScopedTimeIdCursorCodec<"paymentIntents">(
    "Invalid payment intent page cursor",
  );
function fail(message: string): never {
  throw new ConvexError(message);
}
function paymentIntentCursorScope(
  order: "asc" | "desc",
  status: Doc<"paymentIntents">["status"] | undefined,
): string {
  return `${order}:${status ?? ""}`;
}
async function normalizePaymentIntentCursorId(
  ctx: DbCtx,
  bookingId: Id<"bookings">,
  rawId: string,
  message: string,
): Promise<Id<"paymentIntents">> {
  const normalizeId =
    typeof ctx.db.normalizeId === "function"
      ? (id: string) => ctx.db.normalizeId("paymentIntents", id)
      : undefined;
  // Fake dbs in unit tests may omit `normalizeId`; require the cursor row to
  // exist via `get`/query so forged IDs still fail closed.
  const lookup =
    normalizeId === undefined && typeof ctx.db.query === "function"
      ? async (id: Id<"paymentIntents">): Promise<unknown> => {
          if (typeof ctx.db.get === "function") {
            return await ctx.db.get("paymentIntents", id);
          }
          try {
            const rows = await ctx.db
              .query("paymentIntents")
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
async function decodePaymentIntentPageCursor(
  ctx: DbCtx,
  bookingId: Id<"bookings">,
  raw: string,
  order: "asc" | "desc",
  status: Doc<"paymentIntents">["status"] | undefined,
): Promise<{ creationTime: number; id: Id<"paymentIntents"> }> {
  const message = "Invalid payment intent page cursor";
  const record = decodeJsonCursorObject(raw, message);
  if (!Object.hasOwn(record, "scope")) {
    const expectedCursorStatus = status ?? null;
    const keys = Object.keys(record);
    const recordOrder = record.order;
    if (
      keys.length < 4 ||
      keys.length > 5 ||
      keys.some(
        (key) =>
          key !== "order" &&
          key !== "status" &&
          key !== "creationTime" &&
          key !== "creationTimeFraction" &&
          key !== "id",
      ) ||
      (recordOrder !== "asc" && recordOrder !== "desc") ||
      recordOrder !== order ||
      record.status !== expectedCursorStatus
    ) {
      fail(message);
    }
    const rawId = record.id;
    if (typeof rawId !== "string" || rawId.length === 0) fail(message);
    return {
      creationTime: decodeLegacyCursorTimeFields(record, message),
      id: await normalizePaymentIntentCursorId(ctx, bookingId, rawId, message),
    };
  }
  const cursor = PAYMENT_INTENT_PAGE_CURSOR.decodeScoped(
    raw,
    paymentIntentCursorScope(order, status),
  );
  return {
    creationTime: cursor.creationTime,
    id: await normalizePaymentIntentCursorId(
      ctx,
      bookingId,
      cursor.id,
      message,
    ),
  };
}
function encodePaymentIntentPageCursor(
  intent: Doc<"paymentIntents">,
  order: "asc" | "desc",
  status: Doc<"paymentIntents">["status"] | undefined,
): string {
  return PAYMENT_INTENT_PAGE_CURSOR.encode(
    intent,
    paymentIntentCursorScope(order, status),
  );
}
async function queryPaymentIntentBatchByBooking(
  ctx: DbCtx,
  bookingId: Id<"bookings">,
  order: "asc" | "desc",
  cursor: { creationTime: number; id: Id<"paymentIntents"> } | null,
  batchSize: number,
): Promise<Array<Doc<"paymentIntents">>> {
  const asc = order === "asc";
  return await ctx.db
    .query("paymentIntents")
    .withIndex("by_booking", (q) => {
      const base = q.eq("bookingId", bookingId);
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
    .take(batchSize);
}
export async function listPaymentIntentDocsPageByBooking(
  ctx: DbCtx,
  args: ListPaymentIntentDocsPageByBookingArgs,
): Promise<ListPaymentIntentDocsPageByBookingResult> {
  const order = resolveSortOrder(args.order);
  const limit = resolveScanLimit(args.limit, MAX_BOOKING_CHILD_ROWS);
  const initialCursor =
    args.cursor !== undefined
      ? await decodePaymentIntentPageCursor(
          ctx,
          args.bookingId,
          args.cursor,
          order,
          args.status,
        )
      : null;
  const page = await collectFilteredKeysetPage<
    Doc<"paymentIntents">,
    Doc<"paymentIntents">,
    { creationTime: number; id: Id<"paymentIntents"> }
  >({
    initialCursor,
    limit,
    maxScan: MAX_BOOKING_CHILD_ROWS,
    batchSize: PAYMENT_INTENT_LOOKAHEAD_BATCH,
    probeLimit: PAYMENT_INTENT_PROBE_LIMIT,
    fetchBatch: (cursor, take) =>
      queryPaymentIntentBatchByBooking(
        ctx,
        args.bookingId,
        order,
        cursor,
        take,
      ),
    predicate: (intent) =>
      intent.organizationId === args.organizationId &&
      (args.status === undefined || intent.status === args.status),
    map: (intent) => intent,
    toCursor: (row) => ({ creationTime: row._creationTime, id: row._id }),
    encodeCursor: (intent) =>
      encodePaymentIntentPageCursor(intent, order, args.status),
  });
  return { ...page, rows: page.items };
}
export async function listPaymentIntentDocsByBooking(
  ctx: DbCtx,
  args: ListPaymentIntentDocsByBookingArgs,
): Promise<Array<Doc<"paymentIntents">>> {
  const page = await listPaymentIntentDocsPageByBooking(ctx, args);
  return page.rows;
}
export async function listIntentsByBooking(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    status?: Doc<"paymentIntents">["status"];
  },
): Promise<Array<Doc<"paymentIntents">>> {
  return await listPaymentIntentDocsByBooking(ctx, args);
}
export async function reservedIntentCents(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    now?: number;
    excludeIntentId?: Id<"paymentIntents">;
  },
): Promise<number> {
  return await sumReservedIntentCentsByBooking(ctx, {
    bookingId: args.bookingId,
    organizationId: args.organizationId,
    ...(args.now !== undefined ? { now: args.now } : {}),
    ...(args.excludeIntentId !== undefined
      ? { excludeIntentId: args.excludeIntentId }
      : {}),
  });
}
export interface ListPaymentIntentDocsByOrgArgs {
  organizationId: Id<"organizations">;
  status?: Doc<"paymentIntents">["status"];
  order?: "asc" | "desc";
  limit?: number;
}
export async function listPaymentIntentDocsByOrg(
  ctx: DbCtx,
  args: ListPaymentIntentDocsByOrgArgs,
): Promise<Array<Doc<"paymentIntents">>> {
  const limit = resolvePaymentScanLimit(args.limit);
  const status = args.status;
  return await ctx.db
    .query("paymentIntents")
    .withIndex("by_org_status", (q) => {
      const base = q.eq("organizationId", args.organizationId);
      return status !== undefined ? base.eq("status", status) : base;
    })
    .order(resolveSortOrder(args.order))
    .take(limit);
}
export async function listOpenPaymentIntentsForOrg(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations">; limit: number },
): Promise<Array<Doc<"paymentIntents">>> {
  const limit = resolvePaymentScanLimit(args.limit);
  return await ctx.db
    .query("paymentIntents")
    .withIndex("by_org_status", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("status", "requiresAction"),
    )
    .order("desc")
    .take(limit);
}
async function committedPaymentCents(
  ctx: WriteDbCtx,
  booking: Doc<"bookings">,
): Promise<number> {
  return await sumCommittedPaymentsByBooking(ctx, {
    bookingId: booking._id,
    organizationId: booking.organizationId,
  });
}
export async function createPaymentIntent(
  ctx: PaymentIntentActorCtx,
  args: {
    bookingId: Id<"bookings">;
    amountCents: number;
    provider: Doc<"paymentIntents">["provider"];
  },
): Promise<CreatePaymentIntentResult> {
  const org = requireOrganization(ctx.actor);
  const booking = await loadBooking(ctx, args.bookingId, org._id);
  const isSelf = booking.participantProfileId === ctx.actor.profile._id;
  if (!isSelf) requirePolicy(ctx.actor, "payment.record");
  assertCents(args.amountCents, "amountCents");
  if (args.amountCents <= 0) fail("amountCents must be positive");
  if (!["pending", "approved", "completed"].includes(booking.status)) {
    fail(`Booking in status ${booking.status} cannot receive payments`);
  }
  if (booking.occurrenceId) {
    const occurrence = await getOccurrenceById(ctx, {
      organizationId: org._id,
      occurrenceId: booking.occurrenceId,
    });
    if (occurrence?.status === "cancelled") {
      fail(
        "Cannot create a payment intent for a booking whose occurrence is cancelled",
      );
    }
  }
  const committedCents = await committedPaymentCents(ctx, booking);
  const reservedCents = await reservedIntentCents(ctx, {
    organizationId: org._id,
    bookingId: booking._id,
  });
  try {
    assertPaymentAmountWithinRemaining({
      amountCents: args.amountCents,
      totalCents: booking.totalCents,
      committedCents,
      reservedCents,
    });
  } catch (e) {
    fail(
      e instanceof Error
        ? e.message
        : "Payment exceeds the remaining booking balance",
    );
  }
  const intentId = await ctx.db.insert("paymentIntents", {
    organizationId: org._id,
    bookingId: booking._id,
    provider: args.provider,
    amountCents: args.amountCents,
    status: "requiresAction",
    createdBy: ctx.actor.profile._id,
    expiresAt: Date.now() + PAYMENT_INTENT_TTL_MS,
  });
  const externalRef = providerExternalRef(args.provider, intentId);
  await ctx.db.patch("paymentIntents", intentId, { externalRef });
  await writeBookingAudit(
    ctx,
    org._id,
    ctx.actor.profile._id,
    "paymentIntent.created",
    "paymentIntent",
    intentId,
    `booking=${booking._id} amount=${args.amountCents} provider=${args.provider} ref=${externalRef}`,
  );
  return { intentId, status: "requiresAction", externalRef };
}
export async function cancelPaymentIntent(
  ctx: PaymentIntentActorCtx,
  args: { intentId: Id<"paymentIntents"> },
): Promise<CancelPaymentIntentResult> {
  const org = requireOrganization(ctx.actor);
  const intent = await ctx.db.get("paymentIntents", args.intentId);
  if (!intent || intent.organizationId !== org._id) {
    fail("Payment intent not found in this organization");
  }
  const booking = await loadBooking(ctx, intent.bookingId, org._id);
  const isOwner =
    booking.participantProfileId === ctx.actor.profile._id ||
    intent.createdBy === ctx.actor.profile._id;
  if (!isOwner) requirePolicy(ctx.actor, "payment.record");
  if (!canTransitionPaymentIntent(intent.status, "cancelled")) {
    fail(`Cannot cancel payment intent in status ${intent.status}`);
  }
  await ctx.db.patch("paymentIntents", intent._id, { status: "cancelled" });
  await writeBookingAudit(
    ctx,
    org._id,
    ctx.actor.profile._id,
    "paymentIntent.cancelled",
    "paymentIntent",
    intent._id,
    `booking=${intent.bookingId} amount=${intent.amountCents}`,
  );
  return { intentId: intent._id, status: "cancelled" };
}
export async function settlePaymentIntent(
  ctx: MutationCtx,
  args: { intentId: Id<"paymentIntents">; actorProfileId?: Id<"userProfile"> },
): Promise<SettlePaymentIntentResult> {
  const intent = await ctx.db.get("paymentIntents", args.intentId);
  if (!intent) fail("Payment intent not found");
  if (intent.status === "succeeded") {
    // Idempotent replay: return the already-settled recorded payment row.
    if (!intent.settledPaymentId) {
      fail("Settled payment intent is missing its payment row");
    }
    const settledPayment = await ctx.db.get(
      "payments",
      intent.settledPaymentId,
    );
    if (
      settledPayment?.kind !== "payment" ||
      settledPayment.status !== "recorded" ||
      settledPayment.organizationId !== intent.organizationId ||
      settledPayment.bookingId !== intent.bookingId ||
      settledPayment.amountCents !== intent.amountCents
    ) {
      fail(
        "Settled payment intent is not backed by a matching recorded payment",
      );
    }
    const booking = await ctx.db.get("bookings", intent.bookingId);
    return {
      intentId: intent._id,
      status: "succeeded",
      paymentId: intent.settledPaymentId,
      totalPaidCents: booking?.totalPaidCents ?? 0,
      bookingStatus: booking?.status ?? "unknown",
      deduplicated: true,
    };
  }
  if (!canTransitionPaymentIntent(intent.status, "succeeded")) {
    fail(`Cannot settle payment intent in status ${intent.status}`);
  }
  if (isPaymentIntentExpired(intent)) fail("Payment intent has expired");
  const booking = await ctx.db.get("bookings", intent.bookingId);
  if (!booking || booking.organizationId !== intent.organizationId) {
    fail("Booking not found in this organization");
  }
  const mode = paymentModeForProvider(intent.provider);
  const reference =
    intent.externalRef ?? providerExternalRef(intent.provider, intent._id);
  const intentPayments = await ctx.db
    .query("payments")
    .withIndex("by_payment_intent", (q) => q.eq("paymentIntentId", intent._id))
    .take(2);
  let existingPayment: Doc<"payments"> | null = null;
  if (intentPayments.length > 0) {
    const recorded = intentPayments.filter(
      (payment) =>
        payment.kind === "payment" &&
        payment.status === "recorded" &&
        payment.organizationId === intent.organizationId &&
        payment.bookingId === booking._id &&
        payment.amountCents === intent.amountCents,
    );
    const [recordedPayment] = recorded;
    if (intentPayments.length !== 1 || recordedPayment === undefined) {
      fail("Payment intent is associated with conflicting payment rows");
    }
    existingPayment = recordedPayment;
  }
  const result = await recordPaymentRecord(ctx, {
    organizationId: intent.organizationId,
    booking,
    amountCents: intent.amountCents,
    mode: existingPayment?.mode ?? mode,
    reference: existingPayment?.reference ?? reference,
    status: "recorded",
    recordedBy: intent.createdBy,
    transitionActorProfileId: intent.createdBy,
    excludePaymentIntentId: intent._id,
    paymentIntentId: intent._id,
  });
  if (
    result.paymentStatus !== "recorded" ||
    (result.paymentIntentId !== intent._id &&
      result.paymentId !== intent.settledPaymentId)
  ) {
    fail(
      "Payment intent cannot settle against a payment that is not recorded for this intent",
    );
  }
  if (existingPayment !== null && result.paymentId !== existingPayment._id) {
    fail("Payment intent settlement conflicted with its existing payment row");
  }
  await ctx.db.patch("paymentIntents", intent._id, {
    status: "succeeded",
    settledPaymentId: result.paymentId,
    lastError: undefined,
  });
  await writeBookingAudit(
    ctx,
    intent.organizationId,
    args.actorProfileId,
    "paymentIntent.settled",
    "paymentIntent",
    intent._id,
    `booking=${intent.bookingId} payment=${result.paymentId} amount=${intent.amountCents} provider=${intent.provider}`,
  );
  return {
    intentId: intent._id,
    status: "succeeded",
    paymentId: result.paymentId,
    totalPaidCents: result.totalPaidCents,
    bookingStatus: result.bookingStatus,
    deduplicated: result.deduplicated,
  };
}
export async function failPaymentIntent(
  ctx: WriteDbCtx,
  args: {
    intentId: Id<"paymentIntents">;
    reason?: string;
    actorProfileId?: Id<"userProfile">;
  },
): Promise<FailPaymentIntentResult> {
  const intent = await ctx.db.get("paymentIntents", args.intentId);
  if (!intent) fail("Payment intent not found");
  if (!canTransitionPaymentIntent(intent.status, "failed")) {
    fail(`Cannot fail payment intent in status ${intent.status}`);
  }
  const reason =
    truncateUtf16Safe(args.reason?.trim() ?? "", 500) ||
    "Provider reported failure";
  await ctx.db.patch("paymentIntents", intent._id, {
    status: "failed",
    lastError: reason,
  });
  await writeBookingAudit(
    ctx,
    intent.organizationId,
    args.actorProfileId,
    "paymentIntent.failed",
    "paymentIntent",
    intent._id,
    `booking=${intent.bookingId} reason=${reason} provider=${intent.provider}`,
  );
  return { intentId: intent._id, status: "failed" };
}
