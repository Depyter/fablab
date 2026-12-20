// Phase 1 identity: profile sync from Better Auth, own-profile endpoints,
// platform ban/unban (with Better Auth mirroring), and the one-time legacy
// role backfill used during the Phase 1 migration window.
import { ConvexError, v } from "convex/values";
import { hasPlatformPrivilege } from "../../shared/policy";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { authComponent, createAuth } from "../auth";
import { claimFiles } from "../helper";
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
    const isAdmin = args.roleHint === "admin";
    return ctx.db.insert("userProfile", {
      userId: args.authUserId,
      name: args.name,
      email: args.email,
      privileges: isAdmin ? ["platform.admin", "org.create"] : [],
      accountStatus: "active",
    });
  },
});

/** Better Auth onUpdate sync: auth-side name/email/ban changes mirror here. */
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
      name: string;
      email: string;
      accountStatus?: "active" | "suspended";
      banReason?: string | undefined;
      banExpiresAt?: number | undefined;
    } = { name: args.name, email: args.email };
    if (args.banned !== undefined) {
      if (args.banned) {
        patch.accountStatus = "suspended";
        patch.banReason = args.banReason ?? profile.banReason;
        patch.banExpiresAt = args.banExpiresAt ?? profile.banExpiresAt;
      } else {
        patch.accountStatus = "active";
        patch.banReason = undefined;
        patch.banExpiresAt = undefined;
      }
    }
    await ctx.db.patch("userProfile", profile._id, patch);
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

export const setProfileBanState = internalMutation({
  args: {
    profileId: v.id("userProfile"),
    suspended: v.boolean(),
    reason: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    if (args.suspended) {
      await ctx.db.patch("userProfile", args.profileId, {
        accountStatus: "suspended",
        banReason: args.reason ?? "No reason provided",
        banExpiresAt: args.expiresAt,
      });
    } else {
      await ctx.db.patch("userProfile", args.profileId, {
        accountStatus: "active",
        banReason: undefined,
        banExpiresAt: undefined,
      });
    }
  },
});

/** Best-effort mirror to Better Auth; failures are logged, never rolled back. */
export const syncBanToBetterAuth = internalAction({
  args: {
    authUserId: v.string(),
    suspended: v.boolean(),
    reason: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    try {
      const { auth, headers } = await authComponent.getAuth(createAuth, ctx);
      await auth.api.adminUpdateUser({
        body: {
          userId: args.authUserId,
          data: {
            banned: args.suspended,
            banReason: args.suspended
              ? (args.reason ?? "No reason provided")
              : null,
            banExpires:
              args.suspended && args.expiresAt
                ? new Date(args.expiresAt)
                : null,
          },
        },
        headers,
      });
    } catch (e) {
      console.error("syncBanToBetterAuth failed:", e);
    }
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
      profilePicUrl: profile.profilePic
        ? await ctx.storage.getUrl(profile.profilePic)
        : null,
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
    const patch: { name?: string; profilePic?: Id<"_storage"> } = {};
    if (args.name !== undefined) {
      const name = args.name.trim();
      if (!name) throw new ConvexError("Name must not be empty");
      patch.name = name;
    }
    if (args.profilePic !== undefined) {
      await claimFiles(ctx, [args.profilePic]);
      patch.profilePic = args.profilePic;
    }
    if (Object.keys(patch).length > 0) {
      await ctx.db.patch("userProfile", ctx.actor.profile._id, patch);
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
    const target = await ctx.db.get("userProfile", args.profileId);
    if (!target) throw new ConvexError("User profile not found");
    if ((target.privileges ?? []).includes("platform.admin")) {
      const admins = await ctx.db.query("userProfile").collect();
      const activeAdmins = admins.filter(
        (p) =>
          (p.privileges ?? []).includes("platform.admin") &&
          p.accountStatus !== "suspended",
      );
      if (activeAdmins.length <= 1) {
        throw new ConvexError("Cannot ban the last platform admin");
      }
    }
    const expiresAt =
      args.expiresInSeconds !== undefined && args.expiresInSeconds > 0
        ? Date.now() + args.expiresInSeconds * 1000
        : undefined;
    const reason = args.reason ?? "No reason provided";
    await ctx.db.patch("userProfile", args.profileId, {
      accountStatus: "suspended",
      banReason: reason,
      banExpiresAt: expiresAt,
    });
    await writeAudit(ctx, {
      actorProfileId: ctx.actor.profile._id,
      action: "profile.ban",
      targetType: "userProfile",
      targetId: args.profileId,
      details: reason,
    });
    await ctx.scheduler.runAfter(
      0,
      internal.identity.profiles.syncBanToBetterAuth,
      {
        authUserId: target.userId,
        suspended: true,
        reason,
        expiresAt,
      },
    );
  },
});

export const requestUnbanUser = authzMutation({
  args: { profileId: v.id("userProfile") },
  handler: async (ctx, args) => {
    requirePlatformAdmin(ctx.actor);
    const target = await ctx.db.get("userProfile", args.profileId);
    if (!target) throw new ConvexError("User profile not found");
    await ctx.db.patch("userProfile", args.profileId, {
      accountStatus: "active",
      banReason: undefined,
      banExpiresAt: undefined,
    });
    await writeAudit(ctx, {
      actorProfileId: ctx.actor.profile._id,
      action: "profile.unban",
      targetType: "userProfile",
      targetId: args.profileId,
    });
    await ctx.scheduler.runAfter(
      0,
      internal.identity.profiles.syncBanToBetterAuth,
      {
        authUserId: target.userId,
        suspended: false,
      },
    );
  },
});

/** Internal profile-by-subject loader (used by authAction via function reference). */
export const getProfileByAuthSubjectInternal = internalQuery({
  args: { subject: v.string() },
  handler: async (ctx, args) => {
    return findProfileByAuthSubject(ctx, args.subject);
  },
});
