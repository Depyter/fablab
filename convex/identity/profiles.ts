// Phase 1 identity: profile sync from Better Auth, own-profile endpoints,
// platform ban/unban (with Better Auth mirroring), and the one-time legacy
// role backfill used during the Phase 1 migration window.
import { ConvexError, v } from "convex/values";
import { hasPlatformPrivilege } from "../../shared/policy";
import { components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import {
  getSafeProfilePicUrl,
  isStorageFlagged,
  isSuspendedProfile,
} from "../helper";
import { writeAudit } from "../lib/audit";
import { authzMutation, authzQuery } from "../lib/authz";

async function findProfileByAuthSubject(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  authUserId: string,
) {
  return ctx.db
    .query("userProfile")
    .withIndex("by_userId", (q) => q.eq("userId", authUserId))
    .first();
}

async function hasAnyPlatformAdmin(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
): Promise<boolean> {
  const profiles = await ctx.db.query("userProfile").collect();
  return profiles.some((p) => (p.privileges ?? []).includes("platform.admin"));
}

async function countEffectivePlatformAdmins(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  excludeProfileId?: Id<"userProfile">,
): Promise<number> {
  const profiles = await ctx.db.query("userProfile").collect();
  return profiles.filter(
    (p) =>
      p._id !== excludeProfileId &&
      (p.privileges ?? []).includes("platform.admin") &&
      !isSuspendedProfile(p),
  ).length;
}

/**
 * Mirrors ban state to the Better Auth component through the local component
 * adapter and revokes active sessions on ban. Failures are intentionally not
 * swallowed: the profile remains the authoritative source for app authz and
 * the whole mutation rolls back if the mirror cannot be applied.
 */
async function mirrorBanState(
  ctx: Pick<MutationCtx, "runMutation">,
  args: {
    authUserId: string;
    suspended: boolean;
    reason?: string;
    expiresAt?: number;
  },
): Promise<void> {
  await ctx.runMutation(components.betterAuth.adapter.updateOne, {
    input: {
      model: "user",
      where: [{ field: "_id", value: args.authUserId }],
      update: args.suspended
        ? {
            banned: true,
            banReason: args.reason ?? "No reason provided",
            banExpires: args.expiresAt ?? null,
            updatedAt: Date.now(),
          }
        : {
            banned: false,
            banReason: null,
            banExpires: null,
            updatedAt: Date.now(),
          },
    },
  });
  if (args.suspended) {
    let cursor: string | null = null;
    for (;;) {
      const result: {
        isDone: boolean;
        continueCursor: string;
      } = await ctx.runMutation(components.betterAuth.adapter.deleteMany, {
        input: {
          model: "session",
          where: [{ field: "userId", value: args.authUserId }],
        },
        paginationOpts: { cursor, numItems: 100 },
      });
      if (result.isDone) break;
      cursor = result.continueCursor;
    }
  }
}

async function applyBanStateToProfile(
  ctx: MutationCtx,
  args: {
    profileId: Id<"userProfile">;
    suspended: boolean;
    reason?: string;
    expiresAt?: number;
  },
): Promise<void> {
  const profile = await ctx.db.get("userProfile", args.profileId);
  if (!profile) throw new ConvexError("User profile not found");
  if (args.suspended) {
    const reason = args.reason ?? "No reason provided";
    await ctx.db.patch("userProfile", args.profileId, {
      accountStatus: "suspended",
      banReason: reason,
      banExpiresAt: args.expiresAt,
    });
    await mirrorBanState(ctx, {
      authUserId: profile.userId,
      suspended: true,
      reason,
      expiresAt: args.expiresAt,
    });
  } else {
    await ctx.db.patch("userProfile", args.profileId, {
      accountStatus: "active",
      banReason: undefined,
      banExpiresAt: undefined,
    });
    await mirrorBanState(ctx, {
      authUserId: profile.userId,
      suspended: false,
    });
  }
}

/** Idempotent profile upsert used by the Better Auth onCreate trigger. */
export const upsertProfileFromAuthUser = internalMutation({
  args: {
    authUserId: v.string(),
    name: v.string(),
    email: v.string(),
    roleHint: v.optional(v.union(v.literal("admin"), v.literal("client"))),
  },
  handler: async (ctx, args) => {
    const existing = await findProfileByAuthSubject(ctx, args.authUserId);
    if (existing) {
      if (existing.name !== args.name || existing.email !== args.email) {
        await ctx.db.patch("userProfile", existing._id, {
          name: args.name,
          email: args.email,
        });
      }
      return existing._id;
    }
    // Better Auth role only bootstraps the very first platform admin. Once
    // any platform.admin profile exists, a BA roleHint of "admin" is never
    // trusted (prevents re-arming after all auth users are deleted).
    const isAdmin =
      args.roleHint === "admin" && !(await hasAnyPlatformAdmin(ctx));
    return ctx.db.insert("userProfile", {
      userId: args.authUserId,
      name: args.name,
      email: args.email,
      privileges: isAdmin ? ["platform.admin", "org.create"] : [],
      accountStatus: "active",
    });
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
    const profile = await findProfileByAuthSubject(ctx, args.authUserId);
    if (!profile) return;
    const patch: {
      name?: string;
      email?: string;
      accountStatus?: "active" | "suspended";
      banReason?: string | undefined;
      banExpiresAt?: number | undefined;
    } = {};
    if (profile.name !== args.name) patch.name = args.name;
    if (profile.email !== args.email) patch.email = args.email;
    if (args.banned === true) {
      patch.accountStatus = "suspended";
      patch.banReason = args.banReason ?? "No reason provided";
      // null/undefined expiry means permanent: explicitly clear any stored
      // expiry instead of coalescing to the old value.
      patch.banExpiresAt = args.banExpiresAt ?? undefined;
    }
    // banned === false is intentionally ignored here.
    if (Object.keys(patch).length > 0) {
      await ctx.db.patch("userProfile", profile._id, patch);
    }
  },
});

/** Better Auth onDelete: tombstone the profile so issued tokens stop working here. */
export const suspendProfileOnAuthDelete = internalMutation({
  args: { authUserId: v.string() },
  handler: async (ctx, args) => {
    const profile = await findProfileByAuthSubject(ctx, args.authUserId);
    if (!profile) return;
    await ctx.db.patch("userProfile", profile._id, {
      accountStatus: "suspended",
      banReason: "Account deleted",
      banExpiresAt: undefined,
    });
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
    await mirrorBanState(ctx, {
      authUserId: args.authUserId,
      suspended: args.suspended,
      reason: args.reason,
      expiresAt: args.expiresAt,
    });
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
    await applyBanStateToProfile(ctx, args);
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
    await applyBanStateToProfile(ctx, args);
  },
});

/** Sync Better Auth user.role from platform privileges ("admin" iff platform.admin). */
export const syncAuthUserRole = internalMutation({
  args: {
    authUserId: v.string(),
    role: v.union(v.literal("admin"), v.literal("user")),
  },
  handler: async (ctx, args) => {
    await ctx.runMutation(components.betterAuth.adapter.updateOne, {
      input: {
        model: "user",
        where: [{ field: "_id", value: args.authUserId }],
        update: { role: args.role, updatedAt: Date.now() },
      },
    });
  },
});

/** Keep Better Auth user.name consistent with local profile edits. */
export const syncAuthUserName = internalMutation({
  args: {
    authUserId: v.string(),
    name: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.runMutation(components.betterAuth.adapter.updateOne, {
      input: {
        model: "user",
        where: [{ field: "_id", value: args.authUserId }],
        update: { name: args.name, updatedAt: Date.now() },
      },
    });
  },
});

export const getMyProfile = authzQuery({
  args: {},
  handler: async (ctx) => {
    const { profile } = ctx.actor;
    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_user", (q) => q.eq("userProfileId", profile._id))
      .collect();
    const withOrgNames = await Promise.all(
      memberships.map(async (m) => {
        const org = await ctx.db.get("organizations", m.organizationId);
        return {
          organizationId: m.organizationId,
          organizationName: org?.name ?? "Unknown organization",
          role: m.role,
          status: m.status,
        };
      }),
    );
    return {
      ...profile,
      profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
      memberships: withOrgNames,
    };
  },
});

export const updateMyProfile = authzMutation({
  args: {
    name: v.optional(v.string()),
    profilePic: v.optional(v.id("_storage")),
  },
  handler: async (ctx, args) => {
    const profileId = ctx.actor.profile._id;
    const patch: { name?: string; profilePic?: Id<"_storage"> } = {};
    if (args.name !== undefined) {
      const name = args.name.trim();
      if (!name) throw new ConvexError("Name must not be empty");
      patch.name = name;
    }
    if (args.profilePic !== undefined) {
      const profilePicId = args.profilePic;
      if (await isStorageFlagged(ctx, profilePicId)) {
        throw new ConvexError("File is flagged and cannot be used");
      }
      const legacy = await ctx.db
        .query("files")
        .withIndex("by_storageId", (q) => q.eq("storageId", profilePicId))
        .first();
      if (legacy) {
        if (legacy.uploadedBy !== profileId) {
          throw new ConvexError("You do not own this file");
        }
        if (legacy.status !== "claimed") {
          await ctx.db.patch("files", legacy._id, { status: "claimed" });
        }
      } else {
        const gateway = await ctx.db
          .query("fileRecords")
          .withIndex("by_storage", (q) => q.eq("storageId", profilePicId))
          .first();
        if (!gateway) throw new ConvexError("File not found");
        if (gateway.uploadedBy !== profileId) {
          throw new ConvexError("You do not own this file");
        }
        if (gateway.status !== "claimed") {
          await ctx.db.patch("fileRecords", gateway._id, {
            status: "claimed",
            claimedByType: "userProfile",
            claimedById: profileId,
          });
        }
      }
      patch.profilePic = profilePicId;
    }
    if (Object.keys(patch).length > 0) {
      await ctx.db.patch("userProfile", profileId, patch);
      if (patch.name !== undefined) {
        await ctx.runMutation(internal.identity.profiles.syncAuthUserName, {
          authUserId: ctx.actor.profile.userId,
          name: patch.name,
        });
      }
      await writeAudit(ctx, {
        actorProfileId: profileId,
        action: "profile.updated",
        targetType: "userProfile",
        targetId: profileId,
      });
    }
  },
});

function requirePlatformAdmin(actor: {
  profile: { privileges?: ReadonlyArray<string> };
}) {
  if (!hasPlatformPrivilege(actor.profile.privileges, "platform.admin")) {
    throw new ConvexError("Forbidden: platform.admin required");
  }
}

export const requestBanUser = authzMutation({
  args: {
    profileId: v.id("userProfile"),
    reason: v.optional(v.string()),
    expiresInSeconds: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    requirePlatformAdmin(ctx.actor);
    if (args.profileId === ctx.actor.profile._id) {
      throw new ConvexError("You cannot ban yourself");
    }
    if (
      args.expiresInSeconds !== undefined &&
      (!Number.isInteger(args.expiresInSeconds) || args.expiresInSeconds <= 0)
    ) {
      throw new ConvexError("expiresInSeconds must be a positive integer");
    }
    const target = await ctx.db.get("userProfile", args.profileId);
    if (!target) throw new ConvexError("User profile not found");
    if (
      (target.privileges ?? []).includes("platform.admin") &&
      !isSuspendedProfile(target)
    ) {
      const otherAdmins = await countEffectivePlatformAdmins(ctx, target._id);
      if (otherAdmins === 0) {
        throw new ConvexError("Cannot ban the last platform admin");
      }
    }
    const expiresAt =
      args.expiresInSeconds !== undefined
        ? Date.now() + args.expiresInSeconds * 1000
        : undefined;
    const reason = args.reason ?? "No reason provided";
    await ctx.db.patch("userProfile", args.profileId, {
      accountStatus: "suspended",
      banReason: reason,
      banExpiresAt: expiresAt,
    });
    await ctx.runMutation(internal.identity.profiles.syncBanToBetterAuth, {
      authUserId: target.userId,
      suspended: true,
      reason,
      expiresAt,
    });
    await writeAudit(ctx, {
      actorProfileId: ctx.actor.profile._id,
      action: "profile.ban",
      targetType: "userProfile",
      targetId: args.profileId,
      details: reason,
    });
  },
});

export const requestUnbanUser = authzMutation({
  args: { profileId: v.id("userProfile") },
  handler: async (ctx, args) => {
    requirePlatformAdmin(ctx.actor);
    const target = await ctx.db.get("userProfile", args.profileId);
    if (!target) throw new ConvexError("User profile not found");
    if (target.banReason === "Account deleted") {
      throw new ConvexError("Cannot unban a deleted account");
    }
    if (!isSuspendedProfile(target)) return;
    await ctx.db.patch("userProfile", args.profileId, {
      accountStatus: "active",
      banReason: undefined,
      banExpiresAt: undefined,
    });
    await ctx.runMutation(internal.identity.profiles.syncBanToBetterAuth, {
      authUserId: target.userId,
      suspended: false,
    });
    await writeAudit(ctx, {
      actorProfileId: ctx.actor.profile._id,
      action: "profile.unban",
      targetType: "userProfile",
      targetId: args.profileId,
      details: target.banReason,
    });
  },
});

/** Internal profile-by-subject loader (used by authAction via function reference). */
export const getProfileByAuthSubjectInternal = internalQuery({
  args: { subject: v.string() },
  handler: async (ctx, args) => {
    return findProfileByAuthSubject(ctx, args.subject);
  },
});
