import { describe, expect, it } from "vitest";
import {
  applyQuietHoursZoned,
  expandRecurrenceZoned,
  getTimezoneOffsetMinutes,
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

describe("zonedDayBounds", () => {
  it("Asia/Manila fixed +08:00 day boundaries", () => {
    // 2026-03-15 12:34:56.789 local (UTC+8) = 04:34:56.789Z
    const bounds = zonedDayBounds(
      "Asia/Manila",
      utc("2026-03-15T04:34:56.789Z"),
    );
    expect(bounds.startMs).toBe(utc("2026-03-14T16:00:00.000Z"));
    expect(bounds.endMs).toBe(utc("2026-03-15T16:00:00.000Z"));
    expect(bounds.endMs - bounds.startMs).toBe(24 * H);
    expect(wallPartsAt(bounds.startMs, "Asia/Manila")).toMatchObject({
      year: 2026,
      month: 3,
      day: 15,
      hour: 0,
      minute: 0,
      second: 0,
    });
    expect(getTimezoneOffsetMinutes(bounds.startMs, "Asia/Manila")).toBe(480);
  });

  it("UTC day boundaries and exact-midnight boundary ownership", () => {
    const bounds = zonedDayBounds("UTC", utc("2026-03-15T12:34:56.789Z"));
    expect(bounds).toEqual({
      startMs: utc("2026-03-15T00:00:00.000Z"),
      endMs: utc("2026-03-16T00:00:00.000Z"),
    });

    // Exactly local midnight belongs to the new day.
    const atMidnight = zonedDayBounds("UTC", utc("2026-03-16T00:00:00.000Z"));
    expect(atMidnight).toEqual({
      startMs: utc("2026-03-16T00:00:00.000Z"),
      endMs: utc("2026-03-17T00:00:00.000Z"),
    });

    // One millisecond before midnight belongs to the previous day.
    const beforeMidnight = zonedDayBounds(
      "UTC",
      utc("2026-03-15T23:59:59.999Z"),
    );
    expect(beforeMidnight).toEqual(bounds);
  });

  it("America/New_York spring-forward is a 23-hour day", () => {
    // 2026 DST starts Sunday March 8 at 02:00 EST -> 03:00 EDT.
    const noon = utc("2026-03-08T16:00:00.000Z"); // 12:00 EDT
    const bounds = zonedDayBounds("America/New_York", noon);
    expect(bounds.startMs).toBe(utc("2026-03-08T05:00:00.000Z"));
    expect(bounds.endMs).toBe(utc("2026-03-09T04:00:00.000Z"));
    expect(bounds.endMs - bounds.startMs).toBe(23 * H);

    // Both sides of the local 01:30/03:30 transition share the same bounds.
    expect(
      zonedDayBounds("America/New_York", utc("2026-03-08T06:30:00.000Z")),
    ).toEqual(bounds);
    expect(
      zonedDayBounds("America/New_York", utc("2026-03-08T08:30:00.000Z")),
    ).toEqual(bounds);
  });

  it("America/New_York fall-back is a 25-hour day", () => {
    // 2026 DST ends Sunday November 1 at 02:00 EDT -> 01:00 EST.
    const noon = utc("2026-11-01T17:00:00.000Z"); // 12:00 EST
    const bounds = zonedDayBounds("America/New_York", noon);
    expect(bounds.startMs).toBe(utc("2026-11-01T04:00:00.000Z"));
    expect(bounds.endMs).toBe(utc("2026-11-02T05:00:00.000Z"));
    expect(bounds.endMs - bounds.startMs).toBe(25 * H);

    // The repeated 01:30 hour (EDT then EST) resolves into the same day.
    expect(
      zonedDayBounds("America/New_York", utc("2026-11-01T05:30:00.000Z")),
    ).toEqual(bounds);
    expect(
      zonedDayBounds("America/New_York", utc("2026-11-01T06:30:00.000Z")),
    ).toEqual(bounds);
  });

  it("rejects non-finite timestamps", () => {
    expect(() => zonedDayBounds("UTC", Number.NaN)).toThrow(/finite/);
    expect(() => zonedDayBounds("UTC", Number.POSITIVE_INFINITY)).toThrow(
      /finite/,
    );
  });
});

describe("wallTimeToEpoch east-zone DST (H1)", () => {
  it("Pacific/Chatham valid wall before the gap resolves exact at +12:45", () => {
    // Gap is 02:45-03:45 on 2026-09-27; 02:30 is valid standard time.
    const wall = {
      year: 2026,
      month: 9,
      day: 27,
      hour: 2,
      minute: 30,
      second: 0,
    };
    const expected = utc("2026-09-26T13:45:00.000Z");
    expect(wallTimeToEpoch(wall, "Pacific/Chatham")).toEqual({
      epochMs: expected,
      resolution: "exact",
    });
    expect(
      wallTimeToEpoch(wall, "Pacific/Chatham", { onGap: "shift-forward" }),
    ).toEqual({ epochMs: expected, resolution: "exact" });
  });

  it("Pacific/Auckland gap walls shift by the gap duration, preserving minutes past gap start", () => {
    // Gap is 02:00-03:00 on 2026-09-27 (+12 -> +13); shift-by-gap:
    // 02:00/02:30/02:59 -> 03:00/03:30/03:59 NZDT.
    for (const [minute, expectedIso] of [
      [0, "2026-09-26T14:00:00.000Z"],
      [30, "2026-09-26T14:30:00.000Z"],
      [59, "2026-09-26T14:59:00.000Z"],
    ] as const) {
      const wall = {
        year: 2026,
        month: 9,
        day: 27,
        hour: 2,
        minute,
        second: 0,
      };
      expect(() => wallTimeToEpoch(wall, "Pacific/Auckland")).toThrow(
        /Nonexistent/,
      );
      expect(
        wallTimeToEpoch(wall, "Pacific/Auckland", {
          onGap: "shift-forward",
        }),
      ).toEqual({
        epochMs: utc(expectedIso),
        resolution: "gap-shifted",
      });
    }
  });

  it("Pacific/Auckland fall-back wall returns both folds per policy; reject throws", () => {
    const wall = {
      year: 2026,
      month: 4,
      day: 5,
      hour: 2,
      minute: 30,
      second: 0,
    };
    expect(wallTimeToEpoch(wall, "Pacific/Auckland")).toEqual({
      epochMs: utc("2026-04-04T13:30:00.000Z"),
      resolution: "ambiguous-earlier",
    });
    expect(
      wallTimeToEpoch(wall, "Pacific/Auckland", { onAmbiguous: "earlier" }),
    ).toEqual({
      epochMs: utc("2026-04-04T13:30:00.000Z"),
      resolution: "ambiguous-earlier",
    });
    expect(
      wallTimeToEpoch(wall, "Pacific/Auckland", { onAmbiguous: "later" }),
    ).toEqual({
      epochMs: utc("2026-04-04T14:30:00.000Z"),
      resolution: "ambiguous-later",
    });
    expect(() =>
      wallTimeToEpoch(wall, "Pacific/Auckland", { onAmbiguous: "reject" }),
    ).toThrow(/Ambiguous/);
  });

  it("Pacific/Chatham fall-back wall returns both folds per policy; reject throws", () => {
    const wall = {
      year: 2026,
      month: 4,
      day: 5,
      hour: 3,
      minute: 15,
      second: 0,
    };
    expect(wallTimeToEpoch(wall, "Pacific/Chatham")).toEqual({
      epochMs: utc("2026-04-04T13:30:00.000Z"),
      resolution: "ambiguous-earlier",
    });
    expect(
      wallTimeToEpoch(wall, "Pacific/Chatham", { onAmbiguous: "later" }),
    ).toEqual({
      epochMs: utc("2026-04-04T14:30:00.000Z"),
      resolution: "ambiguous-later",
    });
    expect(() =>
      wallTimeToEpoch(wall, "Pacific/Chatham", { onAmbiguous: "reject" }),
    ).toThrow(/Ambiguous/);
  });

  it("Auckland daily recurrence across the gap shifts instead of throwing", () => {
    const first = wallTimeToEpoch(
      { year: 2026, month: 9, day: 26, hour: 2, minute: 30, second: 0 },
      "Pacific/Auckland",
    ).epochMs;
    const occ = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 3 },
      firstStartTime: first,
      firstEndTime: first + H,
      timeZone: "Pacific/Auckland",
    });
    expect(occ.map((o) => o.startTime)).toEqual([
      utc("2026-09-25T14:30:00.000Z"), // Sep 26 02:30 NZST
      utc("2026-09-26T14:30:00.000Z"), // Sep 27 gap -> 03:30 NZDT
      utc("2026-09-27T13:30:00.000Z"), // Sep 28 02:30 NZDT
    ]);
  });

  it("Auckland quiet hours ending in the gap defer to the gap-shifted end, not tomorrow", () => {
    // 2026-09-26T13:00Z is 01:00 NZST on spring-forward day; quiet
    // 22:00-02:30 ends 02:30 (in gap) -> shifted to 03:30 NZDT.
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
  // 2026-11-01T06:30Z is the second (EST) 01:30 in America/New_York.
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
      wallTimeToEpoch(
        { year: 2026, month: 5, day: 2, hour: 9, minute: 0, second: 0 },
        "America/New_York",
      ).epochMs + 500;
    const exdateMay3 = wallTimeToEpoch(
      { year: 2026, month: 5, day: 3, hour: 9, minute: 0, second: 0 },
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
