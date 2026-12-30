import { describe, expect, it } from "vitest";
import {
  addCalendarDays,
  type CalendarItemLike,
  calendarWeekDays,
  computeTimelinePlacement,
  dayBounds,
  dayKey,
  formatCompactTimeRange,
  formatDayHeading,
  formatTimeRange,
  itemsForDay,
  weekRange,
} from "./calendar-utils";

const NYC = "America/New_York";
const AUCKLAND = "Pacific/Auckland";
const CHATHAM = "Pacific/Chatham";
const MANILA = "Asia/Manila";
const HOUR_MS = 3_600_000;

function utc(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`invalid ISO timestamp: ${iso}`);
  return ms;
}
const at = (iso: string) => new Date(utc(iso));
const item = (id: string, s: string, e: string): CalendarItemLike => ({
  _id: id,
  startTime: utc(s),
  endTime: utc(e),
  projectId: "booking-1",
  projectAlias: id,
  projectStatus: "approved",
  clientName: "Client",
  serviceId: "service-1",
  resourceId: null,
});

function expectBounds(
  iso: string,
  tz: string,
  hours: number,
  startIso?: string,
  endIso?: string,
) {
  const b = dayBounds(at(iso), tz);
  if (startIso) expect(b.start).toBe(utc(startIso));
  if (endIso) expect(b.end).toBe(utc(endIso));
  expect(b.end - b.start).toBe(hours * HOUR_MS);
}

function expectStep(
  d: Date,
  days: number,
  tz: string,
  key: string,
  iso?: string,
) {
  const next = addCalendarDays(d, days, tz);
  expect(dayKey(next, tz)).toBe(key);
  if (iso) expect(next.getTime()).toBe(utc(iso));
  return next;
}

describe("calendar-utils DST-aware day bounds", () => {
  it("America/New_York spring-forward (23h) and fall-back (25h)", () => {
    expectBounds(
      "2026-03-08T16:00:00.000Z",
      NYC,
      23,
      "2026-03-08T05:00:00.000Z",
      "2026-03-09T04:00:00.000Z",
    );
    expectBounds(
      "2026-11-01T17:00:00.000Z",
      NYC,
      25,
      "2026-11-01T04:00:00.000Z",
      "2026-11-02T05:00:00.000Z",
    );
  });

  it("Pacific/Auckland and Pacific/Chatham days are 23h/25h around DST", () => {
    for (const tz of [AUCKLAND, CHATHAM]) {
      expectBounds("2026-04-04T20:00:00Z", tz, 25);
      expectBounds("2026-09-26T20:00:00Z", tz, 23);
    }
  });

  it("Asia/Manila has no DST: every day is 24h", () => {
    for (const iso of ["2026-03-08T12:00:00Z", "2026-11-01T12:00:00Z"]) {
      expectBounds(iso, MANILA, 24);
    }
  });
});

describe("addCalendarDays (wall-calendar navigation)", () => {
  it("navigates America/New_York fall-back (25h), spring-forward (23h), and 7-day steps", () => {
    const nov1 = expectStep(
      at("2026-10-31T16:00:00Z"),
      1,
      NYC,
      "2026-11-01",
      "2026-11-01T04:00:00.000Z",
    );
    const nov2 = expectStep(
      nov1,
      1,
      NYC,
      "2026-11-02",
      "2026-11-02T05:00:00.000Z",
    );
    expectStep(nov2, -1, NYC, "2026-11-01", "2026-11-01T04:00:00.000Z");

    const monday = at("2026-03-09T04:00:00.000Z");
    const sunday = expectStep(
      monday,
      -1,
      NYC,
      "2026-03-08",
      "2026-03-08T05:00:00.000Z",
    );
    expectStep(sunday, 1, NYC, "2026-03-09", monday.toISOString());

    const nextWeek = expectStep(
      at("2026-03-02T05:00:00Z"),
      7,
      NYC,
      "2026-03-09",
      "2026-03-09T04:00:00.000Z",
    );
    expectStep(nextWeek, -7, NYC, "2026-03-02", "2026-03-02T05:00:00.000Z");
  });

  it("steps Pacific/Auckland and Pacific/Chatham across spring-forward and fall-back", () => {
    const aklFall = expectStep(
      at("2026-04-04T11:00:00Z"),
      0,
      AUCKLAND,
      "2026-04-05",
    );
    expectStep(aklFall, 1, AUCKLAND, "2026-04-06", "2026-04-05T12:00:00.000Z");
    const aklAfterSpring = expectStep(
      at("2026-09-26T11:15:00Z"),
      2,
      AUCKLAND,
      "2026-09-28",
    );
    expectStep(aklAfterSpring, -1, AUCKLAND, "2026-09-27");

    const chtFall = at("2026-04-04T11:15:00Z");
    expect(dayKey(chtFall, CHATHAM)).toBe("2026-04-05");
    expectStep(chtFall, 1, CHATHAM, "2026-04-06", "2026-04-05T11:15:00.000Z");
    const sep27 = expectStep(
      at("2026-09-27T10:15:00Z"),
      -1,
      CHATHAM,
      "2026-09-27",
      "2026-09-26T11:15:00.000Z",
    );
    expectStep(sep27, 1, CHATHAM, "2026-09-28");
  });

  it("steps Asia/Manila by exact 24h calendar days and rejects non-integer steps", () => {
    const start = at("2026-03-07T16:00:00Z");
    const next = expectStep(start, 1, MANILA, "2026-03-09");
    expect(next.getTime() - start.getTime()).toBe(24 * HOUR_MS);
    expect(() => addCalendarDays(new Date(), 1.5, NYC)).toThrow(/safe integer/);
  });
});

describe("calendarWeekDays / weekRange", () => {
  it("returns seven Monday-start zone days across DST weeks and exact weekRange", () => {
    const keys = (iso: string, tz: string) =>
      calendarWeekDays(at(iso), tz).map((d) => dayKey(d, tz));
    expect(keys("2026-03-08T16:00:00Z", NYC)).toEqual([
      "2026-03-02",
      "2026-03-03",
      "2026-03-04",
      "2026-03-05",
      "2026-03-06",
      "2026-03-07",
      "2026-03-08",
    ]);
    const fallKeys = keys("2026-11-01T16:00:00Z", NYC);
    expect([fallKeys[0], fallKeys[6]]).toEqual(["2026-10-26", "2026-11-01"]);
    const chathamKeys = keys("2026-09-26T20:00:00Z", CHATHAM);
    expect([chathamKeys[0], chathamKeys[6]]).toEqual([
      "2026-09-21",
      "2026-09-27",
    ]);

    const range = weekRange(at("2026-03-08T16:00:00Z"), NYC);
    expect(range.startTime).toBe(utc("2026-03-02T05:00:00.000Z"));
    expect(range.endTime).toBe(utc("2026-03-09T04:00:00.000Z"));
    expect(range.endTime - range.startTime).toBe(7 * 24 * HOUR_MS - HOUR_MS);
  });
});

describe("itemsForDay and zone-aware display formatting", () => {
  const startTime = utc("2026-03-08T01:00:00.000Z");
  const endTime = utc("2026-03-08T02:30:00.000Z");

  it("itemsForDay groups around zone midnight, not host midnight", () => {
    const items = [
      item("sun-2330", "2026-03-09T03:30:00.000Z", "2026-03-09T04:00:00.000Z"),
      item("mon-0030", "2026-03-09T04:30:00.000Z", "2026-03-09T05:30:00.000Z"),
    ];
    expect(
      itemsForDay(items, at("2026-03-08T16:00:00.000Z"), NYC).map((r) => r._id),
    ).toEqual(["sun-2330"]);
    expect(
      itemsForDay(items, at("2026-03-09T16:00:00.000Z"), NYC).map((r) => r._id),
    ).toEqual(["mon-0030"]);
  });

  it("formatTimeRange, formatCompactTimeRange, and formatDayHeading honor zone", () => {
    const expectedNY = `${new Intl.DateTimeFormat("en-PH", { hour: "numeric", minute: "2-digit", timeZone: NYC }).format(new Date(startTime))} – ${new Intl.DateTimeFormat("en-PH", { hour: "numeric", minute: "2-digit", timeZone: NYC }).format(new Date(endTime))}`;
    expect(formatTimeRange(startTime, endTime, NYC)).toBe(expectedNY);
    expect(formatTimeRange(startTime, endTime, MANILA)).not.toBe(expectedNY);
    expect(formatCompactTimeRange(startTime, endTime, NYC)).toBe("8 – 9:30p");
    expect(formatCompactTimeRange(startTime, endTime, MANILA)).toBe(
      "9 – 10:30a",
    );
    expect(
      formatCompactTimeRange(
        utc("2026-03-08T01:00:00Z"),
        utc("2026-03-08T04:00:00Z"),
        MANILA,
      ),
    ).toBe("9a – 12p");

    const cross = formatTimeRange(
      utc("2026-03-08T04:30:00Z"),
      utc("2026-03-08T05:30:00Z"),
      NYC,
    );
    expect(cross).toMatch(/–/);
    expect(cross).toContain("Mar");
    expect(formatTimeRange(startTime, endTime, NYC)).not.toContain("Mar");

    const instant = at("2026-03-08T04:00:00.000Z");
    expect(formatDayHeading(instant, NYC)).toContain("Saturday");
    expect(formatDayHeading(instant, NYC)).toContain("March 7");
    expect(formatDayHeading(instant, MANILA)).toContain("Sunday");
    expect(formatDayHeading(instant, MANILA)).toContain("March 8");
  });
});

describe("computeTimelinePlacement DST geometry", () => {
  const expectDayEndItem = (
    placed:
      | ReturnType<typeof computeTimelinePlacement>["placedByDay"][0][0]
      | undefined,
  ) => {
    expect(placed).toMatchObject({ startMinutes: 1410, endMinutes: 1440 });
    expect(placed?.heightPct).toBeGreaterThan(0);
    expect((placed?.topPct ?? 0) + (placed?.heightPct ?? 0)).toBeCloseTo(
      100,
      6,
    );
  };

  it("aligns America/New_York 25h fall-back day and overlap-crossing events", () => {
    const day = at("2026-11-01T17:00:00.000Z");
    const fall = computeTimelinePlacement(
      [day],
      [
        [
          item("ny-fall-10am", "2026-11-01T15:00:00Z", "2026-11-01T16:00:00Z"),
          item("ny-fall-2330", "2026-11-02T04:30:00Z", "2026-11-02T05:00:00Z"),
        ],
      ],
      NYC,
    );
    expect([fall.windowStartHour, fall.windowEndHour]).toEqual([8, 24]);
    const [tenAm, late] = fall.placedByDay[0] ?? [];
    expect(tenAm).toMatchObject({ startMinutes: 600, endMinutes: 660 });
    expect(tenAm?.topPct).toBeCloseTo(((10 - 8) / 16) * 100, 6);
    expect(late?.topPct).toBeCloseTo(((23.5 - 8) / 16) * 100, 6);
    expect(late?.topPct).toBeLessThan(100);
    expectDayEndItem(late);

    const overlap = computeTimelinePlacement(
      [day],
      [
        [
          item(
            "ny-overlap-back",
            "2026-11-01T05:45:00Z",
            "2026-11-01T06:15:00Z",
          ),
          item(
            "ny-overlap-same",
            "2026-11-01T05:30:00Z",
            "2026-11-01T06:30:00Z",
          ),
        ],
      ],
      NYC,
    );
    for (const p of overlap.placedByDay[0] ?? []) {
      expect(p.topPct).toBeGreaterThanOrEqual(0);
      expect(p.topPct).toBeLessThan(100);
      expect(p.heightPct).toBeGreaterThan(0);
      expect(p.topPct + p.heightPct).toBeLessThanOrEqual(100.0001);
    }
    expect(overlap.placedByDay[0]?.map((p) => p.durationMinutes)).toEqual([
      30, 60,
    ]);
  });

  it("aligns America/New_York 23h spring-forward and Pacific/Auckland 25h/23h DST days", () => {
    const ny = computeTimelinePlacement(
      [at("2026-03-08T16:00:00.000Z")],
      [
        [
          item(
            "ny-spring-span",
            "2026-03-08T06:00:00Z",
            "2026-03-08T08:00:00Z",
          ),
          item(
            "ny-spring-10am",
            "2026-03-08T14:00:00Z",
            "2026-03-08T15:00:00Z",
          ),
          item(
            "ny-spring-2330",
            "2026-03-09T03:30:00Z",
            "2026-03-09T04:00:00Z",
          ),
        ],
      ],
      NYC,
    );
    expect([ny.windowStartHour, ny.windowEndHour]).toEqual([1, 24]);
    const [span, tenAm, late] = ny.placedByDay[0] ?? [];
    expect(span).toMatchObject({
      startMinutes: 60,
      endMinutes: 240,
      durationMinutes: 120,
    });
    expect(tenAm?.startMinutes).toBe(600);
    expect(tenAm?.topPct).toBeCloseTo(((10 - 1) / 23) * 100, 6);
    expectDayEndItem(late);

    for (const [dayIso, items] of [
      [
        "2026-04-04T20:00:00Z",
        [
          item("akl-fall-10am", "2026-04-04T22:00:00Z", "2026-04-04T23:00:00Z"),
          item("akl-fall-2330", "2026-04-05T11:30:00Z", "2026-04-05T12:00:00Z"),
        ],
      ],
      [
        "2026-09-26T20:00:00Z",
        [
          item(
            "akl-spring-10am",
            "2026-09-26T21:00:00Z",
            "2026-09-26T22:00:00Z",
          ),
          item(
            "akl-spring-2330",
            "2026-09-27T10:30:00Z",
            "2026-09-27T11:00:00Z",
          ),
        ],
      ],
    ] as const) {
      const p = computeTimelinePlacement([at(dayIso)], [[...items]], AUCKLAND);
      const [aklTen, aklLate] = p.placedByDay[0] ?? [];
      expect(aklTen?.startMinutes).toBe(600);
      expect(aklTen?.topPct).toBeCloseTo(((10 - 8) / 16) * 100, 6);
      expectDayEndItem(aklLate);
    }
  });
});
