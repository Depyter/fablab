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
    expect(applyBasisPoints(0, 0)).toBe(0);
    expect(applyBasisPoints(0, 10_000)).toBe(0);
    expect(applyBasisPoints(1, 5_000)).toBe(1); // 0.5 -> 1
    expect(applyBasisPoints(3, 5_000)).toBe(2); // 1.5 -> 2
    expect(applyBasisPoints(9_999, 5_000)).toBe(5_000); // 4999.5 -> 5000
    expect(applyBasisPoints(10_000, 1)).toBe(1);
    expect(applyBasisPoints(123_456, 0)).toBe(0);
    expect(applyBasisPoints(123_456, 10_000)).toBe(123_456);
    // Exact half-up check where naive float multiplication can lose precision:
    // MAX_SAFE_INTEGER is odd; 50% of MAX_SAFE_INTEGER is MAX_SAFE/2 + 0.5 -> ceil.
    expect(applyBasisPoints(MAX_SAFE, 5_000)).toBe(
      Number((BigInt(MAX_SAFE) + 1n) / 2n),
    );
    expect(applyBasisPoints(MAX_SAFE, 0)).toBe(0);
    expect(applyBasisPoints(MAX_SAFE, 10_000)).toBe(MAX_SAFE);
  });

  it("applyBasisPoints validates amountCents and bp bounds", () => {
    expect(() => applyBasisPoints(-1, 500)).toThrow(/amountCents/);
    expect(() => applyBasisPoints(1.5, 500)).toThrow(/amountCents/);
    expect(() => applyBasisPoints(MAX_SAFE + 1, 500)).toThrow(/amountCents/);
    expect(() => applyBasisPoints(100, -1)).toThrow(/basis-point/);
    expect(() => applyBasisPoints(100, 10_001)).toThrow(/basis-point/);
    expect(() => applyBasisPoints(100, 1.5)).toThrow(/basis-point/);
  });

  it("taxExclusiveCents handles exact BigInt rounding across [0, 100_000] bp", () => {
    expect(taxExclusiveCents(0, 100_000)).toBe(0);
    expect(taxExclusiveCents(1, 5_000)).toBe(1);
    expect(taxExclusiveCents(50, 500)).toBe(3); // 2.5 -> 3
    expect(taxExclusiveCents(100, 1_200)).toBe(12);
    expect(taxExclusiveCents(100, 10_000)).toBe(100);
    expect(taxExclusiveCents(100, 100_000)).toBe(1_000);
    expect(taxExclusiveCents(MAX_SAFE, 0)).toBe(0);
    expect(taxExclusiveCents(MAX_SAFE, 10_000)).toBe(MAX_SAFE);
    // Exact half-up at large scale where amount * bp >> MAX_SAFE_INTEGER.
    expect(taxExclusiveCents(MAX_SAFE, 5_000)).toBe(
      Number((BigInt(MAX_SAFE) + 1n) / 2n),
    );
    // Only throws when the rounded RESULT exceeds MAX_SAFE_INTEGER.
    expect(() => taxExclusiveCents(MAX_SAFE, 10_001)).toThrow(
      /exceeds safe integer range/,
    );
    expect(() => taxExclusiveCents(100, -1)).toThrow(/tax rateBp/);
    expect(() => taxExclusiveCents(100, 100_001)).toThrow(/tax rateBp/);
    expect(() => taxExclusiveCents(100, 2.5)).toThrow(/tax rateBp/);
  });

  it("quotePriceBook computes large-amount inclusive tax without spurious overflow", () => {
    const q12 = quotePriceBook(flatBook(MAX_SAFE), {
      selections: [{ itemId: "x" }],
      tax: { rateBp: 1_200, inclusive: true },
    });
    const expected12 = Number((BigInt(MAX_SAFE) * 1_200n + 5_600n) / 11_200n);
    expect(q12.taxCents).toBe(expected12);
    expect(q12.totalCents).toBe(MAX_SAFE);
    expect(q12.taxCents).toBeLessThanOrEqual(q12.netCents);

    const qMaxRate = quotePriceBook(flatBook(MAX_SAFE), {
      selections: [{ itemId: "x" }],
      tax: { rateBp: 100_000, inclusive: true },
    });
    const expectedMax = Number(
      (BigInt(MAX_SAFE) * 100_000n + 55_000n) / 110_000n,
    );
    expect(qMaxRate.taxCents).toBe(expectedMax);
    expect(qMaxRate.totalCents).toBe(MAX_SAFE);
    expect(qMaxRate.taxCents).toBeLessThanOrEqual(qMaxRate.netCents);
  });

  it("quotePriceBook handles full discount and deposit at MAX_SAFE_INTEGER", () => {
    const fullDiscount = quotePriceBook(flatBook(MAX_SAFE), {
      selections: [{ itemId: "x" }],
      discountBp: 10_000,
      depositBp: 5_000,
    });
    expect(fullDiscount.discountCents).toBe(MAX_SAFE);
    expect(fullDiscount.netCents).toBe(0);
    expect(fullDiscount.totalCents).toBe(0);
    expect(fullDiscount.depositCents).toBe(0);
    expect(fullDiscount.balanceDueCents).toBe(0);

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
    expect(() =>
      quotePriceBook(flatBook(MAX_SAFE), {
        selections: [{ itemId: "x" }],
        tax: { rateBp: 1 },
      }),
    ).toThrow(/safe integer/);
    expect(() =>
      quotePriceBook(flatBook(MAX_SAFE), {
        selections: [{ itemId: "x" }],
        tax: { rateBp: 10_001 },
      }),
    ).toThrow(/safe integer/);
  });
});
