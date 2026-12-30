// Shared bookings-domain money guards: convert raw kernel money errors into
// client-safe ConvexErrors and wrap safe-integer arithmetic helpers.
import { ConvexError } from "convex/values";
import { assertCents, safeAddMoney, safeMulMoney } from "../../../shared/money";

export function safeMoneyCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw new ConvexError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function safeMulCents(a: number, b: number, label: string): number {
  return safeMoneyCall(() => safeMulMoney(a, b, label));
}

export function safeAddCents(a: number, b: number, label: string): number {
  return safeMoneyCall(() => safeAddMoney(a, b, label));
}

export function requireSafeCents(value: number, field: string): number {
  return safeMoneyCall(() => assertCents(value, field));
}
