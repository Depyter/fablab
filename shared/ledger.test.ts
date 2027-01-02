import { describe, expect, test } from "vitest";
import { applyStockMovement, deriveStockStatus } from "../convex/lib/ledger";

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
describe("shared/ledger stock primitives", () => {
  test("applyStockMovement handles defaults, positive minimums, negatives and overflow", () => {
    for (const [args, expected] of [
      [{ currentMilli: 0, deltaMilli: 0 }, 0],
      [{ currentMilli: 0, deltaMilli: 50 }, 50],
      [{ currentMilli: 50, deltaMilli: -50 }, 0],
      [{ currentMilli: 100, deltaMilli: -50, minimumMilli: 50 }, 50],
      [{ currentMilli: 0, deltaMilli: -5, allowNegative: true }, -5],
    ] as const) {
      expect(applyStockMovement(args)).toBe(expected);
    }
    for (const [args, pattern] of [
      [{ currentMilli: 0, deltaMilli: -1 }, /below minimum: -1 < 0/],
      [
        { currentMilli: 100, deltaMilli: -51, minimumMilli: 50 },
        /below minimum: 49 < 50/,
      ],
      [{ currentMilli: 0, deltaMilli: 1, minimumMilli: 10 }, /below minimum/],
      [{ currentMilli: MAX_SAFE, deltaMilli: 1 }, /stock overflow/],
      [
        { currentMilli: -MAX_SAFE, deltaMilli: -1, allowNegative: true },
        /stock overflow/,
      ],
    ] as const) {
      expect(() => applyStockMovement(args)).toThrow(pattern);
    }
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
  test("deriveStockStatus enforces boundaries and rejects negative thresholds", () => {
    for (const [stock, threshold, expected] of [
      [0, undefined, "OUT_OF_STOCK"],
      [-1, undefined, "OUT_OF_STOCK"],
      [1, undefined, "IN_STOCK"],
      [0, 0, "OUT_OF_STOCK"],
      [1, 0, "IN_STOCK"],
      [100, 100, "LOW_STOCK"],
      [99, 100, "LOW_STOCK"],
      [101, 100, "IN_STOCK"],
    ] as const) {
      expect(deriveStockStatus(stock, threshold)).toBe(expected);
    }
    for (const threshold of [-1, 1.5]) {
      expect(() => deriveStockStatus(1, threshold)).toThrow(
        /reorderThresholdMilli must be a non-negative safe integer/,
      );
    }
  });
});
