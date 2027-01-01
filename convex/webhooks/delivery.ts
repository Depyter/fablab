// Webhook delivery worker endpoints (thin wrappers over service/delivery).
import { vOnCompleteArgs } from "@convex-dev/workpool";
import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
} from "../_generated/server";
import {
  getWebhookDispatchSnapshot as getWebhookDispatchSnapshotService,
  onWebhookDeliveryComplete as onWebhookDeliveryCompleteService,
  recordWebhookDeliveryAttemptFailure as recordWebhookDeliveryAttemptFailureService,
  runWebhookDelivery as runWebhookDeliveryService,
  webhookDeliveryContextValidator,
} from "./service/delivery";

export const getWebhookDispatchSnapshot = internalQuery({
  args: { deliveryId: v.id("webhookDeliveries") },
  handler: async (ctx, args) =>
    await getWebhookDispatchSnapshotService(ctx, args),
});
export const recordWebhookDeliveryAttemptFailure = internalMutation({
  args: {
    deliveryId: v.id("webhookDeliveries"),
    error: v.string(),
    statusCode: v.optional(v.number()),
  },
  handler: async (ctx, args) =>
    await recordWebhookDeliveryAttemptFailureService(ctx, args),
});
export const runWebhookDelivery = internalAction({
  args: { deliveryId: v.id("webhookDeliveries") },
  handler: async (ctx, args) => await runWebhookDeliveryService(ctx, args),
});
export const onWebhookDeliveryComplete = internalMutation({
  args: vOnCompleteArgs(webhookDeliveryContextValidator),
  handler: async (ctx, args) =>
    await onWebhookDeliveryCompleteService(ctx, args),
});
