// Webhook delivery worker endpoints (thin wrappers over service/delivery).
import { v } from "convex/values";
import { internalAction, internalMutation } from "../_generated/server";
import {
  authorizeWebhookDelivery as authorizeWebhookDeliveryService,
  cancelWebhookDelivery as cancelWebhookDeliveryService,
  claimDueWebhookDeliveries as claimDueWebhookDeliveriesService,
  dispatchDueWebhookDeliveries as dispatchDueWebhookDeliveriesService,
  recordWebhookDeliveryResult as recordWebhookDeliveryResultService,
} from "./service/delivery";

export const claimDueWebhookDeliveries = internalMutation({
  args: { limit: v.number(), now: v.number() },
  handler: async (ctx, args) =>
    await claimDueWebhookDeliveriesService(ctx, args),
});

export const authorizeWebhookDelivery = internalMutation({
  args: {
    deliveryId: v.id("webhookDeliveries"),
    endpointId: v.id("webhookEndpoints"),
    eventType: v.string(),
    snapshotUrl: v.string(),
    snapshotSecret: v.string(),
    snapshotRevision: v.optional(v.number()),
    leaseToken: v.number(),
  },
  handler: async (ctx, args) =>
    await authorizeWebhookDeliveryService(ctx, args),
});

export const cancelWebhookDelivery = internalMutation({
  args: {
    deliveryId: v.id("webhookDeliveries"),
    leaseToken: v.number(),
    reason: v.string(),
  },
  handler: async (ctx, args) => await cancelWebhookDeliveryService(ctx, args),
});

export const recordWebhookDeliveryResult = internalMutation({
  args: {
    deliveryId: v.id("webhookDeliveries"),
    success: v.boolean(),
    statusCode: v.optional(v.number()),
    error: v.optional(v.string()),
    now: v.optional(v.number()),
    leaseToken: v.optional(v.number()),
  },
  handler: async (ctx, args) =>
    await recordWebhookDeliveryResultService(ctx, args),
});

export const dispatchDueWebhookDeliveries = internalAction({
  args: { limit: v.optional(v.number()), now: v.optional(v.number()) },
  handler: async (ctx, args) =>
    await dispatchDueWebhookDeliveriesService(ctx, args),
});
