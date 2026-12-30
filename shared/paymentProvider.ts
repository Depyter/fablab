// Pure provider-payment kernel: known providers, provider -> payment mode
// mapping, payment-intent state transitions, remaining-balance validation,
// and deterministic provider reference formatting.

import { assertNonNegativeSafeInt } from "./primitives";

export const PAYMENT_PROVIDERS = ["manual", "stub"] as const;
export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

export const PAYMENT_INTENT_STATUSES = [
  "requiresAction",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type PaymentIntentStatus = (typeof PAYMENT_INTENT_STATUSES)[number];

export const PAYMENT_INTENT_TRANSITIONS: Readonly<
  Record<PaymentIntentStatus, readonly PaymentIntentStatus[]>
> = {
  requiresAction: ["succeeded", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export type ProviderPaymentMode = "other" | "card";

const PROVIDER_PAYMENT_MODES: Readonly<
  Record<PaymentProvider, ProviderPaymentMode>
> = {
  manual: "other",
  stub: "card",
};

const PAYMENT_PROVIDER_SET: ReadonlySet<string> = new Set(PAYMENT_PROVIDERS);
const PAYMENT_INTENT_STATUS_SET: ReadonlySet<string> = new Set(
  PAYMENT_INTENT_STATUSES,
);

function isPaymentProvider(value: unknown): value is PaymentProvider {
  return typeof value === "string" && PAYMENT_PROVIDER_SET.has(value);
}

function isPaymentIntentStatus(value: unknown): value is PaymentIntentStatus {
  return typeof value === "string" && PAYMENT_INTENT_STATUS_SET.has(value);
}

function assertValidStatus<T extends string>(
  value: unknown,
  isValid: (candidate: unknown) => candidate is T,
  message: (candidate: unknown) => string,
): T {
  if (!isValid(value)) throw new Error(message(value));
  return value;
}

function assertProvider(provider: unknown): PaymentProvider {
  return assertValidStatus(
    provider,
    isPaymentProvider,
    (value) => `Unknown payment provider: ${String(value)}`,
  );
}

function assertStatus(status: unknown, field: string): PaymentIntentStatus {
  return assertValidStatus(
    status,
    isPaymentIntentStatus,
    (value) => `Unknown ${field}: ${String(value)}`,
  );
}

/** Maps a provider id to the booking payment mode recorded on settlement. */
export function paymentModeForProvider(provider: unknown): ProviderPaymentMode {
  return PROVIDER_PAYMENT_MODES[assertProvider(provider)];
}

/** True when a payment intent may move from `from` to `to`. */
export function canTransitionPaymentIntent(
  from: unknown,
  to: unknown,
): boolean {
  const fromStatus = assertStatus(from, "from status");
  const toStatus = assertStatus(to, "to status");
  return PAYMENT_INTENT_TRANSITIONS[fromStatus].includes(toStatus);
}

/** Returns `to` after validating the transition, else throws. */
export function nextPaymentIntentStatus(
  from: unknown,
  to: unknown,
): PaymentIntentStatus {
  const fromStatus = assertStatus(from, "from status");
  const toStatus = assertStatus(to, "to status");
  if (!PAYMENT_INTENT_TRANSITIONS[fromStatus].includes(toStatus)) {
    throw new Error(
      `Invalid payment intent transition ${fromStatus} -> ${toStatus}`,
    );
  }
  return toStatus;
}

/**
 * Remaining amount payable on a booking after committed payments/refunds and
 * open payment-intent reservations. May be negative if data was overcommitted;
 * callers compare positive amounts against it.
 */
export function remainingPayableCents(args: {
  totalCents: number;
  committedCents: number;
  reservedCents: number;
}): number {
  const total = assertNonNegativeSafeInt(args.totalCents, "totalCents");
  const committed = assertNonNegativeSafeInt(
    args.committedCents,
    "committedCents",
  );
  const reserved = assertNonNegativeSafeInt(
    args.reservedCents,
    "reservedCents",
  );
  const remaining = total - committed - reserved;
  if (!Number.isSafeInteger(remaining)) {
    throw new Error("remaining balance is not a safe integer");
  }
  return remaining;
}

/**
 * Validates that a positive payment/intent amount fits within the booking's
 * remaining payable balance, returning the new remaining balance.
 */
export function assertPaymentAmountWithinRemaining(args: {
  amountCents: number;
  totalCents: number;
  committedCents: number;
  reservedCents: number;
}): number {
  if (
    typeof args.amountCents !== "number" ||
    !Number.isSafeInteger(args.amountCents) ||
    args.amountCents <= 0
  ) {
    throw new Error("amountCents must be a positive safe integer");
  }
  const remaining = remainingPayableCents(args);
  if (args.amountCents > remaining) {
    throw new Error("Payment exceeds the remaining booking balance");
  }
  return remaining - args.amountCents;
}

/** Deterministic provider-facing external reference for an intent id. */
export function providerExternalRef(
  provider: unknown,
  intentId: unknown,
): string {
  const canonicalProvider = assertProvider(provider);
  if (typeof intentId !== "string" || intentId.trim() === "") {
    throw new Error("intentId must be a non-empty string");
  }
  return `${canonicalProvider}:${intentId.trim()}`;
}
