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
  continueCancelRemindersForAggregate as continueCancelRemindersForAggregateService,
  fireReminder as fireReminderService,
  listRemindersForOrg,
} from "./service/reminders";

export {
  cancelRemindersForAggregate,
  scheduleReminders,
} from "./service/reminders";

export const continueCancelRemindersForAggregate = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    aggregateType: v.string(),
    aggregateId: v.string(),
    reason: v.string(),
    cursor: v.string(),
  },
  handler: async (ctx, args) =>
    await continueCancelRemindersForAggregateService(ctx, args),
});

export const fireReminder = internalMutation({
  args: {
    reminderId: v.id("reminders"),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => await fireReminderService(ctx, args),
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
