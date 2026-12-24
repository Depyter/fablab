// Phase 1 memberships: email invitations, role management with
// last-owner guards, org-scoped suspension, and member listing. Thin
// endpoints: authz + args validators; domain logic lives in
// service/memberships.ts.
import { v } from "convex/values";
import {
  actorCanViewEmails,
  actorIsOwner,
  actorIsPlatformAdmin,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  acceptInvitation as acceptInvitationService,
  inviteMember as inviteMemberService,
  listAssignableStaff as listAssignableStaffService,
  listMembers as listMembersService,
  removeMember as removeMemberService,
  revokeInvitation as revokeInvitationService,
  suspendMember as suspendMemberService,
  unsuspendMember as unsuspendMemberService,
  updateMemberRole as updateMemberRoleService,
} from "./service/memberships";

export const inviteMember = authzMutation({
  rateLimit: "memberManagement",
  args: {
    email: v.string(),
    role: v.union(v.literal("admin"), v.literal("staff"), v.literal("member")),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "member.invite");
    return await inviteMemberService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      email: args.email,
      role: args.role,
    });
  },
});

export const acceptInvitation = authzMutation({
  rateLimit: "memberManagement",
  args: { invitationId: v.id("invitations") },
  handler: async (ctx, args) => {
    return await acceptInvitationService(ctx, {
      invitationId: args.invitationId,
      actorProfile: ctx.actor.profile,
    });
  },
});

export const revokeInvitation = authzMutation({
  rateLimit: "memberManagement",
  args: { invitationId: v.id("invitations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "member.invite");
    return await revokeInvitationService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      invitationId: args.invitationId,
    });
  },
});

export const listMembers = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await listMembersService(ctx, {
      organizationId: org._id,
      includeEmails: actorCanViewEmails(ctx.actor),
    });
  },
});

export const listAssignableStaff = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await listAssignableStaffService(ctx, {
      organizationId: org._id,
    });
  },
});

export const updateMemberRole = authzMutation({
  rateLimit: "memberManagement",
  args: {
    membershipId: v.id("memberships"),
    role: v.union(
      v.literal("owner"),
      v.literal("admin"),
      v.literal("staff"),
      v.literal("member"),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "member.role");
    return await updateMemberRoleService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsOwner: actorIsOwner(ctx.actor),
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      membershipId: args.membershipId,
      role: args.role,
    });
  },
});

export const removeMember = authzMutation({
  rateLimit: "memberManagement",
  args: { membershipId: v.id("memberships") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "member.remove");
    return await removeMemberService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsOwner: actorIsOwner(ctx.actor),
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      membershipId: args.membershipId,
    });
  },
});

export const suspendMember = authzMutation({
  rateLimit: "memberManagement",
  args: { membershipId: v.id("memberships") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "member.suspend");
    return await suspendMemberService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsOwner: actorIsOwner(ctx.actor),
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      membershipId: args.membershipId,
    });
  },
});

export const unsuspendMember = authzMutation({
  rateLimit: "memberManagement",
  args: { membershipId: v.id("memberships") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "member.unsuspend");
    return await unsuspendMemberService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsOwner: actorIsOwner(ctx.actor),
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      membershipId: args.membershipId,
    });
  },
});
