import { makeFunctionReference, type UserIdentity } from "convex/server";
import { ConvexError } from "convex/values";
import {
  customAction,
  customMutation,
  customQuery,
} from "convex-helpers/server/customFunctions";
import type { Doc, Id } from "./_generated/dataModel";
import {
  action,
  type MutationCtx,
  mutation,
  type QueryCtx,
  query,
} from "./_generated/server";
import { type RateLimitName, rateLimiter } from "./ratelimit";

type Role = "admin" | "maker" | "client";
type RoleCombo = Role | Role[];

/** True when the profile is suspended and the ban has not expired. */
export function isSuspendedProfile(
  profile: { accountStatus?: string; banExpiresAt?: number },
  now: number = Date.now(),
): boolean {
  return (
    profile.accountStatus === "suspended" &&
    (profile.banExpiresAt === undefined || profile.banExpiresAt > now)
  );
}

export function assertNotSuspended(profile: {
  accountStatus?: string;
  banExpiresAt?: number;
}): void {
  if (isSuspendedProfile(profile)) {
    throw new ConvexError("Account suspended");
  }
}

/**
 * Transitional legacy-tier check (Phase 1): legacy role names map to the
 * new sources of truth — platform.admin privilege for "admin", and
 * org.create/platform.admin privilege for "maker". Org-local memberships
 * never grant deployment-global legacy privileges. A "client" tier in the
 * list means any active authenticated user.
 */
async function profileHasAnyLegacyTier(
  _ctx: QueryCtx | MutationCtx,
  profile: ProfileTierFields,
  roles: Role[],
): Promise<boolean> {
  if (isSuspendedProfile(profile)) return false;
  const privileges = profile.privileges ?? [];
  const isPlatformAdmin = privileges.includes("platform.admin");
  if (roles.includes("admin") && isPlatformAdmin) return true;
  if (roles.includes("client")) return true;
  if (roles.includes("maker")) {
    return hasMakerTier(_ctx, profile);
  }
  return false;
}
/**
 * @param roles - check if user profile is any of the roles
 * @param user - current logged in user
 */
export type EffectiveLegacyRole = "admin" | "maker" | "client";

type ProfileTierFields = {
  _id: Id<"userProfile">;
  privileges?: ReadonlyArray<string>;
  accountStatus?: string;
  banExpiresAt?: number;
};

type TierCtx = { db: QueryCtx["db"] };

/**
 * Maker tier: org.create (or platform.admin) privilege only. Org staff
 * memberships do NOT grant legacy deployment-wide maker privileges.
 */
export async function hasMakerTier(
  _ctx: TierCtx,
  profile: ProfileTierFields,
): Promise<boolean> {
  if (isSuspendedProfile(profile)) return false;
  const privileges = profile.privileges ?? [];
  return (
    privileges.includes("org.create") || privileges.includes("platform.admin")
  );
}

/** Derives the legacy role tier from privileges (transitional). Suspended → client. */
export async function getEffectiveLegacyRole(
  ctx: TierCtx,
  profile: ProfileTierFields,
): Promise<EffectiveLegacyRole> {
  if (isSuspendedProfile(profile)) return "client";
  const privileges = profile.privileges ?? [];
  if (privileges.includes("platform.admin")) return "admin";
  if (await hasMakerTier(ctx, profile)) return "maker";
  return "client";
}

/** Platform admins and maker-tier users are "privileged" (legacy staff semantics). */
export async function isPrivilegedProfile(
  ctx: TierCtx,
  profile: ProfileTierFields,
): Promise<boolean> {
  return (await getEffectiveLegacyRole(ctx, profile)) !== "client";
}

/** True when the storage blob is flagged in the legacy files table or gateway. */
export async function isStorageFlagged(
  ctx: {
    db: Pick<QueryCtx, "db">["db"] | Pick<MutationCtx, "db">["db"];
  },
  storageId: Id<"_storage">,
): Promise<boolean> {
  const legacy = await ctx.db
    .query("files")
    .withIndex("by_storageId", (q) => q.eq("storageId", storageId))
    .first();
  if (legacy?.status === "flagged") return true;
  const gateway = await ctx.db
    .query("fileRecords")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .first();
  if (!gateway) return false;
  return gateway.status === "flagged" || gateway.moderationStatus === "flagged";
}

/** Storage URL for a profile picture, or null when missing/flagged/moderated. */
export async function getSafeProfilePicUrl(
  ctx: {
    db: Pick<QueryCtx, "db">["db"] | Pick<MutationCtx, "db">["db"];
    storage: Pick<QueryCtx, "storage">["storage"];
  },
  storageId: Id<"_storage"> | undefined,
): Promise<string | null> {
  if (!storageId) return null;
  if (await isStorageFlagged(ctx, storageId)) return null;
  return await ctx.storage.getUrl(storageId);
}

export async function checkAuthority(
  roles: RoleCombo,
  user: UserIdentity,
  ctx: QueryCtx | MutationCtx,
): Promise<boolean> {
  const profile = await ctx.db
    .query("userProfile")
    .withIndex("by_userId", (q) => q.eq("userId", user.subject))
    .first();

  if (!profile) throw new ConvexError("User profile not found");

  assertNotSuspended(profile);
  const roleList = Array.isArray(roles) ? roles : [roles];
  return profileHasAnyLegacyTier(ctx, profile, roleList);
}

/**
 * Validates and claims a list of uploaded files.
 * Removes them from the `pendingFiles` table so they cannot be claimed twice.
 * * @param ctx - The mutation context (provides ctx.db)
 * @param storageIds - An array of Convex storage IDs to claim
 */
export async function claimFiles(
  ctx: { db: MutationCtx["db"] },
  storageIds: Id<"_storage">[],
): Promise<void> {
  await Promise.all(
    storageIds.map(async (storageId) => {
      const trackedFile = await ctx.db
        .query("files")
        .withIndex("by_storageId", (q) => q.eq("storageId", storageId))
        .first();

      if (!trackedFile) {
        throw new ConvexError(`File ${storageId} does not exist.`);
      }

      await ctx.db.patch(trackedFile._id, {
        status: "claimed",
      });
    }),
  );
}

export async function deleteFiles(
  ctx: MutationCtx,
  storageIds: Id<"_storage">[],
): Promise<void> {
  await Promise.all(
    storageIds.map(async (storageId) => {
      const trackedFile = await ctx.db
        .query("files")
        .withIndex("by_storageId", (q) => q.eq("storageId", storageId))
        .first();

      if (!trackedFile) {
        throw new ConvexError(`Tracked file ${storageId} does not exist`);
      }

      await ctx.storage.delete(trackedFile.storageId);
      await ctx.db.delete(trackedFile._id);
    }),
  );
}

export function slugify(str: string): string {
  return str.trim().toLowerCase().replace(/\s+/g, "-");
}

export async function ensureAuthentication(ctx: { auth: QueryCtx["auth"] }) {
  const user = await ctx.auth.getUserIdentity();
  if (!user) {
    throw new ConvexError("Unauthenticated call");
  }
  return user;
}

export const authQuery = customQuery(query, {
  args: {},
  input: async (ctx, _args, opts: { role?: RoleCombo } = {}) => {
    const user = await ensureAuthentication(ctx);

    const profile = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) => q.eq("userId", user.subject))
      .first();

    if (!profile) throw new ConvexError("User profile not found");

    assertNotSuspended(profile);

    if (opts.role) {
      const roles = Array.isArray(opts.role) ? opts.role : [opts.role];
      if (!(await profileHasAnyLegacyTier(ctx, profile, roles))) {
        throw new ConvexError(
          "Unauthorized: You do not have the correct permissions to query.",
        );
      }
    }

    return { ctx: { user, profile }, args: {} };
  },
});

export const authMutation = customMutation(mutation, {
  args: {},
  input: async (
    ctx,
    _args,
    opts: { role?: RoleCombo; rateLimit?: RateLimitName } = {},
  ) => {
    const user = await ensureAuthentication(ctx);

    const profile = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) => q.eq("userId", user.subject))
      .first();

    if (!profile) throw new ConvexError("User profile not found");

    assertNotSuspended(profile);

    if (opts.rateLimit) {
      await rateLimiter.limit(ctx, opts.rateLimit, {
        key: profile._id,
        throws: true,
      });
    }

    if (opts.role) {
      const roles = Array.isArray(opts.role) ? opts.role : [opts.role];
      if (!(await profileHasAnyLegacyTier(ctx, profile, roles))) {
        throw new ConvexError(
          "Unauthorized: You do not have the correct permissions to mutate.",
        );
      }
    }

    return { ctx: { user, profile }, args: {} };
  },
});

export const publicQuery = query;
export const publicMutation = mutation;

const profileBySubjectRef = makeFunctionReference<
  "query",
  { subject: string },
  Doc<"userProfile"> | null
>("identity/profiles:getProfileByAuthSubjectInternal");

export const authAction = customAction(action, {
  args: {},
  input: async (ctx, _args, opts: { rateLimit?: RateLimitName } = {}) => {
    const user = await ensureAuthentication(ctx);
    const profile = await ctx.runQuery(profileBySubjectRef, {
      subject: user.subject,
    });
    if (!profile) throw new ConvexError("User profile not found");
    assertNotSuspended(profile);
    if (opts.rateLimit) {
      await rateLimiter.limit(ctx, opts.rateLimit, {
        key: profile._id,
        throws: true,
      });
    }
    return { ctx: { user, profile }, args: {} };
  },
});
