// Pure notification-scheduling math: reminder times, retry backoff, and
// idempotency keys. Sending (email/SMS/push) is an adapter concern outside
// the kernel.

import { mixFnv1a32 } from "./primitives";

export interface ReminderSpec {
  /** Fire this many minutes before the event/reference time. */
  offsetMinutesBefore: number;
  channel?: string;
}

export interface ScheduledReminder extends ReminderSpec {
  fireAt: number;
}

/**
 * Reminder offsets are absolute-elapsed minutes before `referenceTime`:
 * `fireAt = referenceTime - offsetMinutesBefore * 60_000`.
 * They are NOT wall-clock subtraction in any time zone. Across a DST
 * transition the local wall-clock fire time therefore shifts by the
 * offset change: e.g. 1440m before a post-spring-forward 09:00 EDT
 * event fires at 08:00 EST wall time the prior day. Do not reinterpret
 * an offset as "same wall time N minutes/days earlier" across a
 * transition. Pinned by `test/reminderOffsetSemantics.test.ts`.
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

/** Deterministic exponential backoff in seconds: base * 2^attempt, capped. No jitter (caller adds it). */
export function retryBackoffSeconds(
  attempt: number,
  options?: { baseSeconds?: number; maxSeconds?: number },
): number {
  if (!Number.isInteger(attempt) || attempt < 0)
    throw new Error(`attempt must be a non-negative integer`);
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

/**
 * Stable 128-bit idempotency key from parts: four FNV-style hashes with
 * different seeds/multipliers over UTF-16 code units. Each part is encoded
 * length-prefixed (marker + 32-bit length split into two 16-bit words + code
 * units) so no delimiter character can collide across part boundaries and
 * empty parts / emoji surrogates remain distinct. Non-cryptographic — for
 * dedup windows. Note: keys generated before this encoding changed differ
 * from new keys for the same parts (persisted dedup keys are not migrated).
 */
const HASH_PARAMS: ReadonlyArray<readonly [number, number]> = [
  [0x811c9dc5, 0x01000193],
  [0x1000193, 0x85ebca6b],
  [0xdeadbeef, 0xc2b2ae35],
  [0x41c64e6d, 0x27d4eb2f],
];

export function idempotencyKey(parts: string[]): string {
  let out = "";
  for (const [seed, multiplier] of HASH_PARAMS) {
    let hash = seed;
    const mix = (n: number) => {
      // Mix the entire UTF-16 code unit (not just the low byte) so distinct
      // characters sharing a low byte do not collide.
      hash = mixFnv1a32(hash, multiplier, n);
    };
    mix(0xffff); // stream header
    for (const part of parts) {
      const length = part.length;
      mix(0x0001); // part marker
      mix(length & 0xffff);
      mix(Math.floor(length / 0x10000) & 0xffff);
      for (let i = 0; i < part.length; i++) mix(part.charCodeAt(i));
    }
    out += hash.toString(16).padStart(8, "0");
  }
  return out;
}
