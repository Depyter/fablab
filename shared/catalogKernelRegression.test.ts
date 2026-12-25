import { describe, expect, it } from "vitest";
import {
  applyStockMovement,
  deriveStockStatus,
  diffObjects,
  pruneIdempotencyKeys,
} from "./ledger";
import {
  assertCents,
  assertSafeMoney,
  currencyExponent,
  durationMinutes,
  durationUnitsFromMinutes,
  isCents,
  mulDivRoundHalfUp,
  resolveVariantName,
  safeAddMoney,
  safeMulMoney,
  type TimeUnit,
  timeRateCostCents,
  unitToMinutes,
} from "./money";
import {
  checkQuota,
  isFeatureEnabled,
  nextCronRun,
  resolveConfig,
  rolloutBucket,
  slugifyGeneric,
} from "./platformConfig";
import {
  derivePricing,
  type FabricationPricing,
  type ServicePricing,
} from "./presets/fablab/pricing";
import {
  allocateCents,
  type Coupon,
  computeRefund,
  type PriceBook,
  quotePriceBook,
  type RefundTier,
} from "./pricingEngine";

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const UNITS: readonly TimeUnit[] = ["minute", "hour", "day"];

/** Deterministic LCG for property-style loops (matches shared/kernel.test.ts). */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function atOffset(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  offsetMinutes: number,
): number {
  return Date.UTC(year, month - 1, day, hour, minute) - offsetMinutes * 60_000;
}

function manilaAt(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute = 0,
): number {
  return atOffset(year, month, day, hour, minute, 480);
}

function flatBook(amountCents: number, currency = "PHP"): PriceBook {
  return {
    id: "regression-book",
    currency,
    items: [{ id: "x", kind: "flat", amountCents }],
  };
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("catalog kernel: money primitives", () => {
  it("covers every currency exponent family, unit conversion, and variant resolution", () => {
    for (const code of ["PHP", "USD", "EUR", "GBP", "php", "Usd"]) {
      expect(currencyExponent(code)).toBe(2);
    }
    for (const code of ["JPY", "KRW", "VND", "CLP", "ISK", "UGX", "jpy"]) {
      expect(currencyExponent(code)).toBe(0);
    }
    for (const code of ["KWD", "BHD", "OMR", "IQD", "JOD", "LYD", "TND"]) {
      expect(currencyExponent(code)).toBe(3);
    }
    expect(unitToMinutes("minute")).toBe(1);
    expect(unitToMinutes("hour")).toBe(60);
    expect(unitToMinutes("day")).toBe(1440);
    expect(() => unitToMinutes("week")).toThrow(/Unknown time unit/);
    expect(() => unitToMinutes("")).toThrow(/Unknown time unit/);
    expect(durationMinutes(1000, 61_000)).toBe(1);
    expect(durationMinutes(0, 30_000)).toBe(0.5);
    expect(durationUnitsFromMinutes(90, "minute")).toBe(90);
    expect(durationUnitsFromMinutes(90, "hour")).toBe(1.5);
    expect(durationUnitsFromMinutes(720, "day")).toBe(0.5);
    expect(() => durationUnitsFromMinutes(10, "week" as TimeUnit)).toThrow(
      /Unknown time unit/,
    );
    for (const empty of [undefined, null, "", "Default"]) {
      expect(resolveVariantName(empty)).toBeNull();
    }
    expect(resolveVariantName("Default")).toBeNull();
    expect(resolveVariantName("Student")).toBe("Student");
    expect(resolveVariantName("default")).toBe("default");
    expect(resolveVariantName(" ")).toBe(" ");
  });

  it("asserts non-negative safe integer money with labeled errors", () => {
    expect(isCents(0)).toBe(true);
    expect(isCents(1)).toBe(true);
    expect(isCents(MAX_SAFE)).toBe(true);
    for (const bad of [
      -1,
      -0.5,
      0.5,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      MAX_SAFE + 1,
      MAX_SAFE * 2,
    ]) {
      expect(isCents(bad)).toBe(false);
      expect(() => assertSafeMoney(bad, "price")).toThrow(/price/);
      expect(() => assertCents(bad, "ticket")).toThrow(/ticket/);
    }
    expect(assertSafeMoney(MAX_SAFE, "price")).toBe(MAX_SAFE);
    expect(assertCents(0, "ticket")).toBe(0);
  });

  it("mulDivRoundHalfUp matches exact integer half-up over an exhaustive grid", () => {
    for (let a = 0; a <= 12; a++) {
      for (let b = 0; b <= 12; b++) {
        for (let c = 1; c <= 12; c++) {
          const num = BigInt(a) * BigInt(b);
          const den = BigInt(c);
          const q = num / den;
          const r = num % den;
          const expected = Number(q + (r * 2n >= den ? 1n : 0n));
          const actual = mulDivRoundHalfUp(a, b, c);
          expect(actual, `${a}*${b}/${c}`).toBe(expected);
          const diff = BigInt(actual) * den - num;
          const abs = diff < 0n ? -diff : diff;
          expect(abs * 2n).toBeLessThanOrEqual(den);
        }
      }
    }
    expect(mulDivRoundHalfUp(0, MAX_SAFE, MAX_SAFE)).toBe(0);
    expect(mulDivRoundHalfUp(MAX_SAFE, 0, 1)).toBe(0);
    expect(mulDivRoundHalfUp(MAX_SAFE, MAX_SAFE, MAX_SAFE)).toBe(MAX_SAFE);
    expect(() => mulDivRoundHalfUp(MAX_SAFE, MAX_SAFE, 1)).toThrow(
      /safe integer/,
    );
    expect(() => mulDivRoundHalfUp(MAX_SAFE, 2, 1)).toThrow(/safe integer/);
    for (const [a, b, c] of [
      [-1, 1, 1],
      [1, -1, 1],
      [1.5, 1, 1],
      [1, 1.5, 1],
      [1, 1, 0],
      [1, 1, -1],
      [1, 1, 1.5],
      [Number.NaN, 1, 1],
      [1, Number.POSITIVE_INFINITY, 1],
      [MAX_SAFE + 1, 1, 1],
    ] as const) {
      expect(() => mulDivRoundHalfUp(a, b, c)).toThrow(/safe integer/);
    }
  });

  it("safeAddMoney / safeMulMoney guard boundaries with BigInt exactness", () => {
    expect(safeAddMoney(0, 0)).toBe(0);
    expect(safeAddMoney(MAX_SAFE - 1, 1)).toBe(MAX_SAFE);
    expect(safeAddMoney(MAX_SAFE, 0)).toBe(MAX_SAFE);
    expect(() => safeAddMoney(MAX_SAFE, 1)).toThrow(/safe integer/);
    expect(() => safeAddMoney(MAX_SAFE, MAX_SAFE)).toThrow(/safe integer/);
    expect(() => safeAddMoney(-1, 1)).toThrow(/left operand/);
    expect(() => safeAddMoney(1, 0.5)).toThrow(/right operand/);
    expect(safeMulMoney(0, MAX_SAFE)).toBe(0);
    expect(safeMulMoney(MAX_SAFE, 0)).toBe(0);
    expect(safeMulMoney(MAX_SAFE, 1)).toBe(MAX_SAFE);
    expect(safeMulMoney(1, MAX_SAFE)).toBe(MAX_SAFE);
    const root = Math.floor(Math.sqrt(MAX_SAFE));
    expect(safeMulMoney(root, root)).toBe(root * root);
    expect(() => safeMulMoney(root + 1, root + 1)).toThrow(/safe integer/);
    expect(() => safeMulMoney(-1, 1)).toThrow(/left factor/);
    expect(() => safeMulMoney(1, 1.5)).toThrow(/right factor/);
  });

  it("timeRateCostCents covers all units, exact half-up ties, and 1ms boundaries", () => {
    // Exact half-cent ties in each unit round up.
    expect(timeRateCostCents(1, 0.5, "minute")).toBe(1);
    expect(timeRateCostCents(3, 0.5, "minute")).toBe(2);
    expect(timeRateCostCents(1, 30, "hour")).toBe(1);
    expect(timeRateCostCents(3, 10, "hour")).toBe(1);
    expect(timeRateCostCents(1, 720, "day")).toBe(1);
    expect(timeRateCostCents(3, 240, "day")).toBe(1);
    // One millisecond below each tie must not round up.
    const minuteBelowTie = (30 * 60_000 - 1) / 60_000;
    expect(timeRateCostCents(1, minuteBelowTie, "hour")).toBe(0);
    expect(timeRateCostCents(3, (10 * 60_000 - 1) / 60_000, "hour")).toBe(0);
    expect(timeRateCostCents(1, (720 * 60_000 - 1) / 60_000, "day")).toBe(0);
    expect(timeRateCostCents(3, (240 * 60_000 - 1) / 60_000, "day")).toBe(0);
    // Fractional minutes that still resolve to whole milliseconds are exact.
    expect(timeRateCostCents(100, 1 / 3, "minute")).toBe(33);
    expect(timeRateCostCents(100, 1.1, "minute")).toBe(110);
    expect(timeRateCostCents(100, 0.01, "minute")).toBe(1);
    expect(timeRateCostCents(150, 11, "minute")).toBe(1650);
    expect(timeRateCostCents(100_000, 1440, "day")).toBe(100_000);
    expect(timeRateCostCents(100_000, 60, "day")).toBe(4167);
    expect(timeRateCostCents(150, 11, "hour")).toBe(28);
    expect(timeRateCostCents(90, 21, "hour")).toBe(32);
    expect(timeRateCostCents(MAX_SAFE, 1, "minute")).toBe(MAX_SAFE);
    expect(timeRateCostCents(MAX_SAFE, 0, "day")).toBe(0);
    expect(timeRateCostCents(0, 123, "hour")).toBe(0);

    // Sub-millisecond fractions are rejected for every unit rather than float-rounded.
    for (const unit of UNITS) {
      expect(() => timeRateCostCents(100, 1 / 7, unit)).toThrow(
        /whole milliseconds/,
      );
      expect(() => timeRateCostCents(100, 0.000001, unit)).toThrow(
        /whole milliseconds/,
      );
    }
    for (const badDuration of [
      -0.0001,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(() => timeRateCostCents(100, badDuration, "hour")).toThrow(
        /durationMinutes/,
      );
    }
    expect(() => timeRateCostCents(100, treatAsNumber("1"), "hour")).toThrow(
      /durationMinutes/,
    );
    for (const badRate of [-1, 1.5, Number.NaN, MAX_SAFE + 1]) {
      expect(() => timeRateCostCents(badRate, 1, "hour")).toThrow(
        /minor units/,
      );
    }
    expect(() => timeRateCostCents(1, 1, "week")).toThrow(/Unknown time unit/);
    expect(() => timeRateCostCents(1, 1e12, "hour")).toThrow(/safe integer/);
    expect(() => timeRateCostCents(MAX_SAFE, 2, "minute")).toThrow(
      /safe integer/,
    );
  });
});

function treatAsNumber(value: unknown): number {
  return value as number;
}

describe("catalog kernel: pricing engine exhaustive behavior", () => {
  const richBook: PriceBook = {
    id: "rich",
    currency: "PHP",
    items: [
      {
        id: "flat",
        kind: "flat",
        amountCents: 10_000,
        variants: [
          { name: "Student", amountCents: 8_000 },
          { name: "Free", amountCents: 0 },
        ],
      },
      {
        id: "time",
        kind: "time",
        setupFeeCents: 15_000,
        timeRateCents: 30_000,
        unitName: "hour",
        variants: [
          {
            name: "PerMinute",
            setupFeeCents: 500,
            timeRateCents: 150,
            unitName: "minute",
          },
          {
            name: "PerDay",
            setupFeeCents: 2_000,
            timeRateCents: 100_000,
            unitName: "day",
          },
          { name: "InheritHour", setupFeeCents: 0, timeRateCents: 6_000 },
        ],
      },
    ],
  };

  it("quotes flat base/variant/Default/unknown variants and currency exponents", () => {
    const base = quotePriceBook(richBook, {
      selections: [{ itemId: "flat" }],
    });
    expect(base.lines[0]).toEqual({
      itemId: "flat",
      variant: null,
      quantity: 1,
      baseFeeCents: 10_000,
      timeCostCents: 0,
      materialCostCents: 0,
      lineTotalCents: 10_000,
    });
    const student = quotePriceBook(richBook, {
      selections: [{ itemId: "flat", variant: "Student" }],
    });
    expect(student.lines[0]).toMatchObject({
      variant: "Student",
      baseFeeCents: 8_000,
      lineTotalCents: 8_000,
    });
    const free = quotePriceBook(richBook, {
      selections: [{ itemId: "flat", variant: "Free", quantity: MAX_SAFE }],
    });
    expect(free.lines[0]).toMatchObject({
      baseFeeCents: 0,
      quantity: MAX_SAFE,
      lineTotalCents: 0,
    });
    const defaultVariant = quotePriceBook(richBook, {
      selections: [{ itemId: "flat", variant: "Default" }],
    });
    expect(defaultVariant.lines[0]).toMatchObject({
      variant: null,
      baseFeeCents: 10_000,
    });
    const unknownVariant = quotePriceBook(richBook, {
      selections: [{ itemId: "flat", variant: "DoesNotExist" }],
    });
    expect(unknownVariant.lines[0]).toMatchObject({
      variant: "DoesNotExist",
      baseFeeCents: 10_000,
    });
    expect(
      quotePriceBook(flatBook(5, "JPY"), { selections: [] }).exponent,
    ).toBe(0);
    expect(
      quotePriceBook(flatBook(5, "KWD"), { selections: [] }).exponent,
    ).toBe(3);
    expect(
      quotePriceBook(flatBook(5, "PHP"), { selections: [] }).exponent,
    ).toBe(2);
    for (const badCurrency of ["php", "PH", "PHPP", "", "PHP "]) {
      expect(() =>
        quotePriceBook(flatBook(5, badCurrency), { selections: [] }),
      ).toThrow(/currency/);
    }
    expect(() =>
      quotePriceBook(
        {
          id: "dup",
          currency: "PHP",
          items: [
            { id: "x", kind: "flat", amountCents: 1 },
            { id: "x", kind: "flat", amountCents: 2 },
          ],
        },
        { selections: [] },
      ),
    ).toThrow(/duplicate item ids/);
    expect(() =>
      quotePriceBook(richBook, { selections: [{ itemId: "nope" }] }),
    ).toThrow(/unknown price item/);
  });

  it("quotes time items across units/variants/quantities and prorates materials", () => {
    const perMinute = quotePriceBook(richBook, {
      selections: [
        { itemId: "time", variant: "PerMinute", durationMinutes: 11 },
      ],
    });
    expect(perMinute.lines[0]).toMatchObject({
      variant: "PerMinute",
      baseFeeCents: 500,
      timeCostCents: 1650,
      lineTotalCents: 2150,
    });
    const perDay = quotePriceBook(richBook, {
      selections: [{ itemId: "time", variant: "PerDay", durationMinutes: 60 }],
    });
    expect(perDay.lines[0]).toMatchObject({
      baseFeeCents: 2000,
      timeCostCents: 4167,
      lineTotalCents: 6167,
    });
    const inherited = quotePriceBook(richBook, {
      selections: [
        { itemId: "time", variant: "InheritHour", durationMinutes: 90 },
      ],
    });
    expect(inherited.lines[0]).toMatchObject({
      baseFeeCents: 0,
      timeCostCents: 9000,
      lineTotalCents: 9000,
    });
    // A time item without durationMinutes defaults to zero duration.
    expect(
      quotePriceBook(richBook, {
        selections: [{ itemId: "time" }],
      }).lines[0],
    ).toMatchObject({
      baseFeeCents: 15_000,
      timeCostCents: 0,
      lineTotalCents: 15_000,
    });
    const baseTime = quotePriceBook(richBook, {
      selections: [{ itemId: "time", durationMinutes: 0 }],
    });
    expect(baseTime.lines[0]).toMatchObject({
      baseFeeCents: 15_000,
      timeCostCents: 0,
      lineTotalCents: 15_000,
    });
    const unknownTimeVariant = quotePriceBook(richBook, {
      selections: [{ itemId: "time", variant: "Nope", durationMinutes: 60 }],
    });
    expect(unknownTimeVariant.lines[0]).toMatchObject({
      variant: "Nope",
      baseFeeCents: 15_000,
      timeCostCents: 30_000,
    });
    const qty = quotePriceBook(richBook, {
      selections: [
        {
          itemId: "time",
          variant: "PerMinute",
          durationMinutes: 11,
          quantity: 3,
          materials: [
            { unitPriceCents: 333, quantityMilli: 1500 },
            { unitPriceCents: 1000, quantityMilli: 2000 },
          ],
        },
      ],
    });
    // Materials are totals as given (not multiplied by quantity).
    expect(qty.lines[0]).toMatchObject({
      baseFeeCents: 500,
      timeCostCents: 1650,
      materialCostCents: 2500,
      quantity: 3,
      lineTotalCents: (500 + 1650) * 3 + 2500,
    });
    expect(qty.subtotalCents).toBe(8950);

    // Material rounding is exact half-up per line and zero quantity is valid.
    const materials = quotePriceBook(flatBook(0), {
      selections: [
        {
          itemId: "x",
          materials: [
            { unitPriceCents: 1, quantityMilli: 500 },
            { unitPriceCents: 1, quantityMilli: 499 },
            { unitPriceCents: 3, quantityMilli: 500 },
            { unitPriceCents: MAX_SAFE, quantityMilli: 0 },
          ],
        },
      ],
    });
    expect(materials.lines[0]?.materialCostCents).toBe(3);
    expect(materials.subtotalCents).toBe(3);
    expect(() =>
      quotePriceBook(flatBook(0), {
        selections: [
          {
            itemId: "x",
            materials: [{ unitPriceCents: -1, quantityMilli: 1000 }],
          },
        ],
      }),
    ).toThrow(/unitPriceCents/);
    expect(() =>
      quotePriceBook(flatBook(0), {
        selections: [
          {
            itemId: "x",
            materials: [{ unitPriceCents: 1, quantityMilli: 1.5 }],
          },
        ],
      }),
    ).toThrow(/quantityMilli/);
    expect(() =>
      quotePriceBook(flatBook(0), {
        selections: [
          {
            itemId: "x",
            materials: [{ unitPriceCents: 1, quantityMilli: -1 }],
          },
        ],
      }),
    ).toThrow(/quantityMilli/);

    for (const badMinutes of [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(() =>
        quotePriceBook(richBook, {
          selections: [{ itemId: "time", durationMinutes: badMinutes }],
        }),
      ).toThrow(/durationMinutes/);
    }
    for (const badQty of [0, -1, 1.5, Number.NaN, MAX_SAFE + 1]) {
      expect(() =>
        quotePriceBook(richBook, {
          selections: [{ itemId: "flat", quantity: badQty }],
        }),
      ).toThrow(/quantity/);
    }
    expect(() =>
      quotePriceBook(flatBook(0), {
        selections: [{ itemId: "x", materials: [] }],
      }),
    ).not.toThrow();
  });

  it("applies coupons percent/fixed/stacked/best/bounds and rejects invalid fields", () => {
    const quoteWith = (
      coupons: Coupon[],
      couponsStack = false,
      amount = 10_000,
    ) =>
      quotePriceBook(flatBook(amount), {
        selections: [{ itemId: "x" }],
        coupons,
        couponsStack,
      });
    expect(
      quoteWith([
        { code: "P10", kind: "percent", valueBp: 1000 },
        { code: "F500", kind: "fixed", amountCents: 500 },
      ]),
    ).toMatchObject({
      couponDiscountCents: 1000,
      appliedCoupons: ["P10"],
      skippedCoupons: [],
    });
    expect(
      quoteWith(
        [
          { code: "P10", kind: "percent", valueBp: 1000 },
          { code: "F500", kind: "fixed", amountCents: 500 },
        ],
        true,
      ),
    ).toMatchObject({
      couponDiscountCents: 1500,
      appliedCoupons: ["P10", "F500"],
    });
    // Tie: best non-stacked keeps the first evaluated coupon.
    expect(
      quoteWith([
        { code: "A", kind: "fixed", amountCents: 500 },
        { code: "B", kind: "fixed", amountCents: 500 },
      ]),
    ).toMatchObject({
      couponDiscountCents: 500,
      appliedCoupons: ["A"],
    });
    // Fixed/stacked discounts never exceed subtotal.
    expect(
      quoteWith(
        [
          { code: "BIG", kind: "fixed", amountCents: 99_999 },
          { code: "BIG2", kind: "fixed", amountCents: 99_999 },
        ],
        true,
      ),
    ).toMatchObject({
      couponDiscountCents: 10_000,
      appliedCoupons: ["BIG", "BIG2"],
      netCents: 0,
    });
    // Percent rounding half-up (101 * 50% = 50.5 -> 51).
    expect(
      quoteWith([{ code: "HALF", kind: "percent", valueBp: 5000 }], false, 101)
        .couponDiscountCents,
    ).toBe(51);
    // Zero percent and zero fixed are valid zero discounts.
    expect(
      quoteWith([{ code: "Z", kind: "percent", valueBp: 0 }]).appliedCoupons,
    ).toEqual(["Z"]);
    expect(
      quoteWith([{ code: "Z", kind: "fixed", amountCents: 0 }])
        .couponDiscountCents,
    ).toBe(0);
    // minSubtotal equality applies; one below skips; maxDiscount caps.
    expect(
      quoteWith(
        [
          {
            code: "MIN",
            kind: "fixed",
            amountCents: 400,
            minSubtotalCents: 1000,
          },
        ],
        false,
        1000,
      ).couponDiscountCents,
    ).toBe(400);
    expect(
      quoteWith(
        [
          {
            code: "MIN",
            kind: "fixed",
            amountCents: 400,
            minSubtotalCents: 1001,
          },
        ],
        false,
        1000,
      ),
    ).toMatchObject({
      couponDiscountCents: 0,
      appliedCoupons: [],
      skippedCoupons: [{ code: "MIN", reason: "below-minimum" }],
    });
    expect(
      quoteWith([
        { code: "CAP", kind: "percent", valueBp: 5000, maxDiscountCents: 300 },
      ]).couponDiscountCents,
    ).toBe(300);
    expect(
      quoteWith([
        { code: "CAP", kind: "fixed", amountCents: 500, maxDiscountCents: 300 },
      ]).couponDiscountCents,
    ).toBe(300);
    expect(
      quoteWith([
        { code: "CAP0", kind: "fixed", amountCents: 500, maxDiscountCents: 0 },
      ]).couponDiscountCents,
    ).toBe(0);
    // Stacked total is capped by subtotal after summing safe discounts.
    expect(
      quoteWith(
        [
          { code: "A", kind: "percent", valueBp: 6000 },
          { code: "B", kind: "percent", valueBp: 6000 },
        ],
        true,
        100,
      ).couponDiscountCents,
    ).toBe(100);
    // All coupons skipped -> zero discount, no applied codes.
    expect(
      quoteWith([
        {
          code: "S",
          kind: "fixed",
          amountCents: 100,
          minSubtotalCents: 10_001,
        },
      ]),
    ).toEqual({
      currency: "PHP",
      exponent: 2,
      lines: [
        {
          itemId: "x",
          variant: null,
          quantity: 1,
          baseFeeCents: 10_000,
          timeCostCents: 0,
          materialCostCents: 0,
          lineTotalCents: 10_000,
        },
      ],
      subtotalCents: 10_000,
      couponDiscountCents: 0,
      appliedCoupons: [],
      skippedCoupons: [{ code: "S", reason: "below-minimum" }],
      discountBp: 0,
      discountCents: 0,
      netCents: 10_000,
      taxBp: 0,
      taxCents: 0,
      totalCents: 10_000,
      depositBp: 0,
      depositCents: 0,
      balanceDueCents: 10_000,
    });

    // Validation rejects malformed fields even when below minimum.
    expect(() =>
      quoteWith([
        {
          code: "DUP",
          kind: "fixed",
          amountCents: 1,
          minSubtotalCents: 999_999,
        },
        {
          code: "DUP",
          kind: "fixed",
          amountCents: 2,
          minSubtotalCents: 999_999,
        },
      ]),
    ).toThrow(/duplicate coupon code/);
    for (const badCode of ["", "   "]) {
      expect(() =>
        quoteWith([{ code: badCode, kind: "fixed", amountCents: 1 }]),
      ).toThrow(/coupon code/);
    }
    expect(() =>
      quoteWith([
        {
          code: 1 as unknown as string,
          kind: "fixed",
          amountCents: 1,
        },
      ]),
    ).toThrow(/coupon code/);
    for (const badBp of [-1, 10_001, 1.5, Number.NaN]) {
      expect(() =>
        quoteWith([
          {
            code: "P",
            kind: "percent",
            valueBp: badBp,
            minSubtotalCents: 999_999,
          },
        ]),
      ).toThrow(/basis-point/);
    }
    for (const badAmount of [-1, 1.5, Number.NaN, MAX_SAFE + 1]) {
      expect(() =>
        quoteWith([
          {
            code: "F",
            kind: "fixed",
            amountCents: badAmount,
            minSubtotalCents: 999_999,
          },
        ]),
      ).toThrow(/coupon amountCents/);
    }
    for (const badField of ["minSubtotalCents", "maxDiscountCents"] as const) {
      expect(() =>
        quoteWith([
          {
            code: "M",
            kind: "fixed",
            amountCents: 1,
            [badField]: -1,
          },
        ]),
      ).toThrow(new RegExp(badField));
    }
    expect(() =>
      quoteWith([
        {
          code: "U",
          kind: "mystery",
          amountCents: 1,
        } as unknown as Coupon,
      ]),
    ).toThrow(/unknown coupon kind/);
  });

  it("applies tax inclusive/exclusive, discount and deposit boundaries exactly", () => {
    const inclusive = quotePriceBook(flatBook(10_000), {
      selections: [{ itemId: "x" }],
      tax: { rateBp: 1200, inclusive: true },
    });
    expect(inclusive).toMatchObject({
      netCents: 10_000,
      taxBp: 1200,
      taxCents: 1071,
      totalCents: 10_000,
    });
    const exclusive = quotePriceBook(flatBook(10_000), {
      selections: [{ itemId: "x" }],
      tax: { rateBp: 1200 },
    });
    expect(exclusive).toMatchObject({
      netCents: 10_000,
      taxCents: 1200,
      totalCents: 11_200,
    });
    const zeroRateInclusive = quotePriceBook(flatBook(10_000), {
      selections: [{ itemId: "x" }],
      tax: { rateBp: 0, inclusive: true },
    });
    expect(zeroRateInclusive).toMatchObject({
      taxBp: 0,
      taxCents: 0,
      totalCents: 10_000,
    });
    const maxInclusive = quotePriceBook(flatBook(100), {
      selections: [{ itemId: "x" }],
      tax: { rateBp: 100_000, inclusive: true },
    });
    expect(maxInclusive.taxCents).toBe(91);
    expect(maxInclusive.taxCents).toBeLessThanOrEqual(maxInclusive.netCents);
    expect(maxInclusive.totalCents).toBe(maxInclusive.netCents);
    const maxExclusive = quotePriceBook(flatBook(100), {
      selections: [{ itemId: "x" }],
      tax: { rateBp: 100_000 },
    });
    expect(maxExclusive).toMatchObject({ taxCents: 1000, totalCents: 1100 });

    // Full pricing order: subtotal -> coupon -> discountBp -> tax -> deposit.
    const chained = quotePriceBook(flatBook(10_000), {
      selections: [{ itemId: "x" }],
      coupons: [{ code: "C", kind: "fixed", amountCents: 1000 }],
      discountBp: 1000,
      tax: { rateBp: 1200 },
      depositBp: 5000,
    });
    expect(chained).toMatchObject({
      subtotalCents: 10_000,
      couponDiscountCents: 1000,
      discountCents: 900,
      netCents: 8100,
      taxCents: 972,
      totalCents: 9072,
      depositCents: 4536,
      balanceDueCents: 4536,
    });
    // 100% discount and 100% deposit boundaries.
    const extreme = quotePriceBook(flatBook(100), {
      selections: [{ itemId: "x" }],
      discountBp: 10_000,
      depositBp: 10_000,
    });
    expect(extreme).toMatchObject({
      discountCents: 100,
      netCents: 0,
      totalCents: 0,
      depositCents: 0,
      balanceDueCents: 0,
    });
    const zeroRates = quotePriceBook(flatBook(100), {
      selections: [{ itemId: "x" }],
      discountBp: 0,
      depositBp: 0,
    });
    expect(zeroRates).toMatchObject({
      discountBp: 0,
      discountCents: 0,
      depositBp: 0,
      depositCents: 0,
      balanceDueCents: 100,
    });
    for (const badBp of [-1, 10_001, 1.5, Number.NaN]) {
      expect(() =>
        quotePriceBook(flatBook(100), {
          selections: [{ itemId: "x" }],
          discountBp: badBp,
        }),
      ).toThrow(/discountBp/);
      expect(() =>
        quotePriceBook(flatBook(100), {
          selections: [{ itemId: "x" }],
          depositBp: badBp,
        }),
      ).toThrow(/depositBp/);
    }
    for (const badTax of [-1, 100_001, 1.5, Number.NaN]) {
      expect(() =>
        quotePriceBook(flatBook(100), {
          selections: [{ itemId: "x" }],
          tax: { rateBp: badTax },
        }),
      ).toThrow(/tax rateBp/);
    }
    // quote validation runs before time/quantity calculation edge cases.
    expect(() =>
      quotePriceBook(
        {
          id: "bad-time",
          currency: "PHP",
          items: [
            {
              id: "t",
              kind: "time",
              setupFeeCents: 0,
              timeRateCents: 1,
              unitName: "hour",
            },
          ],
        },
        {
          selections: [{ itemId: "t", durationMinutes: 1 }],
          discountBp: 10_001,
        },
      ),
    ).toThrow(/discountBp/);
  });

  it("quotes properties deterministically over a deterministic random sample", () => {
    const rand = rng(20261225);
    for (let i = 0; i < 400; i++) {
      const amount = Math.floor(rand() * 1_000_000);
      const quantity = 1 + Math.floor(rand() * 20);
      const couponBp = Math.floor(rand() * 10_001);
      const discountBp = Math.floor(rand() * 10_001);
      const depositBp = Math.floor(rand() * 10_001);
      const taxBp = Math.floor(rand() * 100_001);
      const q = quotePriceBook(flatBook(amount), {
        selections: [{ itemId: "x", quantity }],
        coupons: [{ code: "P", kind: "percent", valueBp: couponBp }],
        couponsStack: true,
        discountBp,
        depositBp,
        tax: { rateBp: taxBp, inclusive: i % 2 === 0 },
      });
      expect(q.subtotalCents).toBe(amount * quantity);
      expect(q.couponDiscountCents).toBeLessThanOrEqual(q.subtotalCents);
      expect(q.netCents).toBeGreaterThanOrEqual(0);
      expect(q.netCents).toBeLessThanOrEqual(q.subtotalCents);
      expect(q.taxCents).toBeGreaterThanOrEqual(0);
      expect(q.totalCents).toBeGreaterThanOrEqual(q.netCents);
      expect(q.depositCents).toBeLessThanOrEqual(q.totalCents);
      expect(q.depositCents + q.balanceDueCents).toBe(q.totalCents);
      for (const n of [
        q.subtotalCents,
        q.couponDiscountCents,
        q.discountCents,
        q.netCents,
        q.taxCents,
        q.totalCents,
        q.depositCents,
        q.balanceDueCents,
      ]) {
        expect(Number.isSafeInteger(n)).toBe(true);
        expect(n).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it("computeRefund handles sorted tiers, exact boundaries, rounding, and validation", () => {
    const eventStartTime = 10_000_000_000;
    const tiers: RefundTier[] = [
      { minMinutesBefore: 0, refundBp: 2500 },
      { minMinutesBefore: 1440, refundBp: 10_000 },
      { minMinutesBefore: 60, refundBp: 5000 },
    ];
    const snapshot = tiers.map((t) => ({ ...t }));
    const at = (minutesBefore: number) =>
      computeRefund({
        paidCents: 10_000,
        eventStartTime,
        now: eventStartTime - Math.round(minutesBefore * 60_000),
        tiers,
      });
    expect(at(1440).tier).toEqual({ minMinutesBefore: 1440, refundBp: 10_000 });
    expect(at(1439.999).tier).toEqual({
      minMinutesBefore: 60,
      refundBp: 5000,
    });
    expect(at(60).tier).toEqual({ minMinutesBefore: 60, refundBp: 5000 });
    expect(at(59.999).tier).toEqual({ minMinutesBefore: 0, refundBp: 2500 });
    expect(at(0).tier).toEqual({ minMinutesBefore: 0, refundBp: 2500 });
    expect(at(-0.001)).toMatchObject({
      refundCents: 0,
      forfeitCents: 10_000,
      tier: null,
    });
    expect(at(1000)).toMatchObject({
      refundCents: 5000,
      forfeitCents: 5000,
    });
    expect(at(2000)).toMatchObject({
      refundCents: 10_000,
      forfeitCents: 0,
    });
    // Input tiers array is not mutated by internal sorting.
    expect(tiers).toEqual(snapshot);
    // Monotonic: refund never decreases as the event approaches.
    const monotonicValues = [2000, 1440, 1000, 60, 0, -1].map(
      (minutesBefore) => at(minutesBefore).refundCents,
    );
    for (let i = 1; i < monotonicValues.length; i++) {
      expect(monotonicValues[i]).toBeLessThanOrEqual(
        monotonicValues[i - 1] ?? Number.POSITIVE_INFINITY,
      );
    }
    // Half-up rounding.
    expect(
      computeRefund({
        paidCents: 1,
        eventStartTime,
        now: eventStartTime,
        tiers: [{ minMinutesBefore: 0, refundBp: 5000 }],
      }).refundCents,
    ).toBe(1);
    expect(
      computeRefund({
        paidCents: 3,
        eventStartTime,
        now: eventStartTime,
        tiers: [{ minMinutesBefore: 0, refundBp: 5000 }],
      }).refundCents,
    ).toBe(2);
    expect(
      computeRefund({
        paidCents: 0,
        eventStartTime,
        now: eventStartTime,
        tiers: [{ minMinutesBefore: 0, refundBp: 10_000 }],
      }),
    ).toEqual({
      refundCents: 0,
      forfeitCents: 0,
      tier: { minMinutesBefore: 0, refundBp: 10_000 },
    });

    for (const badPaid of [-1, 1.5, Number.NaN, MAX_SAFE + 1]) {
      expect(() =>
        computeRefund({
          paidCents: badPaid,
          eventStartTime,
          now: eventStartTime,
          tiers,
        }),
      ).toThrow(/paidCents/);
    }
    for (const badTime of [
      Number.NaN,
      1.5,
      Number.POSITIVE_INFINITY,
      MAX_SAFE + 1,
    ]) {
      expect(() =>
        computeRefund({
          paidCents: 100,
          eventStartTime: badTime,
          now: eventStartTime,
          tiers,
        }),
      ).toThrow(/eventStartTime/);
      expect(() =>
        computeRefund({
          paidCents: 100,
          eventStartTime,
          now: badTime,
          tiers,
        }),
      ).toThrow(/now/);
    }
    for (const badMin of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        computeRefund({
          paidCents: 100,
          eventStartTime,
          now: eventStartTime,
          tiers: [{ minMinutesBefore: badMin, refundBp: 5000 }],
        }),
      ).toThrow(/minMinutesBefore/);
    }
    expect(() =>
      computeRefund({
        paidCents: 100,
        eventStartTime,
        now: eventStartTime,
        tiers: [
          { minMinutesBefore: 0, refundBp: 5000 },
          { minMinutesBefore: 0, refundBp: 2500 },
        ],
      }),
    ).toThrow(/duplicate refund tier/);
    for (const badBp of [-1, 10_001, 1.5, Number.NaN]) {
      expect(() =>
        computeRefund({
          paidCents: 100,
          eventStartTime,
          now: eventStartTime,
          tiers: [{ minMinutesBefore: 0, refundBp: badBp }],
        }),
      ).toThrow(/refundBp/);
    }
    expect(
      computeRefund({
        paidCents: 100,
        eventStartTime,
        now: eventStartTime,
        tiers: [],
      }),
    ).toEqual({ refundCents: 0, forfeitCents: 100, tier: null });
  });

  it("allocateCents handles ties, zero weights, large totals and invalid inputs", () => {
    expect(allocateCents(1, [1, 1, 1])).toEqual([1, 0, 0]);
    expect(allocateCents(2, [1, 1, 1])).toEqual([1, 1, 0]);
    expect(allocateCents(10, [1, 2, 3])).toEqual([2, 3, 5]);
    expect(allocateCents(10, [1, 2, 0])).toEqual([3, 7, 0]);
    expect(allocateCents(101, [1, 0, 1])).toEqual([51, 0, 50]);
    expect(allocateCents(0, [1, 2, 3])).toEqual([0, 0, 0]);
    expect(allocateCents(5, [0, 1, 0])).toEqual([0, 5, 0]);
    expect(allocateCents(MAX_SAFE, [1, 1])).toEqual([
      4_503_599_627_370_496, 4_503_599_627_370_495,
    ]);
    expect(allocateCents(7, [MAX_SAFE, MAX_SAFE])).toEqual([4, 3]);
    expect(() => allocateCents(10, [])).toThrow(/weights/);
    expect(() => allocateCents(10, [0, 0])).toThrow(/positive/);
    for (const badWeight of [-1, 1.5, Number.NaN, MAX_SAFE + 1]) {
      expect(() => allocateCents(10, [1, badWeight])).toThrow(/weights/);
    }
    for (const badTotal of [-1, 1.5, Number.NaN, MAX_SAFE + 1]) {
      expect(() => allocateCents(badTotal, [1])).toThrow(/totalCents/);
    }
    const rand = rng(77);
    for (let i = 0; i < 300; i++) {
      const total = Math.floor(rand() * 1_000_000);
      const weights = Array.from({ length: 1 + Math.floor(rand() * 6) }, () =>
        Math.floor(rand() * 1000),
      );
      let weightSum = 0;
      for (const w of weights) weightSum += w;
      if (weightSum === 0) {
        weights.splice(0, 1, 1);
      }
      const parts = allocateCents(total, weights);
      expect(parts.reduce((a, b) => a + b, 0)).toBe(total);
      parts.forEach((part, idx) => {
        expect(Number.isSafeInteger(part)).toBe(true);
        expect(part).toBeGreaterThanOrEqual(0);
        if (weights[idx] === 0) expect(part).toBe(0);
      });
    }
  });
});

describe("catalog kernel: FabLab preset pricing", () => {
  it("handles missing pricing, workshop variants, and self-service waivers", () => {
    const noPricing = derivePricing({
      servicePricing: null,
      materialCostCents: 123,
      bookingDurationMinutes: 0,
    });
    expect(noPricing).toEqual({
      setupFeeCents: 0,
      timeCostCents: 0,
      materialCostCents: 123,
      totalCents: 123,
      durationUnits: 0,
      rateCents: 0,
      unitName: "unit",
    });
    const none = derivePricing({});
    expect(none.totalCents).toBe(0);
    expect(none.materialCostCents).toBe(0);

    const workshop = {
      type: "WORKSHOP" as const,
      amountCents: 50_000,
      variants: [{ name: "Student", amountCents: 30_000 }],
    };
    expect(
      derivePricing({ servicePricing: workshop, serviceType: "full-service" }),
    ).toMatchObject({
      setupFeeCents: 50_000,
      totalCents: 50_000,
      unitName: "unit",
    });
    expect(
      derivePricing({
        servicePricing: workshop,
        serviceType: "self-service",
        materialCostCents: 500,
      }),
    ).toMatchObject({
      setupFeeCents: 0,
      materialCostCents: 500,
      totalCents: 500,
      durationUnits: 0,
      rateCents: 0,
    });
    expect(
      derivePricing({
        servicePricing: workshop,
        pricingVariant: "Student",
        serviceType: "full-service",
        materialCostCents: 10,
      }),
    ).toMatchObject({ setupFeeCents: 30_000, totalCents: 30_010 });
    expect(
      derivePricing({
        servicePricing: workshop,
        pricingVariant: "Unknown",
        serviceType: "full-service",
      }).setupFeeCents,
    ).toBe(50_000);
    expect(
      derivePricing({
        servicePricing: workshop,
        pricingVariant: "Default",
        serviceType: "self-service",
      }).setupFeeCents,
    ).toBe(0);
  });

  it("handles fabrication units, variants, self-service and material accumulation", () => {
    const fabrication: FabricationPricing = {
      type: "FABRICATION",
      setupFeeCents: 15_000,
      unitName: "hour",
      timeRateCents: 30_000,
      variants: [
        {
          name: "PerMinute",
          setupFeeCents: 500,
          timeRateCents: 150,
          unitName: "minute",
        },
        {
          name: "PerDay",
          setupFeeCents: 1000,
          timeRateCents: 100_000,
          unitName: "day",
        },
        { name: "Inherited", setupFeeCents: 0, timeRateCents: 6000 },
      ],
    };
    expect(
      derivePricing({
        servicePricing: fabrication,
        bookingDurationMinutes: 90,
        materialCostCents: 100,
      }),
    ).toEqual({
      setupFeeCents: 15_000,
      timeCostCents: 45_000,
      materialCostCents: 100,
      totalCents: 60_100,
      durationUnits: 1.5,
      rateCents: 30_000,
      unitName: "hour",
    });
    expect(
      derivePricing({
        servicePricing: fabrication,
        serviceType: "self-service",
        bookingDurationMinutes: 90,
        materialCostCents: 100,
      }),
    ).toMatchObject({
      setupFeeCents: 0,
      timeCostCents: 45_000,
      totalCents: 45_100,
    });
    expect(
      derivePricing({
        servicePricing: fabrication,
        pricingVariant: "PerMinute",
        bookingDurationMinutes: 11,
      }),
    ).toMatchObject({
      setupFeeCents: 500,
      timeCostCents: 1650,
      totalCents: 2150,
      durationUnits: 11,
      rateCents: 150,
      unitName: "minute",
    });
    expect(
      derivePricing({
        servicePricing: fabrication,
        pricingVariant: "PerMinute",
        serviceType: "self-service",
        bookingDurationMinutes: 11,
      }),
    ).toMatchObject({ setupFeeCents: 0, timeCostCents: 1650 });
    expect(
      derivePricing({
        servicePricing: fabrication,
        pricingVariant: "PerDay",
        bookingDurationMinutes: 720,
      }),
    ).toMatchObject({
      setupFeeCents: 1000,
      timeCostCents: 50_000,
      durationUnits: 0.5,
      rateCents: 100_000,
      unitName: "day",
    });
    expect(
      derivePricing({
        servicePricing: fabrication,
        pricingVariant: "Inherited",
        bookingDurationMinutes: 60,
      }),
    ).toMatchObject({
      setupFeeCents: 0,
      timeCostCents: 6000,
      durationUnits: 1,
      unitName: "hour",
    });
    expect(
      derivePricing({
        servicePricing: fabrication,
        pricingVariant: "Unknown",
        bookingDurationMinutes: 60,
      }),
    ).toMatchObject({ setupFeeCents: 15_000, timeCostCents: 30_000 });
    expect(
      derivePricing({
        servicePricing: fabrication,
        bookingDurationMinutes: 1440,
      }).durationUnits,
    ).toBe(24);
    expect(
      derivePricing({
        servicePricing: fabrication,
        bookingDurationMinutes: 0,
      }),
    ).toMatchObject({ timeCostCents: 0, durationUnits: 0, totalCents: 15_000 });
  });

  it("rejects bad durations/materials/types/units and unsafe overflow", () => {
    for (const badDuration of [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(() =>
        derivePricing({ bookingDurationMinutes: badDuration }),
      ).toThrow(/bookingDurationMinutes/);
    }
    expect(() => derivePricing({ materialCostCents: -1 })).toThrow(
      /minor units/,
    );
    expect(() => derivePricing({ materialCostCents: 1.5 })).toThrow(
      /minor units/,
    );
    expect(() =>
      derivePricing({
        servicePricing: {
          type: "MYSTERY",
          amountCents: 1,
        } as unknown as ServicePricing,
      }),
    ).toThrow(/Unknown service pricing type/);
    expect(() =>
      derivePricing({
        servicePricing: {
          type: "MYSTERY",
        } as unknown as ServicePricing,
      }),
    ).toThrow(/MYSTERY/);
    expect(() =>
      derivePricing({
        servicePricing: {
          type: "WORKSHOP",
          amountCents: -1,
        },
      }),
    ).toThrow(/amountCents/);
    expect(() =>
      derivePricing({
        servicePricing: {
          type: "WORKSHOP",
          amountCents: 1_000,
          variants: [{ name: "V", amountCents: -1 }],
        },
        pricingVariant: "V",
      }),
    ).toThrow(/amountCents/);
    expect(() =>
      derivePricing({
        servicePricing: {
          type: "FABRICATION",
          setupFeeCents: 0,
          unitName: "week" as TimeUnit,
          timeRateCents: 1,
        },
      }),
    ).toThrow(/Unknown time unit/);
    expect(() =>
      derivePricing({
        servicePricing: {
          type: "FABRICATION",
          setupFeeCents: -1,
          unitName: "hour",
          timeRateCents: 1,
        },
      }),
    ).toThrow(/setupFeeCents/);
    expect(() =>
      derivePricing({
        servicePricing: {
          type: "FABRICATION",
          setupFeeCents: 0,
          unitName: "hour",
          timeRateCents: -1,
        },
      }),
    ).toThrow(/timeRateCents/);
    expect(() =>
      derivePricing({
        servicePricing: {
          type: "FABRICATION",
          setupFeeCents: 0,
          unitName: "hour",
          timeRateCents: 1,
          variants: [
            {
              name: "V",
              setupFeeCents: 0,
              timeRateCents: 1,
              unitName: "week" as TimeUnit,
            },
          ],
        },
        pricingVariant: "V",
      }),
    ).toThrow(/Unknown time unit/);
    expect(() =>
      derivePricing({
        servicePricing: {
          type: "FABRICATION",
          setupFeeCents: 0,
          unitName: "hour",
          timeRateCents: 1,
        },
        bookingDurationMinutes: 1 / 7,
      }),
    ).toThrow(/whole milliseconds/);
    // Fractional duration is irrelevant when no pricing is configured.
    expect(derivePricing({ bookingDurationMinutes: 1 / 7 }).totalCents).toBe(0);

    expect(() =>
      derivePricing({
        servicePricing: {
          type: "FABRICATION",
          setupFeeCents: MAX_SAFE,
          unitName: "minute",
          timeRateCents: 1,
        },
        bookingDurationMinutes: 1,
      }),
    ).toThrow(/safe integer/);
    expect(
      derivePricing({
        servicePricing: {
          type: "FABRICATION",
          setupFeeCents: MAX_SAFE,
          unitName: "minute",
          timeRateCents: 1,
        },
        serviceType: "self-service",
        bookingDurationMinutes: 1,
      }).totalCents,
    ).toBe(1);
    expect(() =>
      derivePricing({
        servicePricing: {
          type: "FABRICATION",
          setupFeeCents: 0,
          unitName: "minute",
          timeRateCents: MAX_SAFE,
        },
        bookingDurationMinutes: 2,
      }),
    ).toThrow(/safe integer/);
    expect(() =>
      derivePricing({
        materialCostCents: MAX_SAFE,
        servicePricing: { type: "WORKSHOP", amountCents: 1 },
      }),
    ).toThrow(/safe integer/);
    expect(
      derivePricing({
        materialCostCents: MAX_SAFE,
        servicePricing: {
          type: "FABRICATION",
          setupFeeCents: MAX_SAFE,
          unitName: "minute",
          timeRateCents: 1,
        },
        serviceType: "self-service",
        bookingDurationMinutes: 0,
      }).materialCostCents,
    ).toBe(MAX_SAFE);
  });
});

describe("catalog kernel: ledger primitives", () => {
  it("applyStockMovement handles defaults, positive minimums, negatives and overflow", () => {
    expect(applyStockMovement({ currentMilli: 0, deltaMilli: 0 })).toBe(0);
    expect(applyStockMovement({ currentMilli: 0, deltaMilli: 50 })).toBe(50);
    expect(applyStockMovement({ currentMilli: 50, deltaMilli: -50 })).toBe(0);
    expect(() =>
      applyStockMovement({ currentMilli: 0, deltaMilli: -1 }),
    ).toThrow(/below minimum: -1 < 0/);
    expect(
      applyStockMovement({
        currentMilli: 100,
        deltaMilli: -50,
        minimumMilli: 50,
      }),
    ).toBe(50);
    expect(() =>
      applyStockMovement({
        currentMilli: 100,
        deltaMilli: -51,
        minimumMilli: 50,
      }),
    ).toThrow(/below minimum: 49 < 50/);
    expect(() =>
      applyStockMovement({
        currentMilli: 0,
        deltaMilli: 1,
        minimumMilli: 10,
      }),
    ).toThrow(/below minimum/);
    expect(
      applyStockMovement({
        currentMilli: 0,
        deltaMilli: -5,
        allowNegative: true,
      }),
    ).toBe(-5);
    expect(
      applyStockMovement({
        currentMilli: 0,
        deltaMilli: -5,
        minimumMilli: 0,
        allowNegative: true,
      }),
    ).toBe(-5);
    expect(
      applyStockMovement({
        currentMilli: MAX_SAFE,
        deltaMilli: 0,
      }),
    ).toBe(MAX_SAFE);
    expect(() =>
      applyStockMovement({ currentMilli: MAX_SAFE, deltaMilli: 1 }),
    ).toThrow(/stock overflow/);
    expect(() =>
      applyStockMovement({
        currentMilli: -MAX_SAFE,
        deltaMilli: -1,
        allowNegative: true,
      }),
    ).toThrow(/stock overflow/);
    for (const bad of [
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_SAFE + 1,
    ]) {
      expect(() =>
        applyStockMovement({ currentMilli: bad, deltaMilli: 1 }),
      ).toThrow(/safe integers/);
      expect(() =>
        applyStockMovement({ currentMilli: 0, deltaMilli: bad }),
      ).toThrow(/safe integers/);
    }
  });

  it("deriveStockStatus applies threshold equality boundaries with OUT precedence", () => {
    expect(deriveStockStatus(0)).toBe("OUT_OF_STOCK");
    expect(deriveStockStatus(-1)).toBe("OUT_OF_STOCK");
    expect(deriveStockStatus(1)).toBe("IN_STOCK");
    expect(deriveStockStatus(MAX_SAFE)).toBe("IN_STOCK");
    expect(deriveStockStatus(0, 0)).toBe("OUT_OF_STOCK");
    expect(deriveStockStatus(1, 0)).toBe("IN_STOCK");
    expect(deriveStockStatus(100, 100)).toBe("LOW_STOCK");
    expect(deriveStockStatus(99, 100)).toBe("LOW_STOCK");
    expect(deriveStockStatus(101, 100)).toBe("IN_STOCK");
    expect(deriveStockStatus(1, Number.MAX_SAFE_INTEGER)).toBe("LOW_STOCK");
    expect(deriveStockStatus(1, -1)).toBe("IN_STOCK");
  });

  it("pruneIdempotencyKeys keeps keys strictly younger than ttl", () => {
    const keys = [
      { key: "old", seenAt: 0 },
      { key: "edge", seenAt: 100 },
      { key: "fresh", seenAt: 101 },
      { key: "future", seenAt: 200 },
    ];
    expect(pruneIdempotencyKeys(keys, 200, 100)).toEqual([
      { key: "fresh", seenAt: 101 },
      { key: "future", seenAt: 200 },
    ]);
    expect(pruneIdempotencyKeys(keys, 200, 0)).toEqual([]);
    expect(pruneIdempotencyKeys(keys, 199, 0)).toEqual([
      { key: "future", seenAt: 200 },
    ]);
    expect(pruneIdempotencyKeys(keys, 200, 1)).toEqual([
      { key: "future", seenAt: 200 },
    ]);
    expect(pruneIdempotencyKeys([], 0, 100)).toEqual([]);
    expect(pruneIdempotencyKeys(keys, 50, 100)).toEqual(keys);
    const copy = keys.map((k) => ({ ...k }));
    expect(pruneIdempotencyKeys(keys, 200, 100)).not.toBe(keys);
    expect(keys).toEqual(copy);
    for (const badTtl of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => pruneIdempotencyKeys([], 0, badTtl)).toThrow(/ttlMs/);
    }
  });

  it("diffObjects sorts changes, compares by JSON, and documents nested/NaN semantics", () => {
    expect(diffObjects({}, {})).toEqual([]);
    expect(diffObjects({ a: 1, b: { x: 1 } }, { a: 1, b: { x: 1 } })).toEqual(
      [],
    );
    expect(
      diffObjects(
        { b: 2, a: 1, nested: { x: 1 }, removed: "old" },
        { c: 3, a: 9, nested: { x: 1, y: 2 }, added: "new" },
      ),
    ).toEqual([
      { key: "a", from: 1, to: 9 },
      { key: "added", from: undefined, to: "new" },
      { key: "b", from: 2, to: undefined },
      { key: "c", from: undefined, to: 3 },
      { key: "nested", from: { x: 1 }, to: { x: 1, y: 2 } },
      { key: "removed", from: "old", to: undefined },
    ]);
    // Missing own key vs explicit undefined compares as undefined -> no change.
    expect(diffObjects({ a: undefined }, {})).toEqual([]);
    expect(diffObjects({ a: undefined }, { a: null })).toEqual([
      { key: "a", from: undefined, to: null },
    ]);
    // JSON.stringify(NaN) === "null", so NaN and null are treated as equal.
    expect(diffObjects({ a: Number.NaN }, { a: null })).toEqual([]);
    expect(diffObjects({ a: Number.NaN }, { a: 0 })).toEqual([
      { key: "a", from: Number.NaN, to: 0 },
    ]);
    expect(
      diffObjects({ a: { x: 1, y: 2 } }, { a: { y: 2, x: 1 } }),
    ).toHaveLength(1);
    expect(diffObjects({ a: [1, 2] }, { a: [2, 1] })).toHaveLength(1);
    expect(diffObjects({ a: { x: 1 } }, { a: { x: 1 } })).toEqual([]);
  });
});

describe("catalog kernel: platform config", () => {
  it("resolveConfig merges nested plain objects, replaces arrays/scalars, deletes null, ignores undefined", () => {
    const date = new Date("2026-05-02T00:00:00Z");
    const map = new Map<string, number>([["a", 1]]);
    const regex = /abc/gi;
    const fn = () => 1;
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.b = 2;
    const sourceArray = [{ nested: { keep: 1 } }, [1, 2], date];
    const first = {
      a: 1,
      nested: { x: 1, y: 2 },
      list: sourceArray,
      scalarThenObject: 5,
      objectThenScalar: { x: 1 },
      removeMe: true,
      undefinedIgnored: 1,
      date,
      map,
      regex,
      fn,
    };
    const cfg = resolveConfig(
      first,
      {
        nested: { y: 3, z: null },
        list: [9],
        scalarThenObject: { added: true },
        objectThenScalar: 7,
        removeMe: null,
        undefinedIgnored: undefined,
        freshUndefined: undefined,
        extra: "ok",
      },
      {
        nested: nullProto,
        list: null,
      },
      { nested: { b: 4 } },
      ["ignored-array-layer", 3],
      null,
      "ignored-primitive",
      date,
    ) as Record<string, unknown>;
    expect(cfg).toEqual({
      a: 1,
      nested: { x: 1, y: 3, b: 4 },
      scalarThenObject: { added: true },
      objectThenScalar: 7,
      undefinedIgnored: 1,
      date,
      map,
      regex,
      fn,
      extra: "ok",
    });
    expect(cfg.date).toBe(date);
    expect(cfg.map).toBe(map);
    expect(cfg.regex).toBe(regex);
    expect(cfg.fn).toBe(fn);
    expect(cfg.nested).toEqual({ x: 1, y: 3, b: 4 });
    expect("list" in cfg).toBe(false);

    // Arrays and plain objects are cloned; non-plain values travel by reference.
    const cloned = resolveConfig({
      list: sourceArray,
      obj: { inner: { v: 1 } },
    }) as { list: unknown[]; obj: { inner: { v: number } } };
    expect(cloned.list).not.toBe(sourceArray);
    expect(cloned.list[0]).not.toBe(sourceArray[0]);
    expect(cloned.list[0]).toEqual(sourceArray[0]);
    expect(cloned.list[2]).toBe(date);
    cloned.obj.inner.v = 2;
    expect((first as { list: unknown[] }).list).toBe(sourceArray);
    const inputObj = { inner: { v: 1 } };
    const copied = resolveConfig({ obj: inputObj }) as {
      obj: { inner: { v: number } };
    };
    expect(copied.obj).not.toBe(inputObj);
    expect(copied.obj.inner).not.toBe(inputObj.inner);

    // Null-prototype layers are treated as plain objects.
    const fromNullProto = resolveConfig(
      { first: 1 },
      { nested: nullProto },
    ) as Record<string, unknown>;
    expect(fromNullProto).toEqual({ first: 1, nested: { b: 2 } });

    // Later layers win and inputs are untouched.
    expect(first.nested).toEqual({ x: 1, y: 2 });
    expect(first.removeMe).toBe(true);
  });

  it("resolveConfig blocks prototype pollution keys at every depth", () => {
    const payload = JSON.parse(
      '{"safe":2,"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"prototype":{"polluted":true},"nested":{"__proto__":{"polluted":true},"ok":1}}',
    ) as Record<string, unknown>;
    const result = resolveConfig(payload, {
      list: [JSON.parse('{"__proto__":{"polluted":true},"ok":1}')],
    }) as Record<string, unknown>;
    expect(result).toEqual({
      safe: 2,
      nested: { ok: 1 },
      list: [{ ok: 1 }],
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.hasOwn(result, "__proto__")).toBe(false);
    expect(Object.hasOwn(result, "constructor")).toBe(false);
  });

  it("rolloutBucket/isFeatureEnabled validate basis points and honour bucket boundaries", () => {
    for (const subject of ["", "user-1", "你好", "\u{1F600}"]) {
      const bucket = rolloutBucket(subject);
      expect(Number.isInteger(bucket)).toBe(true);
      expect(bucket).toBeGreaterThanOrEqual(0);
      expect(bucket).toBeLessThan(10_000);
      expect(rolloutBucket(subject)).toBe(bucket);
    }
    expect(isFeatureEnabled({}, "missing", "u")).toBe(false);
    expect(isFeatureEnabled({ f: { enabled: false } }, "f", "u")).toBe(false);
    // Disabled flags return false before validating rolloutBp.
    expect(
      isFeatureEnabled({ f: { enabled: false, rolloutBp: -1 } }, "f", "u"),
    ).toBe(false);
    expect(isFeatureEnabled({ f: { enabled: true } }, "f", "u")).toBe(true);
    expect(
      isFeatureEnabled({ f: { enabled: true, rolloutBp: 10_000 } }, "f", "u"),
    ).toBe(true);
    expect(
      isFeatureEnabled({ f: { enabled: true, rolloutBp: 0 } }, "f", "u"),
    ).toBe(false);
    for (const badBp of [-1, 10_001, 1.5, Number.NaN]) {
      expect(() =>
        isFeatureEnabled({ f: { enabled: true, rolloutBp: badBp } }, "f", "u"),
      ).toThrow(/rolloutBp/);
    }
    // Find a subject with a non-boundary bucket and test strict < threshold.
    let subject = "probe-0";
    let bucket = rolloutBucket(`flag:${subject}`);
    for (let i = 0; i < 500 && (bucket === 0 || bucket === 9999); i++) {
      subject = `probe-${i}`;
      bucket = rolloutBucket(`flag:${subject}`);
    }
    expect(bucket).toBeGreaterThan(0);
    expect(bucket).toBeLessThan(9999);
    expect(
      isFeatureEnabled(
        { flag: { enabled: true, rolloutBp: bucket } },
        "flag",
        subject,
      ),
    ).toBe(false);
    expect(
      isFeatureEnabled(
        { flag: { enabled: true, rolloutBp: bucket + 1 } },
        "flag",
        subject,
      ),
    ).toBe(true);
  });

  it("checkQuota checks boundaries, remaining and validation", () => {
    expect(checkQuota({ limit: 10, used: 5 })).toEqual({
      allowed: true,
      remaining: 5,
    });
    expect("reason" in checkQuota({ limit: 10, used: 5 })).toBe(false);
    expect(checkQuota({ limit: 10, used: 9 })).toEqual({
      allowed: true,
      remaining: 1,
    });
    expect(checkQuota({ limit: 10, used: 10 })).toEqual({
      allowed: false,
      remaining: 0,
      reason: "quota-exceeded",
    });
    expect(checkQuota({ limit: 10, used: 12 })).toEqual({
      allowed: false,
      remaining: 0,
      reason: "quota-exceeded",
    });
    expect(checkQuota({ limit: 10, used: 10, additional: 0 })).toEqual({
      allowed: true,
      remaining: 0,
    });
    expect(checkQuota({ limit: 10, used: 9, additional: 2 })).toEqual({
      allowed: false,
      remaining: 1,
      reason: "quota-exceeded",
    });
    expect(checkQuota({ limit: 0, used: 0 })).toEqual({
      allowed: false,
      remaining: 0,
      reason: "quota-exceeded",
    });
    for (const [field, args] of [
      ["limit", { limit: -1, used: 0 }],
      ["limit", { limit: 1.5, used: 0 }],
      ["limit", { limit: Number.NaN, used: 0 }],
      ["limit", { limit: MAX_SAFE + 1, used: 0 }],
      ["used", { limit: 10, used: -1 }],
      ["used", { limit: 10, used: 0.5 }],
      ["used", { limit: 10, used: Number.POSITIVE_INFINITY }],
      ["additional", { limit: 10, used: 1, additional: -1 }],
      ["additional", { limit: 10, used: 1, additional: 1.5 }],
    ] as const) {
      expect(() => checkQuota(args)).toThrow(new RegExp(field));
    }
  });

  it("slugifyGeneric normalizes Unicode, trims dashes, and truncates safely", () => {
    expect(slugifyGeneric("José Rizal — Café!")).toBe("jose-rizal-cafe");
    expect(slugifyGeneric("Crème Brûlée")).toBe("creme-brulee");
    expect(slugifyGeneric("Cafe\u0301")).toBe("cafe");
    expect(slugifyGeneric("A\u030A")).toBe("a");
    expect(slugifyGeneric("\u0301\u0302")).toBe("");
    expect(slugifyGeneric("你好 世界 café")).toBe("你好-世界-cafe");
    expect(slugifyGeneric("  Café  ")).toBe("cafe");
    expect(slugifyGeneric("Hello 🌍 World")).toBe("hello-world");
    expect(slugifyGeneric("🔥")).toBe("");
    expect(slugifyGeneric("--a---b--")).toBe("a-b");
    expect(slugifyGeneric("a_b.c/d")).toBe("a-b-c-d");
    expect(slugifyGeneric("")).toBe("");
    expect(slugifyGeneric("   ")).toBe("");
    expect(slugifyGeneric("ABC DEF", 4)).toBe("abc");
    expect(slugifyGeneric("ab cd", 3)).toBe("ab");
    expect(slugifyGeneric("a-b", 2)).toBe("a");
    expect(slugifyGeneric("abc", 1)).toBe("a");
    expect(slugifyGeneric("abc", MAX_SAFE)).toBe("abc");

    const astral = "\u{20000}\u{20001}\u{20002}";
    for (const maxLength of [1, 2, 3]) {
      const truncated = slugifyGeneric(astral, maxLength);
      expect(Array.from(truncated)).toHaveLength(maxLength);
      expect(truncated).toHaveLength(maxLength * 2);
      expect(hasLoneSurrogate(truncated)).toBe(false);
    }
    const astralWithDash = slugifyGeneric("a \u{20000} b", 2);
    expect(astralWithDash).toBe("a");
    expect(hasLoneSurrogate(astralWithDash)).toBe(false);

    expect(() => slugifyGeneric(treatAsString(123))).toThrow(/input/);
    for (const maxLength of [
      -1,
      0,
      Number.NaN,
      1.5,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      MAX_SAFE + 1,
      "80" as unknown as number,
    ]) {
      expect(() => slugifyGeneric("abc", maxLength)).toThrow(/maxLength/);
    }
  });

  it("nextCronRun supports lists/ranges/steps, DOW 7, OR semantics, leap years and offsets", () => {
    expect(nextCronRun("* * * * *", Date.UTC(2026, 0, 1, 0, 0, 30), 0)).toBe(
      Date.UTC(2026, 0, 1, 0, 1),
    );
    expect(nextCronRun("* * * * *", Date.UTC(2026, 0, 1, 0, 1), 0)).toBe(
      Date.UTC(2026, 0, 1, 0, 2),
    );
    expect(nextCronRun("0 9 * * *", manilaAt(2026, 5, 2, 9), 480)).toBe(
      manilaAt(2026, 5, 3, 9),
    );
    expect(
      nextCronRun("0 9 * * *", manilaAt(2026, 5, 2, 8, 59) + 59_999, 480),
    ).toBe(manilaAt(2026, 5, 2, 9));
    // Unsorted minute/hour lists still return the earliest candidate.
    expect(nextCronRun("30,0 10,8 * * *", manilaAt(2026, 5, 2, 7), 480)).toBe(
      manilaAt(2026, 5, 2, 8),
    );
    expect(nextCronRun("30,0 10,8 * * *", manilaAt(2026, 5, 2, 8), 480)).toBe(
      manilaAt(2026, 5, 2, 8, 30),
    );
    expect(
      nextCronRun("30,0 10,8 * * *", manilaAt(2026, 5, 2, 8, 30), 480),
    ).toBe(manilaAt(2026, 5, 2, 10));
    // Step applied to a single starting value runs through max; range steps.
    expect(nextCronRun("1/10 * * * *", Date.UTC(2026, 0, 1, 0, 0), 0)).toBe(
      Date.UTC(2026, 0, 1, 0, 1),
    );
    expect(nextCronRun("1/10 * * * *", Date.UTC(2026, 0, 1, 0, 1), 0)).toBe(
      Date.UTC(2026, 0, 1, 0, 11),
    );
    expect(nextCronRun("10-20/5 * * * *", Date.UTC(2026, 0, 1, 0, 10), 0)).toBe(
      Date.UTC(2026, 0, 1, 0, 15),
    );
    expect(nextCronRun("10-20/5 * * * *", Date.UTC(2026, 0, 1, 0, 20), 0)).toBe(
      Date.UTC(2026, 0, 1, 1, 10),
    );
    expect(nextCronRun("0 */12 * * *", Date.UTC(2026, 0, 1, 13), 0)).toBe(
      Date.UTC(2026, 0, 2, 0),
    );
    expect(nextCronRun("5,10 8-9 * * *", manilaAt(2026, 5, 2, 8, 7), 480)).toBe(
      manilaAt(2026, 5, 2, 8, 10),
    );
    expect(nextCronRun("\t0 0 * * *\n", manilaAt(2026, 5, 2, 12), 480)).toBe(
      manilaAt(2026, 5, 3, 0),
    );
    // Whitespace normalization accepts multiple spaces.
    expect(
      nextCronRun("0   0   *   *   *", manilaAt(2026, 5, 2, 12), 480),
    ).toBe(manilaAt(2026, 5, 3, 0));

    // DOW 7 normalizes to Sunday; steps/ranges include Sunday.
    expect(nextCronRun("0 9 * * 7", manilaAt(2026, 5, 2, 12), 480)).toBe(
      manilaAt(2026, 5, 3, 9),
    );
    expect(nextCronRun("0 9 * * 0,7", manilaAt(2026, 5, 2, 12), 480)).toBe(
      manilaAt(2026, 5, 3, 9),
    );
    expect(nextCronRun("0 9 * * 5-7", manilaAt(2026, 5, 2, 12), 480)).toBe(
      manilaAt(2026, 5, 3, 9),
    );
    expect(nextCronRun("0 9 * * */2", manilaAt(2026, 5, 1, 12), 480)).toBe(
      manilaAt(2026, 5, 2, 9),
    );
    expect(nextCronRun("0 9 * * */2", manilaAt(2026, 5, 2, 12), 480)).toBe(
      manilaAt(2026, 5, 3, 9),
    );

    // DOM and DOW both restricted -> OR semantics.
    expect(nextCronRun("0 0 1 * 1", Date.UTC(2026, 0, 2), 0)).toBe(
      Date.UTC(2026, 0, 5),
    );
    expect(nextCronRun("0 0 1 * 1", Date.UTC(2026, 0, 5), 0)).toBe(
      Date.UTC(2026, 0, 12),
    );
    expect(nextCronRun("0 0 1 * 1", Date.UTC(2026, 0, 26), 0)).toBe(
      Date.UTC(2026, 1, 1),
    );

    // Month-end and leap-year handling.
    expect(nextCronRun("0 0 31 * *", Date.UTC(2026, 3, 1), 0)).toBe(
      Date.UTC(2026, 4, 31),
    );
    expect(nextCronRun("0 0 31 * *", Date.UTC(2026, 4, 31), 0)).toBe(
      Date.UTC(2026, 6, 31),
    );
    expect(() => nextCronRun("0 0 30 2 *", Date.UTC(2026, 0, 1), 0)).toThrow(
      /no run/,
    );
    expect(() => nextCronRun("0 0 31 2 *", Date.UTC(2026, 0, 1), 0)).toThrow(
      /no run/,
    );
    expect(() => nextCronRun("0 0 31 4 *", Date.UTC(2026, 0, 1), 0)).toThrow(
      /no run/,
    );
    expect(nextCronRun("0 0 29 2 *", Date.UTC(2028, 1, 29), 0)).toBe(
      Date.UTC(2032, 1, 29),
    );
    expect(nextCronRun("0 0 29 2 *", Date.UTC(2096, 1, 29), 0)).toBe(
      Date.UTC(2104, 1, 29),
    );
    expect(nextCronRun("0 0 29 2 *", Date.UTC(2096, 2, 1), 0)).toBe(
      Date.UTC(2104, 1, 29),
    );

    // Fixed offsets shift the local day boundary (including half-hour zones).
    expect(nextCronRun("0 0 * * *", manilaAt(2026, 5, 2, 12), 480)).toBe(
      manilaAt(2026, 5, 3, 0),
    );
    expect(nextCronRun("0 0 * * *", Date.UTC(2026, 4, 1, 12), -300)).toBe(
      Date.UTC(2026, 4, 2, 5),
    );
    expect(
      nextCronRun("0 0 * * *", Date.UTC(2026, 4, 1, 18, 29, 59), 330),
    ).toBe(Date.UTC(2026, 4, 1, 18, 30));
    expect(nextCronRun("0 0 * * *", Date.UTC(2026, 4, 1, 18, 30), 330)).toBe(
      Date.UTC(2026, 4, 2, 18, 30),
    );
    expect(nextCronRun("0 0 * * *", Date.UTC(2026, 0, 1), 0)).toBe(
      Date.UTC(2026, 0, 2),
    );
    expect(nextCronRun("0 0 * * *", Date.UTC(2026, 0, 1) - 1, 0)).toBe(
      Date.UTC(2026, 0, 1),
    );
  });

  it("nextCronRun rejects malformed fields and invalid inputs", () => {
    const invalid: Array<[string, RegExp]> = [
      ["", /5 fields/],
      ["   ", /5 fields/],
      ["0 0 * *", /5 fields/],
      ["0 0 * * * *", /5 fields/],
      ["0,,5 * * * *", /cron minute/],
      [",0 * * * *", /cron minute/],
      ["0, * * * *", /cron minute/],
      ["1-2-3 * * * *", /cron minute/],
      ["1--2 * * * *", /cron minute/],
      ["*/2/3 * * * *", /cron minute/],
      ["*/0 * * * *", /cron minute/],
      ["*/-1 * * * *", /cron minute/],
      ["*/+2 * * * *", /cron minute/],
      ["*/1.5 * * * *", /cron minute/],
      ["*/a * * * *", /cron minute/],
      ["*/ * * * *", /cron minute/],
      ["5/0 * * * *", /cron minute/],
      ["5/ * * * *", /cron minute/],
      ["/5 * * * *", /cron minute/],
      ["1/9007199254740992 * * * *", /cron minute/],
      ["9007199254740992 * * * *", /cron minute/],
      ["a * * * *", /cron minute/],
      ["1.5 * * * *", /cron minute/],
      ["-1 * * * *", /cron minute/],
      ["5-1 * * * *", /cron minute/],
      ["60 * * * *", /cron minute/],
      ["0 24 * * *", /cron hour/],
      ["0 0 0 * *", /cron day-of-month/],
      ["0 0 32 * *", /cron day-of-month/],
      ["0 0 * 0 *", /cron month/],
      ["0 0 * 13 *", /cron month/],
      ["0 0 * * 8", /cron day-of-week/],
      ["0 0 * * 7-8", /cron day-of-week/],
      ["0 0 * * 8-7", /cron day-of-week/],
      ["0 0 * * 6-5", /cron day-of-week/],
      ["0 0 * * -1", /cron day-of-week/],
      ["0 0 * * */", /cron day-of-week/],
    ];
    for (const [expression, pattern] of invalid) {
      expect(() => nextCronRun(expression, 0), expression).toThrow(pattern);
    }
    expect(() => nextCronRun(treatAsString(123), 0)).toThrow(
      /must be a string/,
    );
    for (const timestamp of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
      MAX_SAFE + 1,
    ]) {
      expect(() => nextCronRun("* * * * *", timestamp)).toThrow(/afterEpochMs/);
    }
    for (const offset of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
      "480" as unknown as number,
    ]) {
      expect(() => nextCronRun("* * * * *", 0, offset)).toThrow(
        /offsetMinutes/,
      );
    }
  });
});

function treatAsString(value: unknown): string {
  return value as string;
}
