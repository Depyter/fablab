import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  internalMutation,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { authComponent } from "./auth";
import { UserRole } from "./constants";
import {
  authMutation,
  authQuery,
  claimFiles,
  getEffectiveLegacyRole,
  getSafeProfilePicUrl,
  isSuspendedProfile,
} from "./helper";
import { writeAudit } from "./lib/audit";

async function countOtherEffectivePlatformAdmins(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  excludeProfileId: Id<"userProfile">,
): Promise<number> {
  const profiles = await ctx.db.query("userProfile").collect();
  return profiles.filter(
    (p) =>
      p._id !== excludeProfileId &&
      (p.privileges ?? []).includes("platform.admin") &&
      !isSuspendedProfile(p),
  ).length;
}

export const listUserProfiles = authQuery({
  role: ["admin"],
  args: {
    paginationOpts: paginationOptsValidator,
    search: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const search = args.search;
    const paginatedProfiles = search
      ? await ctx.db
          .query("userProfile")
          .withSearchIndex("search_email", (q) => q.search("email", search))
          .paginate(args.paginationOpts)
      : await ctx.db
          .query("userProfile")
          .order("desc")
          .paginate(args.paginationOpts);

    // Enhance profiles with ban status from better-auth
    const pageWithBanStatus = await Promise.all(
      paginatedProfiles.page.map(async (profile) => {
        const betterUser = await authComponent.getAnyUserById(
          ctx,
          profile.userId,
        );

        return {
          ...profile,
          role: await getEffectiveLegacyRole(ctx, profile),
          banned: betterUser?.banned ?? false,
          banReason: betterUser?.banReason ?? null,
          banExpires: betterUser?.banExpires ?? null,
        };
      }),
    );

    return {
      ...paginatedProfiles,
      page: pageWithBanStatus,
    };
  },
});

export const updateUserRole = authMutation({
  role: ["admin"],
  args: {
    id: v.id("userProfile"),
    role: v.union(
      v.literal(UserRole.ADMIN),
      v.literal(UserRole.MAKER),
      v.literal(UserRole.CLIENT),
    ),
  },
  handler: async (ctx, args) => {
    const profile = await ctx.db.get("userProfile", args.id);
    if (!profile) throw new ConvexError("User profile not found");

    // Legacy role is now a platform-privilege bundle (Phase 1 migration);
    // the stored `role` field is deleted.
    const privileges: Array<"platform.admin" | "org.create"> =
      args.role === UserRole.ADMIN
        ? ["platform.admin", "org.create"]
        : args.role === UserRole.MAKER
          ? ["org.create"]
          : [];
    const hadAdmin = (profile.privileges ?? []).includes("platform.admin");
    const willHaveAdmin = privileges.includes("platform.admin");
    if (hadAdmin && !willHaveAdmin && !isSuspendedProfile(profile)) {
      const otherAdmins = await countOtherEffectivePlatformAdmins(
        ctx,
        profile._id,
      );
      if (otherAdmins === 0) {
        if (profile._id === ctx.profile._id) {
          throw new ConvexError(
            "You cannot demote yourself as the last platform admin",
          );
        }
        throw new ConvexError("Cannot demote the last platform admin");
      }
    }
    await ctx.db.patch("userProfile", args.id, {
      privileges: [...privileges],
    });
    await ctx.runMutation(internal.identity.profiles.syncAuthUserRole, {
      authUserId: profile.userId,
      role: args.role === UserRole.ADMIN ? "admin" : "user",
    });
    await writeAudit(ctx, {
      actorProfileId: ctx.profile._id,
      action: "profile.roleUpdated",
      targetType: "userProfile",
      targetId: args.id,
      details: args.role,
    });
  },
});

export const getUserProfile = authQuery({
  args: {},
  handler: async (ctx) => {
    const profile = ctx.profile;

    if (!profile)
      throw new ConvexError("Profile does not exist but authenticated.");

    const betterUser = await authComponent.getAnyUserById(ctx, profile.userId);

    return {
      ...profile,
      role: await getEffectiveLegacyRole(ctx, profile),
      profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
      banned: betterUser?.banned ?? false,
      banReason: betterUser?.banReason ?? null,
      banExpires: betterUser?.banExpires ?? null,
    };
  },
});

export const updateProfile = authMutation({
  args: {
    name: v.optional(v.string()),
    profilePic: v.optional(v.id("_storage")),
  },
  handler: async (ctx, args) => {
    const updates: { name?: string; profilePic?: Id<"_storage"> } = {};
    if (args.name !== undefined) updates.name = args.name;
    if (args.profilePic !== undefined) {
      updates.profilePic = args.profilePic;
      await claimFiles(ctx, [args.profilePic]);
    }

    await ctx.db.patch("userProfile", ctx.profile._id, updates);
  },
});

export const getRole = authQuery({
  args: {},
  handler: async (ctx) => {
    const profile = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) => q.eq("userId", ctx.user.subject))
      .first();

    if (!profile) throw new ConvexError("User profile not found");

    // Derived legacy role from privileges only (org-local roles do not
    // grant deployment-global legacy tiers).
    return await getEffectiveLegacyRole(ctx, profile);
  },
});

export const createUserProfile = internalMutation({
  args: {
    userId: v.string(),
    name: v.string(),
    email: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("userProfile", {
      userId: args.userId,
      name: args.name,
      email: args.email,
      privileges: [],
      accountStatus: "active",
    });
  },
});

export const createAdmin = internalMutation({
  args: {
    userId: v.string(),
    name: v.string(),
    email: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("userProfile", {
      userId: args.userId,
      name: args.name,
      email: args.email,
      privileges: ["platform.admin", "org.create"],
      accountStatus: "active",
    });
  },
});

export const createMaker = internalMutation({
  args: {
    userId: v.string(),
    name: v.string(),
    email: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("userProfile", {
      userId: args.userId,
      name: args.name,
      email: args.email,
      privileges: ["org.create"],
      accountStatus: "active",
    });
  },
});

export const getMakers = authQuery({
  role: ["admin", "maker"],
  args: {},
  handler: async (ctx) => {
    // Makers = profiles holding the org.create or platform.admin privilege,
    // excluding suspended profiles. Org staff memberships do not count.
    const allProfiles = await ctx.db.query("userProfile").collect();
    const makers = allProfiles.filter(
      (profile) =>
        !isSuspendedProfile(profile) &&
        ((profile.privileges ?? []).includes("org.create") ||
          (profile.privileges ?? []).includes("platform.admin")),
    );

    return Promise.all(
      makers.map(async (maker) => ({
        ...maker,
        profilePicUrl: await getSafeProfilePicUrl(ctx, maker.profilePic),
      })),
    );
  },
});

export const banUser = authMutation({
  role: ["admin"],
  args: {
    userId: v.string(),
    banReason: v.optional(v.string()),
    banExpiresIn: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    if (
      args.banExpiresIn !== undefined &&
      (!Number.isInteger(args.banExpiresIn) || args.banExpiresIn <= 0)
    ) {
      throw new ConvexError("banExpiresIn must be a positive integer");
    }
    const target = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (!target) throw new ConvexError("User profile not found");
    if (target._id === ctx.profile._id) {
      throw new ConvexError("You cannot ban yourself");
    }
    if (
      (target.privileges ?? []).includes("platform.admin") &&
      !isSuspendedProfile(target)
    ) {
      const otherAdmins = await countOtherEffectivePlatformAdmins(
        ctx,
        target._id,
      );
      if (otherAdmins === 0) {
        throw new ConvexError("Cannot ban the last platform admin");
      }
    }
    const expiresAt =
      args.banExpiresIn !== undefined
        ? Date.now() + args.banExpiresIn * 1000
        : undefined;
    const reason = args.banReason ?? "No reason provided";
    await ctx.runMutation(internal.identity.profiles.applyProfileBanState, {
      profileId: target._id,
      suspended: true,
      reason,
      expiresAt,
    });
    await writeAudit(ctx, {
      actorProfileId: ctx.profile._id,
      action: "profile.ban",
      targetType: "userProfile",
      targetId: target._id,
      details: reason,
    });
  },
});

export const unbanUser = authMutation({
  role: ["admin"],
  args: {
    userId: v.string(),
  },
  handler: async (ctx, args) => {
    const target = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (!target) throw new ConvexError("User profile not found");
    if (target.banReason === "Account deleted") {
      throw new ConvexError("Cannot unban a deleted account");
    }
    if (!isSuspendedProfile(target)) return;
    await ctx.runMutation(internal.identity.profiles.applyProfileBanState, {
      profileId: target._id,
      suspended: false,
    });
    await writeAudit(ctx, {
      actorProfileId: ctx.profile._id,
      action: "profile.unban",
      targetType: "userProfile",
      targetId: target._id,
      details: target.banReason,
    });
  },
});
