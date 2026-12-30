// Notify reminder scheduling + dispatch endpoints (thin wrappers over service).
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
  handler: async (ctx, args) =>
    await cancelRemindersForAggregateBatchService(ctx, args),
});

export const dispatchDueReminders = internalMutation({
  args: {
    limit: v.optional(v.number()),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => await dispatchDueRemindersService(ctx, args),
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
