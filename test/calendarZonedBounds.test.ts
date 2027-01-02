import { describe, expect, it } from "vitest";
import { wallPartsAt } from "../shared/zonedTime";
import {
  type CalendarItemLike,
  dayBounds,
  dayKey,
  itemsForDay,
  weekRange,
} from "../src/components/admin/calendar/calendar-utils";

const NY = "America/New_York";
const HOUR_MS = 3_600_000;
const utc = (iso: string): number => Date.parse(iso);
const item = (
  id: string,
  startIso: string,
  endIso: string,
): CalendarItemLike => ({
  _id: id,
  startTime: utc(startIso),
  endTime: utc(endIso),
  projectId: "booking-1",
  projectAlias: id,
  projectStatus: "approved",
  clientName: "Client",
  serviceId: "service-1",
  resourceId: null,
});

describe("calendar zoned bounds (America/New_York DST)", () => {
  it("spring-forward day is 23h: Sun 05:00Z -> Mon 04:00Z", () => {
    const bounds = dayBounds(new Date(utc("2026-03-08T16:00:00.000Z")), NY);
    expect(bounds.start).toBe(utc("2026-03-08T05:00:00.000Z"));
    expect(bounds.end).toBe(utc("2026-03-09T04:00:00.000Z"));
    expect(bounds.end - bounds.start).toBe(23 * HOUR_MS);
  });

  it("fall-back day is 25h", () => {
    const bounds = dayBounds(new Date(utc("2026-11-01T17:00:00.000Z")), NY);
    expect(bounds.start).toBe(utc("2026-11-01T04:00:00.000Z"));
    expect(bounds.end).toBe(utc("2026-11-02T05:00:00.000Z"));
    expect(bounds.end - bounds.start).toBe(25 * HOUR_MS);
  });

  it("Mon 00:30 item appears only on Monday; Sun 23:30 item only on Sunday", () => {
    const sundayItem = item(
      "sun-2330",
      "2026-03-09T03:30:00.000Z",
      "2026-03-09T04:00:00.000Z",
    );
    const mondayItem = item(
      "mon-0030",
      "2026-03-09T04:30:00.000Z",
      "2026-03-09T05:30:00.000Z",
    );
    const items = [mondayItem, sundayItem];
    const sunday = new Date(utc("2026-03-08T16:00:00.000Z"));
    const monday = new Date(utc("2026-03-09T16:00:00.000Z"));

    expect(itemsForDay(items, sunday, NY).map((i) => i._id)).toEqual([
      "sun-2330",
    ]);
    expect(itemsForDay(items, monday, NY).map((i) => i._id)).toEqual([
      "mon-0030",
    ]);
  });

  it("weekRange ends next Monday 00:00 zone-local across spring-forward", () => {
    const range = weekRange(new Date(utc("2026-03-08T16:00:00.000Z")), NY);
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
