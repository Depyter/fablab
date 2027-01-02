import { describe, expect, it } from "vitest";
import { assertEpochMs, isWeekdayAllowed, overlaps } from "./index";

describe("availability", () => {
  it("half-open overlap: touching intervals do not conflict", () => {
    for (const [a, b, expected] of [
      [{ startTime: 10, endTime: 20 }, { startTime: 20, endTime: 30 }, false],
      [{ startTime: 10, endTime: 20 }, { startTime: 19, endTime: 30 }, true],
      [{ startTime: 10, endTime: 20 }, { startTime: 0, endTime: 10 }, false],
      [{ startTime: 10, endTime: 20 }, { startTime: 12, endTime: 13 }, true],
    ] as const) {
      expect(overlaps(a, b)).toBe(expected);
    }
  });
  it("weekday gate", () => {
    expect(isWeekdayAllowed(6, undefined)).toBe(true);
    expect(isWeekdayAllowed(6, [])).toBe(true);
    expect(isWeekdayAllowed(6, [6])).toBe(true);
    expect(isWeekdayAllowed(0, [6])).toBe(false);
  });
});
describe("primitives", () => {
  it("assertEpochMs keeps the finite safe-integer error contract", () => {
    expect(() => assertEpochMs(Number.NaN)).toThrow(
      "timestamp must be a finite safe-integer epoch-ms timestamp within Date range",
    );
  });
});
