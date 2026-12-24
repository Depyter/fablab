// Shared bookings-domain payment helpers: pure ledger/refund sums, payment
// intent reservation math, provider-reference matching, and the bounded
// booking-intent reference guard used by both direct payment recording and
// provider settlement. Kept in a leaf module so payments.ts and
// paymentIntents.ts can share it without a cyclic import.
import { ConvexError } from "convex/values";
import { providerExternalRef } from "../../../shared/paymentProvider";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

type PaymentLedgerRow = Pick<
  Doc<"payments">,
  "status" | "kind" | "amountCents"
>;

type PaymentIntentReservationRow = Pick<
  Doc<"paymentIntents">,
  "_id" | "organizationId" | "status" | "expiresAt" | "amountCents"
>;

type PaymentIntentReferenceRow = Pick<
  Doc<"paymentIntents">,
  "_id" | "organizationId" | "provider" | "externalRef"
>;

/** Provider prefixes reserved for deterministic intent external references. */
export const PAYMENT_INTENT_PROVIDER_PREFIXES = ["manual", "stub"] as const;

/** Default row bound for cross-domain payment/intent document scans. */
export const DEFAULT_PAYMENT_SCAN_LIMIT = 200;

/**
 * Validate an optional positive safe-integer scan limit, falling back to the
 * bounded default. Throws the same error shape used by existing payment
 * intent read APIs.
 */
export function resolvePaymentScanLimit(limit: number | undefined): number {
  const resolved = limit ?? DEFAULT_PAYMENT_SCAN_LIMIT;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new ConvexError("limit must be a positive integer");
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

function hasReservedReferenceMatch(
  intents: ReadonlyArray<PaymentIntentReferenceRow>,
  args: {
    organizationId: Id<"organizations">;
    reference: string;
    allowedIntentId?: Id<"paymentIntents">;
  },
): boolean {
  for (const intent of intents) {
    if (intent.organizationId !== args.organizationId) continue;
    if (intent._id === args.allowedIntentId) continue;
    if (paymentIntentReferenceMatches(intent, args.reference)) return true;
  }
  return false;
}

/**
 * Direct payment recording must not consume a provider intent's reserved
 * external reference. Prevents a participant (or any caller) from squatting
 * `provider:intentId` before settlement tries to record it; settlement itself
 * passes the matching allowed intent id and is allowed through.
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
  const bookingIntents = await ctx.db
    .query("paymentIntents")
    .withIndex("by_booking", (q) => q.eq("bookingId", args.bookingId))
    .take(201);
  if (bookingIntents.length > 200) {
    throw new ConvexError("Too many payment intents to validate reference");
  }
  if (hasReservedReferenceMatch(bookingIntents, args)) {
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
