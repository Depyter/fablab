// Shared bookings payment helpers: pure ledger/refund sums, streaming booking
import { ConvexError } from "convex/values";
import { providerExternalRef } from "../../../shared/paymentProvider";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { assertEpochMs } from "../../lib/invariants";
import { type TimeIdCursor, timeIdTieBreakFilter } from "../../lib/pagination";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type PaymentLedgerRow = Pick<
  Doc<"payments">,
  "status" | "kind" | "amountCents"
>;
type PaymentIntentReservationRow = Pick<
  Doc<"paymentIntents">,
  "_id" | "organizationId" | "status" | "expiresAt" | "amountCents"
>;
export const PAYMENT_INTENT_PROVIDER_PREFIXES = ["manual", "stub"] as const;
export const DEFAULT_PAYMENT_SCAN_LIMIT = 200;
export const MAX_PAYMENT_SCAN_LIMIT = 10_000;
export const PAYMENT_STREAM_BATCH_SIZE = 500;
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
export function sumRecordedPayments(
  payments: ReadonlyArray<PaymentLedgerRow>,
): number {
  return payments.reduce((sum, p) => {
    if (p.status !== "recorded") return sum;
    return sum + (p.kind === "payment" ? p.amountCents : -p.amountCents);
  }, 0);
}
export function sumCommittedPayments(
  payments: ReadonlyArray<PaymentLedgerRow>,
): number {
  return payments.reduce((sum, p) => {
    if (p.status === "void") return sum;
    return sum + (p.kind === "payment" ? p.amountCents : -p.amountCents);
  }, 0);
}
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
export interface StreamPaymentsByBookingArgs {
  bookingId: Id<"bookings">;
  /** When provided, only rows in this organization reach the visitor. */
  organizationId?: Id<"organizations">;
}
export interface StreamPaymentIntentsByBookingArgs {
  bookingId: Id<"bookings">;
  /** When provided, only rows in this organization reach the visitor. */
  organizationId?: Id<"organizations">;
}
interface BookingStreamRow<TId extends string> {
  _id: TId;
  _creationTime: number;
  organizationId: Id<"organizations">;
}
async function streamBookingBatches<
  TId extends string,
  TRow extends BookingStreamRow<TId>,
>(
  fetchBatch: (cursor: TimeIdCursor<TId> | null) => Promise<Array<TRow>>,
  organizationId: Id<"organizations"> | undefined,
  visit: (row: TRow) => boolean | undefined,
): Promise<void> {
  let cursor: TimeIdCursor<TId> | null = null;
  for (;;) {
    const batch = await fetchBatch(cursor);
    if (batch.length === 0) return;
    for (const row of batch) {
      if (organizationId !== undefined && row.organizationId !== organizationId)
        continue;
      if (visit(row) === false) return;
    }
    const last = batch.at(-1);
    if (last === undefined) return;
    cursor = { creationTime: last._creationTime, id: last._id };
    if (batch.length < PAYMENT_STREAM_BATCH_SIZE) return;
  }
}
export async function streamPaymentsByBooking(
  ctx: DbCtx,
  args: StreamPaymentsByBookingArgs,
  visit: (row: Doc<"payments">) => boolean | undefined,
): Promise<void> {
  await streamBookingBatches(
    async (cursor) =>
      await ctx.db
        .query("payments")
        .withIndex("by_booking", (q) => {
          const base = q.eq("bookingId", args.bookingId);
          if (cursor === null) return base;
          return base.gte("_creationTime", cursor.creationTime);
        })
        .order("asc")
        // eslint-disable-next-line @convex-dev/no-filter-in-query
        .filter((q) =>
          cursor === null ? true : timeIdTieBreakFilter(q, cursor),
        )
        .take(PAYMENT_STREAM_BATCH_SIZE),
    args.organizationId,
    visit,
  );
}
export async function streamPaymentIntentsByBooking(
  ctx: DbCtx,
  args: StreamPaymentIntentsByBookingArgs,
  visit: (row: Doc<"paymentIntents">) => boolean | undefined,
): Promise<void> {
  await streamBookingBatches(
    async (cursor) =>
      await ctx.db
        .query("paymentIntents")
        .withIndex("by_booking", (q) => {
          const base = q.eq("bookingId", args.bookingId);
          if (cursor === null) return base;
          return base.gte("_creationTime", cursor.creationTime);
        })
        .order("asc")
        // eslint-disable-next-line @convex-dev/no-filter-in-query
        .filter((q) =>
          cursor === null ? true : timeIdTieBreakFilter(q, cursor),
        )
        .take(PAYMENT_STREAM_BATCH_SIZE),
    args.organizationId,
    visit,
  );
}
async function sumBookingLedger(
  ctx: DbCtx,
  args: StreamPaymentsByBookingArgs,
  include: (row: Doc<"payments">) => boolean,
  label: string,
): Promise<number> {
  let payments = 0n;
  let refunds = 0n;
  await streamPaymentsByBooking(ctx, args, (row) => {
    if (!include(row)) return;
    const amount = assertLedgerAmountCents(row.amountCents, "amountCents");
    if (row.kind === "payment") payments += amount;
    else refunds += amount;
  });
  return bigintToSafeCents(payments - refunds, label);
}
export async function sumRecordedPaymentsByBooking(
  ctx: DbCtx,
  args: StreamPaymentsByBookingArgs,
): Promise<number> {
  return await sumBookingLedger(
    ctx,
    args,
    (row) => row.status === "recorded",
    "Recorded payment total",
  );
}
export async function sumCommittedPaymentsByBooking(
  ctx: DbCtx,
  args: StreamPaymentsByBookingArgs,
): Promise<number> {
  return await sumBookingLedger(
    ctx,
    args,
    (row) => row.status !== "void",
    "Committed payment total",
  );
}
export interface BookingPaymentLedgerScan {
  recordedCents: number;
  committedCents: number;
  latestRecordedPayment: Doc<"payments"> | null;
}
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
      if (row.status === "recorded") recordedRefunds += amount;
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
      if (row.status !== "requiresAction" || row.expiresAt <= now) return;
      if (
        args.excludeIntentId !== undefined &&
        row._id === args.excludeIntentId
      )
        return;
      total += assertLedgerAmountCents(row.amountCents, "amountCents");
    },
  );
  return bigintToSafeCents(total, "Reserved payment intent total");
}
export interface BookingRefundGuardScan {
  alreadyRefundedCents: number;
  recordedRefundCount: number;
  recordedRefundAmounts: ReadonlySet<number>;
  hasPartialCandidate: boolean;
  partialCandidateCount: number;
  partialReplayMatch: Doc<"payments"> | null;
}
export async function scanBookingRefundGuard(
  ctx: DbCtx,
  args: {
    bookingId: Id<"bookings">;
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
export function isPaymentIntentExpired(
  intent: Pick<Doc<"paymentIntents">, "status" | "expiresAt">,
  now: number = Date.now(),
): boolean {
  return intent.status === "requiresAction" && intent.expiresAt <= now;
}
export function paymentIntentReferenceMatches(
  intent: Pick<Doc<"paymentIntents">, "_id" | "provider" | "externalRef">,
  reference: string,
): boolean {
  return (
    intent.externalRef === reference ||
    providerExternalRef(intent.provider, intent._id) === reference
  );
}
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
/** Direct payment recording must not consume a provider intent's reserved external reference; settlement passes the matching allowed intent id. */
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
