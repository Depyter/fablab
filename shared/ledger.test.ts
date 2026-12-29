import { describe, expect, test } from "vitest";
import { applyStockMovement, deriveStockStatus } from "./ledger";

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

describe("shared/ledger stock primitives", () => {
  test("applyStockMovement handles defaults, positive minimums, negatives and overflow", () => {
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

  test("deriveStockStatus enforces boundaries and rejects negative thresholds", () => {
    expect(deriveStockStatus(0)).toBe("OUT_OF_STOCK");
    expect(deriveStockStatus(-1)).toBe("OUT_OF_STOCK");
    expect(deriveStockStatus(1)).toBe("IN_STOCK");
    expect(deriveStockStatus(0, 0)).toBe("OUT_OF_STOCK");
    expect(deriveStockStatus(1, 0)).toBe("IN_STOCK");
    expect(deriveStockStatus(100, 100)).toBe("LOW_STOCK");
    expect(deriveStockStatus(99, 100)).toBe("LOW_STOCK");
    expect(deriveStockStatus(101, 100)).toBe("IN_STOCK");
    expect(() => deriveStockStatus(1, -1)).toThrow(
      /reorderThresholdMilli must be a non-negative safe integer/,
    );
    expect(() => deriveStockStatus(1, 1.5)).toThrow(
      /reorderThresholdMilli must be a non-negative safe integer/,
    );
  });
});
