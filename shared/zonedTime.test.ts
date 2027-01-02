import { TZDate } from "@date-fns/tz";
import { describe, expect, it } from "vitest";
import {
  applyQuietHoursZoned,
  expandRecurrenceZoned,
  wallPartsAt,
  wallTimeToEpoch,
  zonedDayBounds,
} from "./zonedTime";

const H = 3_600_000;
function utc(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`invalid ISO timestamp: ${iso}`);
  return ms;
}
const wall = (
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
) => ({ year, month, day, hour, minute, second });

describe("zonedDayBounds", () => {
  it("Asia/Manila fixed +08:00 day boundaries", () => {
    const bounds = zonedDayBounds(
      "Asia/Manila",
      utc("2026-03-15T04:34:56.789Z"),
    );
    expect(bounds).toEqual({
      startMs: utc("2026-03-14T16:00:00.000Z"),
      endMs: utc("2026-03-15T16:00:00.000Z"),
    });
    expect(bounds.endMs - bounds.startMs).toBe(24 * H);
    expect(wallPartsAt(bounds.startMs, "Asia/Manila")).toEqual(
      wall(2026, 3, 15),
    );
  });
  it("UTC day boundaries and exact-midnight boundary ownership", () => {
    const bounds = zonedDayBounds("UTC", utc("2026-03-15T12:34:56.789Z"));
    expect(bounds).toEqual({
      startMs: utc("2026-03-15T00:00:00.000Z"),
      endMs: utc("2026-03-16T00:00:00.000Z"),
    });
    expect(zonedDayBounds("UTC", utc("2026-03-16T00:00:00.000Z"))).toEqual({
      startMs: utc("2026-03-16T00:00:00.000Z"),
      endMs: utc("2026-03-17T00:00:00.000Z"),
    });
    expect(zonedDayBounds("UTC", utc("2026-03-15T23:59:59.999Z"))).toEqual(
      bounds,
    );
  });
  it("America/New_York spring-forward is a 23-hour day", () => {
    const bounds = zonedDayBounds(
      "America/New_York",
      utc("2026-03-08T16:00:00.000Z"),
    );
    expect(bounds).toEqual({
      startMs: utc("2026-03-08T05:00:00.000Z"),
      endMs: utc("2026-03-09T04:00:00.000Z"),
    });
    expect(bounds.endMs - bounds.startMs).toBe(23 * H);
    for (const iso of [
      "2026-03-08T06:30:00.000Z",
      "2026-03-08T08:30:00.000Z",
    ]) {
      expect(zonedDayBounds("America/New_York", utc(iso))).toEqual(bounds);
    }
  });
  it("America/New_York fall-back is a 25-hour day", () => {
    const bounds = zonedDayBounds(
      "America/New_York",
      utc("2026-11-01T17:00:00.000Z"),
    );
    expect(bounds).toEqual({
      startMs: utc("2026-11-01T04:00:00.000Z"),
      endMs: utc("2026-11-02T05:00:00.000Z"),
    });
    expect(bounds.endMs - bounds.startMs).toBe(25 * H);
    for (const iso of [
      "2026-11-01T05:30:00.000Z",
      "2026-11-01T06:30:00.000Z",
    ]) {
      expect(zonedDayBounds("America/New_York", utc(iso))).toEqual(bounds);
    }
  });
  it("America/Santiago 2026-09-06 midnight transition starts at 01:00 local (23-hour day)", () => {
    const ts = utc("2026-09-06T12:00:00.000Z");
    const bounds = zonedDayBounds("America/Santiago", ts);
    expect(wallPartsAt(bounds.startMs, "America/Santiago")).toEqual(
      wall(2026, 9, 6, 1),
    );
    expect(bounds.endMs - bounds.startMs).toBe(23 * H);
  });
  it("rejects non-finite timestamps", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => zonedDayBounds("UTC", bad)).toThrow(
        /safe-integer epoch-ms timestamp within Date range/,
      );
    }
  });
});

describe("wallTimeToEpoch east-zone DST (H1)", () => {
  it("Pacific/Chatham valid wall before the gap resolves exact at +12:45", () => {
    const w = wall(2026, 9, 27, 2, 30);
    const expected = utc("2026-09-26T13:45:00.000Z");
    expect(wallTimeToEpoch(w, "Pacific/Chatham")).toBe(expected);
    expect(
      wallTimeToEpoch(w, "Pacific/Chatham", { onGap: "shift-forward" }),
    ).toBe(expected);
  });
  it("Pacific/Auckland gap walls shift by the gap duration, preserving minutes past gap start", () => {
    for (const [minute, iso] of [
      [0, "2026-09-26T14:00:00.000Z"],
      [30, "2026-09-26T14:30:00.000Z"],
      [59, "2026-09-26T14:59:00.000Z"],
    ] as const) {
      const w = wall(2026, 9, 27, 2, minute);
      expect(() => wallTimeToEpoch(w, "Pacific/Auckland")).toThrow(
        /Nonexistent/,
      );
      expect(
        wallTimeToEpoch(w, "Pacific/Auckland", { onGap: "shift-forward" }),
      ).toBe(utc(iso));
    }
  });
  it("Auckland daily recurrence across the gap shifts instead of throwing", () => {
    const first = wallTimeToEpoch(wall(2026, 9, 26, 2, 30), "Pacific/Auckland");
    const occ = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 3 },
      firstStartTime: first,
      firstEndTime: first + H,
      timeZone: "Pacific/Auckland",
    });
    expect(occ.map((o) => o.startTime)).toEqual([
      utc("2026-09-25T14:30:00.000Z"),
      utc("2026-09-26T14:30:00.000Z"),
      utc("2026-09-27T13:30:00.000Z"),
    ]);
  });
  it("Auckland quiet hours ending in the gap defer to the gap-shifted end, not tomorrow", () => {
    expect(
      applyQuietHoursZoned(utc("2026-09-26T13:00:00.000Z"), {
        startMinuteOfDay: 22 * 60,
        endMinuteOfDay: 2 * 60 + 30,
        timeZone: "Pacific/Auckland",
      }),
    ).toBe(utc("2026-09-26T14:30:00.000Z"));
  });
});

describe("expandRecurrenceZoned fold-aware anchor (M2)", () => {
  const anchor = utc("2026-11-01T06:30:00.000Z");
  it("preserves a later-fold anchor in a daily series", () => {
    const occ = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 3 },
      firstStartTime: anchor,
      firstEndTime: anchor + H,
      timeZone: "America/New_York",
    });
    expect(occ.map((o) => o.startTime)).toEqual([
      utc("2026-11-01T06:30:00.000Z"),
      utc("2026-11-02T06:30:00.000Z"),
      utc("2026-11-03T06:30:00.000Z"),
    ]);
  });
  it("weekly count=1 probe returns the later-fold anchor itself", () => {
    const occ = expandRecurrenceZoned({
      rule: { freq: "weekly", interval: 1, byWeekday: [0], count: 1 },
      firstStartTime: anchor,
      firstEndTime: anchor + H,
      timeZone: "America/New_York",
    });
    expect(occ.map((o) => o.startTime)).toEqual([anchor]);
  });
});

describe("applyQuietHoursZoned validation (M5 residue)", () => {
  it("rejects startMinuteOfDay === endMinuteOfDay", () => {
    expect(() =>
      applyQuietHoursZoned(utc("2026-11-01T06:30:00.000Z"), {
        startMinuteOfDay: 22 * 60,
        endMinuteOfDay: 22 * 60,
        timeZone: "America/New_York",
      }),
    ).toThrow(/must differ/);
    expect(() =>
      applyQuietHoursZoned(0, {
        startMinuteOfDay: 0,
        endMinuteOfDay: 0,
        timeZone: "UTC",
      }),
    ).toThrow(/must differ/);
  });
});

describe("invalid timeZone fails closed", () => {
  const invalid = "Invalid/Zone";
  it("wallPartsAt throws RangeError on an invalid timeZone", () => {
    expect(() => wallPartsAt(0, invalid)).toThrow(RangeError);
  });
  it("zonedDayBounds throws RangeError on an invalid timeZone", () => {
    expect(() => zonedDayBounds(invalid, 0)).toThrow(RangeError);
  });
  it("wallTimeToEpoch throws RangeError on an invalid timeZone", () => {
    expect(() => wallTimeToEpoch(wall(2026, 1, 1, 12), invalid)).toThrow(
      RangeError,
    );
  });
  it("applyQuietHoursZoned throws RangeError instead of silently skipping", () => {
    expect(() =>
      applyQuietHoursZoned(0, {
        startMinuteOfDay: 0,
        endMinuteOfDay: 60,
        timeZone: invalid,
      }),
    ).toThrow(RangeError);
  });
});

describe("early years round-trip", () => {
  it("wallTimeToEpoch round-trips year 50 instead of mapping to 1950", () => {
    for (const timeZone of ["UTC", "America/New_York"]) {
      const w = wall(50, 6, 15, 12);
      const epochMs = wallTimeToEpoch(w, timeZone);
      expect(wallPartsAt(epochMs, timeZone)).toEqual(w);
      expect(new TZDate(epochMs, timeZone).getFullYear()).toBe(50);
    }
  });
});
