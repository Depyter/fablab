import { describe, expect, test } from "vitest";
import {
  isValidWindow,
  maxConcurrentUsage,
  overlaps,
  peakUsageDuring,
  type QuantifiedWindow,
} from "./availability";
import { type RecurrenceRule, validateRecurrenceRule } from "./zonedTime";

const MAX_DATE_MS = 8_640_000_000_000_000;
describe("shared/availability time windows", () => {
  test("isValidWindow rejects reversed, equal, non-finite and unsafe bounds", () => {
    for (const [startTime, endTime, expected] of [
      [0, 1, true],
      [-5, -4, true],
      [10, 10, false],
      [11, 10, false],
      [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER, true],
      [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, false],
      [0, Number.NaN, false],
      [Number.NaN, 10, false],
      [0, Number.POSITIVE_INFINITY, false],
      [Number.NEGATIVE_INFINITY, 0, false],
    ] as const) {
      expect(isValidWindow({ startTime, endTime })).toBe(expected);
    }
  });
  test("overlaps treats touching half-open windows as disjoint", () => {
    for (const [a, b, expected] of [
      [{ startTime: 10, endTime: 20 }, { startTime: 20, endTime: 30 }, false],
      [{ startTime: 10, endTime: 20 }, { startTime: 10, endTime: 20 }, true],
    ] as const) {
      expect(overlaps(a, b)).toBe(expected);
    }
  });
  test("maxConcurrentUsage is exact over a small exhaustive pool", () => {
    expect(maxConcurrentUsage([])).toBe(0);
    expect(
      maxConcurrentUsage([{ startTime: 0, endTime: 10, quantity: 0 }]),
    ).toBe(0);
    expect(
      maxConcurrentUsage([
        { startTime: 0, endTime: 10, quantity: 2 },
        { startTime: 5, endTime: 15, quantity: 2 },
        { startTime: 10, endTime: 20, quantity: 3 },
      ]),
    ).toBe(5);
    const pairs: Array<[number, number]> = [];
    for (let start = 0; start <= 3; start++) {
      for (let end = start + 1; end <= 4; end++) pairs.push([start, end]);
    }
    const cases: QuantifiedWindow[][] = [[]];
    for (const [s, e] of pairs) {
      for (const q of [0, 1, 2]) {
        cases.push([{ startTime: s, endTime: e, quantity: q }]);
      }
    }
    for (const [s1, e1] of pairs) {
      for (const [s2, e2] of pairs) {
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
    expect(() =>
      maxConcurrentUsage([{ startTime: 5, endTime: 5, quantity: 1 }]),
    ).toThrow(/start < end/);
    expect(() =>
      maxConcurrentUsage([{ startTime: 0, endTime: 1, quantity: -1 }]),
    ).toThrow(/quantity/);
  });
  test("peakUsageDuring handles half-open boundaries and matches brute force", () => {
    expect(peakUsageDuring([], { startTime: 0, endTime: 10 })).toBe(0);
    const existing: QuantifiedWindow[] = [
      { startTime: -5, endTime: 2, quantity: 2 },
      { startTime: 2, endTime: 4, quantity: 3 },
      { startTime: 4, endTime: 6, quantity: 1 },
      { startTime: 10, endTime: 12, quantity: 5 },
    ];
    for (const [startTime, endTime, expected] of [
      [0, 3, 3],
      [0, 2, 2],
      [2, 4, 3],
      [6, 10, 0],
    ] as const) {
      expect(peakUsageDuring(existing, { startTime, endTime })).toBe(expected);
    }
    const sample: QuantifiedWindow[] = [
      { startTime: 1, endTime: 3, quantity: 2 },
      { startTime: 2, endTime: 4, quantity: 1 },
      { startTime: 5, endTime: 6, quantity: 3 },
    ];
    for (let start = 0; start <= 5; start++) {
      for (let end = start + 1; end <= 6; end++) {
        let brute = 0;
        for (let t = start; t < end; t++) {
          const usage = sample.reduce(
            (sum, w) =>
              w.startTime <= t && t < w.endTime ? sum + w.quantity : sum,
            0,
          );
          brute = Math.max(brute, usage);
        }
        expect(
          peakUsageDuring(sample, { startTime: start, endTime: end }),
        ).toBe(brute);
      }
    }
  });
});
describe("shared/schedule validateRecurrenceRule", () => {
  test("accepts valid daily, weekly, monthly, and yearly rules", () => {
    const validRules: RecurrenceRule[] = [
      { freq: "daily", interval: 1, count: 5 },
      {
        freq: "weekly",
        interval: 2,
        byWeekday: [0, 3, 6],
        until: 0,
        exdates: [0, 86_400_000],
      },
      { freq: "monthly", interval: 1, byMonthDay: [1, 15, -1] },
      {
        freq: "monthly",
        interval: 1,
        byMonthDay: [],
        byWeekdayOrdinal: [
          { weekday: 2, ordinal: 2 },
          { weekday: 5, ordinal: -1 },
        ],
      },
      { freq: "yearly", interval: 1, byMonth: [1, 6, 12], byMonthDay: [15] },
    ];
    for (const rule of validRules) {
      expect(() => validateRecurrenceRule(rule)).not.toThrow();
    }
  });
  test("rejects malformed recurrence rules across all fields", () => {
    const r = (freq: string, extra: Record<string, unknown> = {}) => ({
      freq,
      interval: 1,
      ...extra,
    });
    const ord = (weekday: number, ordinal: number) => ({
      weekday,
      ordinal,
    });
    const cases: Array<[unknown, RegExp]> = [
      [null, /must be an object/],
      [r("hourly"), /Unknown recurrence freq/],
      [r("daily", { interval: 0 }), /interval must be a positive integer/],
      [r("daily", { interval: 1.5 }), /interval must be a positive integer/],
      [r("daily", { count: 0 }), /count must be a positive integer/],
      [
        r("daily", { until: MAX_DATE_MS + 1 }),
        /until must be a finite safe-integer/,
      ],
      [r("daily", { exdates: "not-array" }), /exdates must be an array/],
      [
        r("daily", { exdates: [MAX_DATE_MS + 1] }),
        /exdates must contain safe-integer/,
      ],
      [r("weekly", { byWeekday: [] }), /byWeekday must not be empty/],
      [r("weekly", { byWeekday: [7] }), /byWeekday values must be 0\.\.6/],
      [r("weekly", { byWeekday: [1, 1] }), /byWeekday has duplicates/],
      [r("monthly", { byMonthDay: [] }), /byMonthDay must not be empty/],
      [
        r("monthly", { byMonthDay: [0] }),
        /byMonthDay values must be in \[-31\.\.-1\] or \[1\.\.31\]/,
      ],
      [
        r("monthly", { byMonthDay: [-32] }),
        /byMonthDay values must be in \[-31\.\.-1\] or \[1\.\.31\]/,
      ],
      [r("monthly", { byMonthDay: [5, 5] }), /byMonthDay has duplicates/],
      [
        r("monthly", { byMonthDay: [], byWeekdayOrdinal: [ord(7, 1)] }),
        /byWeekdayOrdinal weekday must be 0\.\.6/,
      ],
      [
        r("monthly", { byMonthDay: [], byWeekdayOrdinal: [ord(1, 0)] }),
        /byWeekdayOrdinal ordinal must be in \[-5\.\.-1\] or \[1\.\.5\]/,
      ],
      [
        r("monthly", { byMonthDay: [], byWeekdayOrdinal: [ord(1, 6)] }),
        /byWeekdayOrdinal ordinal must be in \[-5\.\.-1\] or \[1\.\.5\]/,
      ],
      [
        r("monthly", {
          byMonthDay: [],
          byWeekdayOrdinal: [ord(1, 2), ord(1, 2)],
        }),
        /byWeekdayOrdinal has duplicates/,
      ],
      [
        r("yearly", { byMonthDay: [1], byMonth: [] }),
        /byMonth must not be empty/,
      ],
      [
        r("yearly", { byMonthDay: [1], byMonth: [13] }),
        /byMonth values must be 1\.\.12/,
      ],
      [
        r("yearly", { byMonthDay: [1], byMonth: [3, 3] }),
        /byMonth has duplicates/,
      ],
    ];
    for (const [rule, pattern] of cases) {
      expect(() => validateRecurrenceRule(rule as RecurrenceRule)).toThrow(
        pattern,
      );
    }
  });
});
