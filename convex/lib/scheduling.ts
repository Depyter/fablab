// Scheduling timestamp clamping and safe future-instant helpers.
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { MAX_DATE_MS } from "./invariants";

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

export async function cancelScheduledJob(
  ctx: Pick<MutationCtx, "scheduler">,
  jobId: Id<"_scheduled_functions"> | undefined,
): Promise<void> {
  if (!jobId) return;
  try {
    await ctx.scheduler.cancel(jobId);
  } catch {
    // Already fired, canceled, or self-canceled; row status gates delivery.
  }
}
