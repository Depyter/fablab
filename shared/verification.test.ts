// Property-based verification of the Phase 0 kernel invariants.
// These are sampled checks (fast-check shrinks failures to minimal cases);
// the exhaustive finite-space checks live in kernel.test.ts, and machine
// proofs of the arithmetic specs live in verification/z3-proofs.mjs.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { expandRecurrence, overlaps, quotePriceBook } from "./index";
import {
  derivePricing,
  labDayBounds,
  labDayKey,
  parseLabDayKey,
} from "./presets/fablab/index";

const RUNS = { numRuns: 250, seed: 20260502 };

describe("kernel properties (fast-check)", () => {
  it("lab day bounds always contain the instant and round-trip the key", () => {
    fc.assert(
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
  });

  it("pricing: total = setup + time + materials, all safe non-negative integers", () => {
    fc.assert(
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
          const parts = [
            r.setupFeeCents,
            r.timeCostCents,
            r.materialCostCents,
            r.totalCents,
          ];
          return (
            r.totalCents ===
              r.setupFeeCents + r.timeCostCents + r.materialCostCents &&
            parts.every((v) => Number.isSafeInteger(v) && v >= 0)
          );
        },
      ),
      RUNS,
    );
  });

  it("quote engine: discount/deposit never exceed their bases; balances reconcile", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (amount, discountBp, depositBp) => {
          const q = quotePriceBook(
            {
              id: "t",
              currency: "PHP",
              items: [{ id: "x", kind: "flat", amountCents: amount }],
            },
            { selections: [{ itemId: "x" }], discountBp, depositBp },
          );
          return (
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

  it("overlap is symmetric and matches the half-open definition", () => {
    fc.assert(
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
  });

  it("daily recurrence: count respected and occurrences spaced exactly by interval days", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 12 }),
        (interval, count) => {
          const first = parseLabDayKey("2026-05-02") + 9 * 3600_000;
          const occ = expandRecurrence({
            rule: { freq: "daily", interval, count },
            firstStartTime: first,
            firstEndTime: first + 3600_000,
          });
          if (occ.length !== count) return false;
          return occ.every((o, i) => {
            if (i === 0) return true;
            const prev = occ[i - 1];
            return (
              prev !== undefined &&
              o.startTime - prev.startTime === interval * 86_400_000
            );
          });
        },
      ),
      { numRuns: 120, seed: 99 },
    );
  });

  it("sanity: expect used so lint understands this file is a test suite", () => {
    expect(RUNS.numRuns).toBeGreaterThan(0);
  });
});
