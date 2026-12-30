import { v } from "convex/values";
import {
  type Actor,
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

type MemberPolicy =
  | "member.invite"
  | "member.role"
  | "member.remove"
  | "member.suspend"
  | "member.unsuspend";
function memberScope(actor: Actor, policy: MemberPolicy) {
  const org = requireOrganization(actor);
  requirePolicy(actor, policy);
  return {
    organizationId: org._id,
    actorProfileId: actor.profile._id,
    actorIsOwner: actorIsOwner(actor),
    actorIsPlatformAdmin: actorIsPlatformAdmin(actor),
  };
}
function readOrgScope(actor: Actor) {
  const org = requireOrganization(actor);
  requirePolicy(actor, "org.read");
  return org._id;
}
export const inviteMember = authzMutation({
  rateLimit: "memberManagement",
  args: {
    email: v.string(),
    role: v.union(v.literal("admin"), v.literal("staff"), v.literal("member")),
  },
  handler: async (ctx, args) =>
    inviteMemberService(ctx, {
      ...memberScope(ctx.actor, "member.invite"),
      email: args.email,
      role: args.role,
    }),
});
export const acceptInvitation = authzMutation({
  rateLimit: "memberManagement",
  args: { invitationId: v.id("invitations") },
  handler: async (ctx, args) =>
    acceptInvitationService(ctx, {
      invitationId: args.invitationId,
      actorProfile: ctx.actor.profile,
    }),
});
export const revokeInvitation = authzMutation({
  rateLimit: "memberManagement",
  args: { invitationId: v.id("invitations") },
  handler: async (ctx, args) =>
    revokeInvitationService(ctx, {
      ...memberScope(ctx.actor, "member.invite"),
      invitationId: args.invitationId,
    }),
});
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
  handler: async (ctx, args) =>
    updateMemberRoleService(ctx, {
      ...memberScope(ctx.actor, "member.role"),
      ...args,
    }),
});
export const removeMember = authzMutation({
  rateLimit: "memberManagement",
  args: { membershipId: v.id("memberships") },
  handler: async (ctx, args) =>
    removeMemberService(ctx, {
      ...memberScope(ctx.actor, "member.remove"),
      ...args,
    }),
});
export const suspendMember = authzMutation({
  rateLimit: "memberManagement",
  args: { membershipId: v.id("memberships") },
  handler: async (ctx, args) =>
    suspendMemberService(ctx, {
      ...memberScope(ctx.actor, "member.suspend"),
      ...args,
    }),
});
export const unsuspendMember = authzMutation({
  rateLimit: "memberManagement",
  args: { membershipId: v.id("memberships") },
  handler: async (ctx, args) =>
    unsuspendMemberService(ctx, {
      ...memberScope(ctx.actor, "member.unsuspend"),
      ...args,
    }),
});
