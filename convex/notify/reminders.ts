// Phase 4 notify: reminder scheduling + dispatch endpoints. Thin endpoints:
// authz wrappers/internal mutations + args validators; all table access and
// domain logic live in service/reminders.ts. Cross-domain helpers
// (`scheduleReminders`, `cancelRemindersForAggregate`) are re-exported here
// for existing callers.
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  cancelRemindersForAggregateBatch as cancelRemindersForAggregateBatchService,
  dispatchDueReminders as dispatchDueRemindersService,
  listRemindersForOrg,
} from "./service/reminders";

export type {
  CancelRemindersArgs,
  DispatchDueRemindersArgs,
  DispatchDueRemindersResult,
  ListRemindersForOrgArgs,
  ReminderContext,
  ReminderListEntry,
  ScheduleRemindersArgs,
  ScheduleRemindersResult,
} from "./service/reminders";
export {
  cancelRemindersForAggregate,
  scheduleReminders,
} from "./service/reminders";

export const cancelRemindersForAggregateBatch = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    aggregateType: v.string(),
    aggregateId: v.string(),
    reason: v.string(),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    return await cancelRemindersForAggregateBatchService(ctx, args);
  },
});

export const dispatchDueReminders = internalMutation({
  args: {
    limit: v.optional(v.number()),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return await dispatchDueRemindersService(ctx, args);
  },
});

export const listReminders = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await listRemindersForOrg(ctx, {
      organizationId: org._id,
      limit: args.limit,
    });
  },
});
