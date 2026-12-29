// Phase 2 catalog: generic org-scoped resources (quantity pools).
// Thin endpoints: authz + args validators; domain logic lives in
// catalog/service/resources.ts.
import { v } from "convex/values";
import {
  actorIsPlatformAdmin,
  actorIsStaffTier,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  createResource as createResourceService,
  deleteResource as deleteResourceService,
  getResource as getResourceService,
  listResources as listResourcesService,
  setResourceImages as setResourceImagesService,
  updateResource as updateResourceService,
} from "./service/resources";

export const createResource = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    name: v.string(),
    category: v.string(),
    type: v.string(),
    description: v.string(),
    quantityTotal: v.number(),
    status: v.optional(
      v.union(
        v.literal("available"),
        v.literal("unavailable"),
        v.literal("maintenance"),
      ),
    ),
    imageFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return createResourceService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      ...args,
    });
  },
});

export const updateResource = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    resourceId: v.id("catalogResources"),
    name: v.optional(v.string()),
    category: v.optional(v.string()),
    type: v.optional(v.string()),
    description: v.optional(v.string()),
    status: v.optional(
      v.union(
        v.literal("available"),
        v.literal("unavailable"),
        v.literal("maintenance"),
      ),
    ),
    quantityTotal: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return updateResourceService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const setResourceImages = authzMutation({
  args: {
    resourceId: v.id("catalogResources"),
    imageFileIds: v.array(v.id("fileRecords")),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return setResourceImagesService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      ...args,
    });
  },
});

export const deleteResource = authzMutation({
  args: { resourceId: v.id("catalogResources") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return deleteResourceService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const listResources = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return listResourcesService(ctx, {
      organizationId: org._id,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
      limit: args.limit,
    });
  },
});

export const getResource = authzQuery({
  args: { resourceId: v.id("catalogResources") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return getResourceService(ctx, {
      organizationId: org._id,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
      ...args,
    });
  },
});
