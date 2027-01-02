import { v } from "convex/values";
import { internalQuery } from "../_generated/server";
import { authzQuery, requireOrganization, requirePolicy } from "../lib/authz";
import {
  getWebhookDispatchSnapshot as getWebhookDispatchSnapshotService,
  listWebhookDeliveriesForOrg,
  listWebhookEndpointsForOrg,
} from "./helpers";

export const getWebhookDispatchSnapshot = internalQuery({
  args: { deliveryId: v.id("webhookDeliveries") },
  handler: async (ctx, args) =>
    await getWebhookDispatchSnapshotService(ctx, args),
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
