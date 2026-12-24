// Phase 1 tenancy: organization creation (privilege-gated), membership
// listing, update, and archival. Thin endpoints: authz + args validators;
// domain logic lives in service/organizations.ts.
import { ConvexError, v } from "convex/values";
import {
  actorHasPlatformPrivilege,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  archiveOrganization as archiveOrganizationService,
  createOrganization as createOrganizationService,
  getOrganizationForActor,
  listMyOrganizations as listMyOrganizationsService,
  updateOrganization as updateOrganizationService,
} from "./service/organizations";

export const createOrganization = authzMutation({
  args: {
    name: v.string(),
    slug: v.optional(v.string()),
    timeZone: v.optional(v.string()),
    currency: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!actorHasPlatformPrivilege(ctx.actor, "org.create")) {
      throw new ConvexError("Forbidden: org.create privilege required");
    }
    return await createOrganizationService(ctx, {
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const listMyOrganizations = authzQuery({
  args: {},
  handler: async (ctx) => {
    return await listMyOrganizationsService(ctx, {
      userProfileId: ctx.actor.profile._id,
    });
  },
});

export const getOrganization = authzQuery({
  args: {},
  handler: async (ctx) => {
    return getOrganizationForActor(ctx.actor);
  },
});

export const updateOrganization = authzMutation({
  args: {
    name: v.optional(v.string()),
    timeZone: v.optional(v.string()),
    currency: v.optional(v.string()),
    description: v.optional(v.string()),
    websiteUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.update");
    return await updateOrganizationService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const archiveOrganization = authzMutation({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.archive");
    return await archiveOrganizationService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});
