// Hourly safety-net sweep for event-driven async queues (outbox, notifications,
// reminders, webhooks, moderation) plus daily purge/reconciliation jobs.
import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
const MODERATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// O(1) index peeks per queue; only wakes workers with overdue rows.
crons.interval(
  "recover due async queues",
  { minutes: 60 },
  internal.reconciliation.sweepDueQueues,
  {},
);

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
  "purge expired comms presence",
  { hourUTC: 4, minuteUTC: 35 },
  internal.comms.presence.purgeExpiredPresence,
  { limit: 500 },
);

crons.daily(
  "reconcile notification provider statuses",
  { hourUTC: 5, minuteUTC: 5 },
  internal.notify.queue.reconcileProviderStatuses,
  { limit: 100 },
);

crons.daily(
  "reconcile ledger and caches",
  { hourUTC: 4, minuteUTC: 45 },
  internal.reconciliation.runReconciliation,
  { fix: true },
);

export default crons;
