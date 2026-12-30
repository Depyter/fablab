// Shared scheduling timestamp clamping and safe future-instant helpers for
// notification wakes and webhook delivery retries.
import { MAX_DATE_MS } from "./invariants";

const MIN_WAKE_DELAY_MS = 1_000;

/**
 * Clamp a scheduling timestamp into the representable epoch-ms Date range.
 * Never returns NaN/Infinity; callers that need a strictly future instant use
 * {@link resolveFutureScheduleTime} or {@link resolveSafeWakeAt}.
 */
export function clampScheduledTimestamp(value: number): number {
  if (!Number.isFinite(value)) return MAX_DATE_MS;
  return Math.max(-MAX_DATE_MS, Math.min(MAX_DATE_MS, Math.trunc(value)));
}

/**
 * Resolve a persisted retry/deferral timestamp that must be strictly in the
 * future relative to `now`. Returns null when no representable future instant
 * exists (at/above MAX_DATE_MS) so callers can terminate the row instead of
 * leaving it due forever at the same `now`.
 */
export function resolveFutureScheduleTime(
  now: number,
  timestamp: number,
): number | null {
  if (!Number.isFinite(now) || !Number.isFinite(timestamp)) return null;
  if (now >= MAX_DATE_MS) return null;
  const clamped = Math.min(MAX_DATE_MS, Math.trunc(timestamp));
  return clamped > now ? clamped : null;
}

/**
 * Resolve a safe scheduler `runAt` timestamp: at least 1s after `now` (or the
 * Date upper bound when `now` is within 1s of it) and never beyond
 * MAX_DATE_MS. Returns null when no strictly future timestamp is
 * representable, preventing out-of-range schedules and non-progressing wakes.
 */
export function resolveSafeWakeAt(now: number, target: number): number | null {
  if (!Number.isFinite(now) || !Number.isFinite(target)) return null;
  if (now >= MAX_DATE_MS) return null;
  const floor = Math.min(now + MIN_WAKE_DELAY_MS, MAX_DATE_MS);
  const desired = Math.max(
    -MAX_DATE_MS,
    Math.min(MAX_DATE_MS, Math.trunc(target)),
  );
  const wake = Math.max(floor, desired);
  return wake > now ? wake : null;
}
