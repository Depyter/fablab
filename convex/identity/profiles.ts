// Phase 1 identity: profile sync from Better Auth, own-profile endpoints,
// platform ban/unban (with Better Auth mirroring), and the one-time legacy
// role backfill used during the Phase 1 migration window.
import { ConvexError, v } from "convex/values";
import { hasPlatformPrivilege } from "../../shared/policy";
import { components, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { normalizeBoundedText } from "../content/moderation";
import {
  claimGatewayFileIds,
  releaseGatewayFileClaimsByStorageIds,
} from "../filesGateway/claims";
import { writeAudit } from "../lib/audit";
import { type Actor, authzMutation, authzQuery } from "../lib/authz";
import {
  getSafeProfilePicUrl,
  isSuspendedProfile,
} from "../lib/profileHelpers";

async function findProfileByAuthSubject(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  authUserId: string,
) {
  return ctx.db
    .query("userProfile")
    .withIndex("by_userId", (q) => q.eq("userId", authUserId))
    .first();
}

const MAX_PROFILE_NAME_LENGTH = 200;

/**
 * Explicit bootstrap allowlist: PLATFORM_ADMIN_EMAILS is a comma-separated
 * list of email addresses (trimmed, case-insensitive, empty entries ignored).
 * Unset or empty means fail closed — no automatic platform admin promotion.
 */
function isAllowlistedPlatformAdminEmail(email: string): boolean {
  const raw = process.env.PLATFORM_ADMIN_EMAILS;
  if (!raw) return false;
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) return false;
  const allowlist = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  if (allowlist.length === 0) return false;
  return allowlist.includes(normalizedEmail);
}

function normalizeProfileName(raw: string): string {
  const name = normalizeBoundedText(raw, "name", MAX_PROFILE_NAME_LENGTH);
  if (!name) throw new ConvexError("Name must not be empty");
  if (/[\p{Cc}]/u.test(name)) {
    throw new ConvexError("name must not contain control characters");
  }
  return name;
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
  },
  handler: async (ctx, args) => {
    const existing = await findProfileByAuthSubject(ctx, args.authUserId);
    if (existing) {
      const patch: {
        name?: string;
        email?: string;
        privileges?: Array<"platform.admin" | "org.create">;
      } = {};
      if (existing.name !== args.name) patch.name = args.name;
      if (existing.email !== args.email) patch.email = args.email;
      const canBootstrapExisting =
        (existing.privileges ?? []).length === 0 &&
        existing.accountDeletedAt === undefined &&
        !isSuspendedProfile(existing) &&
        isAllowlistedPlatformAdminEmail(args.email);
      if (canBootstrapExisting) {
        patch.privileges = ["platform.admin", "org.create"];
      }
      if (Object.keys(patch).length > 0) {
        await ctx.db.patch("userProfile", existing._id, patch);
      }
      if (canBootstrapExisting) {
        await writeAudit(ctx, {
          action: "profile.bootstrapAdmin",
          targetType: "userProfile",
          targetId: existing._id,
          details: args.email.trim().toLowerCase(),
        });
      }
      return existing._id;
    }
    // Bootstrap platform admin only for explicitly allowlisted emails. Better
    // Auth roles are never consulted. An active non-deleted profile with no
    // privileges can be promoted once; replays are idempotent. Re-created auth
    // users with an allowlisted email receive a fresh grant by configuration.
    const bootstrapAdmin = isAllowlistedPlatformAdminEmail(args.email);
    const privileges: Array<"platform.admin" | "org.create"> = bootstrapAdmin
      ? ["platform.admin", "org.create"]
      : [];
    const profileId = await ctx.db.insert("userProfile", {
      userId: args.authUserId,
      name: args.name,
      email: args.email,
      privileges,
      accountStatus: "active",
    });
    if (bootstrapAdmin) {
      await writeAudit(ctx, {
        action: "profile.bootstrapAdmin",
        targetType: "userProfile",
        targetId: profileId,
        details: args.email.trim().toLowerCase(),
      });
    }
    // Auto-join active organizations that opt new accounts in. Idempotent:
    // skip any existing membership for (organization, profile).
    const activeOrgs = await ctx.db
      .query("organizations")
      .withIndex("by_status", (q) => q.eq("status", "active"))
      .collect();
    activeOrgs.sort(
      (a, b) =>
        a._creationTime - b._creationTime ||
        (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
    );
    for (const org of activeOrgs) {
      // Schema restricts autoJoinRole to the literal "member"; orgs without it
      // are invite-only.
      if (org.autoJoinRole !== "member") continue;
      const existingMembership = await ctx.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", org._id).eq("userProfileId", profileId),
        )
        .first();
      if (existingMembership) continue;
      const membershipId = await ctx.db.insert("memberships", {
        organizationId: org._id,
        userProfileId: profileId,
        role: "member",
        status: "active",
      });
      await writeAudit(ctx, {
        organizationId: org._id,
        actorProfileId: profileId,
        action: "member.autoJoined",
        targetType: "membership",
        targetId: membershipId,
        details: `profile=${profileId}; role=member`,
      });
    }
    return profileId;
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
      accountDeletedAt: Date.now(),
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

// platform.admin wins over any org role (even a plain member); then org
// owner/admin -> admin, staff -> maker; platform org.create -> maker (even
// for a plain member); finally members (and no-org accounts) are "client".
function deriveLegacyRole(actor: Actor): "admin" | "maker" | "client" {
  if (hasPlatformPrivilege(actor.profile.privileges, "platform.admin")) {
    return "admin";
  }
  const role = actor.orgRole;
  if (role === "owner" || role === "admin") return "admin";
  if (role === "staff") return "maker";
  if (hasPlatformPrivilege(actor.profile.privileges, "org.create")) {
    return "maker";
  }
  if (role === "member") return "client";
  return "client";
}

export const getMyProfile = authzQuery({
  args: {},
  handler: async (ctx) => {
    const { profile } = ctx.actor;
    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_user", (q) => q.eq("userProfileId", profile._id))
      .collect();
    const orderedMemberships = [...memberships].sort(
      (a, b) =>
        a._creationTime - b._creationTime ||
        (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
    );
    const withOrgNames = [];
    for (const m of orderedMemberships) {
      const org = await ctx.db.get("organizations", m.organizationId);
      if (org?.status !== "active") continue;
      withOrgNames.push({
        organizationId: m.organizationId,
        organizationName: org.name,
        organizationSlug: org.slug,
        role: m.role,
        status: m.status,
      });
    }
    const defaultOrg = ctx.actor.organization;
    const { profilePic: _profilePic, ...profileWithoutRawPic } = profile;
    return {
      ...profileWithoutRawPic,
      profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
      role: deriveLegacyRole(ctx.actor),
      orgRole: ctx.actor.orgRole,
      organization: defaultOrg
        ? {
            _id: defaultOrg._id,
            name: defaultOrg.name,
            slug: defaultOrg.slug,
            description: defaultOrg.description ?? null,
            websiteUrl: defaultOrg.websiteUrl ?? null,
            timeZone: defaultOrg.timeZone,
            currency: defaultOrg.currency,
          }
        : null,
      memberships: withOrgNames,
      defaultOrganizationId: defaultOrg?._id ?? null,
    };
  },
});

export const getMyRole = authzQuery({
  args: {},
  handler: async (ctx) => {
    return deriveLegacyRole(ctx.actor);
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
    const profileId = ctx.actor.profile._id;
    const previousProfilePic = ctx.actor.profile.profilePic;
    const patch: { name?: string; profilePic?: Id<"_storage"> } = {};
    if (args.name !== undefined) {
      patch.name = normalizeProfileName(args.name);
    }
    if (args.profilePic !== undefined && args.profilePicFileId !== undefined) {
      throw new ConvexError(
        "Specify only one of profilePic or profilePicFileId",
      );
    }
    let targetRecord: Doc<"fileRecords"> | null = null;
    if (args.profilePicFileId !== undefined) {
      targetRecord = await ctx.db.get("fileRecords", args.profilePicFileId);
      if (!targetRecord) throw new ConvexError("File not found");
    } else if (args.profilePic !== undefined) {
      const legacyStorageId = args.profilePic;
      targetRecord = await ctx.db
        .query("fileRecords")
        .withIndex("by_storage", (q) => q.eq("storageId", legacyStorageId))
        .first();
      if (!targetRecord) throw new ConvexError("File not found");
    }
    if (targetRecord) {
      const claimed = await claimGatewayFileIds(ctx, {
        fileIds: [targetRecord._id],
        claimedByType: "userProfile",
        claimedById: profileId,
        actorProfileId: profileId,
        organizationId: targetRecord.organizationId,
      });
      const claimedFile = claimed[0];
      if (!claimedFile) throw new ConvexError("File not found");
      patch.profilePic = claimedFile.storageId;
      if (
        previousProfilePic !== undefined &&
        previousProfilePic !== claimedFile.storageId
      ) {
        await releaseGatewayFileClaimsByStorageIds(ctx, {
          storageIds: [previousProfilePic],
          claimedByType: "userProfile",
          claimedById: profileId,
        });
      }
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
        details: Object.keys(patch).join(","),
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
    // Explicit tombstone set only by the Better Auth delete trigger. A normal
    // ban whose reason text happens to be "Account deleted" is still liftable.
    if (target.accountDeletedAt !== undefined) {
      throw new ConvexError("Cannot unban a deleted account");
    }
    const hasPersistedBanState =
      target.accountStatus === "suspended" ||
      target.banReason !== undefined ||
      target.banExpiresAt !== undefined;
    if (!hasPersistedBanState) return;
    const previousReason = target.banReason;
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
      details: previousReason,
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
