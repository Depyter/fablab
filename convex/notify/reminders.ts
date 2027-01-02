// Notify reminder internal workers (thin wrappers over service).
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
  continueCancelRemindersForAggregate as continueCancelRemindersForAggregateService,
  fireReminder as fireReminderService,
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
