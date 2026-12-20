import { describe, expect, it } from "vitest";
import {
  canAccept,
  checkWindowAvailability,
  expandRecurrence,
  hasBlackoutOverlap,
  remainingCapacity,
  windowWithinOpeningHours,
} from "./index";
import { labDayKey, parseLabDayKey } from "./presets/fablab/index";

const H = 3600_000;
const at = (dayKey: string, hour: number) => parseLabDayKey(dayKey) + hour * H;

describe("recurrence", () => {
  it("daily every 2 days with count", () => {
    const occ = expandRecurrence({
      rule: { freq: "daily", interval: 2, count: 3 },
      firstStartTime: at("2026-05-02", 9),
      firstEndTime: at("2026-05-02", 11),
    });
    expect(occ.map((o) => labDayKey(o.startTime))).toEqual([
      "2026-05-02",
      "2026-05-04",
      "2026-05-06",
    ]);
    const first = occ[0];
    expect(first).toBeDefined();
    expect(first?.endTime).toBe((first?.startTime ?? 0) + 2 * H);
  });

  it("weekly Mon/Wed anchored at first occurrence (skips earlier days in first week)", () => {
    const occ = expandRecurrence({
      rule: { freq: "weekly", interval: 1, byWeekday: [1, 3], count: 4 },
      firstStartTime: at("2026-05-06", 9), // Wednesday
      firstEndTime: at("2026-05-06", 10),
    });
    expect(occ.map((o) => labDayKey(o.startTime))).toEqual([
      "2026-05-06",
      "2026-05-11",
      "2026-05-13",
      "2026-05-18",
    ]);
  });

  it("weekly interval 2", () => {
    const occ = expandRecurrence({
      rule: { freq: "weekly", interval: 2, byWeekday: [3], count: 2 },
      firstStartTime: at("2026-05-06", 9),
      firstEndTime: at("2026-05-06", 10),
    });
    expect(occ.map((o) => labDayKey(o.startTime))).toEqual([
      "2026-05-06",
      "2026-05-20",
    ]);
  });

  it("monthly by month-day incl. last day (-1)", () => {
    const occ = expandRecurrence({
      rule: { freq: "monthly", interval: 1, byMonthDay: [15, -1], count: 3 },
      firstStartTime: at("2026-05-15", 9),
      firstEndTime: at("2026-05-15", 10),
    });
    expect(occ.map((o) => labDayKey(o.startTime))).toEqual([
      "2026-05-15",
      "2026-05-31",
      "2026-06-15",
    ]);
  });

  it("until is inclusive; exdates are removed after count applies; range filters", () => {
    const until = expandRecurrence({
      rule: { freq: "daily", interval: 1, until: at("2026-05-04", 9) },
      firstStartTime: at("2026-05-02", 9),
      firstEndTime: at("2026-05-02", 10),
    });
    expect(until).toHaveLength(3);

    const ex = expandRecurrence({
      rule: {
        freq: "daily",
        interval: 1,
        count: 3,
        exdates: [at("2026-05-03", 9)],
      },
      firstStartTime: at("2026-05-02", 9),
      firstEndTime: at("2026-05-02", 10),
    });
    expect(ex.map((o) => labDayKey(o.startTime))).toEqual([
      "2026-05-02",
      "2026-05-04",
    ]);

    const ranged = expandRecurrence({
      rule: { freq: "daily", interval: 1 },
      firstStartTime: at("2026-05-02", 9),
      firstEndTime: at("2026-05-02", 10),
      rangeStart: at("2026-05-04", 0),
      rangeEndExclusive: at("2026-05-06", 0),
    });
    expect(ranged.map((o) => labDayKey(o.startTime))).toEqual([
      "2026-05-04",
      "2026-05-05",
    ]);
  });

  it("rejects invalid rules and windows", () => {
    expect(() =>
      expandRecurrence({
        rule: { freq: "weekly", interval: 1, byWeekday: [] },
        firstStartTime: at("2026-05-02", 9),
        firstEndTime: at("2026-05-02", 10),
      }),
    ).toThrow(/empty/);
    expect(() =>
      expandRecurrence({
        rule: { freq: "daily", interval: 0 },
        firstStartTime: at("2026-05-02", 9),
        firstEndTime: at("2026-05-02", 10),
      }),
    ).toThrow(/positive integer/);
    expect(() =>
      expandRecurrence({
        rule: { freq: "daily", interval: 1 },
        firstStartTime: at("2026-05-02", 10),
        firstEndTime: at("2026-05-02", 9),
      }),
    ).toThrow(/start < end/);
  });
});

describe("opening hours / blackouts / buffers / capacity", () => {
  const satHours = { 6: { openMinute: 9 * 60, closeMinute: 17 * 60 } };

  it("windowWithinOpeningHours", () => {
    expect(
      windowWithinOpeningHours(
        { startTime: at("2026-05-02", 10), endTime: at("2026-05-02", 12) },
        satHours,
      ),
    ).toBe(true);
    expect(
      windowWithinOpeningHours(
        { startTime: at("2026-05-02", 8), endTime: at("2026-05-02", 10) },
        satHours,
      ),
    ).toBe(false);
    expect(
      windowWithinOpeningHours(
        { startTime: at("2026-05-03", 10), endTime: at("2026-05-03", 12) },
        satHours,
      ),
    ).toBe(false); // Sunday closed
    expect(
      windowWithinOpeningHours(
        { startTime: at("2026-05-02", 16), endTime: at("2026-05-03", 10) },
        satHours,
      ),
    ).toBe(false); // crosses midnight
  });

  it("blackout overlap across days", () => {
    expect(
      hasBlackoutOverlap(
        { startTime: at("2026-05-02", 10), endTime: at("2026-05-04", 10) },
        ["2026-05-03"],
      ),
    ).toBe(true);
    expect(
      hasBlackoutOverlap(
        { startTime: at("2026-05-02", 10), endTime: at("2026-05-02", 12) },
        ["2026-05-03"],
      ),
    ).toBe(false);
  });

  it("checkWindowAvailability combines reasons deterministically", () => {
    const existing = [
      { startTime: at("2026-05-02", 13), endTime: at("2026-05-02", 14) },
    ];
    const ok = checkWindowAvailability({
      candidate: {
        startTime: at("2026-05-02", 10),
        endTime: at("2026-05-02", 11),
      },
      existing,
      openingHours: satHours,
      availableDays: [6],
    });
    expect(ok).toEqual({ available: true, reasons: [] });

    const buffered = checkWindowAvailability({
      candidate: {
        startTime: at("2026-05-02", 11),
        endTime: at("2026-05-02", 12),
      },
      existing,
      bufferMinutes: 61, // 11:00+61m reaches into 13:00 window
      openingHours: satHours,
    });
    expect(buffered).toEqual({ available: false, reasons: ["overlap"] });

    const multi = checkWindowAvailability({
      candidate: {
        startTime: at("2026-05-03", 10),
        endTime: at("2026-05-03", 11),
      }, // Sunday
      existing: [],
      openingHours: satHours,
      availableDays: [6],
      blackoutDayKeys: ["2026-05-03"],
    });
    expect(multi.available).toBe(false);
    expect(multi.reasons).toEqual([
      "weekday-not-allowed",
      "blackout",
      "outside-opening-hours",
    ]);
  });

  it("capacity: 0 is closed, never negative remaining", () => {
    expect(canAccept(0, 0)).toBe(false);
    expect(canAccept(2, 1)).toBe(true);
    expect(canAccept(2, 2)).toBe(false);
    expect(canAccept(5, 3, 3)).toBe(false);
    expect(remainingCapacity(2, 5)).toBe(0);
    expect(() => canAccept(-1, 0)).toThrow(/capacity/);
  });
});
