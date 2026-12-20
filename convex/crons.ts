import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.hourly(
  "deleted orphaned uploads",
  { minuteUTC: 5 },
  internal.services.mutate.cleanOrphanedFiles,
);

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

export default crons;
