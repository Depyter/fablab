// Pure provider-payment kernel: known providers, provider -> payment mode
// mapping, payment-intent state transitions, remaining-balance validation,
// and deterministic provider reference formatting.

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

function assertProvider(provider: unknown): PaymentProvider {
  if (
    typeof provider !== "string" ||
    !(PAYMENT_PROVIDERS as readonly string[]).includes(provider)
  ) {
    throw new Error(`Unknown payment provider: ${String(provider)}`);
  }
  return provider as PaymentProvider;
}

function assertStatus(status: unknown, field: string): PaymentIntentStatus {
  if (
    typeof status !== "string" ||
    !(PAYMENT_INTENT_STATUSES as readonly string[]).includes(status)
  ) {
    throw new Error(`Unknown ${field}: ${String(status)}`);
  }
  return status as PaymentIntentStatus;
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

function assertNonNegativeSafeInteger(value: number, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative safe integer`);
  }
  return value;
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
  const total = assertNonNegativeSafeInteger(args.totalCents, "totalCents");
  const committed = assertNonNegativeSafeInteger(
    args.committedCents,
    "committedCents",
  );
  const reserved = assertNonNegativeSafeInteger(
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
