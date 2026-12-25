import { describe, expect, test } from "vitest";
import {
  canAccept,
  canFitQuantity,
  findConflicts,
  isValidWindow,
  isWeekdayAllowed,
  maxConcurrentUsage,
  overlaps,
  overlapsAny,
  peakUsageDuring,
  type QuantifiedWindow,
  remainingCapacity,
  type TimeWindow,
} from "./availability";

function expectedOverlap(a: TimeWindow, b: TimeWindow): boolean {
  return a.startTime < b.endTime && b.startTime < a.endTime;
}

describe("shared/availability kernel regressions", () => {
  test("window validation rejects reversed, equal, empty/non-finite and NaN bounds", () => {
    expect(isValidWindow({ startTime: 0, endTime: 1 })).toBe(true);
    expect(isValidWindow({ startTime: -5, endTime: -4 })).toBe(true);
    expect(isValidWindow({ startTime: 10, endTime: 10 })).toBe(false);
    expect(isValidWindow({ startTime: 11, endTime: 10 })).toBe(false);
    expect(isValidWindow({ startTime: 0, endTime: Number.NaN })).toBe(false);
    expect(isValidWindow({ startTime: Number.NaN, endTime: 10 })).toBe(false);
    expect(
      isValidWindow({ startTime: 0, endTime: Number.POSITIVE_INFINITY }),
    ).toBe(false);
    expect(
      isValidWindow({ startTime: Number.NEGATIVE_INFINITY, endTime: 0 }),
    ).toBe(false);
    expect(
      isValidWindow({
        startTime: Number.MAX_SAFE_INTEGER,
        endTime: Number.MAX_SAFE_INTEGER,
      }),
    ).toBe(false);
    expect(
      isValidWindow({
        startTime: Number.MAX_SAFE_INTEGER - 1,
        endTime: Number.MAX_SAFE_INTEGER,
      }),
    ).toBe(true);
  });

  test("half-open overlap is symmetric, touching is disjoint, and exhaustive boundaries hold", () => {
    const windows: TimeWindow[] = [];
    for (let start = 0; start <= 5; start++) {
      for (let end = start; end <= 5; end++) {
        windows.push({ startTime: start, endTime: end });
      }
    }
    for (const a of windows) {
      for (const b of windows) {
        const ab = overlaps(a, b);
        expect(ab, `${JSON.stringify(a)} vs ${JSON.stringify(b)}`).toBe(
          expectedOverlap(a, b),
        );
        expect(ab).toBe(overlaps(b, a));
        expect(ab).toBe(overlaps(b, a));
      }
    }
    // Explicit touching boundaries: [10,20) and [20,30) never overlap.
    const left = { startTime: 10, endTime: 20 };
    const right = { startTime: 20, endTime: 30 };
    expect(overlaps(left, right)).toBe(false);
    expect(overlaps(right, left)).toBe(false);
    expect(overlaps(left, left)).toBe(true);
    expect(
      overlaps({ startTime: 10, endTime: 20 }, { startTime: 19, endTime: 30 }),
    ).toBe(true);
    expect(
      overlaps({ startTime: 10, endTime: 20 }, { startTime: 11, endTime: 12 }),
    ).toBe(true);
    expect(
      overlaps({ startTime: 10, endTime: 10 }, { startTime: 10, endTime: 20 }),
    ).toBe(false);
  });

  test("overlapsAny and findConflicts agree and preserve deterministic ordering", () => {
    const existing: TimeWindow[] = [
      { startTime: 0, endTime: 5 },
      { startTime: 5, endTime: 10 },
      { startTime: 8, endTime: 12 },
      { startTime: 20, endTime: 30 },
    ];
    expect(overlapsAny({ startTime: 0, endTime: 5 }, [])).toBe(false);
    expect(findConflicts({ startTime: 0, endTime: 5 }, [])).toEqual([]);
    const candidates: TimeWindow[] = [
      { startTime: 0, endTime: 1 },
      { startTime: 4, endTime: 6 },
      { startTime: 5, endTime: 10 },
      { startTime: 10, endTime: 20 },
      { startTime: 12, endTime: 21 },
      { startTime: 30, endTime: 40 },
    ];
    for (const candidate of candidates) {
      const conflicts = findConflicts(candidate, existing);
      expect(overlapsAny(candidate, existing)).toBe(conflicts.length > 0);
      expect(conflicts).toEqual(existing.filter((w) => overlaps(candidate, w)));
      // The result is a subsequence in the original input order.
      const indices = conflicts.map((w) => existing.indexOf(w));
      expect(indices).toEqual([...indices].sort((a, b) => a - b));
    }
  });

  test("weekday gate: undefined/empty allow all, present list is exact membership", () => {
    for (let day = 0; day <= 6; day++) {
      expect(isWeekdayAllowed(day)).toBe(true);
      expect(isWeekdayAllowed(day, [])).toBe(true);
    }
    expect(isWeekdayAllowed(1, [1, 3, 5])).toBe(true);
    expect(isWeekdayAllowed(2, [1, 3, 5])).toBe(false);
    expect(isWeekdayAllowed(0, [0])).toBe(true);
    expect(isWeekdayAllowed(6, [0, 6])).toBe(true);
    expect(isWeekdayAllowed(7, [0, 6])).toBe(false);
  });

  test("capacity helpers validate safe non-negative counts and capacity 0 is closed", () => {
    expect(remainingCapacity(10, 3)).toBe(7);
    expect(remainingCapacity(2, 5)).toBe(0);
    expect(remainingCapacity(0, 0)).toBe(0);
    expect(canAccept(2, 1)).toBe(true);
    expect(canAccept(2, 2)).toBe(false);
    expect(canAccept(2, 0, 2)).toBe(true);
    expect(canAccept(2, 0, 3)).toBe(false);
    expect(canAccept(0, 0)).toBe(false);
    expect(canAccept(0, 0, 0)).toBe(true);

    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => remainingCapacity(bad, 0)).toThrow(/capacity/);
      expect(() => remainingCapacity(1, bad)).toThrow(/used/);
      expect(() => canAccept(bad, 0)).toThrow(/capacity/);
      expect(() => canAccept(1, bad)).toThrow(/used/);
      expect(() => canAccept(1, 0, bad)).toThrow(/additional/);
    }
    expect(() => remainingCapacity(Number.MAX_SAFE_INTEGER + 1, 0)).toThrow(
      /capacity/,
    );
    expect(() => canAccept(1, 0, Number.MAX_SAFE_INTEGER + 1)).toThrow(
      /additional/,
    );
  });

  test("maxConcurrentUsage sweep line is exact over an exhaustive small pool", () => {
    expect(maxConcurrentUsage([])).toBe(0);
    expect(
      maxConcurrentUsage([{ startTime: 0, endTime: 10, quantity: 0 }]),
    ).toBe(0);
    expect(
      maxConcurrentUsage([
        { startTime: 0, endTime: 10, quantity: 3 },
        { startTime: 10, endTime: 20, quantity: 4 },
      ]),
    ).toBe(4);
    expect(
      maxConcurrentUsage([
        { startTime: 0, endTime: 10, quantity: 2 },
        { startTime: 5, endTime: 15, quantity: 2 },
        { startTime: 15, endTime: 20, quantity: 3 },
      ]),
    ).toBe(4);
    expect(
      maxConcurrentUsage([
        { startTime: 0, endTime: 10, quantity: 2 },
        { startTime: 5, endTime: 15, quantity: 2 },
        { startTime: 10, endTime: 20, quantity: 3 },
      ]),
    ).toBe(5);

    const basePairs: Array<[number, number]> = [];
    for (let start = 0; start <= 3; start++) {
      for (let end = start + 1; end <= 4; end++) {
        basePairs.push([start, end]);
      }
    }
    const cases: QuantifiedWindow[][] = [[]];
    // Quantities 0/1/2 over each window pair, all subsets of size up to 3.
    for (const [s, e] of basePairs) {
      for (const q of [0, 1, 2]) {
        cases.push([{ startTime: s, endTime: e, quantity: q }]);
      }
    }
    for (const [s1, e1] of basePairs) {
      for (const [s2, e2] of basePairs) {
        for (const q1 of [0, 1, 2]) {
          for (const q2 of [0, 1, 2]) {
            cases.push([
              { startTime: s1, endTime: e1, quantity: q1 },
              { startTime: s2, endTime: e2, quantity: q2 },
            ]);
          }
        }
      }
    }
    for (const windows of cases) {
      let brute = 0;
      for (let t = 0; t < 4; t++) {
        const usage = windows.reduce(
          (sum, w) =>
            w.startTime <= t && t < w.endTime ? sum + w.quantity : sum,
          0,
        );
        brute = Math.max(brute, usage);
      }
      expect(maxConcurrentUsage(windows)).toBe(brute);
    }

    for (const badWindow of [
      { startTime: 5, endTime: 5, quantity: 1 },
      { startTime: 6, endTime: 5, quantity: 1 },
      { startTime: 0, endTime: Number.NaN, quantity: 1 },
    ]) {
      expect(() => maxConcurrentUsage([badWindow])).toThrow(
        /must satisfy start < end/,
      );
    }
    for (const badQuantity of [-1, 1.5, Number.NaN]) {
      expect(() =>
        maxConcurrentUsage([
          { startTime: 0, endTime: 1, quantity: badQuantity },
        ]),
      ).toThrow(/quantity/);
    }
  });

  test("peakUsageDuring and canFitQuantity handle half-open boundaries and validation", () => {
    expect(peakUsageDuring([], { startTime: 0, endTime: 10 })).toBe(0);
    const existing: QuantifiedWindow[] = [
      { startTime: -5, endTime: 2, quantity: 2 },
      { startTime: 2, endTime: 4, quantity: 3 },
      { startTime: 4, endTime: 6, quantity: 1 },
      { startTime: 10, endTime: 12, quantity: 5 },
    ];
    expect(peakUsageDuring(existing, { startTime: 0, endTime: 3 })).toBe(3);
    expect(peakUsageDuring(existing, { startTime: 0, endTime: 2 })).toBe(2);
    expect(peakUsageDuring(existing, { startTime: 2, endTime: 4 })).toBe(3);
    expect(peakUsageDuring(existing, { startTime: 6, endTime: 10 })).toBe(0);
    // Exhaustive integer-timestamp differential over generated windows.
    const sampleExisting: QuantifiedWindow[] = [
      { startTime: 1, endTime: 3, quantity: 2 },
      { startTime: 2, endTime: 4, quantity: 1 },
      { startTime: 5, endTime: 6, quantity: 3 },
    ];
    for (let start = 0; start <= 5; start++) {
      for (let end = start + 1; end <= 6; end++) {
        let brute = 0;
        for (let t = start; t < end; t++) {
          const usage = sampleExisting.reduce(
            (sum, w) =>
              w.startTime <= t && t < w.endTime ? sum + w.quantity : sum,
            0,
          );
          brute = Math.max(brute, usage);
        }
        expect(
          peakUsageDuring(sampleExisting, { startTime: start, endTime: end }),
        ).toBe(brute);
      }
    }

    expect(canFitQuantity([], { startTime: 0, endTime: 1 }, 2, 2)).toBe(true);
    expect(canFitQuantity([], { startTime: 0, endTime: 1 }, 3, 2)).toBe(false);
    expect(
      canFitQuantity(sampleExisting, { startTime: 2, endTime: 3 }, 1, 3),
    ).toBe(false);
    expect(
      canFitQuantity(sampleExisting, { startTime: 6, endTime: 7 }, 3, 3),
    ).toBe(true);
    expect(canFitQuantity([], { startTime: 0, endTime: 0 }, 1, 1)).toBe(false);
    expect(canFitQuantity([], { startTime: 2, endTime: 1 }, 1, 1)).toBe(false);
    expect(
      canFitQuantity([], { startTime: 0, endTime: Number.NaN }, 0, 1),
    ).toBe(false);
    expect(canFitQuantity([], { startTime: 0, endTime: 1 }, 0, 0)).toBe(true);
    expect(() =>
      canFitQuantity([], { startTime: 0, endTime: 1 }, -1, 5),
    ).toThrow(/candidateQuantity/);
    expect(() =>
      canFitQuantity([], { startTime: 0, endTime: 1 }, 1.5, 5),
    ).toThrow(/candidateQuantity/);
    expect(() =>
      canFitQuantity([], { startTime: 0, endTime: 1 }, 1, -5),
    ).toThrow(/totalCapacity/);
    expect(() =>
      canFitQuantity([], { startTime: 0, endTime: 1 }, 1, Number.NaN),
    ).toThrow(/totalCapacity/);
  });
});
