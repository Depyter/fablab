// Property-based verification of Phase 0 kernel invariants (fast-check
// shrinks failures; exhaustive finite-space checks live in kernel.test.ts).
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  allocateCents,
  applyBasisPoints,
  assertCents,
  type Coupon,
  computeRefund,
  isCents,
  type MaterialLine,
  overlaps,
  type PriceBook,
  type PriceItem,
  type QuoteSelection,
  quotePriceBook,
  type TimeUnit,
  taxExclusiveCents,
} from "./index";
import {
  derivePricing,
  labDayBounds,
  labDayKey,
  parseLabDayKey,
} from "./presets/fablab/index";

const RUNS = { numRuns: 250, seed: 20260502 };
const BOUNDARY_RUNS = { numRuns: 150, seed: 20261224 };
const MAX = Number.MAX_SAFE_INTEGER;
const safeNonNeg = (v: number) => Number.isSafeInteger(v) && v >= 0;
const eq = (actual: unknown, expected: unknown) =>
  expect(actual).toEqual(expected);
const throws = (fn: () => unknown, pattern?: RegExp | string) =>
  expect(fn).toThrow(pattern);
function roundHalfUp(numerator: bigint, denominator: bigint): number {
  const q = numerator / denominator;
  return Number(q + ((numerator % denominator) * 2n >= denominator ? 1n : 0n));
}
const mat = (unitPriceCents: number, quantityMilli: number): MaterialLine => ({
  unitPriceCents,
  quantityMilli,
});
const sel = (
  itemId: string,
  extra: Partial<Omit<QuoteSelection, "itemId">> = {},
): QuoteSelection => ({ itemId, ...extra });
const book = (items: PriceItem[]): PriceBook => ({
  id: "t",
  currency: "PHP",
  items,
});
const flatItem = (amountCents: number, id = "x"): PriceItem => ({
  id,
  kind: "flat",
  amountCents,
});
const timeItem = (
  setupFeeCents: number,
  timeRateCents: number,
  unitName: TimeUnit = "hour",
  id = "t",
): PriceItem => ({ id, kind: "time", setupFeeCents, timeRateCents, unitName });
const flatBook = (amountCents: number) => book([flatItem(amountCents)]);
const timeBook = (rateCents: number) =>
  book([timeItem(0, rateCents, "hour", "x")]);
type Request = Parameters<typeof quotePriceBook>[1];
const quoteFlat = (amountCents: number, request: Partial<Request> = {}) =>
  quotePriceBook(flatBook(amountCents), {
    selections: [sel("x")],
    ...request,
  });
const refund = (
  paidCents: number,
  eventStartTime: number,
  now: number,
  tiers: Array<{ minMinutesBefore: number; refundBp: number }>,
) => computeRefund({ paidCents, eventStartTime, now, tiers });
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
  return (
    scalar.every(safeNonNeg) &&
    q.lines.every(
      (l) =>
        Number.isSafeInteger(l.quantity) &&
        l.quantity >= 1 &&
        [
          l.baseFeeCents,
          l.timeCostCents,
          l.materialCostCents,
          l.lineTotalCents,
        ].every(safeNonNeg),
    )
  );
}
describe("kernel properties (fast-check)", () => {
  it("lab day bounds, pricing total, discount/deposit, and overlap invariants", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 41 }), (ts) => {
        const { start, endExclusive } = labDayBounds(ts);
        return (
          start <= ts &&
          ts < endExclusive &&
          endExclusive - start === 86_400_000 &&
          parseLabDayKey(labDayKey(ts)) === start
        );
      }),
      RUNS,
    );
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        (setup, rate, minutes, material) => {
          const r = derivePricing({
            servicePricing: {
              type: "FABRICATION",
              setupFeeCents: setup,
              unitName: "hour",
              timeRateCents: rate,
            },
            bookingDurationMinutes: minutes,
            materialCostCents: material,
          });
          return (
            r.totalCents ===
              r.setupFeeCents + r.timeCostCents + r.materialCostCents &&
            [
              r.setupFeeCents,
              r.timeCostCents,
              r.materialCostCents,
              r.totalCents,
            ].every(safeNonNeg)
          );
        },
      ),
      RUNS,
    );
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (amount, discountBp, depositBp) => {
          const q = quoteFlat(amount, { discountBp, depositBp });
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
    // T4 concrete boundary: touching half-open intervals are disjoint.
    expect(
      overlaps({ startTime: 10, endTime: 20 }, { startTime: 20, endTime: 30 }),
    ).toBe(false);
    expect(
      overlaps({ startTime: 10, endTime: 21 }, { startTime: 20, endTime: 30 }),
    ).toBe(true);
  });
});
describe("money rounding primitives (Z3 T1/T5 linkage)", () => {
  it("basis-point examples and exact rounding properties", async () => {
    for (const [amount, bp, expected] of [
      [0, 0, 0],
      [1, 5_000, 1],
      [3, 5_000, 2],
      [9_999, 5_000, 5_000],
      [123_456, 0, 0],
      [123_456, 10_000, 123_456],
    ] as const) {
      expect(applyBasisPoints(amount, bp)).toBe(expected);
    }
    for (const [net, bp, expected] of [
      [0, 100_000, 0],
      [1, 5_000, 1],
      [100, 1_200, 12],
      [50, 500, 3],
      [100, 10_000, 100],
      [100, 100_000, 1_000],
    ] as const) {
      expect(taxExclusiveCents(net, bp)).toBe(expected);
    }
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (amount, bp) => {
          const d = applyBasisPoints(amount, bp);
          const product = amount * bp;
          const scaled = d * 10_000;
          return (
            safeNonNeg(d) &&
            d <= amount &&
            product >= scaled - 5_000 &&
            product < scaled + 5_000
          );
        },
      ),
      RUNS,
    );
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        (net, bp) => {
          const tax = taxExclusiveCents(net, bp);
          const product = net * bp;
          const scaled = tax * 10_000;
          return (
            safeNonNeg(tax) &&
            product >= scaled - 5_000 &&
            product < scaled + 5_000 &&
            (bp > 10_000 || tax <= net)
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
          const inclusive = quoteFlat(net, {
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
          const exclusive = quoteFlat(net, { tax: { rateBp: taxBp } });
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
  it("tax/discount/deposit boundaries and time rounding regression", () => {
    const inclusive = quoteFlat(10_000, {
      tax: { rateBp: 1_200, inclusive: true },
    });
    expect(inclusive).toMatchObject({
      netCents: 10_000,
      taxCents: 1_071,
      totalCents: 10_000,
    });
    expect(quoteFlat(10_000, { tax: { rateBp: 1_200 } })).toMatchObject({
      netCents: 10_000,
      taxCents: 1_200,
      totalCents: 11_200,
    });
    const maxInclusive = quoteFlat(100, {
      tax: { rateBp: 100_000, inclusive: true },
    });
    expect(maxInclusive.taxCents).toBe(91);
    expect(maxInclusive.taxCents).toBeLessThanOrEqual(maxInclusive.netCents);
    expect(maxInclusive.totalCents).toBe(100);
    expect(quoteFlat(100, { tax: { rateBp: 100_000 } })).toMatchObject({
      taxCents: 1_000,
      totalCents: 1_100,
    });
    expect(
      quoteFlat(100, { discountBp: 10_000, depositBp: 10_000 }).discountCents,
    ).toBe(100);
    for (const badTax of [-1, 100_001, 1.5, Number.NaN]) {
      throws(() => quoteFlat(100, { tax: { rateBp: badTax } }), /tax rateBp/);
    }
    for (const badBp of [-1, 10_001, 1.5]) {
      throws(() => quoteFlat(100, { discountBp: badBp }), /discountBp/);
      throws(() => quoteFlat(100, { depositBp: badBp }), /depositBp/);
    }
    for (const [rate, minutes, expected] of [
      [150, 11, 28],
      [90, 21, 32],
    ] as const) {
      expect(
        derivePricing({
          servicePricing: {
            type: "FABRICATION",
            setupFeeCents: 0,
            unitName: "hour",
            timeRateCents: rate,
          },
          bookingDurationMinutes: minutes,
        }).timeCostCents,
      ).toBe(expected);
      const q = quotePriceBook(timeBook(rate), {
        selections: [sel("x", { durationMinutes: minutes })],
      });
      expect(q.lines[0]?.timeCostCents).toBe(expected);
      expect(q.totalCents).toBe(expected);
    }
  });
});
describe("pricing engine properties and boundaries", () => {
  const couponSpec = fc.record({
    kind: fc.constantFrom("percent" as const, "fixed" as const),
    percentBp: fc.integer({ min: 0, max: 10_000 }),
    fixedCents: fc.integer({ min: 0, max: 1_000_000 }),
    minSubtotalCents: fc.integer({ min: 0, max: 1_000_000 }),
    maxDiscountCents: fc.option(fc.integer({ min: 0, max: 1_000_000 }), {
      nil: undefined,
    }),
  });
  it("flat/time/material/coupon/refund/allocation properties", async () => {
    await fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            fc.integer({ min: 0, max: 1_000_000 }),
            fc.integer({ min: 1, max: 100 }),
          ),
          { minLength: 1, maxLength: 6 },
        ),
        (specs) => {
          const q = quotePriceBook(
            book(
              specs.map(([amountCents], i) => flatItem(amountCents, `i${i}`)),
            ),
            {
              selections: specs.map(([, quantity], i) =>
                sel(`i${i}`, { quantity }),
              ),
            },
          );
          const expectedTotal = specs.reduce(
            (sum, [amountCents, quantity]) => sum + amountCents * quantity,
            0,
          );
          if (!quoteNumbersAreSafe(q) || q.lines.length !== specs.length)
            return false;
          const lineSum = q.lines.reduce(
            (sum, line) => sum + line.lineTotalCents,
            0,
          );
          return (
            q.subtotalCents === expectedTotal &&
            lineSum === q.subtotalCents &&
            q.totalCents === q.subtotalCents &&
            q.lines.every((line, i) => {
              const spec = specs[i];
              return (
                spec !== undefined &&
                line.lineTotalCents === line.baseFeeCents * line.quantity &&
                line.quantity === spec[1]
              );
            })
          );
        },
      ),
      RUNS,
    );
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 1, max: 20 }),
        fc.array(
          fc.tuple(
            fc.integer({ min: 0, max: 1_000_000 }),
            fc.integer({ min: 0, max: 1_000_000 }),
          ),
          { maxLength: 4 },
        ),
        (flatAmount, flatQty, setup, rate, minutes, timeQty, materialSpecs) => {
          const materials = materialSpecs.map(([u, q]) => mat(u, q));
          const q = quotePriceBook(
            book([
              flatItem(flatAmount, "flat"),
              timeItem(setup, rate, "hour", "time"),
            ]),
            {
              selections: [
                sel("flat", { quantity: flatQty, materials }),
                sel("time", {
                  quantity: timeQty,
                  durationMinutes: minutes,
                  materials,
                }),
              ],
            },
          );
          if (!quoteNumbersAreSafe(q)) return false;
          const expectedMaterial = materials.reduce(
            (sum, m) =>
              sum +
              roundHalfUp(
                BigInt(m.unitPriceCents) * BigInt(m.quantityMilli),
                1_000n,
              ),
            0,
          );
          const [flatLine, timeLine] = q.lines;
          if (!flatLine || !timeLine || q.lines.length !== 2) return false;
          return (
            flatLine.itemId === "flat" &&
            timeLine.itemId === "time" &&
            flatLine.materialCostCents === expectedMaterial &&
            timeLine.materialCostCents === expectedMaterial &&
            flatLine.lineTotalCents ===
              flatLine.baseFeeCents * flatLine.quantity + expectedMaterial &&
            timeLine.lineTotalCents ===
              (timeLine.baseFeeCents + timeLine.timeCostCents) *
                timeLine.quantity +
                expectedMaterial &&
            q.subtotalCents ===
              flatLine.lineTotalCents + timeLine.lineTotalCents
          );
        },
      ),
      RUNS,
    );
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.array(
          fc.tuple(
            fc.integer({ min: 0, max: 1_000_000 }),
            fc.integer({ min: 0, max: 1_000_000 }),
          ),
          { minLength: 0, maxLength: 6 },
        ),
        (amount, materialSpecs) => {
          const materials = materialSpecs.map(([u, q]) => mat(u, q));
          const q = quoteFlat(amount, {
            selections: [sel("x", { materials })],
          });
          const expected = materials.reduce(
            (sum, m) =>
              sum +
              roundHalfUp(
                BigInt(m.unitPriceCents) * BigInt(m.quantityMilli),
                1_000n,
              ),
            0,
          );
          const line = q.lines[0];
          return (
            quoteNumbersAreSafe(q) &&
            line !== undefined &&
            line.materialCostCents === expected &&
            line.lineTotalCents === amount + expected &&
            q.subtotalCents === expected + amount
          );
        },
      ),
      { numRuns: 200, seed: 20261226 },
    );
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.array(couponSpec, { minLength: 1, maxLength: 4 }),
        (amount, specs) => {
          const coupons: Coupon[] = specs.map((spec, i) => {
            const common = {
              code: `C${i}`,
              minSubtotalCents: spec.minSubtotalCents,
              ...(spec.maxDiscountCents !== undefined
                ? { maxDiscountCents: spec.maxDiscountCents }
                : {}),
            };
            return spec.kind === "percent"
              ? { ...common, kind: "percent", valueBp: spec.percentBp }
              : { ...common, kind: "fixed", amountCents: spec.fixedCents };
          });
          const b = flatBook(amount);
          const singleDiscounts = coupons.map(
            (coupon) =>
              quotePriceBook(b, { selections: [sel("x")], coupons: [coupon] })
                .couponDiscountCents,
          );
          const stacked = quotePriceBook(b, {
            selections: [sel("x")],
            coupons,
            couponsStack: true,
          });
          const best = quotePriceBook(b, { selections: [sel("x")], coupons });
          const singleSum = singleDiscounts.reduce((sum, d) => sum + d, 0);
          const singleMax = Math.max(...singleDiscounts);
          return (
            quoteNumbersAreSafe(stacked) &&
            quoteNumbersAreSafe(best) &&
            singleDiscounts.every((d) => d >= 0 && d <= amount) &&
            stacked.couponDiscountCents <= stacked.subtotalCents &&
            stacked.couponDiscountCents ===
              Math.min(stacked.subtotalCents, singleSum) &&
            best.couponDiscountCents === singleMax &&
            best.couponDiscountCents <= best.subtotalCents &&
            stacked.netCents >= 0 &&
            best.netCents >= 0
          );
        },
      ),
      { numRuns: 200, seed: 20261227 },
    );
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000_000 }),
        fc.integer({ min: -100_000, max: 1_000_000 }),
        (paidCents, minutesBefore) => {
          const eventStartTime = 10_000_000_000;
          const now = eventStartTime - minutesBefore * 60_000;
          const r = refund(paidCents, eventStartTime, now, [
            { minMinutesBefore: 0, refundBp: 2_500 },
            { minMinutesBefore: 60, refundBp: 5_000 },
            { minMinutesBefore: 1_440, refundBp: 10_000 },
          ]);
          return (
            safeNonNeg(r.refundCents) &&
            safeNonNeg(r.forfeitCents) &&
            r.refundCents >= 0 &&
            r.refundCents <= paidCents &&
            r.forfeitCents === paidCents - r.refundCents &&
            (minutesBefore >= 0 ? r.tier !== null : r.tier === null)
          );
        },
      ),
      { numRuns: 200, seed: 20261228 },
    );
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
                safeNonNeg(part) &&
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
  it("invalid coupon fields, quantities, durations and currencies", () => {
    const quoteWith = (coupons: Coupon[]) => quoteFlat(10_000, { coupons });
    const invalidCoupons: Array<[Coupon, RegExp]> = [
      [{ code: "", kind: "fixed", amountCents: 100 }, /coupon code/],
      [{ code: "P", kind: "percent", valueBp: 10_001 }, /coupon valueBp/],
      [{ code: "P", kind: "percent", valueBp: -1 }, /coupon valueBp/],
      [{ code: "P", kind: "percent", valueBp: 1.5 }, /coupon valueBp/],
      [{ code: "F", kind: "fixed", amountCents: -1 }, /coupon amountCents/],
      [{ code: "F", kind: "fixed", amountCents: 1.5 }, /coupon amountCents/],
      [
        { code: "F", kind: "fixed", amountCents: MAX + 1 },
        /coupon amountCents/,
      ],
      [
        { code: "F", kind: "fixed", amountCents: Number.NaN },
        /coupon amountCents/,
      ],
      [
        { code: "M", kind: "fixed", amountCents: 100, minSubtotalCents: -1 },
        /minSubtotalCents/,
      ],
      [
        { code: "M", kind: "fixed", amountCents: 100, minSubtotalCents: 1.5 },
        /minSubtotalCents/,
      ],
      [
        { code: "X", kind: "fixed", amountCents: 100, maxDiscountCents: -1 },
        /maxDiscountCents/,
      ],
      [
        {
          code: "X",
          kind: "fixed",
          amountCents: 100,
          maxDiscountCents: 2 ** 53,
        },
        /maxDiscountCents/,
      ],
    ];
    for (const [coupon, pattern] of invalidCoupons)
      throws(() => quoteWith([coupon]), pattern);
    throws(
      () =>
        quoteWith([
          { code: "DUP", kind: "fixed", amountCents: 100 },
          { code: "DUP", kind: "fixed", amountCents: 200 },
        ]),
      /duplicate coupon code/,
    );
    throws(
      () => quoteFlat(100, { selections: [sel("unknown")] }),
      /unknown price item/,
    );
    for (const badQty of [0, -1, 1.5, MAX + 1]) {
      throws(
        () => quoteFlat(100, { selections: [sel("x", { quantity: badQty })] }),
        /quantity/,
      );
    }
    for (const badMinutes of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      throws(
        () =>
          quotePriceBook(book([timeItem(100, 1_000, "hour", "time")]), {
            selections: [sel("time", { durationMinutes: badMinutes })],
          }),
        /durationMinutes/,
      );
    }
    throws(
      () =>
        quotePriceBook(
          { ...flatBook(100), currency: "php" },
          { selections: [sel("x")] },
        ),
      /currency/,
    );
  });
  it("MAX_SAFE boundaries and overflow guards throw, never return unsafe ints", () => {
    expect(isCents(0)).toBe(true);
    expect(isCents(MAX)).toBe(true);
    for (const bad of [MAX + 1, -1, 1.5, Number.NaN])
      expect(isCents(bad)).toBe(false);
    expect(assertCents(MAX, "x")).toBe(MAX);
    for (const bad of [-1, 1.5, MAX + 1, Number.NaN])
      throws(() => assertCents(bad, "x"), /minor units/);
    const overflowing: Array<() => unknown> = [
      () => quoteFlat(MAX, { selections: [sel("x", { quantity: 2 })] }),
      () =>
        quoteFlat(MAX, {
          selections: [sel("x", { materials: [mat(1, 1_000)] })],
        }),
      () =>
        quoteFlat(MAX, {
          selections: [sel("x", { materials: [mat(MAX, 1_000)] })],
        }),
      () =>
        quotePriceBook(book([flatItem(MAX, "a"), flatItem(MAX, "b")]), {
          selections: [sel("a"), sel("b")],
        }),
      () => quoteFlat(MAX, { tax: { rateBp: 1 } }),
      () =>
        quotePriceBook(book([timeItem(MAX, 1, "hour", "time")]), {
          selections: [sel("time", { durationMinutes: 60 })],
        }),
      () =>
        derivePricing({
          servicePricing: { type: "WORKSHOP", amountCents: MAX },
          materialCostCents: 1,
        }),
      () =>
        derivePricing({
          servicePricing: {
            type: "FABRICATION",
            setupFeeCents: MAX,
            unitName: "hour",
            timeRateCents: 1,
          },
          bookingDurationMinutes: 60,
        }),
      () =>
        derivePricing({
          servicePricing: {
            type: "FABRICATION",
            setupFeeCents: 0,
            unitName: "hour",
            timeRateCents: 1_000_000_000,
          },
          bookingDurationMinutes: 1_000_000_000,
        }),
    ];
    for (const run of overflowing) throws(run);
    expect(quoteFlat(MAX, { discountBp: 10_000 }).discountCents).toBe(MAX);
    expect(
      refund(MAX, 0, 0, [{ minMinutesBefore: 0, refundBp: 10_000 }]),
    ).toMatchObject({ refundCents: MAX, forfeitCents: 0 });
    throws(() => allocateCents(MAX + 1, [1]));
    throws(() => allocateCents(10, [MAX + 1]));
  });
  it("quote outputs are safe non-negative integers or throw only on documented overflow", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: MAX }),
        fc.integer({ min: 1, max: 16 }),
        fc.integer({ min: 0, max: 1_000 }),
        (amount, quantity, materialPrice) => {
          try {
            const q = quoteFlat(amount, {
              selections: [
                sel("x", {
                  quantity,
                  materials:
                    materialPrice > 0 ? [mat(materialPrice, 1_000)] : [],
                }),
              ],
            });
            return quoteNumbersAreSafe(q);
          } catch (error) {
            if (
              error instanceof Error &&
              /exceeds safe integer range/.test(error.message)
            )
              return true;
            throw error;
          }
        },
      ),
      BOUNDARY_RUNS,
    );
  });
  it("refund monotonicity, validation, and allocation boundaries", () => {
    const eventStartTime = 10_000_000_000;
    const tiers = [
      { minMinutesBefore: 0, refundBp: 2_500 },
      { minMinutesBefore: 60, refundBp: 5_000 },
      { minMinutesBefore: 1_440, refundBp: 10_000 },
    ];
    const refunds = [-1, 0, 30, 59, 60, 120, 1_439, 1_440, 2_000].map(
      (minutesBefore) =>
        refund(
          10_000,
          eventStartTime,
          eventStartTime - minutesBefore * 60_000,
          tiers,
        ).refundCents,
    );
    eq(refunds, [0, 2_500, 2_500, 2_500, 5_000, 5_000, 5_000, 10_000, 10_000]);
    for (let i = 1; i < refunds.length; i++) {
      expect(refunds[i] ?? -1).toBeGreaterThanOrEqual(refunds[i - 1] ?? -1);
    }
    throws(
      () => refund(-1, eventStartTime, eventStartTime, tiers),
      /paidCents/,
    );
    throws(
      () =>
        refund(100, eventStartTime, eventStartTime, [
          { minMinutesBefore: 0, refundBp: 5_000 },
          { minMinutesBefore: 0, refundBp: 2_500 },
        ]),
      /duplicate refund tier/,
    );
    throws(
      () =>
        refund(100, eventStartTime, eventStartTime, [
          { minMinutesBefore: -1, refundBp: 5_000 },
        ]),
      /minMinutesBefore/,
    );
    for (const badBp of [-1, 10_001, 1.5]) {
      throws(
        () =>
          refund(100, eventStartTime, eventStartTime, [
            { minMinutesBefore: 0, refundBp: badBp },
          ]),
        /refundBp/,
      );
    }
    for (const [total, weights, expected] of [
      [1, [1, 1, 1], [1, 0, 0]],
      [101, [1, 0, 1], [51, 0, 50]],
      [0, [1, 2], [0, 0]],
      [10, [1, 2, 0], [3, 7, 0]],
    ] as const) {
      eq(allocateCents(total, weights), expected);
    }
    throws(() => allocateCents(10, []), /weights/);
    throws(() => allocateCents(10, [0, 0]), /positive/);
    for (const badWeight of [-1, 1.5, MAX + 1, Number.NaN]) {
      throws(() => allocateCents(10, [1, badWeight]), /weights/);
    }
    for (const badTotal of [-1, 1.5, MAX + 1, Number.NaN]) {
      throws(() => allocateCents(badTotal, [1]), /totalCents/);
    }
  });
});
