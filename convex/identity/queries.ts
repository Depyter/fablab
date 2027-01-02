import { v } from "convex/values";
import { internalQuery } from "../_generated/server";
import type { Actor } from "../lib/authz";
import {
  actorCanViewEmails,
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  getMyProfile as getMyProfileService,
  getOrganizationForActor,
  getProfileByUserId,
  listAssignableStaff as listAssignableStaffService,
  listMembers as listMembersService,
  listMyOrganizations as listMyOrganizationsService,
} from "./helpers";

function readOrgScope(actor: Actor) {
  const org = requireOrganization(actor);
  requirePolicy(actor, "org.read");
  return org._id;
}

export const listMembers = authzQuery({
  args: {},
  handler: async (ctx) =>
    listMembersService(ctx, {
      organizationId: readOrgScope(ctx.actor),
      includeEmails: actorCanViewEmails(ctx.actor),
    }),
});

export const listAssignableStaff = authzQuery({
  args: {},
  handler: async (ctx) => {
    const organizationId = readOrgScope(ctx.actor);
    requireStaffTier(ctx.actor);
    return listAssignableStaffService(ctx, { organizationId });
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

export const getMyProfile = authzQuery({
  args: {},
  handler: async (ctx) => await getMyProfileService(ctx, { actor: ctx.actor }),
});

export const getProfileByAuthSubjectInternal = internalQuery({
  args: { subject: v.string() },
  handler: async (ctx, args) => await getProfileByUserId(ctx, args.subject),
});
