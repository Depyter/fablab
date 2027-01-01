// Daily purge and reconciliation jobs (each avoids minute 0).
import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
const MODERATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// Daily jobs avoid minute 0 to prevent top-of-hour cron spikes.
crons.daily(
  "gateway purge orphaned files",
  { hourUTC: 3, minuteUTC: 5 },
  internal.filesGateway.files.purgeOrphanedFiles,
  {},
);

crons.daily(
  "purge expired moderation tasks",
  { hourUTC: 4, minuteUTC: 15 },
  internal.content.moderationQueue.purgeModerationTasks,
  { maxAgeMs: MODERATION_RETENTION_MS, limit: 200 },
);

crons.daily(
  "reconcile ledger and caches",
  { hourUTC: 4, minuteUTC: 45 },
  internal.reconciliation.runReconciliation,
  { fix: true },
);

export default crons;
