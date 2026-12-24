// Phase 1 identity: profile sync from Better Auth, own-profile endpoints,
// platform ban/unban (with Better Auth mirroring), and the one-time legacy
// role backfill used during the Phase 1 migration window. Thin endpoints:
// authz/validators only; domain logic and table access live in
// service/profiles.ts.
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery } from "../_generated/server";
import { actorIsPlatformAdmin, authzMutation, authzQuery } from "../lib/authz";
import {
  applyProfileBanState as applyProfileBanStateService,
  getMyProfile as getMyProfileService,
  getMyRole as getMyRoleService,
  getProfileByUserId,
  requestBanUser as requestBanUserService,
  requestUnbanUser as requestUnbanUserService,
  suspendProfileOnAuthDelete as suspendProfileOnAuthDeleteService,
  syncAuthUserName as syncAuthUserNameService,
  syncBanToBetterAuth as syncBanToBetterAuthService,
  syncProfileFromAuthUpdate as syncProfileFromAuthUpdateService,
  updateMyProfile as updateMyProfileService,
  upsertProfileFromAuthUser as upsertProfileFromAuthUserService,
} from "./service/profiles";

/** Idempotent profile upsert used by the Better Auth onCreate trigger. */
export const upsertProfileFromAuthUser = internalMutation({
  args: {
    authUserId: v.string(),
    name: v.string(),
    email: v.string(),
  },
  handler: async (ctx, args) => {
    return await upsertProfileFromAuthUserService(ctx, args);
  },
});

/**
 * Better Auth onUpdate sync: only name/email (and a BA-originated ban=true).
 * An unrelated Better Auth update-user call must NEVER clear or alter local
 * suspension state; unbanning is driven by guarded Convex mutations.
 */
export const syncProfileFromAuthUpdate = internalMutation({
  args: {
    authUserId: v.string(),
    name: v.string(),
    email: v.string(),
    banned: v.optional(v.boolean()),
    banReason: v.optional(v.union(v.string(), v.null())),
    banExpiresAt: v.optional(v.union(v.number(), v.null())),
  },
  handler: async (ctx, args) => {
    await syncProfileFromAuthUpdateService(ctx, args);
  },
});

/** Better Auth onDelete: tombstone the profile so issued tokens stop working here. */
export const suspendProfileOnAuthDelete = internalMutation({
  args: { authUserId: v.string() },
  handler: async (ctx, args) => {
    await suspendProfileOnAuthDeleteService(ctx, args);
  },
});

/** Adapter-based Better Auth ban mirror + session revocation (no auth headers). */
export const syncBanToBetterAuth = internalMutation({
  args: {
    authUserId: v.string(),
    suspended: v.boolean(),
    reason: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    await syncBanToBetterAuthService(ctx, args);
  },
});

/**
 * Shared guarded-state helper: patch profile ban state and mirror it to the
 * Better Auth component (ban fields + active session revocation) atomically.
 */
export const applyProfileBanState = internalMutation({
  args: {
    profileId: v.id("userProfile"),
    suspended: v.boolean(),
    reason: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    await applyProfileBanStateService(ctx, args);
  },
});

export const setProfileBanState = internalMutation({
  args: {
    profileId: v.id("userProfile"),
    suspended: v.boolean(),
    reason: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    await applyProfileBanStateService(ctx, args);
  },
});

/** Keep Better Auth user.name consistent with local profile edits. */
export const syncAuthUserName = internalMutation({
  args: {
    authUserId: v.string(),
    name: v.string(),
  },
  handler: async (ctx, args) => {
    await syncAuthUserNameService(ctx, args);
  },
});

export const getMyProfile = authzQuery({
  args: {},
  handler: async (ctx) => {
    return await getMyProfileService(ctx, { actor: ctx.actor });
  },
});

export const getMyRole = authzQuery({
  args: {},
  handler: async (ctx) => {
    return getMyRoleService(ctx.actor);
  },
});

export const updateMyProfile = authzMutation({
  rateLimit: "updateMyProfile",
  args: {
    name: v.optional(v.string()),
    profilePic: v.optional(v.id("_storage")),
    profilePicFileId: v.optional(v.id("fileRecords")),
  },
  handler: async (ctx, args) => {
    return await updateMyProfileService(ctx, {
      profileId: ctx.actor.profile._id,
      authUserId: ctx.actor.profile.userId,
      previousProfilePic: ctx.actor.profile.profilePic,
      ...args,
    });
  },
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
    return await requestBanUserService(ctx, {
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
    return await requestUnbanUserService(ctx, {
      actorProfileId: ctx.actor.profile._id,
      profileId: args.profileId,
    });
  },
});

/** Internal profile-by-subject loader (used by authAction via function reference). */
export const getProfileByAuthSubjectInternal = internalQuery({
  args: { subject: v.string() },
  handler: async (ctx, args) => {
    return await getProfileByUserId(ctx, args.subject);
  },
});
