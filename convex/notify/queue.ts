// Notify queue endpoints and internal workers (thin wrappers over service).
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  cancelNotificationsForAggregate,
  continueCancelNotificationsForAggregate as continueCancelNotificationsForAggregateService,
  enqueueNotification,
  listNotificationDeliveriesForOrg,
  listNotificationsForOrg,
  sendScheduledNotification as sendScheduledNotificationService,
} from "./service/queue";

const notificationStatusArg = v.union(
  v.literal("pending"),
  v.literal("sent"),
  v.literal("deadLetter"),
  v.literal("cancelled"),
);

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

export const listNotifications = authzQuery({
  args: {
    status: v.optional(notificationStatusArg),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await listNotificationsForOrg(ctx, {
      organizationId: org._id,
      status: args.status,
      limit: args.limit,
    });
  },
});

export const listNotificationDeliveries = authzQuery({
  args: { notificationId: v.id("notifications") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await listNotificationDeliveriesForOrg(ctx, {
      organizationId: org._id,
      notificationId: args.notificationId,
    });
  },
});
