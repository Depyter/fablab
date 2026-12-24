// Phase 4 notify: org-scoped notification queue/log, template rendering,
// quiet-hours deferral via the shared zoned kernel, idempotent enqueue, and
// delivery with exponential backoff + dead-lettering.
// Thin endpoints: authz + args validators; domain logic and table access live
// in service/queue.ts.
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation } from "../_generated/server";
import {
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  cancelNotificationsForAggregateBatch as cancelAggregateBatchService,
  cancelNotificationsForAggregate,
  deliverDueNotifications as deliverDueNotificationsService,
  enqueueNotification,
  listMyNotificationsForOrg,
  listNotificationDeliveriesForOrg,
  listNotificationsForOrg,
  reconcileProviderNotificationStatuses as reconcileProviderNotificationStatusesService,
} from "./service/queue";

export type {
  EnqueueNotificationInput,
  NotificationPayload,
  ReconcileProviderNotificationStatusesArgs,
  ReconcileProviderNotificationStatusesResult,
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

export const cancelNotificationsForAggregateBatch = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    aggregateType: v.string(),
    aggregateId: v.string(),
    reason: v.string(),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    return await cancelAggregateBatchService(ctx, args);
  },
});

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
  handler: async (ctx, args) => {
    return await enqueueNotification(ctx, args);
  },
});

export const deliverDueNotifications = internalMutation({
  args: {
    limit: v.optional(v.number()),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return await deliverDueNotificationsService(ctx, args);
  },
});

export const reconcileProviderStatuses = internalMutation({
  args: {
    now: v.optional(v.number()),
    limit: v.optional(v.number()),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const result = await reconcileProviderNotificationStatusesService(
      ctx,
      args,
    );
    if (result.hasMore && result.nextCursor !== null) {
      await ctx.scheduler.runAfter(
        0,
        internal.notify.queue.reconcileProviderStatuses,
        {
          ...(args.now !== undefined ? { now: args.now } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          cursor: result.nextCursor,
        },
      );
    }
    return result;
  },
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
