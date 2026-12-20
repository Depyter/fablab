// Pure lab-time arithmetic. Asia/Manila is fixed UTC+08:00 (no DST),
// so lab-day math is exact epoch arithmetic — no Intl, no Date.now() inside.
// Callers pass timestamps in; formatting for display lives in the UI layer.

export const LAB_TIME_ZONE = "Asia/Manila" as const;
export const LAB_OFFSET_MS = 8 * 60 * 60 * 1000;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Start (00:00 lab time) of the lab day containing `ts`, as epoch ms. */
export function startOfLabDay(ts: number): number {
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
  return new Date(ts + LAB_OFFSET_MS).toISOString().slice(0, 10);
}

/** Epoch ms of lab midnight for a "YYYY-MM-DD" lab day key. */
export function parseLabDayKey(key: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) throw new Error(`Invalid lab day key: ${key}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - LAB_OFFSET_MS;
}

export function addLabDays(ts: number, days: number): number {
  return startOfLabDay(ts) + days * MS_PER_DAY;
}

/** Weekday (0 = Sunday … 6 = Saturday) of the lab day containing `ts`. */
export function labWeekday(ts: number): number {
  return new Date(ts + LAB_OFFSET_MS).getUTCDay();
}

export function isSameLabDay(a: number, b: number): boolean {
  return startOfLabDay(a) === startOfLabDay(b);
}
