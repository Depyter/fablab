import { v } from "convex/values";
import {
  type Actor,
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

const resourceStatusArg = v.union(
  v.literal("available"),
  v.literal("unavailable"),
  v.literal("maintenance"),
);
function manageScope(actor: Actor) {
  const org = requireOrganization(actor);
  requirePolicy(actor, "catalog.manage");
  return {
    organizationId: org._id,
    actorProfileId: actor.profile._id,
    actorIsPlatformAdmin: actorIsPlatformAdmin(actor),
  };
}
function readScope(actor: Actor) {
  const org = requireOrganization(actor);
  requirePolicy(actor, "org.read");
  return {
    organizationId: org._id,
    viewerIsStaff: actorIsStaffTier(actor),
  };
}
export const createResource = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    name: v.string(),
    category: v.string(),
    type: v.string(),
    description: v.string(),
    quantityTotal: v.number(),
    status: v.optional(resourceStatusArg),
    imageFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) =>
    createResourceService(ctx, { ...manageScope(ctx.actor), ...args }),
});
export const updateResource = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    resourceId: v.id("catalogResources"),
    name: v.optional(v.string()),
    category: v.optional(v.string()),
    type: v.optional(v.string()),
    description: v.optional(v.string()),
    status: v.optional(resourceStatusArg),
    quantityTotal: v.optional(v.number()),
  },
  handler: async (ctx, args) =>
    updateResourceService(ctx, { ...manageScope(ctx.actor), ...args }),
});
export const setResourceImages = authzMutation({
  args: {
    resourceId: v.id("catalogResources"),
    imageFileIds: v.array(v.id("fileRecords")),
  },
  handler: async (ctx, args) =>
    setResourceImagesService(ctx, { ...manageScope(ctx.actor), ...args }),
});
export const deleteResource = authzMutation({
  args: { resourceId: v.id("catalogResources") },
  handler: async (ctx, args) =>
    deleteResourceService(ctx, { ...manageScope(ctx.actor), ...args }),
});
export const listResources = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) =>
    listResourcesService(ctx, { ...readScope(ctx.actor), ...args }),
});
export const getResource = authzQuery({
  args: { resourceId: v.id("catalogResources") },
  handler: async (ctx, args) =>
    getResourceService(ctx, { ...readScope(ctx.actor), ...args }),
});
