// Shared bookings-domain payment helpers: pure ledger/refund sums, payment
// intent reservation math, provider-reference matching, and the bounded
// booking-intent reference guard used by both direct payment recording and
// provider settlement. Kept in a leaf module so payments.ts and
// paymentIntents.ts can share it without a cyclic import.
import { ConvexError } from "convex/values";
import { providerExternalRef } from "../../../shared/paymentProvider";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { assertEpochMs } from "../../lib/invariants";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

type PaymentLedgerRow = Pick<
  Doc<"payments">,
  "status" | "kind" | "amountCents"
>;

type PaymentIntentReservationRow = Pick<
  Doc<"paymentIntents">,
  "_id" | "organizationId" | "status" | "expiresAt" | "amountCents"
>;

/** Provider prefixes reserved for deterministic intent external references. */
export const PAYMENT_INTENT_PROVIDER_PREFIXES = ["manual", "stub"] as const;

/** Default row bound for cross-domain payment/intent document scans. */
export const DEFAULT_PAYMENT_SCAN_LIMIT = 200;

/** Explicit maximum for any caller-supplied bounded payment scan limit. */
export const MAX_PAYMENT_SCAN_LIMIT = 10_000;

/**
 * Batch size for streaming money aggregates over `by_booking`. Batches are
 * processed and discarded one at a time; history size never changes the
 * per-batch memory bound, and void/terminal/unverified rows are skipped
 * (for the aggregates that ignore them) without any fail-closed row cap.
 */
export const PAYMENT_STREAM_BATCH_SIZE = 500;

/**
 * Validate an optional positive safe-integer scan limit, falling back to the
 * bounded default. Throws the same error shape used by existing payment
 * intent read APIs. Limits above {@link MAX_PAYMENT_SCAN_LIMIT} are rejected
 * explicitly instead of flowing unbounded into a `.take()`.
 */
export function resolvePaymentScanLimit(limit: number | undefined): number {
  const resolved = limit ?? DEFAULT_PAYMENT_SCAN_LIMIT;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new ConvexError("limit must be a positive integer");
  }
  if (resolved > MAX_PAYMENT_SCAN_LIMIT) {
    throw new ConvexError(`limit must be at most ${MAX_PAYMENT_SCAN_LIMIT}`);
  }
  return resolved;
}

/**
 * Net value of recorded payment rows minus recorded refund rows. Void and
 * unverified rows are ignored. Pure helper shared by ledger recomputation,
 * booking coverage checks, and org payment aggregates.
 */
export function sumRecordedPayments(
  payments: ReadonlyArray<PaymentLedgerRow>,
): number {
  return payments.reduce((sum, p) => {
    if (p.status !== "recorded") return sum;
    return sum + (p.kind === "payment" ? p.amountCents : -p.amountCents);
  }, 0);
}

/**
 * Net committed cents for a booking: all non-void payment rows (recorded and
 * unverified) minus all non-void refund rows. Used for remaining-balance caps
 * and payment-intent reservations. Pure helper shared across payment flows.
 */
export function sumCommittedPayments(
  payments: ReadonlyArray<PaymentLedgerRow>,
): number {
  return payments.reduce((sum, p) => {
    if (p.status === "void") return sum;
    return sum + (p.kind === "payment" ? p.amountCents : -p.amountCents);
  }, 0);
}

/**
 * Sum unexpired open `requiresAction` payment intent amounts reserving
 * balance. Optionally scopes to an organization and excludes one intent id
 * (used by settlement to release its own hold). Pure helper shared by direct
 * recording and intent reservation reads.
 */
export function sumReservedIntentCents(
  intents: ReadonlyArray<PaymentIntentReservationRow>,
  args: {
    now: number;
    organizationId?: Id<"organizations">;
    excludeIntentId?: Id<"paymentIntents">;
  },
): number {
  let total = 0;
  for (const intent of intents) {
    if (intent.status !== "requiresAction") continue;
    if (intent.expiresAt <= args.now) continue;
    if (
      args.organizationId !== undefined &&
      intent.organizationId !== args.organizationId
    ) {
      continue;
    }
    if (
      args.excludeIntentId !== undefined &&
      intent._id === args.excludeIntentId
    ) {
      continue;
    }
    total += intent.amountCents;
  }
  return total;
}

function assertLedgerAmountCents(value: number, label: string): bigint {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ConvexError(
      `${label} must be a non-negative safe integer amount of minor units`,
    );
  }
  return BigInt(value);
}

function bigintToSafeCents(value: bigint, label: string): number {
  if (
    value > BigInt(Number.MAX_SAFE_INTEGER) ||
    value < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    throw new ConvexError(`${label} exceeds safe integer range`);
  }
  return Number(value);
}

interface PaymentStreamCursor<RowId extends string> {
  creationTime: number;
  id: RowId;
}

/** Arguments for {@link streamPaymentsByBooking}. */
export interface StreamPaymentsByBookingArgs {
  bookingId: Id<"bookings">;
  /** When provided, only rows in this organization reach the visitor. */
  organizationId?: Id<"organizations">;
}

/**
 * Stream every payment row for a booking through `by_booking` in ascending
 * `(_creationTime, _id)` keyset order, one {@link PAYMENT_STREAM_BATCH_SIZE}
 * batch at a time. Rows are never accumulated: each batch is visited and
 * dropped before the next is fetched, so arbitrarily long (including void /
 * unverified) history cannot cap-poison money aggregates computed from this
 * stream. The cursor advances on the raw index rows even when
 * `organizationId` filtering skips rows for the visitor. Returning `false`
 * from `visit` stops the stream early.
 */
export async function streamPaymentsByBooking(
  ctx: DbCtx,
  args: StreamPaymentsByBookingArgs,
  visit: (row: Doc<"payments">) => boolean | undefined,
): Promise<void> {
  let cursor: PaymentStreamCursor<Id<"payments">> | null = null;
  for (;;) {
    const batch = await ctx.db
      .query("payments")
      .withIndex("by_booking", (q) => {
        const base = q.eq("bookingId", args.bookingId);
        if (cursor === null) return base;
        return base.gte("_creationTime", cursor.creationTime);
      })
      .order("asc")
      // Keyset cursor tie-break skips rows at or before the cursor;
      // the index range already seeks to the cursor key.
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => {
        if (cursor === null) return true;
        return q.or(
          q.gt(q.field("_creationTime"), cursor.creationTime),
          q.and(
            q.eq(q.field("_creationTime"), cursor.creationTime),
            q.gt(q.field("_id"), cursor.id),
          ),
        );
      })
      .take(PAYMENT_STREAM_BATCH_SIZE);
    if (batch.length === 0) return;
    for (const row of batch) {
      if (
        args.organizationId !== undefined &&
        row.organizationId !== args.organizationId
      ) {
        continue;
      }
      if (visit(row) === false) return;
    }
    const last = batch.at(-1);
    if (last === undefined) return;
    cursor = { creationTime: last._creationTime, id: last._id };
    if (batch.length < PAYMENT_STREAM_BATCH_SIZE) return;
  }
}

/** Arguments for {@link streamPaymentIntentsByBooking}. */
export interface StreamPaymentIntentsByBookingArgs {
  bookingId: Id<"bookings">;
  /** When provided, only rows in this organization reach the visitor. */
  organizationId?: Id<"organizations">;
}

/**
 * Stream every payment intent row for a booking through `by_booking` in
 * ascending `(_creationTime, _id)` keyset order, one
 * {@link PAYMENT_STREAM_BATCH_SIZE} batch at a time. Terminal intents are
 * streamed past (and ignored by reservation sums) instead of counting
 * against any row cap. Returning `false` from `visit` stops early.
 */
export async function streamPaymentIntentsByBooking(
  ctx: DbCtx,
  args: StreamPaymentIntentsByBookingArgs,
  visit: (row: Doc<"paymentIntents">) => boolean | undefined,
): Promise<void> {
  let cursor: PaymentStreamCursor<Id<"paymentIntents">> | null = null;
  for (;;) {
    const batch = await ctx.db
      .query("paymentIntents")
      .withIndex("by_booking", (q) => {
        const base = q.eq("bookingId", args.bookingId);
        if (cursor === null) return base;
        return base.gte("_creationTime", cursor.creationTime);
      })
      .order("asc")
      // Keyset cursor tie-break skips rows at or before the cursor;
      // the index range already seeks to the cursor key.
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => {
        if (cursor === null) return true;
        return q.or(
          q.gt(q.field("_creationTime"), cursor.creationTime),
          q.and(
            q.eq(q.field("_creationTime"), cursor.creationTime),
            q.gt(q.field("_id"), cursor.id),
          ),
        );
      })
      .take(PAYMENT_STREAM_BATCH_SIZE);
    if (batch.length === 0) return;
    for (const row of batch) {
      if (
        args.organizationId !== undefined &&
        row.organizationId !== args.organizationId
      ) {
        continue;
      }
      if (visit(row) === false) return;
    }
    const last = batch.at(-1);
    if (last === undefined) return;
    cursor = { creationTime: last._creationTime, id: last._id };
    if (batch.length < PAYMENT_STREAM_BATCH_SIZE) return;
  }
}

/**
 * Net recorded ledger total for a booking (recorded payments minus recorded
 * refunds), streamed over all history. Unverified and void rows are ignored
 * without amount validation, so they can never brick the recorded total.
 * Only recorded-row amounts are safe-integer-checked; the net must fit the
 * safe-integer range.
 */
export async function sumRecordedPaymentsByBooking(
  ctx: DbCtx,
  args: StreamPaymentsByBookingArgs,
): Promise<number> {
  let payments = 0n;
  let refunds = 0n;
  await streamPaymentsByBooking(ctx, args, (row) => {
    if (row.status !== "recorded") return;
    const amount = assertLedgerAmountCents(row.amountCents, "amountCents");
    if (row.kind === "payment") {
      payments += amount;
    } else {
      refunds += amount;
    }
  });
  return bigintToSafeCents(payments - refunds, "Recorded payment total");
}

/**
 * Net committed total for a booking (all non-void payments, recorded and
 * unverified, minus all non-void refunds), streamed over all history. Void
 * rows are ignored without amount validation; non-void amounts are
 * safe-integer-checked and the net must fit the safe-integer range.
 */
export async function sumCommittedPaymentsByBooking(
  ctx: DbCtx,
  args: StreamPaymentsByBookingArgs,
): Promise<number> {
  let payments = 0n;
  let refunds = 0n;
  await streamPaymentsByBooking(ctx, args, (row) => {
    if (row.status === "void") return;
    const amount = assertLedgerAmountCents(row.amountCents, "amountCents");
    if (row.kind === "payment") {
      payments += amount;
    } else {
      refunds += amount;
    }
  });
  return bigintToSafeCents(payments - refunds, "Committed payment total");
}

/** One-pass booking ledger scan result (see {@link scanBookingPaymentLedger}). */
export interface BookingPaymentLedgerScan {
  recordedCents: number;
  committedCents: number;
  latestRecordedPayment: Doc<"payments"> | null;
}

/**
 * One streaming pass computing the recorded net, the committed net, and the
 * latest recorded payment (by `(_creationTime, _id)`) for a booking. Used by
 * mark-paid, which needs all three without materializing history. Amounts
 * are safe-integer-checked only for rows contributing to either aggregate.
 */
export async function scanBookingPaymentLedger(
  ctx: DbCtx,
  args: StreamPaymentsByBookingArgs,
): Promise<BookingPaymentLedgerScan> {
  let recordedPayments = 0n;
  let recordedRefunds = 0n;
  let committedPayments = 0n;
  let committedRefunds = 0n;
  let latestRecordedPayment: Doc<"payments"> | null = null;
  await streamPaymentsByBooking(ctx, args, (row) => {
    if (row.status === "void") return;
    const amount = assertLedgerAmountCents(row.amountCents, "amountCents");
    if (row.kind === "payment") {
      committedPayments += amount;
      if (row.status === "recorded") {
        recordedPayments += amount;
        latestRecordedPayment = row;
      }
    } else {
      committedRefunds += amount;
      if (row.status === "recorded") {
        recordedRefunds += amount;
      }
    }
  });
  return {
    recordedCents: bigintToSafeCents(
      recordedPayments - recordedRefunds,
      "Recorded payment total",
    ),
    committedCents: bigintToSafeCents(
      committedPayments - committedRefunds,
      "Committed payment total",
    ),
    latestRecordedPayment,
  };
}

/**
 * Reserved balance-cents for a booking, streamed over all intent history.
 * Only unexpired `requiresAction` rows (`expiresAt > now`, matching
 * {@link isPaymentIntentExpired}) in the optional organization count, minus
 * one excluded intent (settlement releases its own hold). Terminal and
 * expired rows are ignored without amount validation, so they cannot
 * cap-poison the reservation sum.
 */
export async function sumReservedIntentCentsByBooking(
  ctx: DbCtx,
  args: {
    bookingId: Id<"bookings">;
    organizationId?: Id<"organizations">;
    now?: number;
    excludeIntentId?: Id<"paymentIntents">;
  },
): Promise<number> {
  const now = assertEpochMs(args.now ?? Date.now(), "now");
  let total = 0n;
  await streamPaymentIntentsByBooking(
    ctx,
    {
      bookingId: args.bookingId,
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
    },
    (row) => {
      if (row.status !== "requiresAction") return;
      if (row.expiresAt <= now) return;
      if (
        args.excludeIntentId !== undefined &&
        row._id === args.excludeIntentId
      ) {
        return;
      }
      total += assertLedgerAmountCents(row.amountCents, "amountCents");
    },
  );
  return bigintToSafeCents(total, "Reserved payment intent total");
}

/** Refund-guard scan result (see {@link scanBookingRefundGuard}). */
export interface BookingRefundGuardScan {
  alreadyRefundedCents: number;
  recordedRefundCount: number;
  recordedRefundAmounts: ReadonlySet<number>;
  hasPartialCandidate: boolean;
  partialCandidateCount: number;
  partialReplayMatch: Doc<"payments"> | null;
}

/**
 * One streaming pass over a booking's payments computing the refund guard
 * for one recorded payment: the sum/count/amounts of its recorded refunds plus
 * the partial-key replay probe (earliest recorded refund in the payment's mode
 * whose reference matches the caller's explicit/client-derived keys, total
 * partial candidate count so ambiguous partial keys can be rejected, and
 * whether that earliest probe match also satisfies the replay predicate of
 * same related payment and, when supplied, same amount). Rows for other
 * payments are never amount-validated or retained.
 */
export async function scanBookingRefundGuard(
  ctx: DbCtx,
  args: {
    bookingId: Id<"bookings">;
    /** When provided, only rows in the booking's organization count/probe. */
    organizationId?: Id<"organizations">;
    paymentId: Id<"payments">;
    mode: Doc<"payments">["mode"];
    explicitReference?: string;
    clientDerivedReference?: string;
    expectedAmountCents?: number;
  },
): Promise<BookingRefundGuardScan> {
  let alreadyRefunded = 0n;
  let recordedRefundCount = 0;
  const recordedRefundAmounts = new Set<number>();
  let hasPartialCandidate = false;
  let partialCandidateCount = 0;
  let partialReplayMatch: Doc<"payments"> | null = null;
  await streamPaymentsByBooking(
    ctx,
    {
      bookingId: args.bookingId,
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
    },
    (row) => {
      if (row.kind !== "refund" || row.status !== "recorded") return;
      const isForPayment = row.relatedPaymentId === args.paymentId;
      if (isForPayment) {
        alreadyRefunded += assertLedgerAmountCents(
          row.amountCents,
          "amountCents",
        );
        recordedRefundCount += 1;
        recordedRefundAmounts.add(row.amountCents);
      }
      if (row.mode !== args.mode) return;
      const isPartialCandidate =
        (args.clientDerivedReference !== undefined &&
          (row.reference === args.clientDerivedReference ||
            row.reference.endsWith(`::${args.clientDerivedReference}`))) ||
        (args.explicitReference !== undefined &&
          row.reference.startsWith(
            `${args.explicitReference}::refund-request:`,
          ));
      if (!isPartialCandidate) return;
      hasPartialCandidate = true;
      partialCandidateCount += 1;
      if (
        partialReplayMatch === null &&
        isForPayment &&
        (args.expectedAmountCents === undefined ||
          row.amountCents === args.expectedAmountCents)
      ) {
        partialReplayMatch = row;
      }
    },
  );
  return {
    alreadyRefundedCents: bigintToSafeCents(
      alreadyRefunded,
      "Recorded refunds",
    ),
    recordedRefundCount,
    recordedRefundAmounts,
    hasPartialCandidate,
    partialCandidateCount,
    partialReplayMatch,
  };
}

/**
 * True when an open `requiresAction` payment intent is expired at `now`
 * (defaults to `Date.now()`). Terminal intents are never considered expired.
 * Expired intents do not reserve booking balance and cannot settle.
 */
export function isPaymentIntentExpired(
  intent: Pick<Doc<"paymentIntents">, "status" | "expiresAt">,
  now: number = Date.now(),
): boolean {
  return intent.status === "requiresAction" && intent.expiresAt <= now;
}

/** True when a payment reference matches an intent's reserved external ref. */
export function paymentIntentReferenceMatches(
  intent: Pick<Doc<"paymentIntents">, "_id" | "provider" | "externalRef">,
  reference: string,
): boolean {
  return (
    intent.externalRef === reference ||
    providerExternalRef(intent.provider, intent._id) === reference
  );
}

/**
 * Parse a `manual:<id>` or `stub:<id>` provider-prefixed reference into its
 * raw intent id, or `null` when no provider prefix applies.
 */
export function parseProviderPaymentIntentReference(reference: string): {
  prefix: (typeof PAYMENT_INTENT_PROVIDER_PREFIXES)[number];
  rawId: string;
} | null {
  for (const prefix of PAYMENT_INTENT_PROVIDER_PREFIXES) {
    const head = `${prefix}:`;
    if (reference.startsWith(head)) {
      return { prefix, rawId: reference.slice(head.length) };
    }
  }
  return null;
}

/**
 * Direct payment recording must not consume a provider intent's reserved
 * external reference. Prevents a participant (or any caller) from squatting
 * `provider:intentId` before settlement tries to record it; settlement itself
 * passes the matching allowed intent id and is allowed through. The booking
 * intent scan streams (early-exiting on a match) instead of failing closed
 * past a row cap, so long terminal intent history cannot brick recording.
 */
export async function assertReferenceNotReservedByIntent(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    reference: string;
    allowedIntentId?: Id<"paymentIntents">;
  },
): Promise<void> {
  const state = { reservedMatch: false };
  await streamPaymentIntentsByBooking(
    ctx,
    { bookingId: args.bookingId, organizationId: args.organizationId },
    (intent) => {
      if (intent._id === args.allowedIntentId) return undefined;
      if (paymentIntentReferenceMatches(intent, args.reference)) {
        state.reservedMatch = true;
        return false;
      }
      return undefined;
    },
  );
  if (state.reservedMatch) {
    throw new ConvexError(
      "Payment reference matches a reserved payment intent reference",
    );
  }
  const parsed = parseProviderPaymentIntentReference(args.reference);
  if (!parsed) return;
  const intentId = ctx.db.normalizeId("paymentIntents", parsed.rawId);
  if (!intentId || intentId === args.allowedIntentId) return;
  const intent = await ctx.db.get("paymentIntents", intentId);
  if (!intent || intent.organizationId !== args.organizationId) return;
  if (paymentIntentReferenceMatches(intent, args.reference)) {
    throw new ConvexError(
      "Payment reference matches a reserved payment intent reference",
    );
  }
}
