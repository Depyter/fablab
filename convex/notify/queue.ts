// Notify queue internal workers (thin wrappers over service).
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
  cancelNotificationsForAggregate,
  continueCancelNotificationsForAggregate as continueCancelNotificationsForAggregateService,
  enqueueNotification,
  sendScheduledNotification as sendScheduledNotificationService,
} from "./service/queue";

export {
  buildNotificationEmailHtml,
  normalizeRecipientEmail,
} from "./templateData";
export { cancelNotificationsForAggregate, enqueueNotification };

export const continueCancelNotificationsForAggregate = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    aggregateType: v.string(),
    aggregateId: v.string(),
    reason: v.string(),
  },
  handler: async (ctx, args) =>
    await continueCancelNotificationsForAggregateService(ctx, args),
});

export const sendScheduledNotification = internalMutation({
  args: {
    notificationId: v.id("notifications"),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) =>
    await sendScheduledNotificationService(ctx, args),
});
