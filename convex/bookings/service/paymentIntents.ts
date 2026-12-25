// Phase 6 provider payments domain service: owns paymentIntents table access
// and business rules (15-minute balance reservations, lazy expiry,
// cancellation, settlement through the shared recordPaymentRecord path with
// matching-payment provenance/conflict checks/replay, failure recording, and
// audit). Convex endpoints in ../paymentIntents.ts stay thin authz/validator
// wrappers over these functions; other domains should call the exported
// source/query helpers instead of reading or writing the paymentIntents table
// directly.
//
// Occurrence reads route through the events service; booking and payment
// access stays local to the bookings domain service modules.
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
import { writeAudit } from "../../lib/audit";
import {
  type Actor,
  requireOrganization,
  requirePolicy,
} from "../../lib/authz";
import { assertBoundedRows } from "../../lib/boundedRows";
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

/** Write transaction context carrying the authenticated authz actor. */
export interface PaymentIntentActorCtx extends WriteDbCtx {
  actor: Actor;
}

/** Result returned when a new payment intent is created. */
export interface CreatePaymentIntentResult {
  intentId: Id<"paymentIntents">;
  status: "requiresAction";
  externalRef: string;
}

/** Result returned when a payment intent is cancelled. */
export interface CancelPaymentIntentResult {
  intentId: Id<"paymentIntents">;
  status: "cancelled";
}

/** Result returned when a payment intent is settled (or replayed). */
export interface SettlePaymentIntentResult {
  intentId: Id<"paymentIntents">;
  status: "succeeded";
  paymentId: Id<"payments">;
  totalPaidCents: number;
  bookingStatus: string;
  deduplicated: boolean;
}

/** Result returned when a payment intent is marked failed. */
export interface FailPaymentIntentResult {
  intentId: Id<"paymentIntents">;
  status: "failed";
}

/**
 * Load a payment intent by id scoped to an organization.
 *
 * Returns `null` when the intent does not exist or belongs to another
 * organization. Cross-domain callers should use this source helper instead of
 * reading the `paymentIntents` table directly.
 */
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

/**
 * List raw payment intents for a booking, scoped to an organization, with
 * optional exact status filter and ascending/descending index order (defaults
 * to ascending). Cross-domain callers should use this helper instead of
 * querying the `paymentIntents` table directly; callers apply their own
 * expiry/reservation semantics where needed. `limit` caps returned rows after
 * organization/status filtering. The raw booking scan is itself capped at
 * `MAX_BOOKING_CHILD_ROWS` and fails closed when exceeded. Listing helper
 * only: internal reservation aggregates stream via
 * `sumReservedIntentCentsByBooking` instead of using this capped list.
 */
export interface ListPaymentIntentDocsByBookingArgs {
  organizationId: Id<"organizations">;
  bookingId: Id<"bookings">;
  status?: Doc<"paymentIntents">["status"];
  order?: "asc" | "desc";
  limit?: number;
}

export async function listPaymentIntentDocsByBooking(
  ctx: DbCtx,
  args: ListPaymentIntentDocsByBookingArgs,
): Promise<Array<Doc<"paymentIntents">>> {
  const order = args.order ?? "asc";
  if (order !== "asc" && order !== "desc") {
    throw new ConvexError("order must be asc or desc");
  }
  const limit =
    args.limit === undefined ? undefined : resolvePaymentScanLimit(args.limit);
  const rawRows =
    order === "desc"
      ? await ctx.db
          .query("paymentIntents")
          .withIndex("by_booking", (q) => q.eq("bookingId", args.bookingId))
          .order("desc")
          .take(MAX_BOOKING_CHILD_ROWS + 1)
      : await ctx.db
          .query("paymentIntents")
          .withIndex("by_booking", (q) => q.eq("bookingId", args.bookingId))
          .order("asc")
          .take(MAX_BOOKING_CHILD_ROWS + 1);
  const rows = assertBoundedRows(
    rawRows,
    MAX_BOOKING_CHILD_ROWS,
    "Payment intents for booking",
  );
  const scoped = rows.filter(
    (intent) =>
      intent.organizationId === args.organizationId &&
      (args.status === undefined || intent.status === args.status),
  );
  return limit === undefined ? scoped : scoped.slice(0, limit);
}

/** Backward-compatible alias for {@link listPaymentIntentDocsByBooking}. */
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

/**
 * Sum of unexpired open `requiresAction` intent amounts currently reserving
 * balance for a booking in an organization. Optionally excludes one intent
 * id (used by settlement to release its own hold) and accepts a reference
 * `now` (defaults to `Date.now()`). Cross-domain callers should use this
 * helper instead of reading the `paymentIntents` table directly.
 */
export async function reservedIntentCents(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    now?: number;
    excludeIntentId?: Id<"paymentIntents">;
  },
): Promise<number> {
  // Streamed reservation sum: terminal/expired intent history of any size
  // is skipped in batches instead of failing closed at the listing cap.
  return await sumReservedIntentCentsByBooking(ctx, {
    bookingId: args.bookingId,
    organizationId: args.organizationId,
    ...(args.now !== undefined ? { now: args.now } : {}),
    ...(args.excludeIntentId !== undefined
      ? { excludeIntentId: args.excludeIntentId }
      : {}),
  });
}

/**
 * Bounded raw payment-intent scan for an organization through
 * `by_org_status` (validated `limit`, default 200). With `status`, rows are
 * ordered by creation time in the requested direction; without `status`, the
 * index yields organization rows in status-then-creation order. `order`
 * defaults to ascending to match direct `by_org_status` scans; reporting and
 * inbox callers pass explicit bounds/order (or use
 * `listOpenPaymentIntentsForOrg` for newest-first open holds). Returns raw
 * documents; callers own allowlisted projection/privacy.
 */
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
  const order = args.order ?? "asc";
  if (order !== "asc" && order !== "desc") {
    throw new ConvexError("order must be asc or desc");
  }
  const status = args.status;
  if (status !== undefined) {
    return await ctx.db
      .query("paymentIntents")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", args.organizationId).eq("status", status),
      )
      .order(order)
      .take(limit);
  }
  return await ctx.db
    .query("paymentIntents")
    .withIndex("by_org_status", (q) =>
      q.eq("organizationId", args.organizationId),
    )
    .order(order)
    .take(limit);
}

/**
 * List open `requiresAction` payment intents for an organization via the
 * `by_org_status` index, newest-created first, bounded to `limit` rows.
 * Callers apply their own expiry-window filters. Cross-domain callers (admin
 * inbox, reporting) should use this helper instead of querying
 * `paymentIntents` directly.
 */
export async function listOpenPaymentIntentsForOrg(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations">; limit: number },
): Promise<Array<Doc<"paymentIntents">>> {
  // Explicit maximum (`MAX_PAYMENT_SCAN_LIMIT`, enforced by
  // `resolvePaymentScanLimit`) instead of an unbounded caller `.take()`.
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
  bookingId: Id<"bookings">,
): Promise<number> {
  // Streamed committed aggregate: void history of any size is skipped in
  // batches instead of failing closed at the listing cap.
  return await sumCommittedPaymentsByBooking(ctx, { bookingId });
}

/**
 * Create a provider payment intent reserving part of a booking's remaining
 * balance for 15 minutes. Self-participants may create their own intent;
 * other callers require the `payment.record` policy. Rejects invalid/non-
 * positive amounts, bookings in non-payable statuses, bookings whose
 * occurrence is cancelled, and amounts exceeding remaining balance after
 * committed payments/refunds and unexpired open intent reservations. Inserts
 * the intent, stamps its deterministic provider external ref, audits
 * `paymentIntent.created`, and returns the id/status/ref in the same
 * transaction.
 */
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
  if (!isSelf) {
    requirePolicy(ctx.actor, "payment.record");
  }
  assertCents(args.amountCents, "amountCents");
  if (args.amountCents <= 0) {
    throw new ConvexError("amountCents must be positive");
  }
  if (!["pending", "approved", "completed"].includes(booking.status)) {
    throw new ConvexError(
      `Booking in status ${booking.status} cannot receive payments`,
    );
  }
  if (booking.occurrenceId) {
    const occurrence = await getOccurrenceById(ctx, {
      organizationId: org._id,
      occurrenceId: booking.occurrenceId,
    });
    if (occurrence?.status === "cancelled") {
      throw new ConvexError(
        "Cannot create a payment intent for a booking whose occurrence is cancelled",
      );
    }
  }
  const committedCents = await committedPaymentCents(ctx, booking._id);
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
    throw new ConvexError(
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
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action: "paymentIntent.created",
    targetType: "paymentIntent",
    targetId: intentId,
    details: `booking=${booking._id} amount=${args.amountCents} provider=${args.provider} ref=${externalRef}`,
  });
  return { intentId, status: "requiresAction" as const, externalRef };
}

/**
 * Cancel an open payment intent. The booking participant or intent creator
 * may cancel their own intent; other callers require the `payment.record`
 * policy. Only `requiresAction` intents can transition to `cancelled`; writes
 * the status patch and `paymentIntent.cancelled` audit in the same
 * transaction.
 */
export async function cancelPaymentIntent(
  ctx: PaymentIntentActorCtx,
  args: { intentId: Id<"paymentIntents"> },
): Promise<CancelPaymentIntentResult> {
  const org = requireOrganization(ctx.actor);
  const intent = await ctx.db.get("paymentIntents", args.intentId);
  if (!intent || intent.organizationId !== org._id) {
    throw new ConvexError("Payment intent not found in this organization");
  }
  const booking = await loadBooking(ctx, intent.bookingId, org._id);
  const isOwner =
    booking.participantProfileId === ctx.actor.profile._id ||
    intent.createdBy === ctx.actor.profile._id;
  if (!isOwner) {
    requirePolicy(ctx.actor, "payment.record");
  }
  if (!canTransitionPaymentIntent(intent.status, "cancelled")) {
    throw new ConvexError(
      `Cannot cancel payment intent in status ${intent.status}`,
    );
  }
  await ctx.db.patch("paymentIntents", intent._id, { status: "cancelled" });
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action: "paymentIntent.cancelled",
    targetType: "paymentIntent",
    targetId: intent._id,
    details: `booking=${intent.bookingId} amount=${intent.amountCents}`,
  });
  return { intentId: intent._id, status: "cancelled" as const };
}

/**
 * Settle a payment intent through the shared `recordPaymentRecord`
 * transaction path so ledger/caps/outbox/audits stay identical to manual
 * payment recording. Idempotent replay on an already-succeeded intent returns
 * the linked recorded payment row only when provenance matches exactly;
 * conflicting/foreign/missing payment rows reject without recording. Rejects
 * invalid status transitions and expired `requiresAction` intents. Links
 * `settledPaymentId`, clears `lastError`, and audits `paymentIntent.settled`
 * in the same transaction as the payment/outbox writes.
 */
export async function settlePaymentIntent(
  ctx: MutationCtx,
  args: {
    intentId: Id<"paymentIntents">;
    actorProfileId?: Id<"userProfile">;
  },
): Promise<SettlePaymentIntentResult> {
  const intent = await ctx.db.get("paymentIntents", args.intentId);
  if (!intent) throw new ConvexError("Payment intent not found");
  if (intent.status === "succeeded") {
    // Idempotent replay: return the already-settled recorded payment row.
    if (!intent.settledPaymentId) {
      throw new ConvexError(
        "Settled payment intent is missing its payment row",
      );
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
      throw new ConvexError(
        "Settled payment intent is not backed by a matching recorded payment",
      );
    }
    const booking = await ctx.db.get("bookings", intent.bookingId);
    return {
      intentId: intent._id,
      status: "succeeded" as const,
      paymentId: intent.settledPaymentId,
      totalPaidCents: booking?.totalPaidCents ?? 0,
      bookingStatus: booking?.status ?? "unknown",
      deduplicated: true,
    };
  }
  if (!canTransitionPaymentIntent(intent.status, "succeeded")) {
    throw new ConvexError(
      `Cannot settle payment intent in status ${intent.status}`,
    );
  }
  if (isPaymentIntentExpired(intent)) {
    throw new ConvexError("Payment intent has expired");
  }
  const booking = await ctx.db.get("bookings", intent.bookingId);
  if (!booking || booking.organizationId !== intent.organizationId) {
    throw new ConvexError("Booking not found in this organization");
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
    if (intentPayments.length !== 1 || recorded.length !== 1) {
      throw new ConvexError(
        "Payment intent is associated with conflicting payment rows",
      );
    }
    existingPayment = recorded[0] as Doc<"payments">;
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
    throw new ConvexError(
      "Payment intent cannot settle against a payment that is not recorded for this intent",
    );
  }
  if (existingPayment !== null && result.paymentId !== existingPayment._id) {
    throw new ConvexError(
      "Payment intent settlement conflicted with its existing payment row",
    );
  }
  await ctx.db.patch("paymentIntents", intent._id, {
    status: "succeeded",
    settledPaymentId: result.paymentId,
    lastError: undefined,
  });
  await writeAudit(ctx, {
    organizationId: intent.organizationId,
    ...(args.actorProfileId !== undefined
      ? { actorProfileId: args.actorProfileId }
      : {}),
    action: "paymentIntent.settled",
    targetType: "paymentIntent",
    targetId: intent._id,
    details: `booking=${intent.bookingId} payment=${result.paymentId} amount=${intent.amountCents} provider=${intent.provider}`,
  });
  return {
    intentId: intent._id,
    status: "succeeded" as const,
    paymentId: result.paymentId,
    totalPaidCents: result.totalPaidCents,
    bookingStatus: result.bookingStatus,
    deduplicated: result.deduplicated,
  };
}

/**
 * Mark an open payment intent failed with a trimmed, 500-character-bounded
 * reason (defaults to "Provider reported failure"), patches `lastError`, and
 * audits `paymentIntent.failed` in the same transaction. Only `requiresAction`
 * intents can transition to `failed`.
 */
export async function failPaymentIntent(
  ctx: WriteDbCtx,
  args: {
    intentId: Id<"paymentIntents">;
    reason?: string;
    actorProfileId?: Id<"userProfile">;
  },
): Promise<FailPaymentIntentResult> {
  const intent = await ctx.db.get("paymentIntents", args.intentId);
  if (!intent) throw new ConvexError("Payment intent not found");
  if (!canTransitionPaymentIntent(intent.status, "failed")) {
    throw new ConvexError(
      `Cannot fail payment intent in status ${intent.status}`,
    );
  }
  const reason =
    args.reason?.trim().slice(0, 500) || "Provider reported failure";
  await ctx.db.patch("paymentIntents", intent._id, {
    status: "failed",
    lastError: reason,
  });
  await writeAudit(ctx, {
    organizationId: intent.organizationId,
    ...(args.actorProfileId !== undefined
      ? { actorProfileId: args.actorProfileId }
      : {}),
    action: "paymentIntent.failed",
    targetType: "paymentIntent",
    targetId: intent._id,
    details: `booking=${intent.bookingId} reason=${reason} provider=${intent.provider}`,
  });
  return { intentId: intent._id, status: "failed" as const };
}
