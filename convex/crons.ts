import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

const MODERATION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// Event-driven async queues (outbox, notifications, reminders, webhooks,
// moderation) schedule their own wake-ups on enqueue/retry via ctx.scheduler.
// This hourly recovery sweep runs O(1) index peeks per queue and only wakes
// workers with overdue rows (~870 total idle calls/month vs ~518k).
crons.interval(
  "recover due async queues",
  { minutes: 60 },
  internal.reconciliation.sweepDueQueues,
  {},
);

// Gateway purge: daily at 03:05 UTC, 24h grace for pending uploads.
crons.daily(
  "gateway purge orphaned files",
  { hourUTC: 3, minuteUTC: 5 },
  internal.filesGateway.files.purgeOrphanedFiles,
  {},
);

// Retain terminal moderation task metadata for 30 days, then purge in bounded
// batches. Runs at :15 to avoid the top-of-hour cron spike.
crons.daily(
  "purge expired moderation tasks",
  { hourUTC: 4, minuteUTC: 15 },
  internal.content.moderationQueue.purgeModerationTasks,
  { maxAgeMs: MODERATION_RETENTION_MS, limit: 200 },
);

// Purge expired chat presence rows in bounded batches; the mutation
// self-schedules bounded continuation chunks while a backlog remains. Off
// top-of-hour and not at minute 0 to avoid cron spikes.
crons.daily(
  "purge expired comms presence",
  { hourUTC: 4, minuteUTC: 35 },
  internal.comms.presence.purgeExpiredPresence,
  { limit: 500 },
);

// Reconcile Resend provider statuses daily at 05:05 UTC (off top-of-hour and
// minute 0). Each invocation scans a bounded page of sent notifications and
// schedules cursor continuation chunks while more pages remain.
crons.daily(
  "reconcile notification provider statuses",
  { hourUTC: 5, minuteUTC: 5 },
  internal.notify.queue.reconcileProviderStatuses,
  { limit: 100 },
);

// Daily periodic reconciliation (stock cache = ledger, booked seats =
// registrations, paid = ledger, claims point to live entities). Runs at 04:45
// UTC (off top-of-hour/minute 0). Scans are capped/page-paginated at 500 rows
// per organization/category with cursor continuation scheduled via the mutation
// `cursor` arg until all organizations, ledgers, and claims have been checked.
// Truncated/drift reports and repair audit rows are written as chunks run.
crons.daily(
  "reconcile ledger and caches",
  { hourUTC: 4, minuteUTC: 45 },
  internal.reconciliation.runReconciliation,
  { fix: true },
);

export default crons;
