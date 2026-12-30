import { describe, expect, it } from "vitest";
import {
  applyBasisPoints,
  type PriceBook,
  quotePriceBook,
  taxExclusiveCents,
} from "./pricingEngine";

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const flatBook = (amountCents: number): PriceBook => ({
  id: "pricing-test",
  currency: "PHP",
  items: [{ id: "x", kind: "flat", amountCents }],
});
describe("pricingEngine exact BigInt basis-point math", () => {
  it("applyBasisPoints rounds half-up exactly with zero float64 drift", () => {
    for (const [amount, bp, expected] of [
      [0, 0, 0],
      [0, 10_000, 0],
      [1, 5_000, 1],
      [3, 5_000, 2],
      [9_999, 5_000, 5_000],
      [10_000, 1, 1],
      [123_456, 0, 0],
      [123_456, 10_000, 123_456],
    ] as const) {
      expect(applyBasisPoints(amount, bp)).toBe(expected);
    }
    expect(applyBasisPoints(MAX_SAFE, 5_000)).toBe(
      Number((BigInt(MAX_SAFE) + 1n) / 2n),
    );
    expect(applyBasisPoints(MAX_SAFE, 0)).toBe(0);
    expect(applyBasisPoints(MAX_SAFE, 10_000)).toBe(MAX_SAFE);
  });
  it("applyBasisPoints validates amountCents and bp bounds", () => {
    for (const amount of [-1, 1.5, MAX_SAFE + 1]) {
      expect(() => applyBasisPoints(amount, 500)).toThrow(/amountCents/);
    }
    for (const bp of [-1, 10_001, 1.5]) {
      expect(() => applyBasisPoints(100, bp)).toThrow(/basis-point/);
    }
  });
  it("taxExclusiveCents handles exact BigInt rounding across [0, 100_000] bp", () => {
    for (const [net, bp, expected] of [
      [0, 100_000, 0],
      [1, 5_000, 1],
      [50, 500, 3],
      [100, 1_200, 12],
      [100, 10_000, 100],
      [100, 100_000, 1_000],
      [MAX_SAFE, 0, 0],
      [MAX_SAFE, 10_000, MAX_SAFE],
    ] as const) {
      expect(taxExclusiveCents(net, bp)).toBe(expected);
    }
    expect(taxExclusiveCents(MAX_SAFE, 5_000)).toBe(
      Number((BigInt(MAX_SAFE) + 1n) / 2n),
    );
    expect(() => taxExclusiveCents(MAX_SAFE, 10_001)).toThrow(
      /exceeds safe integer range/,
    );
    for (const bp of [-1, 100_001, 2.5]) {
      expect(() => taxExclusiveCents(100, bp)).toThrow(/tax rateBp/);
    }
  });
  it("quotePriceBook computes large-amount inclusive tax without spurious overflow", () => {
    const quoteInclusive = (rateBp: number) =>
      quotePriceBook(flatBook(MAX_SAFE), {
        selections: [{ itemId: "x" }],
        tax: { rateBp, inclusive: true },
      });
    const q12 = quoteInclusive(1_200);
    expect(q12.taxCents).toBe(
      Number((BigInt(MAX_SAFE) * 1_200n + 5_600n) / 11_200n),
    );
    expect(q12.totalCents).toBe(MAX_SAFE);
    expect(q12.taxCents).toBeLessThanOrEqual(q12.netCents);
    const qMaxRate = quoteInclusive(100_000);
    expect(qMaxRate.taxCents).toBe(
      Number((BigInt(MAX_SAFE) * 100_000n + 55_000n) / 110_000n),
    );
    expect(qMaxRate.totalCents).toBe(MAX_SAFE);
    expect(qMaxRate.taxCents).toBeLessThanOrEqual(qMaxRate.netCents);
  });
  it("quotePriceBook handles full discount and deposit at MAX_SAFE_INTEGER", () => {
    const fullDiscount = quotePriceBook(flatBook(MAX_SAFE), {
      selections: [{ itemId: "x" }],
      discountBp: 10_000,
      depositBp: 5_000,
    });
    expect(fullDiscount).toMatchObject({
      discountCents: MAX_SAFE,
      netCents: 0,
      totalCents: 0,
      depositCents: 0,
      balanceDueCents: 0,
    });
    const halfDeposit = quotePriceBook(flatBook(MAX_SAFE), {
      selections: [{ itemId: "x" }],
      depositBp: 5_000,
    });
    const expectedDeposit = Number((BigInt(MAX_SAFE) + 1n) / 2n);
    expect(halfDeposit.depositCents).toBe(expectedDeposit);
    expect(halfDeposit.balanceDueCents).toBe(MAX_SAFE - expectedDeposit);
    expect(halfDeposit.depositCents + halfDeposit.balanceDueCents).toBe(
      MAX_SAFE,
    );
  });
  it("quotePriceBook still throws when exclusive tax overflows totalCents or result", () => {
    for (const rateBp of [1, 10_001]) {
      expect(() =>
        quotePriceBook(flatBook(MAX_SAFE), {
          selections: [{ itemId: "x" }],
          tax: { rateBp },
        }),
      ).toThrow(/safe integer/);
    }
  });
});
