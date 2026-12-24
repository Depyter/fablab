import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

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

export default crons;
