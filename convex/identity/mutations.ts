import { ConvexError, v } from "convex/values";
import { internalMutation } from "../_generated/server";
import type { Actor } from "../lib/authz";
import {
  actorHasPlatformPrivilege,
  actorIsOwner,
  actorIsPlatformAdmin,
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  acceptInvitation as acceptInvitationService,
  applyProfileBanState as applyProfileBanStateService,
  archiveOrganization as archiveOrganizationService,
  continueAutoJoinProfileOrganizations as continueAutoJoinProfileOrganizationsService,
  createOrganization as createOrganizationService,
  inviteMember as inviteMemberService,
  liftExpiredBan as liftExpiredBanService,
  removeMember as removeMemberService,
  requestBanUser as requestBanUserService,
  requestUnbanUser as requestUnbanUserService,
  revokeInvitation as revokeInvitationService,
  suspendMember as suspendMemberService,
  suspendProfileOnAuthDelete as suspendProfileOnAuthDeleteService,
  syncAuthUserName as syncAuthUserNameService,
  syncBanToBetterAuth as syncBanToBetterAuthService,
  syncProfileFromAuthUpdate as syncProfileFromAuthUpdateService,
  unsuspendMember as unsuspendMemberService,
  updateMemberRole as updateMemberRoleService,
  updateMyProfile as updateMyProfileService,
  updateOrganization as updateOrganizationService,
  upsertProfileFromAuthUser as upsertProfileFromAuthUserService,
} from "./helpers";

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

function orgMutationScope(actor: Actor, policy: "org.update" | "org.archive") {
  const org = requireOrganization(actor);
  requirePolicy(actor, policy);
  return {
    organizationId: org._id,
    actorProfileId: actor.profile._id,
  };
}

const banStateArgs = {
  profileId: v.id("userProfile"),
  suspended: v.boolean(),
  reason: v.optional(v.string()),
  expiresAt: v.optional(v.number()),
};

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

export const upsertProfileFromAuthUser = internalMutation({
  args: {
    authUserId: v.string(),
    name: v.string(),
    email: v.string(),
    emailVerified: v.optional(v.boolean()),
  },
  handler: async (ctx, args) =>
    await upsertProfileFromAuthUserService(ctx, args),
});

export const continueAutoJoinProfileOrganizations = internalMutation({
  args: {
    profileId: v.id("userProfile"),
    cursor: v.object({
      creationTime: v.number(),
      id: v.id("organizations"),
    }),
  },
  handler: async (ctx, args) =>
    await continueAutoJoinProfileOrganizationsService(ctx, args),
});

export const syncProfileFromAuthUpdate = internalMutation({
  args: {
    authUserId: v.string(),
    name: v.string(),
    email: v.string(),
    banned: v.optional(v.boolean()),
    banReason: v.optional(v.union(v.string(), v.null())),
    banExpiresAt: v.optional(v.union(v.number(), v.null())),
  },
  handler: async (ctx, args) =>
    await syncProfileFromAuthUpdateService(ctx, args),
});

export const suspendProfileOnAuthDelete = internalMutation({
  args: { authUserId: v.string() },
  handler: async (ctx, args) =>
    await suspendProfileOnAuthDeleteService(ctx, args),
});

export const syncBanToBetterAuth = internalMutation({
  args: {
    authUserId: v.string(),
    suspended: v.boolean(),
    reason: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => await syncBanToBetterAuthService(ctx, args),
});

export const applyProfileBanState = internalMutation({
  args: banStateArgs,
  handler: async (ctx, args) => await applyProfileBanStateService(ctx, args),
});

export const setProfileBanState = internalMutation({
  args: banStateArgs,
  handler: async (ctx, args) => await applyProfileBanStateService(ctx, args),
});

export const syncAuthUserName = internalMutation({
  args: {
    authUserId: v.string(),
    name: v.string(),
  },
  handler: async (ctx, args) => await syncAuthUserNameService(ctx, args),
});

export const updateMyProfile = authzMutation({
  rateLimit: "updateMyProfile",
  args: {
    name: v.optional(v.string()),
    profilePic: v.optional(v.id("_storage")),
    profilePicFileId: v.optional(v.id("fileRecords")),
  },
  handler: async (ctx, args) =>
    await updateMyProfileService(ctx, {
      profileId: ctx.actor.profile._id,
      authUserId: ctx.actor.profile.userId,
      previousProfilePic: ctx.actor.profile.profilePic,
      ...args,
    }),
});

export const requestBanUser = authzMutation({
  args: {
    profileId: v.id("userProfile"),
    reason: v.optional(v.string()),
    expiresInSeconds: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    if (!actorIsPlatformAdmin(ctx.actor)) {
      throw new ConvexError("Forbidden: platform.admin required");
    }
    await requestBanUserService(ctx, {
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const requestUnbanUser = authzMutation({
  args: { profileId: v.id("userProfile") },
  handler: async (ctx, args) => {
    if (!actorIsPlatformAdmin(ctx.actor)) {
      throw new ConvexError("Forbidden: platform.admin required");
    }
    await requestUnbanUserService(ctx, {
      actorProfileId: ctx.actor.profile._id,
      profileId: args.profileId,
    });
  },
});

export const liftExpiredBanInternal = internalMutation({
  args: {
    profileId: v.id("userProfile"),
    expectedBanExpiresAt: v.number(),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args) => await liftExpiredBanService(ctx, args),
});
