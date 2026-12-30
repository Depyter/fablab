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

function at(iso: string): Date {
  return new Date(utc(iso));
}

function item(id: string, startIso: string, endIso: string): CalendarItemLike {
  return {
    _id: id,
    startTime: utc(startIso),
    endTime: utc(endIso),
    projectId: "booking-1",
    projectAlias: id,
    projectStatus: "approved",
    clientName: "Client",
    serviceId: "service-1",
    resourceId: null,
  };
}

describe("calendar-utils DST-aware day bounds", () => {
  it("America/New_York spring-forward is a 23h day", () => {
    const bounds = dayBounds(at("2026-03-08T16:00:00.000Z"), NYC);
    expect(bounds.start).toBe(utc("2026-03-08T05:00:00.000Z"));
    expect(bounds.end).toBe(utc("2026-03-09T04:00:00.000Z"));
    expect(bounds.end - bounds.start).toBe(23 * HOUR_MS);
  });

  it("America/New_York fall-back is a 25h day", () => {
    const bounds = dayBounds(at("2026-11-01T17:00:00.000Z"), NYC);
    expect(bounds.start).toBe(utc("2026-11-01T04:00:00.000Z"));
    expect(bounds.end).toBe(utc("2026-11-02T05:00:00.000Z"));
    expect(bounds.end - bounds.start).toBe(25 * HOUR_MS);
  });

  it("Pacific/Auckland and Pacific/Chatham days are 23h/25h around DST", () => {
    const aucklandFall = dayBounds(at("2026-04-04T20:00:00Z"), AUCKLAND);
    expect(aucklandFall.end - aucklandFall.start).toBe(25 * HOUR_MS);
    const aucklandSpring = dayBounds(at("2026-09-26T20:00:00Z"), AUCKLAND);
    expect(aucklandSpring.end - aucklandSpring.start).toBe(23 * HOUR_MS);

    const chathamFall = dayBounds(at("2026-04-04T20:00:00Z"), CHATHAM);
    expect(chathamFall.end - chathamFall.start).toBe(25 * HOUR_MS);
    const chathamSpring = dayBounds(at("2026-09-26T20:00:00Z"), CHATHAM);
    expect(chathamSpring.end - chathamSpring.start).toBe(23 * HOUR_MS);
  });

  it("Asia/Manila has no DST: every day is 24h", () => {
    for (const iso of ["2026-03-08T12:00:00Z", "2026-11-01T12:00:00Z"]) {
      const bounds = dayBounds(at(iso), MANILA);
      expect(bounds.end - bounds.start).toBe(24 * HOUR_MS);
    }
  });
});

describe("addCalendarDays (wall-calendar navigation)", () => {
  it("never gets stuck on America/New_York fall-back day (25h)", () => {
    const nov1 = addCalendarDays(at("2026-10-31T16:00:00Z"), 1, NYC);
    expect(dayKey(nov1, NYC)).toBe("2026-11-01");
    expect(nov1.getTime()).toBe(utc("2026-11-01T04:00:00.000Z"));

    // Old fixed +24h from Nov 1 00:00 EDT landed back inside Nov 1 (23:00 EST).
    const nov2 = addCalendarDays(nov1, 1, NYC);
    expect(dayKey(nov2, NYC)).toBe("2026-11-02");
    expect(nov2.getTime()).toBe(utc("2026-11-02T05:00:00.000Z"));

    const back = addCalendarDays(nov2, -1, NYC);
    expect(dayKey(back, NYC)).toBe("2026-11-01");
    expect(back.getTime()).toBe(utc("2026-11-01T04:00:00.000Z"));
  });

  it("does not skip America/New_York spring-forward day (23h) going backward", () => {
    const monday = at("2026-03-09T04:00:00.000Z"); // Mon 00:00 EDT
    const sunday = addCalendarDays(monday, -1, NYC);
    expect(dayKey(sunday, NYC)).toBe("2026-03-08");
    expect(sunday.getTime()).toBe(utc("2026-03-08T05:00:00.000Z"));

    const next = addCalendarDays(sunday, 1, NYC);
    expect(dayKey(next, NYC)).toBe("2026-03-09");
    expect(next.getTime()).toBe(monday.getTime());
  });

  it("steps 7 calendar days across DST without drifting by an hour", () => {
    const beforeWeek = at("2026-03-02T05:00:00Z"); // Mon 00:00 EST
    const nextWeek = addCalendarDays(beforeWeek, 7, NYC);
    expect(dayKey(nextWeek, NYC)).toBe("2026-03-09");
    expect(nextWeek.getTime()).toBe(utc("2026-03-09T04:00:00.000Z"));

    const prevWeek = addCalendarDays(nextWeek, -7, NYC);
    expect(dayKey(prevWeek, NYC)).toBe("2026-03-02");
    expect(prevWeek.getTime()).toBe(utc("2026-03-02T05:00:00.000Z"));
  });

  it("steps Pacific/Auckland across spring-forward and fall-back", () => {
    // 2026-04-05 is the 25h fall-back day (NZDT +13 -> NZST +12).
    const fallDay = addCalendarDays(at("2026-04-04T11:00:00Z"), 0, AUCKLAND);
    expect(dayKey(fallDay, AUCKLAND)).toBe("2026-04-05");
    const afterFall = addCalendarDays(fallDay, 1, AUCKLAND);
    expect(dayKey(afterFall, AUCKLAND)).toBe("2026-04-06");
    expect(afterFall.getTime()).toBe(utc("2026-04-05T12:00:00.000Z"));

    // 2026-09-27 is the 23h spring-forward day.
    const afterSpring = addCalendarDays(
      at("2026-09-26T11:15:00Z"),
      2,
      AUCKLAND,
    );
    expect(dayKey(afterSpring, AUCKLAND)).toBe("2026-09-28");
    expect(afterSpring.getTime()).toBe(utc("2026-09-27T11:00:00.000Z"));
    const back = addCalendarDays(afterSpring, -1, AUCKLAND);
    expect(dayKey(back, AUCKLAND)).toBe("2026-09-27");
    expect(back.getTime()).toBe(utc("2026-09-26T12:00:00.000Z"));
  });

  it("steps Pacific/Chatham (UTC+12:45/+13:45) across DST transitions", () => {
    // Fall-back 2026-04-05: day starts 2026-04-04T10:15Z (+13:45).
    const fallDay = at("2026-04-04T11:15:00Z");
    expect(dayKey(fallDay, CHATHAM)).toBe("2026-04-05");
    const afterFall = addCalendarDays(fallDay, 1, CHATHAM);
    expect(dayKey(afterFall, CHATHAM)).toBe("2026-04-06");
    expect(afterFall.getTime()).toBe(utc("2026-04-05T11:15:00.000Z"));

    // Spring-forward 2026-09-27; previous day must land on Sep 27, not Sep 26.
    const sep28 = at("2026-09-27T10:15:00Z"); // Sep 28 00:00 +13:45
    const sep27 = addCalendarDays(sep28, -1, CHATHAM);
    expect(dayKey(sep27, CHATHAM)).toBe("2026-09-27");
    expect(sep27.getTime()).toBe(utc("2026-09-26T11:15:00.000Z"));
    const forward = addCalendarDays(sep27, 1, CHATHAM);
    expect(dayKey(forward, CHATHAM)).toBe("2026-09-28");
    expect(forward.getTime()).toBe(utc("2026-09-27T10:15:00.000Z"));
  });

  it("steps Asia/Manila by exact 24h calendar days", () => {
    const start = at("2026-03-07T16:00:00Z"); // Mar 8 00:00 +08
    const next = addCalendarDays(start, 1, MANILA);
    expect(dayKey(next, MANILA)).toBe("2026-03-09");
    expect(next.getTime() - start.getTime()).toBe(24 * HOUR_MS);
  });

  it("rejects non-integer day steps", () => {
    expect(() => addCalendarDays(new Date(), 1.5, NYC)).toThrow(/safe integer/);
  });
});

describe("calendarWeekDays / weekRange", () => {
  it("returns seven Monday-start zone days across DST weeks", () => {
    const springKeys = calendarWeekDays(at("2026-03-08T16:00:00Z"), NYC).map(
      (day) => dayKey(day, NYC),
    );
    expect(springKeys).toEqual([
      "2026-03-02",
      "2026-03-03",
      "2026-03-04",
      "2026-03-05",
      "2026-03-06",
      "2026-03-07",
      "2026-03-08",
    ]);

    const fallKeys = calendarWeekDays(at("2026-11-01T16:00:00Z"), NYC).map(
      (day) => dayKey(day, NYC),
    );
    expect(fallKeys[0]).toBe("2026-10-26");
    expect(fallKeys[6]).toBe("2026-11-01");

    const chathamKeys = calendarWeekDays(
      at("2026-09-26T20:00:00Z"),
      CHATHAM,
    ).map((day) => dayKey(day, CHATHAM));
    expect(chathamKeys[0]).toBe("2026-09-21");
    expect(chathamKeys[6]).toBe("2026-09-27");
  });

  it("weekRange spans zone midnights across spring-forward (167h)", () => {
    const range = weekRange(at("2026-03-08T16:00:00Z"), NYC);
    expect(range.startTime).toBe(utc("2026-03-02T05:00:00.000Z"));
    expect(range.endTime).toBe(utc("2026-03-09T04:00:00.000Z"));
    expect(range.endTime - range.startTime).toBe(7 * 24 * HOUR_MS - HOUR_MS);
  });
});

describe("itemsForDay", () => {
  it("groups around zone midnight, not host midnight", () => {
    const items = [
      item("sun-2330", "2026-03-09T03:30:00.000Z", "2026-03-09T04:00:00.000Z"),
      item("mon-0030", "2026-03-09T04:30:00.000Z", "2026-03-09T05:30:00.000Z"),
    ];
    const sunday = at("2026-03-08T16:00:00.000Z");
    const monday = at("2026-03-09T16:00:00.000Z");
    expect(itemsForDay(items, sunday, NYC).map((row) => row._id)).toEqual([
      "sun-2330",
    ]);
    expect(itemsForDay(items, monday, NYC).map((row) => row._id)).toEqual([
      "mon-0030",
    ]);
  });
});

describe("zone-aware display formatting", () => {
  const startTime = utc("2026-03-08T01:00:00.000Z");
  const endTime = utc("2026-03-08T02:30:00.000Z");

  it("formatTimeRange renders in the supplied zone (NY vs Manila differ)", () => {
    const nyFormatter = new Intl.DateTimeFormat("en-PH", {
      hour: "numeric",
      minute: "2-digit",
      timeZone: NYC,
    });
    const expectedNY = `${nyFormatter.format(new Date(startTime))} – ${nyFormatter.format(new Date(endTime))}`;
    expect(formatTimeRange(startTime, endTime, NYC)).toBe(expectedNY);
    expect(formatTimeRange(startTime, endTime, MANILA)).not.toBe(expectedNY);
  });

  it("formatCompactTimeRange abbreviates in the supplied zone", () => {
    expect(formatCompactTimeRange(startTime, endTime, NYC)).toBe("8 – 9:30p");
    expect(formatCompactTimeRange(startTime, endTime, MANILA)).toBe(
      "9 – 10:30a",
    );
    // Different meridiems keep both suffixes.
    expect(
      formatCompactTimeRange(
        utc("2026-03-08T01:00:00Z"),
        utc("2026-03-08T04:00:00Z"),
        MANILA,
      ),
    ).toBe("9a – 12p");
  });

  it("formatTimeRange appends the end day only when zone days differ", () => {
    const crossMidnight = formatTimeRange(
      utc("2026-03-08T04:30:00Z"),
      utc("2026-03-08T05:30:00Z"),
      NYC,
    );
    expect(crossMidnight).toMatch(/–/);
    expect(crossMidnight).toContain("Mar");
    const sameDay = formatTimeRange(startTime, endTime, NYC);
    expect(sameDay).not.toContain("Mar");
  });

  it("formatDayHeading renders the zone date, not the host date", () => {
    const instant = at("2026-03-08T04:00:00.000Z"); // Sat 23:00 EST / Sun 12:00 Manila
    const nyHeading = formatDayHeading(instant, NYC);
    expect(nyHeading).toContain("Saturday");
    expect(nyHeading).toContain("March 7");
    const manilaHeading = formatDayHeading(instant, MANILA);
    expect(manilaHeading).toContain("Sunday");
    expect(manilaHeading).toContain("March 8");
  });
});

describe("computeTimelinePlacement DST geometry", () => {
  it("aligns America/New_York 25h fall-back day (2026-11-01) by wall clock", () => {
    const day = at("2026-11-01T17:00:00.000Z");
    const dayItems = [
      // 10:00–11:00 EST (post-transition; 11h–12h elapsed from EDT midnight)
      item(
        "ny-fall-10am",
        "2026-11-01T15:00:00.000Z",
        "2026-11-01T16:00:00.000Z",
      ),
      // 23:30–24:00 EST (last 30m of the 25h day)
      item(
        "ny-fall-2330",
        "2026-11-02T04:30:00.000Z",
        "2026-11-02T05:00:00.000Z",
      ),
    ];
    const placement = computeTimelinePlacement([day], [dayItems], NYC);
    expect(placement.windowStartHour).toBe(8);
    expect(placement.windowEndHour).toBe(24);
    const [tenAm, late] = placement.placedByDay[0] ?? [];
    expect(tenAm).toBeDefined();
    expect(late).toBeDefined();
    const expectedTenTop = ((10 - 8) / 16) * 100;
    expect(tenAm?.startMinutes).toBe(600);
    expect(tenAm?.endMinutes).toBe(660);
    expect(tenAm?.topPct).toBeCloseTo(expectedTenTop, 6);

    expect(late?.startMinutes).toBe(1410);
    expect(late?.endMinutes).toBe(1440);
    expect(late?.topPct).toBeCloseTo(((23.5 - 8) / 16) * 100, 6);
    expect(late?.topPct).toBeLessThan(100);
    expect(late?.heightPct).toBeGreaterThan(0);
    expect((late?.topPct ?? 0) + (late?.heightPct ?? 0)).toBeCloseTo(100, 6);
  });

  it("handles fall-back overlap-crossing events with positive height", () => {
    const day = at("2026-11-01T17:00:00.000Z");
    const dayItems = [
      // 01:45 EDT -> 01:15 EST (30m elapsed, wall end < wall start)
      item(
        "ny-overlap-back",
        "2026-11-01T05:45:00.000Z",
        "2026-11-01T06:15:00.000Z",
      ),
      // 01:30 EDT -> 01:30 EST (60m elapsed, wall end === wall start)
      item(
        "ny-overlap-same",
        "2026-11-01T05:30:00.000Z",
        "2026-11-01T06:30:00.000Z",
      ),
    ];
    const placement = computeTimelinePlacement([day], [dayItems], NYC);
    for (const placed of placement.placedByDay[0] ?? []) {
      expect(placed.topPct).toBeGreaterThanOrEqual(0);
      expect(placed.topPct).toBeLessThan(100);
      expect(placed.heightPct).toBeGreaterThan(0);
      expect(placed.topPct + placed.heightPct).toBeLessThanOrEqual(100.0001);
    }
    const [back, same] = placement.placedByDay[0] ?? [];
    expect(back?.durationMinutes).toBe(30);
    expect(same?.durationMinutes).toBe(60);
  });

  it("aligns America/New_York 23h spring-forward day (2026-03-08) by wall clock", () => {
    const day = at("2026-03-08T16:00:00.000Z");
    const dayItems = [
      // 01:00 EST -> 04:00 EDT (2h elapsed, spans the skipped 02:00 hour)
      item(
        "ny-spring-span",
        "2026-03-08T06:00:00.000Z",
        "2026-03-08T08:00:00.000Z",
      ),
      // 10:00–11:00 EDT (post-transition; 9h–10h elapsed from EST midnight)
      item(
        "ny-spring-10am",
        "2026-03-08T14:00:00.000Z",
        "2026-03-08T15:00:00.000Z",
      ),
      // 23:30–24:00 EDT
      item(
        "ny-spring-2330",
        "2026-03-09T03:30:00.000Z",
        "2026-03-09T04:00:00.000Z",
      ),
    ];
    const placement = computeTimelinePlacement([day], [dayItems], NYC);
    expect(placement.windowStartHour).toBe(1);
    expect(placement.windowEndHour).toBe(24);
    const [span, tenAm, late] = placement.placedByDay[0] ?? [];
    expect(span?.startMinutes).toBe(60);
    expect(span?.endMinutes).toBe(240);
    expect(span?.durationMinutes).toBe(120);
    expect(tenAm?.startMinutes).toBe(600);
    expect(tenAm?.topPct).toBeCloseTo(((10 - 1) / 23) * 100, 6);
    expect(late?.startMinutes).toBe(1410);
    expect(late?.endMinutes).toBe(1440);
    expect(late?.heightPct).toBeGreaterThan(0);
    expect((late?.topPct ?? 0) + (late?.heightPct ?? 0)).toBeCloseTo(100, 6);
  });

  it("aligns Pacific/Auckland 23h spring-forward and 25h fall-back days", () => {
    // Fall-back 2026-04-05 (25h: NZDT +13 -> NZST +12)
    const fallDay = at("2026-04-04T20:00:00.000Z");
    const fallItems = [
      // 10:00–11:00 NZST (+12)
      item(
        "akl-fall-10am",
        "2026-04-04T22:00:00.000Z",
        "2026-04-04T23:00:00.000Z",
      ),
      // 23:30–24:00 NZST (+12)
      item(
        "akl-fall-2330",
        "2026-04-05T11:30:00.000Z",
        "2026-04-05T12:00:00.000Z",
      ),
    ];
    const fallPlacement = computeTimelinePlacement(
      [fallDay],
      [fallItems],
      AUCKLAND,
    );
    const [fallTen, fallLate] = fallPlacement.placedByDay[0] ?? [];
    expect(fallTen?.startMinutes).toBe(600);
    expect(fallTen?.topPct).toBeCloseTo(((10 - 8) / 16) * 100, 6);
    expect(fallLate?.startMinutes).toBe(1410);
    expect(fallLate?.endMinutes).toBe(1440);
    expect(fallLate?.heightPct).toBeGreaterThan(0);
    expect((fallLate?.topPct ?? 0) + (fallLate?.heightPct ?? 0)).toBeCloseTo(
      100,
      6,
    );

    // Spring-forward 2026-09-27 (23h: NZST +12 -> NZDT +13)
    const springDay = at("2026-09-26T20:00:00.000Z");
    const springItems = [
      // 10:00–11:00 NZDT (+13)
      item(
        "akl-spring-10am",
        "2026-09-26T21:00:00.000Z",
        "2026-09-26T22:00:00.000Z",
      ),
      // 23:30–24:00 NZDT (+13)
      item(
        "akl-spring-2330",
        "2026-09-27T10:30:00.000Z",
        "2026-09-27T11:00:00.000Z",
      ),
    ];
    const springPlacement = computeTimelinePlacement(
      [springDay],
      [springItems],
      AUCKLAND,
    );
    const [springTen, springLate] = springPlacement.placedByDay[0] ?? [];
    expect(springTen?.startMinutes).toBe(600);
    expect(springTen?.topPct).toBeCloseTo(((10 - 8) / 16) * 100, 6);
    expect(springLate?.startMinutes).toBe(1410);
    expect(springLate?.endMinutes).toBe(1440);
    expect(springLate?.heightPct).toBeGreaterThan(0);
    expect(
      (springLate?.topPct ?? 0) + (springLate?.heightPct ?? 0),
    ).toBeCloseTo(100, 6);
  });
});
