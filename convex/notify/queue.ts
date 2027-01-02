// Notify queue/log endpoints and internal workers (thin wrappers over service).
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
  listMyNotificationsForOrg,
  listNotificationDeliveriesForOrg,
  listNotificationsForOrg,
  sendScheduledNotification as sendScheduledNotificationService,
} from "./service/queue";

export {
  buildNotificationEmailHtml,
  normalizeRecipientEmail,
} from "./templateData";
export { cancelNotificationsForAggregate, enqueueNotification };

const channelArg = v.union(v.literal("email"), v.literal("inApp"));
const payloadArg = v.record(
  v.string(),
  v.union(v.string(), v.number(), v.boolean()),
);
const notificationStatusArg = v.union(
  v.literal("pending"),
  v.literal("sent"),
  v.literal("deadLetter"),
  v.literal("cancelled"),
);

export const enqueueNotificationInternal = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    recipientProfileId: v.id("userProfile"),
    channel: channelArg,
    templateKey: v.string(),
    eventType: v.string(),
    aggregateType: v.optional(v.string()),
    aggregateId: v.optional(v.string()),
    payload: payloadArg,
    idempotencyKey: v.string(),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => await enqueueNotification(ctx, args),
});

export const continueCancelNotificationsForAggregate = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    aggregateType: v.string(),
    aggregateId: v.string(),
    reason: v.string(),
    cursor: v.string(),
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

export const listMyNotifications = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await listMyNotificationsForOrg(ctx, {
      organizationId: org._id,
      recipientProfileId: ctx.actor.profile._id,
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
