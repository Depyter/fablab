import { describe, expect, it } from "vitest";
import {
  applyQuietHoursZoned,
  expandRecurrenceZoned,
  getTimezoneOffsetMinutes,
  wallPartsAt,
  wallTimeToEpoch,
  zonedDayBounds,
  zonedDayStart,
  zoneFormatterCacheSize,
} from "./zonedTime";

const H = 3_600_000;
function utc(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`invalid ISO timestamp: ${iso}`);
  return ms;
}
/** Epoch ms for a UTC wall time via setUTCFullYear (no 0-99 Date.UTC trap). */
function utcEpoch(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  const d = new Date(0);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, 0);
  return d.getTime();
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
    expect(getTimezoneOffsetMinutes(bounds.startMs, "Asia/Manila")).toBe(480);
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
    const expected = {
      epochMs: utc("2026-09-26T13:45:00.000Z"),
      resolution: "exact",
    };
    expect(wallTimeToEpoch(w, "Pacific/Chatham")).toEqual(expected);
    expect(
      wallTimeToEpoch(w, "Pacific/Chatham", { onGap: "shift-forward" }),
    ).toEqual(expected);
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
      ).toEqual({ epochMs: utc(iso), resolution: "gap-shifted" });
    }
  });
  it("Pacific/Auckland fall-back wall returns both folds per policy; reject throws", () => {
    const w = wall(2026, 4, 5, 2, 30);
    const earlier = {
      epochMs: utc("2026-04-04T13:30:00.000Z"),
      resolution: "ambiguous-earlier",
    };
    const later = {
      epochMs: utc("2026-04-04T14:30:00.000Z"),
      resolution: "ambiguous-later",
    };
    expect(wallTimeToEpoch(w, "Pacific/Auckland")).toEqual(earlier);
    expect(
      wallTimeToEpoch(w, "Pacific/Auckland", { onAmbiguous: "earlier" }),
    ).toEqual(earlier);
    expect(
      wallTimeToEpoch(w, "Pacific/Auckland", { onAmbiguous: "later" }),
    ).toEqual(later);
    expect(() =>
      wallTimeToEpoch(w, "Pacific/Auckland", { onAmbiguous: "reject" }),
    ).toThrow(/Ambiguous/);
  });
  it("Pacific/Chatham fall-back wall returns both folds per policy; reject throws", () => {
    const w = wall(2026, 4, 5, 3, 15);
    expect(wallTimeToEpoch(w, "Pacific/Chatham")).toEqual({
      epochMs: utc("2026-04-04T13:30:00.000Z"),
      resolution: "ambiguous-earlier",
    });
    expect(
      wallTimeToEpoch(w, "Pacific/Chatham", { onAmbiguous: "later" }),
    ).toEqual({
      epochMs: utc("2026-04-04T14:30:00.000Z"),
      resolution: "ambiguous-later",
    });
    expect(() =>
      wallTimeToEpoch(w, "Pacific/Chatham", { onAmbiguous: "reject" }),
    ).toThrow(/Ambiguous/);
  });
  it("Auckland daily recurrence across the gap shifts instead of throwing", () => {
    const first = wallTimeToEpoch(
      wall(2026, 9, 26, 2, 30),
      "Pacific/Auckland",
    ).epochMs;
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
describe("expandRecurrenceZoned exdate millisecond tolerance (L5)", () => {
  it("excludes a .500 occurrence by its second-precision (.000) exdate", () => {
    const first =
      wallTimeToEpoch(wall(2026, 5, 2, 9), "America/New_York").epochMs + 500;
    const exdateMay3 = wallTimeToEpoch(
      wall(2026, 5, 3, 9),
      "America/New_York",
    ).epochMs;
    expect(exdateMay3 % 1000).toBe(0);
    const occ = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 3, exdates: [exdateMay3] },
      firstStartTime: first,
      firstEndTime: first + H,
      timeZone: "America/New_York",
    });
    expect(occ.map((o) => o.startTime)).toEqual([
      utc("2026-05-02T13:00:00.500Z"),
      utc("2026-05-04T13:00:00.500Z"),
    ]);
  });
});
describe("era handling for year 0 / BC years (L1)", () => {
  it("wallPartsAt converts BC years to astronomical years, AD unchanged", () => {
    const midday = wall(0, 6, 15, 12);
    expect(wallPartsAt(utcEpoch(0, 6, 15, 12), "UTC")).toEqual(midday);
    expect(wallPartsAt(utcEpoch(-43, 6, 15, 12), "UTC")).toEqual(
      wall(-43, 6, 15, 12),
    );
    expect(wallPartsAt(utcEpoch(1, 6, 15, 12), "UTC").year).toBe(1);
  });
  it("zonedDayBounds contains the input for years 0 and -43", () => {
    for (const year of [0, -43]) {
      for (const timeZone of ["UTC", "Europe/Warsaw"]) {
        const ts = utcEpoch(year, 6, 15, 12);
        const bounds = zonedDayBounds(timeZone, ts);
        expect(bounds.startMs).toBeLessThanOrEqual(ts);
        expect(ts).toBeLessThan(bounds.endMs);
        expect(wallPartsAt(bounds.startMs, timeZone)).toEqual(
          wall(year, 6, 15),
        );
        expect(wallPartsAt(bounds.endMs, timeZone)).toEqual(wall(year, 6, 16));
      }
    }
  });
  it("wallTimeToEpoch round-trips years 0 and -43 in UTC", () => {
    for (const year of [0, -43]) {
      const w = wall(year, 6, 15, 12, 34, 56);
      const result = wallTimeToEpoch(w, "UTC");
      expect(result).toEqual({
        epochMs: utcEpoch(year, 6, 15, 12, 34, 56),
        resolution: "exact",
      });
      expect(wallPartsAt(result.epochMs, "UTC")).toEqual(w);
    }
  });
  it("wallTimeToEpoch round-trips years 0 and -43 in a DST zone (Europe/Warsaw)", () => {
    for (const year of [0, -43]) {
      const epoch = utcEpoch(year, 6, 15, 12);
      const w = wallPartsAt(epoch, "Europe/Warsaw");
      expect(w).toEqual(wall(year, 6, 15, 13, 24, 0));
      expect(wallTimeToEpoch(w, "Europe/Warsaw")).toEqual({
        epochMs: epoch,
        resolution: "exact",
      });
    }
  });
  it("quiet hours in year 26 do not trap to 1926 (Date.UTC 0-99)", () => {
    const ts = utcEpoch(26, 6, 15, 23);
    const result = applyQuietHoursZoned(ts, {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 6 * 60,
      timeZone: "UTC",
    });
    expect(result).toBe(utcEpoch(26, 6, 16, 6));
    expect(wallPartsAt(result, "UTC")).toEqual(wall(26, 6, 16, 6));
  });
});
describe("formatter cache bound (L9)", () => {
  it("bounds the cache at 256 entries after >256 distinct zones and stays correct", () => {
    const zones = Intl.supportedValuesOf("timeZone");
    expect(zones.length).toBeGreaterThan(256);
    const probe = utc("2026-03-15T04:34:56.000Z");
    for (const zone of zones.slice(0, 300)) wallPartsAt(probe, zone);
    expect(zoneFormatterCacheSize()).toBeLessThanOrEqual(256);
    expect(wallPartsAt(probe, "Asia/Manila")).toEqual(
      wall(2026, 3, 15, 12, 34, 56),
    );
    const lastZone = zones[299];
    if (!lastZone) throw new Error("expected at least 300 supported zones");
    const fresh = new Intl.DateTimeFormat("en-US", {
      timeZone: lastZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const freshParts = fresh.formatToParts(new Date(probe));
    const get = (type: string) =>
      Number(freshParts.find((p) => p.type === type)?.value);
    expect(wallPartsAt(probe, lastZone)).toEqual({
      year: get("year"),
      month: get("month"),
      day: get("day"),
      hour: get("hour") % 24,
      minute: get("minute"),
      second: get("second"),
    });
  });
  it("invalid zones throw repeatedly and do not grow the cache", () => {
    const before = zoneFormatterCacheSize();
    for (let i = 0; i < 3; i++) {
      expect(() => wallPartsAt(0, "Invalid/Zone")).toThrow(/Invalid time zone/);
    }
    expect(zoneFormatterCacheSize()).toBe(before);
  });
});
describe("zonedDayStart on a midnight-transition spring day (L10)", () => {
  it("America/Santiago 2026-09-06 starts at 01:00 local (23-hour day)", () => {
    const ts = utc("2026-09-06T12:00:00.000Z");
    const start = zonedDayStart(ts, "America/Santiago");
    expect(wallPartsAt(start, "America/Santiago")).toEqual(wall(2026, 9, 6, 1));
    const bounds = zonedDayBounds("America/Santiago", ts);
    expect(bounds.startMs).toBe(start);
    expect(bounds.endMs - bounds.startMs).toBe(23 * H);
  });
});
describe("sub-minute historical offsets: documented limitation (L2)", () => {
  it("pins current throw behaviour for Europe/London in 1840 (LMT -00:01:15)", () => {
    for (const w of [wall(1840, 6, 15, 12), wall(1840, 6, 15, 11, 58, 45)]) {
      expect(() => wallTimeToEpoch(w, "Europe/London")).toThrow(/Nonexistent/);
      expect(() =>
        wallTimeToEpoch(w, "Europe/London", { onGap: "shift-forward" }),
      ).toThrow(/Cannot resolve/);
    }
  });
  it("pins current throw behaviour for Africa/Monrovia in 1970 (LMT -00:44:30)", () => {
    expect(() =>
      wallTimeToEpoch(wall(1970, 6, 15, 12), "Africa/Monrovia"),
    ).toThrow(/Nonexistent/);
  });
});
