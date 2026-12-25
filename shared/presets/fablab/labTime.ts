// Pure lab-time arithmetic. Asia/Manila is fixed UTC+08:00 (no DST),
// so lab-day math is exact epoch arithmetic — no Intl, no Date.now() inside.
// Callers pass timestamps in; formatting for display lives in the UI layer.

import { parseDayKeyWithOffset } from "../../schedule";

export const LAB_TIME_ZONE = "Asia/Manila" as const;
export const LAB_OFFSET_MS = 8 * 60 * 60 * 1000;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_DATE_MS = 8_640_000_000_000_000;

// Mirrors schedule.ts assertTimestamp/dayKeyWithOffset validation so bad
// inputs fail with a clear Error instead of a raw Date RangeError (or a
// silently propagated NaN).
function assertLabTimestamp(ts: number): number {
  if (!Number.isSafeInteger(ts) || Math.abs(ts) > MAX_DATE_MS) {
    throw new Error(
      "ts must be a safe-integer epoch-ms timestamp within Date range",
    );
  }
  return ts;
}

function assertShiftedInRange(ts: number): number {
  const shifted = assertLabTimestamp(ts) + LAB_OFFSET_MS;
  if (Math.abs(shifted) > MAX_DATE_MS) {
    throw new Error("timestamp is outside the supported Date range");
  }
  return shifted;
}

/** Start (00:00 lab time) of the lab day containing `ts`, as epoch ms. */
export function startOfLabDay(ts: number): number {
  assertLabTimestamp(ts);
  return (
    Math.floor((ts + LAB_OFFSET_MS) / MS_PER_DAY) * MS_PER_DAY - LAB_OFFSET_MS
  );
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
  return new Date(assertShiftedInRange(ts)).toISOString().slice(0, 10);
}

/** Epoch ms of lab midnight for a "YYYY-MM-DD" lab day key. */
export function parseLabDayKey(key: string): number {
  // parseDayKeyWithOffset at the lab offset (+480) is exactly lab midnight:
  // it validates real calendar dates (no rollover for e.g. 2026-02-30) and
  // handles years 0000-0099 via setUTCFullYear instead of Date.UTC's
  // two-digit-year quirk. Preserve the lab-specific error message.
  try {
    return parseDayKeyWithOffset(key, 480);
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
  return new Date(assertShiftedInRange(ts)).getUTCDay();
}

export function isSameLabDay(a: number, b: number): boolean {
  return startOfLabDay(a) === startOfLabDay(b);
}
