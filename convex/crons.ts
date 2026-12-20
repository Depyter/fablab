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

export default crons;
