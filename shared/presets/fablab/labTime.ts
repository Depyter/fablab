// Pure lab-time arithmetic. Asia/Manila is fixed UTC+08:00 (no DST),
// so lab-day math is exact epoch arithmetic — no Intl, no Date.now() inside.
// Callers pass timestamps in; formatting for display lives in the UI layer.

import { MS_PER_DAY } from "../../primitives";
import {
  DEFAULT_OFFSET_MINUTES,
  dayKeyWithOffset,
  parseDayKeyWithOffset,
  startOfDayWithOffset,
  weekdayWithOffset,
} from "../../schedule";

export { MS_PER_DAY };

export const LAB_TIME_ZONE = "Asia/Manila" as const;
export const LAB_OFFSET_MS = DEFAULT_OFFSET_MINUTES * 60_000;

/** Start (00:00 lab time) of the lab day containing `ts`, as epoch ms. */
export function startOfLabDay(ts: number): number {
  return startOfDayWithOffset(ts, DEFAULT_OFFSET_MINUTES);
}

export function labDayBounds(ts: number): {
  start: number;
  endExclusive: number;
} {
  const start = startOfLabDay(ts);
  return { start, endExclusive: start + MS_PER_DAY };
}

/** "YYYY-MM-DD" key of the lab day containing `ts`. */
export function labDayKey(ts: number): string {
  return dayKeyWithOffset(ts, DEFAULT_OFFSET_MINUTES);
}

/** Epoch ms of lab midnight for a "YYYY-MM-DD" lab day key. */
export function parseLabDayKey(key: string): number {
  // parseDayKeyWithOffset at the lab offset is exactly lab midnight: it
  // validates real calendar dates (no rollover for e.g. 2026-02-30) and
  // handles years 0000-0099 via setUTCFullYear instead of Date.UTC's
  // two-digit-year quirk. Preserve the lab-specific error message.
  try {
    return parseDayKeyWithOffset(key, DEFAULT_OFFSET_MINUTES);
  } catch {
    throw new Error(`Invalid lab day key: ${key}`);
  }
}

export function addLabDays(ts: number, days: number): number {
  if (!Number.isSafeInteger(days)) {
    throw new Error("days must be a safe integer");
  }
  return startOfLabDay(ts) + days * MS_PER_DAY;
}

/** Weekday (0 = Sunday … 6 = Saturday) of the lab day containing `ts`. */
export function labWeekday(ts: number): number {
  return weekdayWithOffset(ts, DEFAULT_OFFSET_MINUTES);
}

export function isSameLabDay(a: number, b: number): boolean {
  return startOfLabDay(a) === startOfLabDay(b);
}
