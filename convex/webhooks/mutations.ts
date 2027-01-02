import { vOnCompleteArgs } from "@convex-dev/workpool";
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  createWebhookEndpointForOrg,
  deleteWebhookEndpointDeliveriesBatch as deleteWebhookEndpointDeliveriesBatchService,
  deleteWebhookEndpointForOrg,
  onWebhookDeliveryComplete as onWebhookDeliveryCompleteService,
  recordWebhookDeliveryAttemptFailure as recordWebhookDeliveryAttemptFailureService,
  rotateWebhookSecretForOrg,
  updateWebhookEndpointForOrg,
  webhookDeliveryContextValidator,
} from "./helpers";

export const recordWebhookDeliveryAttemptFailure = internalMutation({
  args: {
    deliveryId: v.id("webhookDeliveries"),
    error: v.string(),
    statusCode: v.optional(v.number()),
  },
  handler: async (ctx, args) =>
    await recordWebhookDeliveryAttemptFailureService(ctx, args),
});

export const onWebhookDeliveryComplete = internalMutation({
  args: vOnCompleteArgs(webhookDeliveryContextValidator),
  handler: async (ctx, args) =>
    await onWebhookDeliveryCompleteService(ctx, args),
});

export const createWebhookEndpoint = authzMutation({
  rateLimit: "webhookEndpointWrite",
  args: {
    url: v.string(),
    description: v.optional(v.string()),
    secret: v.optional(v.string()),
    events: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    return await createWebhookEndpointForOrg(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const updateWebhookEndpoint = authzMutation({
  rateLimit: "webhookEndpointWrite",
  args: {
    endpointId: v.id("webhookEndpoints"),
    url: v.optional(v.string()),
    description: v.optional(v.string()),
    active: v.optional(v.boolean()),
    events: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    return await updateWebhookEndpointForOrg(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const rotateWebhookSecret = authzMutation({
  rateLimit: "rotateWebhookSecret",
  args: { endpointId: v.id("webhookEndpoints") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    return await rotateWebhookSecretForOrg(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const deleteWebhookEndpoint = authzMutation({
  rateLimit: "webhookEndpointWrite",
  args: { endpointId: v.id("webhookEndpoints") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    return await deleteWebhookEndpointForOrg(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const deleteWebhookEndpointDeliveriesBatch = internalMutation({
  args: {
    endpointId: v.id("webhookEndpoints"),
    beforeRevision: v.optional(v.number()),
    currentRevision: v.optional(v.number()),
  },
  handler: async (ctx, args) =>
    await deleteWebhookEndpointDeliveriesBatchService(ctx, args),
});
