import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery } from "../_generated/server";
import { actorIsPlatformAdmin, authzMutation, authzQuery } from "../lib/authz";
import {
  applyProfileBanState as applyProfileBanStateService,
  backfillProfilePlatformAdminFlags as backfillProfilePlatformAdminFlagsService,
  continueAutoJoinProfile as continueAutoJoinProfileService,
  getMyProfile as getMyProfileService,
  getMyRole as getMyRoleService,
  getProfileByUserId,
  liftExpiredBan as liftExpiredBanService,
  requestBanUser as requestBanUserService,
  requestUnbanUser as requestUnbanUserService,
  suspendProfileOnAuthDelete as suspendProfileOnAuthDeleteService,
  syncAuthUserName as syncAuthUserNameService,
  syncBanToBetterAuth as syncBanToBetterAuthService,
  syncProfileFromAuthUpdate as syncProfileFromAuthUpdateService,
  updateMyProfile as updateMyProfileService,
  upsertProfileFromAuthUser as upsertProfileFromAuthUserService,
} from "./service/profiles";

const banStateArgs = {
  profileId: v.id("userProfile"),
  suspended: v.boolean(),
  reason: v.optional(v.string()),
  expiresAt: v.optional(v.number()),
};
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
export const continueAutoJoinProfile = internalMutation({
  args: {
    profileId: v.id("userProfile"),
    cursorCreationTime: v.optional(v.number()),
    cursorId: v.optional(v.id("organizations")),
  },
  handler: async (ctx, args) => await continueAutoJoinProfileService(ctx, args),
});
export const backfillProfilePlatformAdminFlags = internalMutation({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    batchSize: v.optional(v.number()),
    maxScan: v.optional(v.number()),
  },
  handler: async (ctx, args) =>
    await backfillProfilePlatformAdminFlagsService(ctx, args),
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
export const getMyProfile = authzQuery({
  args: {},
  handler: async (ctx) => await getMyProfileService(ctx, { actor: ctx.actor }),
});
export const getMyRole = authzQuery({
  args: {},
  handler: (ctx) => getMyRoleService(ctx.actor),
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
export const getProfileByAuthSubjectInternal = internalQuery({
  args: { subject: v.string() },
  handler: async (ctx, args) => await getProfileByUserId(ctx, args.subject),
});
