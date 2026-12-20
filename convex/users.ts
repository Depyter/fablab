import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalMutation } from "./_generated/server";
import { authComponent, createAuth } from "./auth";
import { UserRole } from "./constants";
import {
  authMutation,
  authQuery,
  claimFiles,
  getEffectiveLegacyRole,
} from "./helper";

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
    const profile = await ctx.db.get(args.id);
    if (!profile) throw new ConvexError("User profile not found");

    // Legacy role is now a platform-privilege bundle (Phase 1 migration);
    // the stored `role` field is deleted.
    const privileges =
      args.role === "admin"
        ? (["platform.admin", "org.create"] as const)
        : args.role === "maker"
          ? (["org.create"] as const)
          : ([] as const);
    await ctx.db.patch(args.id, {
      privileges: [...privileges],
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
      profilePicUrl: profile.profilePic
        ? await ctx.storage.getUrl(profile.profilePic)
        : null,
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

    await ctx.db.patch(ctx.profile._id, updates);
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

    // Derived legacy role from the new sources of truth.
    const privileges = profile.privileges ?? [];
    if (privileges.includes("platform.admin")) return "admin";
    if (privileges.includes("org.create")) return "maker";
    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_user", (q) => q.eq("userProfileId", profile._id))
      .collect();
    return memberships.some(
      (m) =>
        m.status === "active" &&
        (m.role === "staff" || m.role === "admin" || m.role === "owner"),
    )
      ? "maker"
      : "client";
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
    // Makers = staff-tier org members, plus legacy org.create privilege holders.
    const memberships = await ctx.db.query("memberships").collect();
    const memberIds = new Set(
      memberships
        .filter(
          (m) =>
            m.status === "active" &&
            (m.role === "staff" || m.role === "admin" || m.role === "owner"),
        )
        .map((m) => m.userProfileId),
    );
    const allProfiles = await ctx.db.query("userProfile").collect();
    const makers = allProfiles.filter(
      (profile) =>
        memberIds.has(profile._id) ||
        (profile.privileges ?? []).includes("org.create"),
    );

    return Promise.all(
      makers.map(async (maker) => ({
        ...maker,
        profilePicUrl: maker.profilePic
          ? await ctx.storage.getUrl(maker.profilePic)
          : null,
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
    const { auth, headers } = await authComponent.getAuth(createAuth, ctx);
    await auth.api.adminUpdateUser({
      body: {
        userId: args.userId,
        data: {
          banned: true,
          banReason: args.banReason ?? "No reason provided",
          ...(args.banExpiresIn
            ? { banExpires: new Date(Date.now() + args.banExpiresIn * 1000) }
            : {}),
        },
      },
      headers,
    });
    const target = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (target) {
      await ctx.db.patch(target._id, {
        accountStatus: "suspended",
        banReason: args.banReason ?? "No reason provided",
        banExpiresAt: args.banExpiresIn
          ? Date.now() + args.banExpiresIn * 1000
          : undefined,
      });
    }
  },
});

export const unbanUser = authMutation({
  role: ["admin"],
  args: {
    userId: v.string(),
  },
  handler: async (ctx, args) => {
    const { auth, headers } = await authComponent.getAuth(createAuth, ctx);
    await auth.api.adminUpdateUser({
      body: {
        userId: args.userId,
        data: {
          banned: false,
          banReason: null,
          banExpires: null,
        },
      },
      headers,
    });
    const target = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (target) {
      await ctx.db.patch(target._id, {
        accountStatus: "active",
        banReason: undefined,
        banExpiresAt: undefined,
      });
    }
  },
});
