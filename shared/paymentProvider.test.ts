import { describe, expect, it } from "vitest";
import {
  assertPaymentAmountWithinRemaining,
  canTransitionPaymentIntent,
  nextPaymentIntentStatus,
  PAYMENT_INTENT_STATUSES,
  PAYMENT_INTENT_TRANSITIONS,
  PAYMENT_PROVIDERS,
  paymentModeForProvider,
  providerExternalRef,
  remainingPayableCents,
} from "./paymentProvider";

describe("payment provider kernel", () => {
  it("maps known providers to payment modes and rejects unknown ones", () => {
    expect([...PAYMENT_PROVIDERS]).toEqual(["manual", "stub"]);
    expect(paymentModeForProvider("manual")).toBe("other");
    expect(paymentModeForProvider("stub")).toBe("card");
    expect(() => paymentModeForProvider("paypal")).toThrow(
      /Unknown payment provider/,
    );
    expect(() => paymentModeForProvider("")).toThrow(
      /Unknown payment provider/,
    );
  });

  it("exhaustively allows only requiresAction -> succeeded|failed|cancelled", () => {
    let allowed = 0;
    for (const from of PAYMENT_INTENT_STATUSES) {
      for (const to of PAYMENT_INTENT_STATUSES) {
        const ok =
          from === "requiresAction" &&
          (to === "succeeded" || to === "failed" || to === "cancelled");
        expect(canTransitionPaymentIntent(from, to)).toBe(ok);
        if (ok) {
          allowed++;
          expect(nextPaymentIntentStatus(from, to)).toBe(to);
        } else {
          expect(() => nextPaymentIntentStatus(from, to)).toThrow(
            /Invalid payment intent transition/,
          );
        }
      }
    }
    expect(allowed).toBe(3);
    expect(() => canTransitionPaymentIntent("bogus", "succeeded")).toThrow(
      /Unknown from status/,
    );
    expect(() => canTransitionPaymentIntent("requiresAction", "bogus")).toThrow(
      /Unknown to status/,
    );
  });

  it("computes remaining payable balance and validates amounts at boundaries", () => {
    expect(
      remainingPayableCents({
        totalCents: 10_000,
        committedCents: 2_000,
        reservedCents: 3_000,
      }),
    ).toBe(5_000);
    // Overcommitted balances return the exact negative remainder.
    expect(
      remainingPayableCents({
        totalCents: 100,
        committedCents: 80,
        reservedCents: 90,
      }),
    ).toBe(-70);
    expect(
      remainingPayableCents({
        totalCents: Number.MAX_SAFE_INTEGER,
        committedCents: Number.MAX_SAFE_INTEGER,
        reservedCents: 0,
      }),
    ).toBe(0);
    expect(() =>
      remainingPayableCents({
        totalCents: 0,
        committedCents: Number.MAX_SAFE_INTEGER,
        reservedCents: Number.MAX_SAFE_INTEGER,
      }),
    ).toThrow(/remaining balance is not a safe integer/);
    expect(
      assertPaymentAmountWithinRemaining({
        amountCents: 5_000,
        totalCents: 10_000,
        committedCents: 2_000,
        reservedCents: 3_000,
      }),
    ).toBe(0);
    expect(
      assertPaymentAmountWithinRemaining({
        amountCents: 1,
        totalCents: 10_000,
        committedCents: 0,
        reservedCents: 0,
      }),
    ).toBe(9_999);
    expect(() =>
      assertPaymentAmountWithinRemaining({
        amountCents: 5_001,
        totalCents: 10_000,
        committedCents: 2_000,
        reservedCents: 3_000,
      }),
    ).toThrow(/exceeds the remaining booking balance/);
    for (const amountCents of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() =>
        assertPaymentAmountWithinRemaining({
          amountCents,
          totalCents: 10_000,
          committedCents: 0,
          reservedCents: 0,
        }),
      ).toThrow(/amountCents/);
    }
    expect(() =>
      remainingPayableCents({
        totalCents: -1,
        committedCents: 0,
        reservedCents: 0,
      }),
    ).toThrow(/totalCents/);
    expect(() =>
      remainingPayableCents({
        totalCents: 10,
        committedCents: 1.5,
        reservedCents: 0,
      }),
    ).toThrow(/committedCents/);
    expect(() =>
      remainingPayableCents({
        totalCents: 10,
        committedCents: 0,
        reservedCents: -1,
      }),
    ).toThrow(/reservedCents/);
  });

  it("builds deterministic provider external references", () => {
    expect(providerExternalRef("stub", "intent_123")).toBe("stub:intent_123");
    expect(providerExternalRef("manual", " intent_1 ")).toBe("manual:intent_1");
    expect(() => providerExternalRef("other", "id")).toThrow(
      /Unknown payment provider/,
    );
    expect(() => providerExternalRef("stub", "  ")).toThrow(/intentId/);
  });

  it("enforces PAYMENT_INTENT_TRANSITIONS table invariants", () => {
    expect(Object.keys(PAYMENT_INTENT_TRANSITIONS).sort()).toEqual(
      [...PAYMENT_INTENT_STATUSES].sort(),
    );
    for (const status of PAYMENT_INTENT_STATUSES) {
      const targets = PAYMENT_INTENT_TRANSITIONS[status];
      expect(new Set(targets).size).toBe(targets.length);
      expect(targets).not.toContain(status);
      for (const target of targets) {
        expect(PAYMENT_INTENT_STATUSES).toContain(target);
      }
    }
    expect(PAYMENT_INTENT_TRANSITIONS.requiresAction).toEqual([
      "succeeded",
      "failed",
      "cancelled",
    ]);
    expect(PAYMENT_INTENT_TRANSITIONS.succeeded).toEqual([]);
    expect(PAYMENT_INTENT_TRANSITIONS.failed).toEqual([]);
    expect(PAYMENT_INTENT_TRANSITIONS.cancelled).toEqual([]);
  });
});
