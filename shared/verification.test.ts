// Property-based verification of the Phase 0 kernel invariants.
// These are sampled checks (fast-check shrinks failures to minimal cases);
// the exhaustive finite-space checks live in kernel.test.ts.
// The tax/rounding properties below verify exact round-half-up basis-point
// arithmetic; the boundary tests assert unsafe overflow paths throw instead
// of returning non-safe integers.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  allocateCents,
  applyBasisPoints,
  assertCents,
  type Coupon,
  computeRefund,
  isCents,
  overlaps,
  quotePriceBook,
  taxExclusiveCents,
} from "./index";

const RUNS = { numRuns: 250, seed: 20260502 };
const BOUNDARY_RUNS = { numRuns: 150, seed: 20261224 };
const MAX = Number.MAX_SAFE_INTEGER;

const isSafeNonNegInt = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 0;

const flatBook = (amountCents: number) => ({
  id: "t",
  currency: "PHP",
  items: [{ id: "x", kind: "flat" as const, amountCents }],
});

function quoteNumbersAreSafe(q: ReturnType<typeof quotePriceBook>): boolean {
  const scalar = [
    q.exponent,
    q.subtotalCents,
    q.couponDiscountCents,
    q.discountBp,
    q.discountCents,
    q.netCents,
    q.taxBp,
    q.taxCents,
    q.totalCents,
    q.depositBp,
    q.depositCents,
    q.balanceDueCents,
  ];
  if (!scalar.every(isSafeNonNegInt)) return false;
  return q.lines.every(
    (l) =>
      Number.isSafeInteger(l.quantity) &&
      l.quantity >= 1 &&
      [
        l.baseFeeCents,
        l.timeCostCents,
        l.materialCostCents,
        l.lineTotalCents,
      ].every(isSafeNonNegInt),
  );
}

describe("kernel properties (fast-check)", () => {
  it("quote engine: discount/deposit never exceed their bases; balances reconcile", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (amount, discountBp, depositBp) => {
          const q = quotePriceBook(flatBook(amount), {
            selections: [{ itemId: "x" }],
            discountBp,
            depositBp,
          });
          return (
            q.discountBp === discountBp &&
            q.depositBp === depositBp &&
            quoteNumbersAreSafe(q) &&
            q.discountCents >= 0 &&
            q.discountCents <= q.subtotalCents &&
            q.totalCents === q.subtotalCents - q.discountCents &&
            q.depositCents >= 0 &&
            q.depositCents <= q.totalCents &&
            q.balanceDueCents === q.totalCents - q.depositCents &&
            q.balanceDueCents >= 0
          );
        },
      ),
      RUNS,
    );
  });

  it("overlap is symmetric and matches the half-open definition", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 1, max: 100_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 1, max: 100_000 }),
        (as, ad, bs, bd) => {
          const a = { startTime: as, endTime: as + ad };
          const b = { startTime: bs, endTime: bs + bd };
          return (
            overlaps(a, b) === overlaps(b, a) &&
            overlaps(a, b) ===
              (a.startTime < b.endTime && b.startTime < a.endTime)
          );
        },
      ),
      RUNS,
    );
    // T4 concrete boundary: touching half-open intervals are disjoint, while
    // sharing one integer point is an overlap.
    expect(
      overlaps({ startTime: 10, endTime: 20 }, { startTime: 20, endTime: 30 }),
    ).toBe(false);
    expect(
      overlaps({ startTime: 10, endTime: 21 }, { startTime: 20, endTime: 30 }),
    ).toBe(true);
  });
});

describe("money rounding primitives (Z3 T1/T5 linkage)", () => {
  it("applyBasisPoints/taxExclusiveCents: round-half-up examples and bounds", () => {
    expect(applyBasisPoints(0, 0)).toBe(0);
    expect(applyBasisPoints(1, 5_000)).toBe(1); // 0.5 rounds up
    expect(applyBasisPoints(3, 5_000)).toBe(2); // 1.5 rounds up
    expect(applyBasisPoints(9_999, 5_000)).toBe(5_000); // 4999.5 -> 5000
    expect(applyBasisPoints(123_456, 0)).toBe(0);
    expect(applyBasisPoints(123_456, 10_000)).toBe(123_456);
    expect(taxExclusiveCents(0, 100_000)).toBe(0);
    expect(taxExclusiveCents(1, 5_000)).toBe(1);
    expect(taxExclusiveCents(100, 1_200)).toBe(12);
    expect(taxExclusiveCents(50, 500)).toBe(3); // 2.5 rounds up
    expect(taxExclusiveCents(100, 10_000)).toBe(100);
    expect(taxExclusiveCents(100, 100_000)).toBe(1_000);
  });

  it("property: applyBasisPoints satisfies the Z3 T1 rounding characterization", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (amount, bp) => {
          const d = applyBasisPoints(amount, bp);
          const product = amount * bp;
          const scaled = d * 10_000;
          return (
            isSafeNonNegInt(d) &&
            d <= amount &&
            product >= scaled - 5_000 &&
            product < scaled + 5_000
          );
        },
      ),
      RUNS,
    );
  });

  it("property: taxExclusiveCents is non-negative and matches the rounding characterization", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        (net, bp) => {
          const tax = taxExclusiveCents(net, bp);
          const product = net * bp;
          const scaled = tax * 10_000;
          return (
            isSafeNonNegInt(tax) &&
            product >= scaled - 5_000 &&
            product < scaled + 5_000 &&
            (bp > 10_000 || tax <= net)
          );
        },
      ),
      RUNS,
    );
  });

  it("property: inclusive tax stays in [0, net]; exclusive adds tax on top (T5)", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        (net, taxBp) => {
          const inclusive = quotePriceBook(flatBook(net), {
            selections: [{ itemId: "x" }],
            tax: { rateBp: taxBp, inclusive: true },
          });
          const product = inclusive.netCents * taxBp;
          const denominator = 10_000 + taxBp;
          const scaled = inclusive.taxCents * denominator;
          return (
            quoteNumbersAreSafe(inclusive) &&
            inclusive.taxBp === taxBp &&
            inclusive.taxCents >= 0 &&
            inclusive.taxCents <= inclusive.netCents &&
            2 * product >= 2 * scaled - denominator &&
            2 * product < 2 * scaled + denominator &&
            inclusive.totalCents === inclusive.netCents
          );
        },
      ),
      RUNS,
    );

    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        (net, taxBp) => {
          const exclusive = quotePriceBook(flatBook(net), {
            selections: [{ itemId: "x" }],
            tax: { rateBp: taxBp },
          });
          const product = exclusive.netCents * taxBp;
          const scaled = exclusive.taxCents * 10_000;
          return (
            quoteNumbersAreSafe(exclusive) &&
            exclusive.taxBp === taxBp &&
            exclusive.taxCents >= 0 &&
            2 * product >= 2 * scaled - 10_000 &&
            2 * product < 2 * scaled + 10_000 &&
            exclusive.totalCents === exclusive.netCents + exclusive.taxCents
          );
        },
      ),
      { numRuns: 200, seed: 20261225 },
    );
  });

  it("explicit: tax/discount/deposit basis-point boundaries and T5 edge cases", () => {
    const inclusive = quotePriceBook(flatBook(10_000), {
      selections: [{ itemId: "x" }],
      tax: { rateBp: 1_200, inclusive: true },
    });
    expect(inclusive.netCents).toBe(10_000);
    expect(inclusive.taxCents).toBe(1_071);
    expect(inclusive.totalCents).toBe(10_000);

    const exclusive = quotePriceBook(flatBook(10_000), {
      selections: [{ itemId: "x" }],
      tax: { rateBp: 1_200 },
    });
    expect(exclusive.netCents).toBe(10_000);
    expect(exclusive.taxCents).toBe(1_200);
    expect(exclusive.totalCents).toBe(11_200);

    // taxBp domain is [0, 100000]; 100000 is valid and inclusive stays <= net.
    const maxInclusive = quotePriceBook(flatBook(100), {
      selections: [{ itemId: "x" }],
      tax: { rateBp: 100_000, inclusive: true },
    });
    expect(maxInclusive.taxCents).toBe(91); // round(100 * 100000 / 110000)
    expect(maxInclusive.taxCents).toBeLessThanOrEqual(maxInclusive.netCents);
    expect(maxInclusive.totalCents).toBe(100);

    const maxExclusive = quotePriceBook(flatBook(100), {
      selections: [{ itemId: "x" }],
      tax: { rateBp: 100_000 },
    });
    expect(maxExclusive.taxCents).toBe(1_000);
    expect(maxExclusive.totalCents).toBe(1_100);

    expect(
      quotePriceBook(flatBook(100), {
        selections: [{ itemId: "x" }],
        discountBp: 10_000,
        depositBp: 10_000,
      }).discountCents,
    ).toBe(100);

    for (const badTax of [-1, 100_001, 1.5, Number.NaN]) {
      expect(() =>
        quotePriceBook(flatBook(100), {
          selections: [{ itemId: "x" }],
          tax: { rateBp: badTax },
        }),
      ).toThrow(/tax rateBp/);
    }
    for (const badBp of [-1, 10_001, 1.5]) {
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
  });

  it("explicit: invalid coupon fields throw", () => {
    const quoteWith = (coupons: Coupon[]) =>
      quotePriceBook(flatBook(10_000), {
        selections: [{ itemId: "x" }],
        coupons,
      });
    expect(() =>
      quoteWith([{ code: "", kind: "fixed", amountCents: 100 }]),
    ).toThrow(/coupon code/);
    expect(() =>
      quoteWith([
        { code: "DUP", kind: "fixed", amountCents: 100 },
        { code: "DUP", kind: "fixed", amountCents: 200 },
      ]),
    ).toThrow(/duplicate coupon code/);
    for (const badBp of [-1, 10_001, 1.5]) {
      expect(() =>
        quoteWith([{ code: "P", kind: "percent", valueBp: badBp }]),
      ).toThrow(/coupon valueBp/);
    }
    for (const badAmount of [-1, 1.5, MAX + 1, Number.NaN]) {
      expect(() =>
        quoteWith([{ code: "F", kind: "fixed", amountCents: badAmount }]),
      ).toThrow(/coupon amountCents/);
    }
    expect(() =>
      quoteWith([
        { code: "M", kind: "fixed", amountCents: 100, minSubtotalCents: -1 },
      ]),
    ).toThrow(/minSubtotalCents/);
    expect(() =>
      quoteWith([
        { code: "M", kind: "fixed", amountCents: 100, minSubtotalCents: 1.5 },
      ]),
    ).toThrow(/minSubtotalCents/);
    expect(() =>
      quoteWith([
        { code: "X", kind: "fixed", amountCents: 100, maxDiscountCents: -1 },
      ]),
    ).toThrow(/maxDiscountCents/);
    expect(() =>
      quoteWith([
        {
          code: "X",
          kind: "fixed",
          amountCents: 100,
          maxDiscountCents: 2 ** 53,
        },
      ]),
    ).toThrow(/maxDiscountCents/);
  });

  it("explicit: quote validates quantities, durations and currencies", () => {
    expect(() =>
      quotePriceBook(flatBook(100), {
        selections: [{ itemId: "unknown" }],
      }),
    ).toThrow(/unknown price item/);
    for (const badQty of [0, -1, 1.5, MAX + 1]) {
      expect(() =>
        quotePriceBook(flatBook(100), {
          selections: [{ itemId: "x", quantity: badQty }],
        }),
      ).toThrow(/quantity/);
    }
    const timeItem = {
      id: "t",
      currency: "PHP",
      items: [
        {
          id: "time",
          kind: "time" as const,
          setupFeeCents: 100,
          timeRateCents: 1_000,
          unitName: "hour" as const,
        },
      ],
    };
    for (const badMinutes of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        quotePriceBook(timeItem, {
          selections: [{ itemId: "time", durationMinutes: badMinutes }],
        }),
      ).toThrow(/durationMinutes/);
    }
    expect(() =>
      quotePriceBook(
        { ...flatBook(100), currency: "php" },
        { selections: [{ itemId: "x" }] },
      ),
    ).toThrow(/currency/);
  });

  it("explicit: MAX_SAFE boundaries and overflow guards throw, never return unsafe ints", () => {
    expect(isCents(0)).toBe(true);
    expect(isCents(MAX)).toBe(true);
    expect(isCents(MAX + 1)).toBe(false);
    expect(isCents(-1)).toBe(false);
    expect(isCents(1.5)).toBe(false);
    expect(isCents(Number.NaN)).toBe(false);
    expect(assertCents(MAX, "x")).toBe(MAX);
    for (const bad of [-1, 1.5, MAX + 1, Number.NaN]) {
      expect(() => assertCents(bad, "x")).toThrow(/minor units/);
    }

    // quotePriceBook: line multiplication, material product, subtotal sum,
    // tax addition and discount product must all throw on overflow.
    expect(() =>
      quotePriceBook(flatBook(MAX), {
        selections: [{ itemId: "x", quantity: 2 }],
      }),
    ).toThrow();
    expect(() =>
      quotePriceBook(flatBook(MAX), {
        selections: [
          {
            itemId: "x",
            materials: [{ unitPriceCents: 1, quantityMilli: 1_000 }],
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      quotePriceBook(flatBook(MAX), {
        selections: [
          {
            itemId: "x",
            materials: [{ unitPriceCents: MAX, quantityMilli: 1_000 }],
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      quotePriceBook(
        {
          id: "t",
          currency: "PHP",
          items: [
            { id: "a", kind: "flat", amountCents: MAX },
            { id: "b", kind: "flat", amountCents: MAX },
          ],
        },
        { selections: [{ itemId: "a" }, { itemId: "b" }] },
      ),
    ).toThrow();
    expect(() =>
      quotePriceBook(flatBook(MAX), {
        selections: [{ itemId: "x" }],
        tax: { rateBp: 1 },
      }),
    ).toThrow();
    // Exact BigInt basis-point math no longer overflows on intermediate
    // MAX * bp products when the rounded result fits in a safe integer.
    expect(
      quotePriceBook(flatBook(MAX), {
        selections: [{ itemId: "x" }],
        discountBp: 10_000,
      }).discountCents,
    ).toBe(MAX);
    expect(() =>
      quotePriceBook(
        {
          id: "t",
          currency: "PHP",
          items: [
            {
              id: "time",
              kind: "time",
              setupFeeCents: MAX,
              timeRateCents: 1,
              unitName: "hour",
            },
          ],
        },
        { selections: [{ itemId: "time", durationMinutes: 60 }] },
      ),
    ).toThrow();
  });

  it("property: quote outputs are safe non-negative integers or throw on huge inputs", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: MAX }),
        fc.integer({ min: 1, max: 16 }),
        fc.integer({ min: 0, max: 1_000 }),
        (amount, quantity, materialPrice) => {
          try {
            const q = quotePriceBook(flatBook(amount), {
              selections: [
                {
                  itemId: "x",
                  quantity,
                  materials:
                    materialPrice > 0
                      ? [
                          {
                            unitPriceCents: materialPrice,
                            quantityMilli: 1_000,
                          },
                        ]
                      : [],
                },
              ],
            });
            return quoteNumbersAreSafe(q);
          } catch (error) {
            // Only the documented safe-integer overflow guards may throw;
            // any other error is a defect and must surface.
            if (
              error instanceof Error &&
              /exceeds safe integer range/.test(error.message)
            ) {
              return true;
            }
            throw error;
          }
        },
      ),
      BOUNDARY_RUNS,
    );
  });

  it("property: refunds stay within [0, paid] and decompose paid = refund + forfeit", async () => {
    const tiers = [
      { minMinutesBefore: 0, refundBp: 2_500 },
      { minMinutesBefore: 60, refundBp: 5_000 },
      { minMinutesBefore: 1_440, refundBp: 10_000 },
    ];
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000_000 }),
        fc.integer({ min: -100_000, max: 1_000_000 }),
        (paidCents, minutesBefore) => {
          const eventStartTime = 10_000_000_000;
          const now = eventStartTime - minutesBefore * 60_000;
          const r = computeRefund({
            paidCents,
            eventStartTime,
            now,
            tiers,
          });
          return (
            isSafeNonNegInt(r.refundCents) &&
            isSafeNonNegInt(r.forfeitCents) &&
            r.refundCents >= 0 &&
            r.refundCents <= paidCents &&
            r.forfeitCents === paidCents - r.refundCents &&
            (minutesBefore >= 0 ? r.tier !== null : r.tier === null)
          );
        },
      ),
      { numRuns: 200, seed: 20261228 },
    );
  });

  it("explicit: refund tier monotonicity in minutes-before and validation", () => {
    const eventStartTime = 10_000_000_000;
    const tiers = [
      { minMinutesBefore: 0, refundBp: 2_500 },
      { minMinutesBefore: 60, refundBp: 5_000 },
      { minMinutesBefore: 1_440, refundBp: 10_000 },
    ];
    const minutesList = [-1, 0, 30, 59, 60, 120, 1_439, 1_440, 2_000];
    const refunds = minutesList.map(
      (minutesBefore) =>
        computeRefund({
          paidCents: 10_000,
          eventStartTime,
          now: eventStartTime - minutesBefore * 60_000,
          tiers,
        }).refundCents,
    );
    expect(refunds).toEqual([
      0, 2_500, 2_500, 2_500, 5_000, 5_000, 5_000, 10_000, 10_000,
    ]);
    for (let i = 1; i < refunds.length; i++) {
      expect(refunds[i] ?? -1).toBeGreaterThanOrEqual(refunds[i - 1] ?? -1);
    }

    expect(() =>
      computeRefund({
        paidCents: -1,
        eventStartTime,
        now: eventStartTime,
        tiers,
      }),
    ).toThrow(/paidCents/);
    expect(() =>
      computeRefund({
        paidCents: 100,
        eventStartTime,
        now: eventStartTime,
        tiers: [
          { minMinutesBefore: 0, refundBp: 5_000 },
          { minMinutesBefore: 0, refundBp: 2_500 },
        ],
      }),
    ).toThrow(/duplicate refund tier/);
    expect(() =>
      computeRefund({
        paidCents: 100,
        eventStartTime,
        now: eventStartTime,
        tiers: [{ minMinutesBefore: -1, refundBp: 5_000 }],
      }),
    ).toThrow(/minMinutesBefore/);
    for (const badBp of [-1, 10_001, 1.5]) {
      expect(() =>
        computeRefund({
          paidCents: 100,
          eventStartTime,
          now: eventStartTime,
          tiers: [{ minMinutesBefore: 0, refundBp: badBp }],
        }),
      ).toThrow(/refundBp/);
    }
  });

  it("property: allocateCents is exact, deterministic and maps zero weights to zero", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000_000 }),
        fc.array(fc.integer({ min: 0, max: 1_000_000 }), {
          minLength: 1,
          maxLength: 8,
        }),
        (total, weights) => {
          if (weights.every((w) => w === 0)) return true;
          const parts = allocateCents(total, weights);
          const again = allocateCents(total, weights);
          return (
            parts.length === weights.length &&
            parts.every(
              (part, i) =>
                isSafeNonNegInt(part) &&
                part <= total &&
                (weights[i] === 0 ? part === 0 : true),
            ) &&
            parts.reduce((sum, part) => sum + part, 0) === total &&
            parts.every((part, i) => part === again[i])
          );
        },
      ),
      { numRuns: 200, seed: 20261229 },
    );
  });

  it("explicit: allocateCents boundary, tie-break and invalid-input behavior", () => {
    expect(allocateCents(1, [1, 1, 1])).toEqual([1, 0, 0]);
    expect(allocateCents(101, [1, 0, 1])).toEqual([51, 0, 50]);
    expect(allocateCents(0, [1, 2])).toEqual([0, 0]);
    expect(allocateCents(10, [1, 2, 0])).toEqual([3, 7, 0]);

    expect(() => allocateCents(10, [])).toThrow(/weights/);
    expect(() => allocateCents(10, [0, 0])).toThrow(/positive/);
    for (const badWeight of [-1, 1.5, MAX + 1, Number.NaN]) {
      expect(() => allocateCents(10, [1, badWeight])).toThrow(/weights/);
    }
    for (const badTotal of [-1, 1.5, MAX + 1, Number.NaN]) {
      expect(() => allocateCents(badTotal, [1])).toThrow(/totalCents/);
    }
  });
});
