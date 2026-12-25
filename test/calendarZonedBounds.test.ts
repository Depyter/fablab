import { describe, expect, it } from "vitest";
import { wallPartsAt } from "../shared/zonedTime";
import {
  type CalendarItemLike,
  dayBounds,
  dayKey,
  itemsForDay,
  weekRange,
} from "../src/components/admin/calendar/calendar-utils";

// All instants are explicit UTC timestamps and every query passes an
// explicit zone, so these assertions hold under any host TZ.
const NY = "America/New_York";
const HOUR_MS = 3_600_000;

function utc(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`invalid ISO timestamp: ${iso}`);
  return ms;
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

describe("calendar zoned bounds (America/New_York DST)", () => {
  it("spring-forward day is 23h: Sun 05:00Z -> Mon 04:00Z", () => {
    // 2026-03-08: clocks jump 02:00 EST -> 03:00 EDT.
    const bounds = dayBounds(new Date(utc("2026-03-08T16:00:00.000Z")), NY);
    expect(bounds.start).toBe(utc("2026-03-08T05:00:00.000Z"));
    expect(bounds.end).toBe(utc("2026-03-09T04:00:00.000Z"));
    expect(bounds.end - bounds.start).toBe(23 * HOUR_MS);
  });

  it("fall-back day is 25h", () => {
    // 2026-11-01: clocks fall back 02:00 EDT -> 01:00 EST.
    const bounds = dayBounds(new Date(utc("2026-11-01T17:00:00.000Z")), NY);
    expect(bounds.start).toBe(utc("2026-11-01T04:00:00.000Z"));
    expect(bounds.end).toBe(utc("2026-11-02T05:00:00.000Z"));
    expect(bounds.end - bounds.start).toBe(25 * HOUR_MS);
  });

  it("Mon 00:30 item appears only on Monday; Sun 23:30 item only on Sunday", () => {
    // Spring week: Sunday 2026-03-08 (23h day) followed by Monday 03-09.
    const sundayItem = item(
      "sun-2330",
      "2026-03-09T03:30:00.000Z", // Sun 23:30 EDT
      "2026-03-09T04:00:00.000Z", // Mon 00:00 EDT (exclusive end)
    );
    const mondayItem = item(
      "mon-0030",
      "2026-03-09T04:30:00.000Z", // Mon 00:30 EDT
      "2026-03-09T05:30:00.000Z", // Mon 01:30 EDT
    );
    const items = [mondayItem, sundayItem];
    const sunday = new Date(utc("2026-03-08T16:00:00.000Z")); // Sun noon EDT
    const monday = new Date(utc("2026-03-09T16:00:00.000Z")); // Mon noon EDT

    expect(itemsForDay(items, sunday, NY).map((i) => i._id)).toEqual([
      "sun-2330",
    ]);
    expect(itemsForDay(items, monday, NY).map((i) => i._id)).toEqual([
      "mon-0030",
    ]);
  });

  it("weekRange ends next Monday 00:00 zone-local across spring-forward", () => {
    const range = weekRange(new Date(utc("2026-03-08T16:00:00.000Z")), NY);
    // Monday-start week: Mon 2026-03-02 00:00 EST -> Mon 2026-03-09 00:00 EDT.
    expect(range.startTime).toBe(utc("2026-03-02T05:00:00.000Z"));
    expect(range.endTime).toBe(utc("2026-03-09T04:00:00.000Z"));
    expect(wallPartsAt(range.endTime, NY)).toMatchObject({
      year: 2026,
      month: 3,
      day: 9,
      hour: 0,
      minute: 0,
      second: 0,
    });
    // The 7-day span is 167h because Sunday 03-08 is a 23h day.
    expect(range.endTime - range.startTime).toBe(7 * 24 * HOUR_MS - HOUR_MS);
  });

  it("dayKey groups by zone calendar day, not host day", () => {
    expect(dayKey(new Date(utc("2026-03-09T03:30:00.000Z")), NY)).toBe(
      "2026-03-08",
    );
    expect(dayKey(new Date(utc("2026-03-09T04:30:00.000Z")), NY)).toBe(
      "2026-03-09",
    );
  });
});
