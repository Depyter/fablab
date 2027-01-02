// Pure notification-scheduling math: reminder times, retry backoff, and
// idempotency keys. Sending (email/SMS/push) is outside the kernel.
import { mixFnv1a32 } from "../../shared/primitives";
export type ReminderSpec = {
  offsetMinutesBefore: number;
  channel?: string;
};
export type ScheduledReminder = ReminderSpec & { fireAt: number };
/**
 * Offsets are absolute elapsed minutes before `referenceTime`, not wall-clock
 * subtraction in a time zone. Across a DST transition the local wall time
 * shifts by the offset change. Pinned by `test/reminderOffsetSemantics.test.ts`.
 */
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
/** Deterministic exponential backoff in seconds: base * 2^attempt, capped. */
export function retryBackoffSeconds(
  attempt: number,
  options?: { baseSeconds?: number; maxSeconds?: number },
): number {
  if (!Number.isInteger(attempt) || attempt < 0) {
    throw new Error("attempt must be a non-negative integer");
  }
  const base = options?.baseSeconds ?? 30;
  const max = options?.maxSeconds ?? 3600;
  if (typeof base !== "number" || !Number.isFinite(base) || base <= 0) {
    throw new Error("baseSeconds must be a positive finite number");
  }
  if (typeof max !== "number" || !Number.isFinite(max) || max <= 0) {
    throw new Error("maxSeconds must be a positive finite number");
  }
  return Math.min(max, base * 2 ** attempt);
}
const HASH_PARAMS: ReadonlyArray<readonly [number, number]> = [
  [0x811c9dc5, 0x01000193],
  [0x1000193, 0x85ebca6b],
  [0xdeadbeef, 0xc2b2ae35],
  [0x41c64e6d, 0x27d4eb2f],
];
/**
 * Stable 128-bit idempotency key: four FNV-style hashes with length-prefixed
 * UTF-16 code units so delimiter characters cannot collide across part
 * boundaries. Non-cryptographic — for dedup windows.
 */
export function idempotencyKey(parts: string[]): string {
  let out = "";
  for (const [seed, multiplier] of HASH_PARAMS) {
    let hash = seed;
    const mix = (n: number) => {
      hash = mixFnv1a32(hash, multiplier, n);
    };
    mix(0xffff);
    for (const part of parts) {
      const length = part.length;
      mix(0x0001);
      mix(length & 0xffff);
      mix(Math.floor(length / 0x10000) & 0xffff);
      for (let i = 0; i < part.length; i++) mix(part.charCodeAt(i));
    }
    out += hash.toString(16).padStart(8, "0");
  }
  return out;
}
