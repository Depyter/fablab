// Retention purge for terminal moderation tasks: clears target task pointers
// and deletes expired task rows in bounded status-indexed scans.
import { ConvexError } from "convex/values";
import type { MutationCtx } from "../../_generated/server";
import { resolveScanLimit } from "../../lib/invariants";
import { getModerationTargetAdapter } from "./moderationTargets";

const DEFAULT_PURGE_LIMIT = 200;
const MAX_PURGE_LIMIT = 1_000;
const TERMINAL_TASK_STATUSES = [
  "clean",
  "flagged",
  "failed",
  "skipped",
  "superseded",
] as const;

type WriteDbCtx = MutationCtx;

/**
 * Retention purge: validates maxAgeMs/limit bounds, scans terminal tasks
 * ordered by creation time, clears target moderationTaskId references still
 * pointing at deleted tasks, and deletes expired rows.
 */
export async function purgeModerationTasks(
  ctx: WriteDbCtx,
  args: { maxAgeMs: number; limit?: number },
): Promise<{ deleted: number }> {
  if (!Number.isSafeInteger(args.maxAgeMs) || args.maxAgeMs < 0) {
    throw new ConvexError("maxAgeMs must be a non-negative integer");
  }
  const limit = resolveScanLimit(args.limit, MAX_PURGE_LIMIT, {
    defaultLimit: DEFAULT_PURGE_LIMIT,
  });
  const cutoff = Date.now() - args.maxAgeMs;
  let deleted = 0;
  for (const status of TERMINAL_TASK_STATUSES) {
    const rows = await ctx.db
      .query("moderationTasks")
      .withIndex("by_status", (q) => q.eq("status", status))
      .order("asc")
      .take(limit);
    for (const row of rows) {
      if (row._creationTime >= cutoff) continue;
      await getModerationTargetAdapter(row.targetType).clearTaskReference(
        ctx,
        row.targetId,
        row._id,
      );
      await ctx.db.delete("moderationTasks", row._id);
      deleted++;
    }
  }
  return { deleted };
}
