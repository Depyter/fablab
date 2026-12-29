import { describe, expect, test } from "vitest";
import {
  isValidWindow,
  maxConcurrentUsage,
  overlaps,
  peakUsageDuring,
  type QuantifiedWindow,
} from "./availability";
import { type RecurrenceRule, validateRecurrenceRule } from "./schedule";

const MAX_DATE_MS = 8_640_000_000_000_000;

describe("shared/availability time windows", () => {
  test("isValidWindow rejects reversed, equal, non-finite and unsafe bounds", () => {
    expect(isValidWindow({ startTime: 0, endTime: 1 })).toBe(true);
    expect(isValidWindow({ startTime: -5, endTime: -4 })).toBe(true);
    expect(isValidWindow({ startTime: 10, endTime: 10 })).toBe(false);
    expect(isValidWindow({ startTime: 11, endTime: 10 })).toBe(false);
    for (const bad of [
      { startTime: 0, endTime: Number.NaN },
      { startTime: Number.NaN, endTime: 10 },
      { startTime: 0, endTime: Number.POSITIVE_INFINITY },
      { startTime: Number.NEGATIVE_INFINITY, endTime: 0 },
    ]) {
      expect(isValidWindow(bad)).toBe(false);
    }
    expect(
      isValidWindow({
        startTime: Number.MAX_SAFE_INTEGER - 1,
        endTime: Number.MAX_SAFE_INTEGER,
      }),
    ).toBe(true);
    expect(
      isValidWindow({
        startTime: Number.MAX_SAFE_INTEGER,
        endTime: Number.MAX_SAFE_INTEGER,
      }),
    ).toBe(false);
  });

  test("overlaps treats touching half-open windows as disjoint", () => {
    expect(
      overlaps({ startTime: 10, endTime: 20 }, { startTime: 20, endTime: 30 }),
    ).toBe(false);
    expect(
      overlaps({ startTime: 10, endTime: 20 }, { startTime: 10, endTime: 20 }),
    ).toBe(true);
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
    expect(peakUsageDuring(existing, { startTime: 0, endTime: 3 })).toBe(3);
    expect(peakUsageDuring(existing, { startTime: 0, endTime: 2 })).toBe(2);
    expect(peakUsageDuring(existing, { startTime: 2, endTime: 4 })).toBe(3);
    expect(peakUsageDuring(existing, { startTime: 6, endTime: 10 })).toBe(0);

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
      {
        freq: "yearly",
        interval: 1,
        byMonth: [1, 6, 12],
        byMonthDay: [15],
      },
    ];
    for (const rule of validRules) {
      expect(() => validateRecurrenceRule(rule)).not.toThrow();
    }
  });

  test("rejects malformed recurrence rules across all fields", () => {
    const cases: Array<[unknown, RegExp]> = [
      [null, /must be an object/],
      [{ freq: "hourly", interval: 1 }, /Unknown recurrence freq/],
      [{ freq: "daily", interval: 0 }, /interval must be a positive integer/],
      [{ freq: "daily", interval: 1.5 }, /interval must be a positive integer/],
      [
        { freq: "daily", interval: 1, count: 0 },
        /count must be a positive integer/,
      ],
      [
        { freq: "daily", interval: 1, until: MAX_DATE_MS + 1 },
        /until must be a finite safe-integer/,
      ],
      [
        { freq: "daily", interval: 1, exdates: "not-array" },
        /exdates must be an array/,
      ],
      [
        { freq: "daily", interval: 1, exdates: [MAX_DATE_MS + 1] },
        /exdates must contain safe-integer/,
      ],
      [
        { freq: "weekly", interval: 1, byWeekday: [] },
        /byWeekday must not be empty/,
      ],
      [
        { freq: "weekly", interval: 1, byWeekday: [7] },
        /byWeekday values must be 0..6/,
      ],
      [
        { freq: "weekly", interval: 1, byWeekday: [1, 1] },
        /byWeekday has duplicates/,
      ],
      [
        { freq: "monthly", interval: 1, byMonthDay: [] },
        /byMonthDay must not be empty/,
      ],
      [
        { freq: "monthly", interval: 1, byMonthDay: [0] },
        /byMonthDay values must be in \[-31..-1\] or \[1..31\]/,
      ],
      [
        { freq: "monthly", interval: 1, byMonthDay: [-32] },
        /byMonthDay values must be in \[-31..-1\] or \[1..31\]/,
      ],
      [
        { freq: "monthly", interval: 1, byMonthDay: [5, 5] },
        /byMonthDay has duplicates/,
      ],
      [
        {
          freq: "monthly",
          interval: 1,
          byMonthDay: [],
          byWeekdayOrdinal: [{ weekday: 7, ordinal: 1 }],
        },
        /byWeekdayOrdinal weekday must be 0..6/,
      ],
      [
        {
          freq: "monthly",
          interval: 1,
          byMonthDay: [],
          byWeekdayOrdinal: [{ weekday: 1, ordinal: 0 }],
        },
        /byWeekdayOrdinal ordinal must be in \[-5..-1\] or \[1..5\]/,
      ],
      [
        {
          freq: "monthly",
          interval: 1,
          byMonthDay: [],
          byWeekdayOrdinal: [{ weekday: 1, ordinal: 6 }],
        },
        /byWeekdayOrdinal ordinal must be in \[-5..-1\] or \[1..5\]/,
      ],
      [
        {
          freq: "monthly",
          interval: 1,
          byMonthDay: [],
          byWeekdayOrdinal: [
            { weekday: 1, ordinal: 2 },
            { weekday: 1, ordinal: 2 },
          ],
        },
        /byWeekdayOrdinal has duplicates/,
      ],
      [
        { freq: "yearly", interval: 1, byMonthDay: [1], byMonth: [] },
        /byMonth must not be empty/,
      ],
      [
        { freq: "yearly", interval: 1, byMonthDay: [1], byMonth: [13] },
        /byMonth values must be 1..12/,
      ],
      [
        { freq: "yearly", interval: 1, byMonthDay: [1], byMonth: [3, 3] },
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
