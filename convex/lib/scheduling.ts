// Scheduling timestamp clamping and safe future-instant helpers.
import { MAX_DATE_MS } from "./invariants";

const MIN_WAKE_DELAY_MS = 1_000;

/** Clamp into representable epoch-ms range; non-finite -> MAX_DATE_MS. */
export function clampScheduledTimestamp(value: number): number {
  if (!Number.isFinite(value)) return MAX_DATE_MS;
  return Math.max(-MAX_DATE_MS, Math.min(MAX_DATE_MS, Math.trunc(value)));
}

/** Persisted future timestamp, or null when no representable future exists. */
export function resolveFutureScheduleTime(
  now: number,
  timestamp: number,
): number | null {
  if (!Number.isFinite(now) || !Number.isFinite(timestamp)) return null;
  if (now >= MAX_DATE_MS) return null;
  const clamped = Math.min(MAX_DATE_MS, Math.trunc(timestamp));
  return clamped > now ? clamped : null;
}

/** Scheduler `runAt` at least 1s after `now`, bounded by MAX_DATE_MS. */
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
