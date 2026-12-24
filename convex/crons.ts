import { cronJobs, makeFunctionReference } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Reference the new internal reconciliation module without importing generated
// `internal`, which would create a TypeScript cycle until codegen refreshes.
const runReconciliationRef = makeFunctionReference<
  "mutation",
  { fix?: boolean; limit?: number },
  unknown
>("reconciliation:runReconciliation");

// Phase 2 gateway purge: daily at 03:05 UTC, 24h grace for pending uploads.
crons.daily(
  "gateway purge orphaned files",
  { hourUTC: 3, minuteUTC: 5 },
  internal.filesGateway.files.purgeOrphanedFiles,
  {},
);

// Phase 4 workers: interval schedules are immune to the top-of-hour spike.
crons.interval(
  "process domain events",
  { seconds: 30 },
  internal.bookings.outbox.processDomainEvents,
  {},
);

crons.interval(
  "deliver due notifications",
  { minutes: 1 },
  internal.notify.queue.deliverDueNotifications,
  {},
);

crons.interval(
  "dispatch due reminders",
  { minutes: 1 },
  internal.notify.reminders.dispatchDueReminders,
  {},
);

// Phase 6 webhook delivery worker.
crons.interval(
  "dispatch due webhook deliveries",
  { minutes: 1 },
  internal.webhooks.delivery.dispatchDueWebhookDeliveries,
  {},
);

// Server-side text moderation queue worker.
crons.interval(
  "process moderation tasks",
  { minutes: 1 },
  internal.content.moderationQueue.processDueModerationTasks,
  {},
);

// Retain terminal moderation task metadata for 30 days, then purge in bounded
// batches. Runs at :15 to avoid the top-of-hour cron spike.
crons.daily(
  "purge expired moderation tasks",
  { hourUTC: 4, minuteUTC: 15 },
  internal.content.moderationQueue.purgeModerationTasks,
  { maxAgeMs: 2_592_000_000, limit: 200 },
);

// Purge expired chat presence rows in bounded batches. Off top-of-hour and
// not at minute 0 to avoid cron spikes.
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
  runReconciliationRef,
  { fix: true },
);

export default crons;
