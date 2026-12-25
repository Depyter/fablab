// Phase 6 webhooks: org-scoped endpoint registry. Secrets are returned once
// on creation/rotation and never listed back to clients or written to audit
// details. Management is restricted to owner/admin (`webhooks.manage`).
// Thin endpoints: authz wrapper + args validators; domain logic and table
// access live in service/endpoints.ts.
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  createWebhookEndpointForOrg,
  deleteWebhookEndpointDeliveriesBatch as deleteWebhookEndpointDeliveriesBatchService,
  deleteWebhookEndpointForOrg,
  listWebhookDeliveriesForOrg,
  listWebhookEndpointsForOrg,
  rotateWebhookSecretForOrg,
  updateWebhookEndpointForOrg,
} from "./service/endpoints";

export const createWebhookEndpoint = authzMutation({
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

export const listWebhookEndpoints = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    return await listWebhookEndpointsForOrg(ctx, {
      organizationId: org._id,
    });
  },
});

export const updateWebhookEndpoint = authzMutation({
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
      endpointId: args.endpointId,
    });
  },
});

export const deleteWebhookEndpoint = authzMutation({
  args: { endpointId: v.id("webhookEndpoints") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    return await deleteWebhookEndpointForOrg(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      endpointId: args.endpointId,
    });
  },
});

export const deleteWebhookEndpointDeliveriesBatch = internalMutation({
  args: {
    endpointId: v.id("webhookEndpoints"),
    // Revision cutoff threaded through scheduled cleanup continuations:
    // only rows enqueued before this revision are deleted.
    beforeRevision: v.optional(v.number()),
    currentRevision: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return await deleteWebhookEndpointDeliveriesBatchService(ctx, args);
  },
});

export const listWebhookDeliveries = authzQuery({
  args: {
    endpointId: v.optional(v.id("webhookEndpoints")),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    return await listWebhookDeliveriesForOrg(ctx, {
      organizationId: org._id,
      endpointId: args.endpointId,
      limit: args.limit,
    });
  },
});
