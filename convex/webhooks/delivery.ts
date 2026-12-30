// Phase 6 webhook delivery worker endpoints: thin args-validator wrappers over
// the webhooks delivery service. All table access and business rules (leases,
// fair quotas, authorization, signed HTTP dispatch + URL/redirect checks,
// retry/backoff/dead-letter, audits) live in service/delivery.ts.
import { v } from "convex/values";
import { internalAction, internalMutation } from "../_generated/server";
import {
  type AuthorizeWebhookDeliveryResult,
  authorizeWebhookDelivery as authorizeWebhookDeliveryService,
  type CancelWebhookDeliveryResult,
  type ClaimedWebhookDeliveries,
  cancelWebhookDelivery as cancelWebhookDeliveryService,
  claimDueWebhookDeliveries as claimDueWebhookDeliveriesService,
  dispatchDueWebhookDeliveries as dispatchDueWebhookDeliveriesService,
  recordWebhookDeliveryResult as recordWebhookDeliveryResultService,
  type WebhookDeliveryDispatchResult,
  type WebhookDeliveryResult,
} from "./service/delivery";

export const claimDueWebhookDeliveries = internalMutation({
  args: { limit: v.number(), now: v.number() },
  handler: async (ctx, args): Promise<ClaimedWebhookDeliveries> => {
    return await claimDueWebhookDeliveriesService(ctx, args);
  },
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
  handler: async (ctx, args): Promise<AuthorizeWebhookDeliveryResult> => {
    return await authorizeWebhookDeliveryService(ctx, args);
  },
});

export const cancelWebhookDelivery = internalMutation({
  args: {
    deliveryId: v.id("webhookDeliveries"),
    leaseToken: v.number(),
    reason: v.string(),
  },
  handler: async (ctx, args): Promise<CancelWebhookDeliveryResult> => {
    return await cancelWebhookDeliveryService(ctx, args);
  },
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
  handler: async (ctx, args): Promise<WebhookDeliveryResult | null> => {
    return await recordWebhookDeliveryResultService(ctx, args);
  },
});

export const dispatchDueWebhookDeliveries = internalAction({
  args: { limit: v.optional(v.number()), now: v.optional(v.number()) },
  handler: async (ctx, args): Promise<WebhookDeliveryDispatchResult> => {
    return await dispatchDueWebhookDeliveriesService(ctx, args);
  },
});
