import { describe, expect, it } from "vitest";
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
  timeRateCostCents,
  timeRateCostCentsForMs,
  unitToMinutes,
} from "./money";

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

describe("mulDivRoundHalfUp", () => {
  it("rounds exact half ties up and never negative", () => {
    expect(mulDivRoundHalfUp(1, 1, 2)).toBe(1);
    expect(mulDivRoundHalfUp(3, 1, 2)).toBe(2);
    expect(mulDivRoundHalfUp(5, 1, 2)).toBe(3);
    expect(mulDivRoundHalfUp(7, 2, 4)).toBe(4);
    expect(mulDivRoundHalfUp(1, 1, 3)).toBe(0);
    expect(mulDivRoundHalfUp(2, 1, 3)).toBe(1);
    expect(mulDivRoundHalfUp(4, 1, 3)).toBe(1);
    expect(mulDivRoundHalfUp(5, 1, 3)).toBe(2);
  });

  it("handles zero and huge operands exactly with BigInt", () => {
    expect(mulDivRoundHalfUp(0, MAX_SAFE, MAX_SAFE)).toBe(0);
    expect(mulDivRoundHalfUp(MAX_SAFE, 0, 1)).toBe(0);
    // Intermediate JS float product would overflow; exact quotient is safe.
    expect(mulDivRoundHalfUp(MAX_SAFE, MAX_SAFE, MAX_SAFE)).toBe(MAX_SAFE);
    expect(mulDivRoundHalfUp(MAX_SAFE, 2, 2)).toBe(MAX_SAFE);
    expect(mulDivRoundHalfUp(MAX_SAFE, 7, 7)).toBe(MAX_SAFE);
  });

  it("throws when the rounded result is not a safe integer", () => {
    expect(() => mulDivRoundHalfUp(MAX_SAFE, 2, 1)).toThrow(/safe integer/);
    expect(() => mulDivRoundHalfUp(MAX_SAFE, MAX_SAFE, MAX_SAFE - 1)).toThrow(
      /safe integer/,
    );
    expect(() => mulDivRoundHalfUp(MAX_SAFE, 3, 2)).toThrow(/safe integer/);
  });

  it("throws on negative, fractional, non-finite, unsafe, or non-positive divisor", () => {
    expect(() => mulDivRoundHalfUp(-1, 1, 1)).toThrow(/safe integer/);
    expect(() => mulDivRoundHalfUp(1, -1, 1)).toThrow(/safe integer/);
    expect(() => mulDivRoundHalfUp(1, 1, 0)).toThrow(/safe integer/);
    expect(() => mulDivRoundHalfUp(1, 1, -2)).toThrow(/safe integer/);
    expect(() => mulDivRoundHalfUp(1.5, 1, 1)).toThrow(/safe integer/);
    expect(() => mulDivRoundHalfUp(1, 1, 1.5)).toThrow(/safe integer/);
    expect(() => mulDivRoundHalfUp(Number.NaN, 1, 1)).toThrow(/safe integer/);
    expect(() => mulDivRoundHalfUp(1, Number.POSITIVE_INFINITY, 1)).toThrow(
      /safe integer/,
    );
    expect(() => mulDivRoundHalfUp(MAX_SAFE + 1, 1, 1)).toThrow(/safe integer/);
  });
});

describe("timeRateCostCents", () => {
  it("rounds hourly rates half-up on the exact millisecond rational", () => {
    // Regression: 11/60 * 150 used to float-round to 27 instead of 28.
    expect(timeRateCostCents(150, 11, "hour")).toBe(28);
    expect(timeRateCostCents(90, 21, "hour")).toBe(32);
    expect(timeRateCostCents(1, 30, "hour")).toBe(1); // exact 0.5 cent
    expect(timeRateCostCents(1, 29, "hour")).toBe(0);
    expect(timeRateCostCents(0, 11, "hour")).toBe(0);
  });

  it("handles minute and day units exactly", () => {
    expect(durationMinutes(0, 30_000)).toBe(0.5);
    expect(durationMinutes(1_000, 61_000)).toBe(1);
    expect(timeRateCostCents(150, 11, "minute")).toBe(1650);
    expect(timeRateCostCents(100_000, 1440, "day")).toBe(100_000);
    expect(timeRateCostCents(100_000, 60, "day")).toBe(4167);
    expect(timeRateCostCents(3, 0.5, "minute")).toBe(2);
    expect(timeRateCostCents(100, 0.01, "minute")).toBe(1);
    expect(timeRateCostCents(100, 1.1, "minute")).toBe(110);
    expect(timeRateCostCents(100, 0, "day")).toBe(0);
    // Regression: IEEE-754 float64 round-trip for exact integer-ms durations
    // such as 31_000ms and 2.05min (123_000ms) must not fail whole-ms checks.
    expect(timeRateCostCents(6000, 31_000 / 60_000, "hour")).toBe(52);
    expect(timeRateCostCents(6000, 2.05, "hour")).toBe(205);
    expect(timeRateCostCentsForMs(6000, 31_000, "hour")).toBe(52);
    expect(timeRateCostCentsForMs(6000, 123_000, "hour")).toBe(205);
  });

  it("does not round up one millisecond below each exact half-cent tie", () => {
    expect(timeRateCostCents(1, (30 * 60_000 - 1) / 60_000, "hour")).toBe(0);
    expect(timeRateCostCents(3, (10 * 60_000 - 1) / 60_000, "hour")).toBe(0);
    expect(timeRateCostCents(1, (720 * 60_000 - 1) / 60_000, "day")).toBe(0);
    expect(timeRateCostCents(3, (240 * 60_000 - 1) / 60_000, "day")).toBe(0);
    expect(timeRateCostCents(1, 30, "hour")).toBe(1);
    expect(timeRateCostCents(3, 10, "hour")).toBe(1);
    expect(timeRateCostCents(1, 720, "day")).toBe(1);
    expect(timeRateCostCents(3, 240, "day")).toBe(1);
  });

  it("recovers whole-millisecond durations at large magnitudes through the float round-trip", () => {
    // Regression: ms=4349036275025675 round-tripped through durationMinutes
    // became 4349036275025675.5 and Math.round chose the wrong neighbor.
    const largeMs = 4_349_036_275_025_675;
    for (const rate of [1, 3, 150, 100_000]) {
      for (const unit of ["minute", "hour", "day"] as const) {
        expect(timeRateCostCents(rate, largeMs / 60_000, unit)).toBe(
          timeRateCostCentsForMs(rate, largeMs, unit),
        );
      }
    }
    const maxSafeMs = Number.MAX_SAFE_INTEGER;
    for (const ms of [0, 1, 1000, 31_000, 123_000, maxSafeMs - 1, maxSafeMs]) {
      for (const unit of ["minute", "hour", "day"] as const) {
        expect(timeRateCostCents(6000, ms / 60_000, unit)).toBe(
          timeRateCostCentsForMs(6000, ms, unit),
        );
      }
    }
    expect(timeRateCostCents(6000, maxSafeMs / 60_000, "hour")).toBe(
      timeRateCostCentsForMs(6000, maxSafeMs, "hour"),
    );
  });

  it("rejects fractional minutes that do not resolve to whole milliseconds", () => {
    expect(() => timeRateCostCents(100, 1 / 7, "minute")).toThrow(
      /whole milliseconds/,
    );
    expect(() => timeRateCostCents(100, 0.000001, "hour")).toThrow(
      /whole milliseconds/,
    );
    expect(() => timeRateCostCents(100, 0.5 / 60_000, "hour")).toThrow(
      /whole milliseconds/,
    );
    expect(() => timeRateCostCents(100, 1000.25 / 60_000, "hour")).toThrow(
      /whole milliseconds/,
    );
    expect(() =>
      timeRateCostCents(1, (Number.MAX_SAFE_INTEGER + 1) / 60_000, "hour"),
    ).toThrow(/safe integer/);
  });

  it("rejects bad rates, durations, unknown units, and overflow", () => {
    expect(() => timeRateCostCents(-1, 1, "hour")).toThrow(/minor units/);
    expect(() => timeRateCostCents(1.5, 1, "hour")).toThrow(/minor units/);
    expect(() => timeRateCostCents(MAX_SAFE + 1, 1, "hour")).toThrow(
      /minor units/,
    );
    expect(() => timeRateCostCents(1, Number.NaN, "hour")).toThrow(
      /durationMinutes/,
    );
    expect(() =>
      timeRateCostCents(1, Number.POSITIVE_INFINITY, "hour"),
    ).toThrow(/durationMinutes/);
    expect(() => timeRateCostCents(1, -1, "hour")).toThrow(/durationMinutes/);
    expect(() => timeRateCostCents(1, 1, "week")).toThrow(/Unknown time unit/);
    expect(() => timeRateCostCents(MAX_SAFE, 2, "minute")).toThrow(
      /safe integer/,
    );
    expect(() => timeRateCostCents(1, 1e12, "hour")).toThrow(/safe integer/);
  });
});

describe("checked money arithmetic", () => {
  it("assertSafeMoney accepts non-negative safe integers only", () => {
    expect(assertSafeMoney(0)).toBe(0);
    expect(assertSafeMoney(MAX_SAFE, "amount")).toBe(MAX_SAFE);
    for (const bad of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_SAFE + 1,
    ]) {
      expect(() => assertSafeMoney(bad, "amount")).toThrow(
        /minor units|safe integer/,
      );
    }
  });

  it("safeAddMoney is exact and rejects unsafe sums or bad operands", () => {
    expect(safeAddMoney(0, 0)).toBe(0);
    expect(safeAddMoney(1, 2)).toBe(3);
    expect(safeAddMoney(MAX_SAFE, 0)).toBe(MAX_SAFE);
    expect(() => safeAddMoney(MAX_SAFE, 1)).toThrow(/safe integer/);
    expect(() => safeAddMoney(-1, 0)).toThrow(/minor units/);
    expect(() => safeAddMoney(0, 0.5)).toThrow(/minor units/);
  });

  it("safeMulMoney is exact and rejects unsafe products or bad operands", () => {
    expect(safeMulMoney(0, MAX_SAFE)).toBe(0);
    expect(safeMulMoney(MAX_SAFE, 1)).toBe(MAX_SAFE);
    expect(safeMulMoney(3, 4)).toBe(12);
    expect(() => safeMulMoney(MAX_SAFE, 2)).toThrow(/safe integer/);
    expect(() => safeMulMoney(2 ** 52, 2)).toThrow(/safe integer/);
    expect(() => safeMulMoney(-1, 2)).toThrow(/minor units/);
    expect(() => safeMulMoney(2, 1.5)).toThrow(/minor units/);
  });

  it("preserves existing money helpers", () => {
    expect(isCents(0)).toBe(true);
    expect(isCents(-1)).toBe(false);
    expect(assertCents(10, "x")).toBe(10);
    expect(() => assertCents(-1, "x")).toThrow(/minor units/);
    expect(unitToMinutes("minute")).toBe(1);
    expect(unitToMinutes("hour")).toBe(60);
    expect(unitToMinutes("day")).toBe(1440);
    expect(currencyExponent("PHP")).toBe(2);
    expect(currencyExponent("JPY")).toBe(0);
    expect(currencyExponent("KWD")).toBe(3);
    expect(durationUnitsFromMinutes(90, "hour")).toBe(1.5);
    expect(resolveVariantName("Default")).toBeNull();
    expect(resolveVariantName("UP")).toBe("UP");
  });
});
