// Periodic reconciliation endpoint: thin internal-mutation validator wrapper
// over the reconciliation service. All scans, bounds, repairs, and audit rows
// live in ./reconciliation/service.ts.
import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import {
  type ReconciliationReport,
  runReconciliation as runReconciliationService,
  type SweepDueQueuesReport,
  sweepDueQueues as sweepDueQueuesService,
} from "./reconciliation/service";

export type {
  ReconciliationCursor,
  ReconciliationReport,
  ReconciliationStage,
  SweepDueQueuesReport,
} from "./reconciliation/service";

const reconciliationCursorValidator = v.object({
  phase: v.optional(v.union(v.literal("organizations"), v.literal("claims"))),
  organizationsCursor: v.optional(v.string()),
  organizationsDone: v.optional(v.boolean()),
  organizationQueue: v.optional(v.array(v.id("organizations"))),
  organizationId: v.optional(v.id("organizations")),
  stages: v.optional(
    v.array(
      v.union(
        v.literal("materials"),
        v.literal("occurrences"),
        v.literal("bookings"),
      ),
    ),
  ),
  stageCursor: v.optional(v.string()),
  bookingQueue: v.optional(v.array(v.id("bookings"))),
  paymentBookingId: v.optional(v.id("bookings")),
  paymentCursor: v.optional(v.string()),
  paymentSum: v.optional(v.number()),
  paymentSnapshotTotalPaid: v.optional(v.number()),
  claimsCursor: v.optional(v.string()),
});

export const runReconciliation = internalMutation({
  args: {
    organizationId: v.optional(v.id("organizations")),
    now: v.optional(v.number()),
    fix: v.optional(v.boolean()),
    limit: v.optional(v.number()),
    cursor: v.optional(reconciliationCursorValidator),
  },
  handler: async (ctx, args): Promise<ReconciliationReport> => {
    return await runReconciliationService(ctx, args);
  },
});

export const sweepDueQueues = internalMutation({
  args: {
    now: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<SweepDueQueuesReport> => {
    return await sweepDueQueuesService(ctx, args);
  },
});
