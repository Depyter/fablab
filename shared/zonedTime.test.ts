import { describe, expect, it } from "vitest";
import {
  getTimezoneOffsetMinutes,
  wallPartsAt,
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
