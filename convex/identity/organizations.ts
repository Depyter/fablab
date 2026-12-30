import { ConvexError, v } from "convex/values";
import {
  type Actor,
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

function orgMutationScope(actor: Actor, policy: "org.update" | "org.archive") {
  const org = requireOrganization(actor);
  requirePolicy(actor, policy);
  return {
    organizationId: org._id,
    actorProfileId: actor.profile._id,
  };
}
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
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) =>
    await listMyOrganizationsService(ctx, {
      userProfileId: ctx.actor.profile._id,
      limit: args.limit,
    }),
});
export const getOrganization = authzQuery({
  args: {},
  handler: (ctx) => getOrganizationForActor(ctx.actor),
});
export const updateOrganization = authzMutation({
  args: {
    name: v.optional(v.string()),
    timeZone: v.optional(v.string()),
    currency: v.optional(v.string()),
    description: v.optional(v.string()),
    websiteUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) =>
    await updateOrganizationService(ctx, {
      ...orgMutationScope(ctx.actor, "org.update"),
      ...args,
    }),
});
export const archiveOrganization = authzMutation({
  args: {},
  handler: async (ctx) =>
    await archiveOrganizationService(ctx, {
      ...orgMutationScope(ctx.actor, "org.archive"),
    }),
});
