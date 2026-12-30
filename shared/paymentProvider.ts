// Pure provider-payment kernel: providers, payment mode mapping, intent state
// transitions, remaining-balance validation, and provider references.
import { assertNonNegativeSafeInt, isOneOf } from "./primitives";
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
const PROVIDER_PAYMENT_MODES: Record<PaymentProvider, ProviderPaymentMode> = {
  manual: "other",
  stub: "card",
};
function assertProvider(provider: unknown): PaymentProvider {
  if (!isOneOf(provider, PAYMENT_PROVIDERS)) {
    throw new Error(`Unknown payment provider: ${String(provider)}`);
  }
  return provider;
}
function assertStatus(status: unknown, field: string): PaymentIntentStatus {
  if (!isOneOf(status, PAYMENT_INTENT_STATUSES)) {
    throw new Error(`Unknown ${field}: ${String(status)}`);
  }
  return status;
}
export function paymentModeForProvider(provider: unknown): ProviderPaymentMode {
  return PROVIDER_PAYMENT_MODES[assertProvider(provider)];
}
export function canTransitionPaymentIntent(
  from: unknown,
  to: unknown,
): boolean {
  const fromStatus = assertStatus(from, "from status");
  const toStatus = assertStatus(to, "to status");
  return PAYMENT_INTENT_TRANSITIONS[fromStatus].includes(toStatus);
}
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
/** May be negative if data was overcommitted. */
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
