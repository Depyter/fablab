import { describe, expect, test } from "vitest";
import {
  computeReminderTimes,
  retryBackoffSeconds,
} from "../convex/lib/notifications";
import { applyQuietHoursZoned } from "./zonedTime";

const MINUTE_MS = 60_000;
describe("shared/notifications quiet hours and reminders", () => {
  const day = Date.UTC(2026, 3, 6);
  test("applyQuietHoursZoned rejects zero-width quiet hours", () => {
    for (const minute of [0, 600, 1439]) {
      expect(() =>
        applyQuietHoursZoned(day, {
          startMinuteOfDay: minute,
          endMinuteOfDay: minute,
          timeZone: "UTC",
        }),
      ).toThrow(/must differ/);
    }
  });
  test("computeReminderTimes sorts and filters past reminders at exact boundary", () => {
    const reference = Date.UTC(2026, 5, 1, 12, 0, 0);
    const reminders = [
      { offsetMinutesBefore: 0, channel: "inApp" },
      { offsetMinutesBefore: 60, channel: "email" },
      { offsetMinutesBefore: 15 },
    ];
    expect(computeReminderTimes(reference, reminders)).toEqual([
      {
        offsetMinutesBefore: 60,
        channel: "email",
        fireAt: reference - 60 * MINUTE_MS,
      },
      { offsetMinutesBefore: 15, fireAt: reference - 15 * MINUTE_MS },
      { offsetMinutesBefore: 0, channel: "inApp", fireAt: reference },
    ]);
    expect(
      computeReminderTimes(reference, reminders, { now: reference }),
    ).toEqual([]);
    expect(
      computeReminderTimes(reference, reminders, { now: reference - 1 }).map(
        (r) => r.offsetMinutesBefore,
      ),
    ).toEqual([0]);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        computeReminderTimes(reference, [{ offsetMinutesBefore: bad }]),
      ).toThrow(/offsetMinutesBefore/);
    }
  });
  test("retryBackoffSeconds doubles, caps and validates options", () => {
    for (const [attempt, expected] of [
      [0, 30],
      [1, 60],
      [7, 3600],
    ] as const) {
      expect(retryBackoffSeconds(attempt)).toBe(expected);
    }
    expect(retryBackoffSeconds(0, { baseSeconds: 100, maxSeconds: 10 })).toBe(
      10,
    );
    for (const bad of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => retryBackoffSeconds(bad)).toThrow(/attempt/);
    }
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        retryBackoffSeconds(0, { baseSeconds: bad, maxSeconds: 30 }),
      ).toThrow(/baseSeconds/);
      expect(() =>
        retryBackoffSeconds(0, { baseSeconds: 30, maxSeconds: bad }),
      ).toThrow(/maxSeconds/);
    }
  });
});
