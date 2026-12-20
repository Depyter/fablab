// Pure notification-scheduling math: reminder times, quiet hours,
// batching/coalescing windows, retry backoff, idempotency keys.
// Sending (email/SMS/push) is an adapter concern outside the kernel.

export interface ReminderSpec {
  /** Fire this many minutes before the event/reference time. */
  offsetMinutesBefore: number;
  channel?: string;
}

export interface ScheduledReminder extends ReminderSpec {
  fireAt: number;
}

export function computeReminderTimes(
  referenceTime: number,
  reminders: ReminderSpec[],
  options?: { now?: number },
): ScheduledReminder[] {
  const out: ScheduledReminder[] = [];
  for (const r of reminders) {
    if (!Number.isInteger(r.offsetMinutesBefore) || r.offsetMinutesBefore < 0) {
      throw new Error(
        `offsetMinutesBefore must be a non-negative integer, got ${r.offsetMinutesBefore}`,
      );
    }
    const fireAt = referenceTime - r.offsetMinutesBefore * 60_000;
    if (options?.now !== undefined && fireAt <= options.now) continue;
    out.push({ ...r, fireAt });
  }
  return out.sort((a, b) => a.fireAt - b.fireAt);
}

export interface QuietHours {
  startMinuteOfDay: number; // local, 0..1439
  endMinuteOfDay: number; // local, 0..1439 (may be <= start for overnight windows)
  offsetMinutes: number; // fixed zone offset for the recipient/org
}

const DAY_MS = 86_400_000;

/**
 * If `ts` falls inside quiet hours (local time at the fixed offset),
 * returns the instant quiet hours end; otherwise returns `ts` unchanged.
 * Overnight windows (end <= start) wrap past midnight.
 */
export function applyQuietHours(ts: number, quiet: QuietHours): number {
  const off = quiet.offsetMinutes * 60_000;
  const local = ts + off;
  const dayStart = Math.floor(local / DAY_MS) * DAY_MS;
  const minuteOfDay = Math.floor((local - dayStart) / 60_000);
  const { startMinuteOfDay: s, endMinuteOfDay: e } = quiet;
  const inQuiet =
    e > s
      ? minuteOfDay >= s && minuteOfDay < e
      : minuteOfDay >= s || minuteOfDay < e;
  if (!inQuiet) return ts;

  let endDayStart = dayStart;
  if (e > s) {
    // same-day window: ends today at e (minuteOfDay >= s guaranteed when inQuiet)
  } else if (minuteOfDay >= s) {
    endDayStart = dayStart + DAY_MS; // ends tomorrow morning
  }
  return endDayStart + e * 60_000 - off;
}

/** Groups event timestamps by key + fixed-size time bucket (for digest/coalescing decisions). */
export function coalesceBucket(ts: number, windowMinutes: number): number {
  if (!Number.isInteger(windowMinutes) || windowMinutes < 1) {
    throw new Error(
      `windowMinutes must be a positive integer, got ${windowMinutes}`,
    );
  }
  return Math.floor(ts / (windowMinutes * 60_000));
}

/** Deterministic exponential backoff in seconds: base * 2^attempt, capped. No jitter (caller adds it). */
export function retryBackoffSeconds(
  attempt: number,
  options?: { baseSeconds?: number; maxSeconds?: number },
): number {
  if (!Number.isInteger(attempt) || attempt < 0)
    throw new Error(`attempt must be a non-negative integer`);
  const base = options?.baseSeconds ?? 30;
  const max = options?.maxSeconds ?? 3600;
  return Math.min(max, base * 2 ** attempt);
}

/**
 * Stable 128-bit idempotency key from parts: four FNV-style hashes with
 * different seeds/multipliers over UTF-16 code units plus separators
 * (so ("ab","c") != ("a","bc")). Non-cryptographic — for dedup windows.
 */
export function idempotencyKey(parts: string[]): string {
  const seeds = [0x811c9dc5, 0x1000193, 0xdeadbeef, 0x41c64e6d];
  const multipliers = [0x01000193, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f];
  let out = "";
  for (let r = 0; r < 4; r++) {
    let hash = seeds[r] as number;
    const mix = (n: number) => {
      // Mix the entire UTF-16 code unit (not just the low byte) so distinct
      // characters sharing a low byte do not collide.
      hash ^= n & 0xffff;
      hash = Math.imul(hash, multipliers[r] as number) >>> 0;
    };
    for (const part of parts) {
      for (let i = 0; i < part.length; i++) mix(part.charCodeAt(i));
      mix(0x1f);
    }
    out += hash.toString(16).padStart(8, "0");
  }
  return out;
}
