import { describe, expect, it } from "vitest";
import { validateForm } from "./forms";
import {
  checkWindowAvailability,
  dayKeyWithOffset,
  evaluateBookingWindow,
  expandRecurrence,
  findEarliestSlot,
  parseDayKeyWithOffset,
  startOfDayWithOffset,
  weekdayWithOffset,
  windowWithinOpeningHours,
} from "./schedule";
import {
  expandRecurrenceZoned,
  getTimezoneOffsetMinutes,
  wallPartsAt,
  wallTimeToEpoch,
} from "./zonedTime";

const H = 3_600_000;
const D = 86_400_000;
const offset = 480;
const at = (dayKey: string, hour = 0) =>
  parseDayKeyWithOffset(dayKey, offset) + hour * H;

describe("forms review hardening", () => {
  it("rejects unknown field types instead of silently accepting values", () => {
    expect(() =>
      validateForm(
        [
          {
            key: "x",
            label: "X",
            type: "bogus" as unknown as "text",
          },
        ],
        { x: "value" },
      ),
    ).toThrow(/unknown field type/);
  });

  it("rejects reserved keys and keeps cleaned/index lookups prototype-safe", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(() =>
        validateForm([{ key, label: "Reserved", type: "text" }], {
          [key]: "value",
        }),
      ).toThrow(/reserved/);
    }
    const values = JSON.parse(
      '{"name":"Ada","__proto__":{"polluted":true}}',
    ) as Record<string, unknown>;
    const r = validateForm(
      [{ key: "name", label: "Name", type: "text" }],
      values,
    );
    expect(r.valid).toBe(true);
    expect(r.cleaned.name).toBe("Ada");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(r.cleaned)).toBeNull();
  });

  it("treats whitespace-only textList as missing for required/optional", () => {
    const required = validateForm(
      [{ key: "tags", label: "Tags", type: "textList", required: true }],
      { tags: ["  ", "\t", ""] },
    );
    expect(required.valid).toBe(false);
    expect(required.errors).toContainEqual(
      expect.objectContaining({ key: "tags", code: "required" }),
    );
    const optional = validateForm(
      [{ key: "tags", label: "Tags", type: "textList" }],
      { tags: ["   "] },
    );
    expect(optional.valid).toBe(true);
    expect(optional.cleaned.tags).toBeUndefined();
    const ok = validateForm(
      [{ key: "tags", label: "Tags", type: "textList", required: true }],
      { tags: ["  a ", "b"] },
    );
    expect(ok.valid).toBe(true);
    expect(ok.cleaned.tags).toEqual(["a", "b"]);
  });

  it("validates real calendar dates including years 0000-0099", () => {
    const fields = [{ key: "d", label: "Date", type: "date" as const }];
    expect(validateForm(fields, { d: "0099-02-28" }).valid).toBe(true);
    expect(validateForm(fields, { d: "0000-02-29" }).valid).toBe(true);
    expect(validateForm(fields, { d: "0099-02-29" }).valid).toBe(false);
    expect(validateForm(fields, { d: "2026-02-29" }).valid).toBe(false);
    expect(validateForm(fields, { d: "0099-12-31" }).valid).toBe(true);
  });
});

describe("schedule review hardening", () => {
  it("rejects invalid day keys, non-safe timestamps, and bad offsets", () => {
    expect(() => parseDayKeyWithOffset("2026-02-30")).toThrow(
      /Invalid day key/,
    );
    expect(() => parseDayKeyWithOffset("2026-13-01")).toThrow(
      /Invalid day key/,
    );
    expect(() => parseDayKeyWithOffset("0099-02-29")).toThrow(
      /Invalid day key/,
    );
    expect(() => startOfDayWithOffset(Number.NaN)).toThrow(/safe-integer/);
    expect(() => startOfDayWithOffset(Number.POSITIVE_INFINITY)).toThrow(
      /safe-integer/,
    );
    expect(() => startOfDayWithOffset(9e15)).toThrow(/Date range/);
    expect(() => dayKeyWithOffset(9_000_000_000_000_001)).toThrow();
    expect(() => weekdayWithOffset(Number.NaN)).toThrow();
    expect(() => parseDayKeyWithOffset("2026-05-02", Number.NaN)).toThrow(
      /offsetMinutes/,
    );
    expect(() => parseDayKeyWithOffset("2026-05-02", 900)).toThrow(
      /offsetMinutes/,
    );
  });

  it("parses year 0099 without Date.UTC two-digit-year mapping", () => {
    const expected = (() => {
      const d = new Date(0);
      d.setUTCHours(0, 0, 0, 0);
      d.setUTCFullYear(99, 1, 28);
      return d.getTime();
    })();
    expect(parseDayKeyWithOffset("0099-02-28", 0)).toBe(expected);
    expect(parseDayKeyWithOffset("0000-02-29", 0)).toBe(
      (() => {
        const d = new Date(0);
        d.setUTCHours(0, 0, 0, 0);
        d.setUTCFullYear(0, 1, 29);
        return d.getTime();
      })(),
    );
  });

  it("supports 24/7 and multi-day merged opening windows", () => {
    const hours247 = {
      0: { openMinute: 0, closeMinute: 1440 },
      1: { openMinute: 0, closeMinute: 1440 },
      2: { openMinute: 0, closeMinute: 1440 },
      3: { openMinute: 0, closeMinute: 1440 },
      4: { openMinute: 0, closeMinute: 1440 },
      5: { openMinute: 0, closeMinute: 1440 },
      6: { openMinute: 0, closeMinute: 1440 },
    };
    const threeDays = {
      startTime: at("2026-05-02", 12),
      endTime: at("2026-05-02", 12) + 3 * D,
    };
    expect(windowWithinOpeningHours(threeDays, hours247)).toBe(true);
    expect(
      checkWindowAvailability({
        candidate: threeDays,
        existing: [],
        openingHours: hours247,
      }).available,
    ).toBe(true);

    const weekend = {
      6: { openMinute: 0, closeMinute: 1440 },
      0: { openMinute: 0, closeMinute: 1440 },
    };
    expect(
      windowWithinOpeningHours(
        {
          startTime: at("2026-05-02", 12),
          endTime: at("2026-05-03", 12),
        },
        weekend,
      ),
    ).toBe(true);
    expect(
      windowWithinOpeningHours(
        {
          startTime: at("2026-05-02", 12),
          endTime: at("2026-05-04", 12),
        },
        weekend,
      ),
    ).toBe(false);
  });

  it("findEarliestSlot early-returns null with no hours or too-short openings", () => {
    const earliestStart = at("2026-05-04", 8);
    const latestEnd = at("2026-05-11", 0);
    expect(
      findEarliestSlot({
        earliestStart,
        latestEnd,
        durationMs: H,
        existing: [],
        openingHours: {},
      }),
    ).toBeNull();
    expect(
      findEarliestSlot({
        earliestStart,
        latestEnd,
        durationMs: H,
        existing: [],
        openingHours: { 1: null, 2: null },
      }),
    ).toBeNull();
    expect(
      findEarliestSlot({
        earliestStart,
        latestEnd,
        durationMs: 9 * H,
        existing: [],
        openingHours: {
          1: { openMinute: 9 * 60, closeMinute: 17 * 60 },
        },
      }),
    ).toBeNull();
  });

  it("rejects NaN optional params, bad weekdays, blackout keys, and invalid windows", () => {
    const candidate = {
      startTime: at("2026-05-04", 10),
      endTime: at("2026-05-04", 11),
    };
    expect(() =>
      checkWindowAvailability({
        candidate,
        existing: [],
        bufferMinutes: Number.NaN,
      }),
    ).toThrow(/bufferMinutes/);
    expect(() =>
      checkWindowAvailability({
        candidate,
        existing: [],
        availableDays: [7],
      }),
    ).toThrow(/availableDays/);
    expect(() =>
      checkWindowAvailability({
        candidate,
        existing: [],
        blackoutDayKeys: ["2026-02-30"],
      }),
    ).toThrow(/Invalid day key/);
    expect(() =>
      checkWindowAvailability({
        candidate,
        existing: [],
        openingHours: { 7: { openMinute: 0, closeMinute: 60 } },
      }),
    ).toThrow(/weekday/);
    expect(() =>
      checkWindowAvailability({
        candidate,
        existing: [{ startTime: 20, endTime: 10 }],
      }),
    ).toThrow(/existing windows/);
    expect(() =>
      evaluateBookingWindow({
        candidate,
        now: Number.NaN,
      }),
    ).toThrow(/now/);
    expect(() =>
      evaluateBookingWindow({
        candidate,
        now: at("2026-05-01", 0),
        minAdvanceMinutes: Number.NaN,
      }),
    ).toThrow(/minAdvanceMinutes/);
    expect(() =>
      findEarliestSlot({
        earliestStart: at("2026-05-04", 8),
        latestEnd: at("2026-05-05", 0),
        durationMs: H,
        existing: [],
        bufferMinutes: Number.NaN,
      }),
    ).toThrow(/bufferMinutes/);
    expect(() =>
      findEarliestSlot({
        earliestStart: at("2026-05-04", 8),
        latestEnd: at("2026-05-05", 0),
        durationMs: H,
        existing: [],
        quantifiedExisting: [
          {
            startTime: at("2026-05-04", 9),
            endTime: at("2026-05-04", 10),
            quantity: Number.NaN,
          },
        ],
      }),
    ).toThrow(/quantity/);
    expect(() =>
      findEarliestSlot({
        earliestStart: at("2026-05-04", 8),
        latestEnd: at("2026-05-05", 0),
        durationMs: H,
        existing: [],
        quantifiedExisting: [
          {
            startTime: at("2026-05-04", 10),
            endTime: at("2026-05-04", 9),
            quantity: 1,
          },
        ],
      }),
    ).toThrow(/quantified windows/);
  });

  it("validates recurrence rules identically for fixed and invalid inputs", () => {
    const base = {
      firstStartTime: at("2026-05-02", 9),
      firstEndTime: at("2026-05-02", 10),
    };
    expect(() =>
      expandRecurrence({
        ...base,
        rule: { freq: "monthly", interval: 1, byMonthDay: [1, 1] },
      }),
    ).toThrow(/duplicates/);
    expect(() =>
      expandRecurrence({
        ...base,
        rule: { freq: "yearly", interval: 1, byMonth: [], byMonthDay: [1] },
      }),
    ).toThrow(/byMonth must not be empty/);
    expect(() =>
      expandRecurrence({
        ...base,
        rule: { freq: "daily", interval: 1, until: Number.NaN },
      }),
    ).toThrow(/until/);
    expect(() =>
      expandRecurrence({
        ...base,
        rule: { freq: "daily", interval: 1, until: Number.POSITIVE_INFINITY },
      }),
    ).toThrow(/until/);
    expect(() =>
      expandRecurrence({
        ...base,
        rule: { freq: "bogus" as unknown as "daily", interval: 1 },
      }),
    ).toThrow(/Unknown recurrence freq/);
    expect(() =>
      expandRecurrence({
        ...base,
        rule: { freq: "daily", interval: 1, count: 2 },
        maxOccurrences: 0,
      }),
    ).toThrow(/maxOccurrences/);
    expect(() =>
      expandRecurrence({
        ...base,
        rule: { freq: "weekly", interval: 1, byWeekday: [1, 1], count: 2 },
      }),
    ).toThrow(/duplicates/);
  });
});

describe("zonedTime review hardening", () => {
  it("validates onGap/onAmbiguous enums and wall fields", () => {
    const wall = {
      year: 2026,
      month: 5,
      day: 2,
      hour: 9,
      minute: 0,
      second: 0,
    };
    expect(() =>
      wallTimeToEpoch(wall, "UTC", {
        onGap: "bad" as unknown as "reject",
      }),
    ).toThrow(/onGap/);
    expect(() =>
      wallTimeToEpoch(wall, "UTC", {
        onAmbiguous: "bad" as unknown as "earlier",
      }),
    ).toThrow(/onAmbiguous/);
    expect(() => wallTimeToEpoch({ ...wall, month: 13 }, "UTC")).toThrow(
      /wall month/,
    );
    expect(() =>
      wallTimeToEpoch({ ...wall, month: 2, day: 31 }, "UTC"),
    ).toThrow(/wall day/);
    expect(() => getTimezoneOffsetMinutes(Number.NaN, "UTC")).toThrow(
      /timestamp/,
    );
  });

  it("enforces shared recurrence validation in expandRecurrenceZoned", () => {
    const first = wallTimeToEpoch(
      { year: 2026, month: 5, day: 2, hour: 9, minute: 0, second: 0 },
      "America/New_York",
    ).epochMs;
    const base = {
      firstStartTime: first,
      firstEndTime: first + H,
      timeZone: "America/New_York",
    };
    expect(() =>
      expandRecurrenceZoned({
        ...base,
        rule: { freq: "monthly", interval: 1, byMonthDay: [1, 1] },
      }),
    ).toThrow(/duplicates/);
    expect(() =>
      expandRecurrenceZoned({
        ...base,
        rule: { freq: "yearly", interval: 1, byMonth: [], byMonthDay: [1] },
      }),
    ).toThrow(/byMonth must not be empty/);
    expect(() =>
      expandRecurrenceZoned({
        ...base,
        rule: { freq: "daily", interval: 1, until: Number.NaN },
      }),
    ).toThrow(/until/);
    expect(() =>
      expandRecurrenceZoned({
        ...base,
        rule: { freq: "bogus" as unknown as "daily", interval: 1 },
      }),
    ).toThrow(/Unknown recurrence freq/);
    expect(() =>
      expandRecurrenceZoned({
        ...base,
        rule: { freq: "daily", interval: 1, count: 2 },
        maxOccurrences: 0,
      }),
    ).toThrow(/maxOccurrences/);
  });

  it("dedupes/sorts skipped-day collisions (Pacific/Apia 2011-12-30)", () => {
    const first = wallTimeToEpoch(
      { year: 2011, month: 12, day: 28, hour: 9, minute: 0, second: 0 },
      "Pacific/Apia",
    ).epochMs;
    const occ = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 4 },
      firstStartTime: first,
      firstEndTime: first + H,
      timeZone: "Pacific/Apia",
    });
    const starts = occ.map((o) => o.startTime);
    expect(occ).toHaveLength(4);
    expect(new Set(starts).size).toBe(4);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i]).toBeGreaterThan(starts[i - 1] as number);
    }
    expect(wallPartsAt(starts[0] as number, "Pacific/Apia")).toMatchObject({
      year: 2011,
      month: 12,
      day: 28,
      hour: 9,
    });
  });
});
