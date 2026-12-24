// Phase 1 identity profiles domain service: owns userProfile table
// reads/writes and business rules (Better Auth trigger sync, explicit
// allowlist platform-admin bootstrap, platform ban/unban with Better Auth
// mirroring + session revocation, own-profile DTOs and edits, profile picture
// gateway claim/release, and audit rows). Convex endpoints in
// ../profiles.ts stay thin authz/validator wrappers over these functions;
// other domains should call the exported profile lookup helpers below instead
// of reading or writing the userProfile table directly.
//
// Cross-domain file reads/claims/releases route through the files-gateway
// domain service; this service owns only identity table access.
import { ConvexError } from "convex/values";
import type { OrgRole } from "../../../shared/policy";
import { components, internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { normalizeBoundedText } from "../../content/service";
import {
  claimGatewayFileIds,
  getFileRecordById,
  getFileRecordByStorageId,
  releaseGatewayFileClaimsByStorageIds,
} from "../../filesGateway/service";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import { getPlatformAdminEmails } from "../../lib/config";
import {
  type DisplayLegacyRole,
  displayLegacyRoleForActor,
} from "../../lib/displayRole";
import {
  getSafeProfilePicUrl,
  isSuspendedProfile,
} from "../../lib/profileHelpers";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type ProfileReadCtx = Pick<QueryCtx, "db" | "storage">;
type MirrorBanCtx = Pick<MutationCtx, "runMutation">;
type ProfileMutationCtx = Pick<MutationCtx, "db" | "runMutation">;

const MAX_PROFILE_NAME_LENGTH = 200;

/**
 * Fail-closed ceiling for the indexed platform-admin candidate query used by
 * the last-admin guard. Exceeding it aborts the ban mutation rather than
 * truncating the count and possibly allowing the last admin to be removed.
 */
export const MAX_PLATFORM_ADMIN_ROWS = 1000;

/** Fail-closed cap for active organizations scanned during profile auto-join. */
export const MAX_AUTO_JOIN_ORGANIZATION_ROWS = 1000;

/** Fail-closed cap for memberships returned in the own-profile summary. */
export const MAX_PROFILE_MEMBERSHIP_ROWS = 1000;

/** Minimal actor shape needed to build display-only profile DTOs. */
export interface ProfileViewer {
  profile: Doc<"userProfile">;
  organization: Doc<"organizations"> | null;
  orgRole: OrgRole | null;
  platformAdmin?: boolean;
}

/** Organization membership summary embedded in the `getMyProfile` DTO. */
export interface MyProfileMembershipSummary {
  organizationId: Id<"organizations">;
  organizationName: string;
  organizationSlug: string;
  role: Doc<"memberships">["role"];
  status: Doc<"memberships">["status"];
}

/** Default-organization summary embedded in the `getMyProfile` DTO. */
export interface MyProfileOrganizationSummary {
  _id: Id<"organizations">;
  name: string;
  slug: string;
  description: string | null;
  websiteUrl: string | null;
  timeZone: string;
  currency: string;
}

/** Strict own-profile DTO returned by `getMyProfile`. */
export type MyProfileDto = Omit<Doc<"userProfile">, "profilePic"> & {
  profilePicUrl: string | null;
  role: DisplayLegacyRole;
  orgRole: OrgRole | null;
  organization: MyProfileOrganizationSummary | null;
  memberships: MyProfileMembershipSummary[];
  defaultOrganizationId: Id<"organizations"> | null;
};

export interface UpsertProfileFromAuthUserArgs {
  authUserId: string;
  name: string;
  email: string;
}

export interface SyncProfileFromAuthUpdateArgs {
  authUserId: string;
  name: string;
  email: string;
  banned?: boolean;
  banReason?: string | null;
  banExpiresAt?: number | null;
}

export interface SuspendProfileOnAuthDeleteArgs {
  authUserId: string;
}

export interface ApplyProfileBanStateArgs {
  profileId: Id<"userProfile">;
  suspended: boolean;
  reason?: string;
  expiresAt?: number;
}

export interface SyncBanToBetterAuthArgs {
  authUserId: string;
  suspended: boolean;
  reason?: string;
  expiresAt?: number;
}

export interface SyncAuthUserNameArgs {
  authUserId: string;
  name: string;
}

export interface UpdateMyProfileArgs {
  profileId: Id<"userProfile">;
  authUserId: string;
  previousProfilePic?: Id<"_storage">;
  name?: string;
  profilePic?: Id<"_storage">;
  profilePicFileId?: Id<"fileRecords">;
}

export interface RequestBanUserArgs {
  actorProfileId: Id<"userProfile">;
  profileId: Id<"userProfile">;
  reason?: string;
  expiresInSeconds?: number;
}

export interface RequestUnbanUserArgs {
  actorProfileId: Id<"userProfile">;
  profileId: Id<"userProfile">;
}

/**
 * Load a user profile by id. Returns `null` when the profile does not exist.
 * Cross-domain callers should use this source helper instead of reading the
 * `userProfile` table directly. Raw read caveat: suspended and
 * `accountDeletedAt` tombstoned rows are returned too; gate access with
 * `isProfileSuspendedProfile` / the active-member helpers.
 */
export async function getProfileById(
  ctx: DbCtx,
  profileId: Id<"userProfile">,
): Promise<Doc<"userProfile"> | null> {
  return await ctx.db.get("userProfile", profileId);
}

/**
 * Load a user profile by its Better Auth subject id (`userProfile.userId`)
 * using the `by_userId` index. Returns `null` when no profile exists for the
 * subject. Cross-domain callers should use this source helper instead of
 * reading the `userProfile` table directly. Raw read: suspended/tombstoned
 * profiles are returned as stored.
 */
export async function getProfileByUserId(
  ctx: DbCtx,
  userId: string,
): Promise<Doc<"userProfile"> | null> {
  return await ctx.db
    .query("userProfile")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
}

/**
 * Load multiple user profiles by id for cross-domain callers. The returned
 * array is positionally aligned with `profileIds`, with `null` for ids that
 * do not exist. Duplicate inputs produce repeated lookups/docs.
 */
export async function getProfilesByIds(
  ctx: DbCtx,
  profileIds: ReadonlyArray<Id<"userProfile">>,
): Promise<Array<Doc<"userProfile"> | null>> {
  const profiles: Array<Doc<"userProfile"> | null> = [];
  for (const profileId of profileIds) {
    profiles.push(await getProfileById(ctx, profileId));
  }
  return profiles;
}

/**
 * Load multiple user profiles by Better Auth subject id using `by_userId`.
 * Returned array is positionally aligned with `userIds` and uses `null` for
 * missing subjects; duplicate inputs repeat the lookup/result.
 */
export async function getProfilesByUserIds(
  ctx: DbCtx,
  userIds: ReadonlyArray<string>,
): Promise<Array<Doc<"userProfile"> | null>> {
  const profiles: Array<Doc<"userProfile"> | null> = [];
  for (const userId of userIds) {
    profiles.push(await getProfileByUserId(ctx, userId));
  }
  return profiles;
}

/**
 * Resolve raw profile display names for a bounded list of profile ids, in
 * input order, with `null` for missing profiles. Callers choose their own
 * fallback label ("Unknown", "Unknown Client", etc.).
 */
export async function getProfileNamesByIds(
  ctx: DbCtx,
  profileIds: ReadonlyArray<Id<"userProfile">>,
): Promise<Array<string | null>> {
  const profiles = await getProfilesByIds(ctx, profileIds);
  return profiles.map((profile) => profile?.name ?? null);
}

/**
 * Resolve one profile's display name (`userProfile.name`) or the provided
 * fallback (default `"Unknown"`) when the profile row is missing. Does not
 * filter suspended profiles; this is display-only and never an authorization
 * decision.
 */
export async function getProfileDisplayName(
  ctx: DbCtx,
  profileId: Id<"userProfile">,
  fallback = "Unknown",
): Promise<string> {
  const profile = await getProfileById(ctx, profileId);
  return profile?.name ?? fallback;
}

/**
 * Suspension check for a profile row (or missing/null profile): true when the
 * profile is suspended and its ban has not expired at `now`. Missing/null
 * profiles are not suspended.
 */
export function isProfileSuspendedProfile(
  profile:
    | Pick<Doc<"userProfile">, "accountStatus" | "banExpiresAt">
    | null
    | undefined,
  now: number = Date.now(),
): boolean {
  if (!profile) return false;
  return isSuspendedProfile(profile, now);
}

/**
 * Explicit bootstrap allowlist: PLATFORM_ADMIN_EMAILS is a comma-separated
 * list of email addresses (trimmed, case-insensitive, empty entries ignored).
 * Unset or empty means fail closed — no automatic platform admin promotion.
 */
function isAllowlistedPlatformAdminEmail(email: string): boolean {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) return false;
  return getPlatformAdminEmails().includes(normalizedEmail);
}

function normalizeProfileName(raw: string): string {
  const name = normalizeBoundedText(raw, "name", MAX_PROFILE_NAME_LENGTH);
  if (!name) throw new ConvexError("Name must not be empty");
  if (/[\p{Cc}]/u.test(name)) {
    throw new ConvexError("name must not contain control characters");
  }
  return name;
}

/**
 * Count effective platform admins (not currently suspended, excluding
 * `excludeProfileId`) through the indexed `platformAdmin` denormalization so
 * the last-admin guard never scans the whole `userProfile` table. Candidate
 * rows are read fail-closed with a `MAX_PLATFORM_ADMIN_ROWS` cap. Legacy rows
 * missing the derived flag are not returned by the index and therefore do not
 * count as "another admin": when the indexed count is zero the guard rejects
 * the ban instead of guessing. Auth sync paths heal the flag whenever an
 * existing profile is touched, and `requestBanUser` still checks the target's
 * raw `privileges` directly.
 */
async function countEffectivePlatformAdmins(
  ctx: DbCtx,
  excludeProfileId?: Id<"userProfile">,
): Promise<number> {
  const candidates = await ctx.db
    .query("userProfile")
    .withIndex("by_platformAdmin", (q) => q.eq("platformAdmin", true))
    .take(MAX_PLATFORM_ADMIN_ROWS + 1);
  const bounded = assertBoundedRows(
    candidates,
    MAX_PLATFORM_ADMIN_ROWS,
    "Platform admin candidate query",
  );
  return bounded.filter(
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
  ctx: MirrorBanCtx,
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

/**
 * Idempotent profile upsert used by the Better Auth onCreate trigger. Syncs
 * name/email on repeats, bootstraps platform privileges only for explicitly
 * allowlisted emails on active non-deleted privilege-less profiles, audits
 * every bootstrap, and auto-joins active orgs that opt new accounts in via
 * `autoJoinRole: "member"` with deterministic ordering and idempotent
 * memberships. Active-organization auto-join scans are bounded fail-closed via
 * `MAX_AUTO_JOIN_ORGANIZATION_ROWS`.
 */
export async function upsertProfileFromAuthUser(
  ctx: Pick<MutationCtx, "db">,
  args: UpsertProfileFromAuthUserArgs,
): Promise<Id<"userProfile">> {
  const existing = await getProfileByUserId(ctx, args.authUserId);
  if (existing) {
    const patch: {
      name?: string;
      email?: string;
      privileges?: Array<"platform.admin" | "org.create">;
      platformAdmin?: boolean;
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
    // Keep the derived index flag consistent and heal legacy rows missing the
    // flag whenever a profile is re-synced through the auth upsert path.
    const nextPlatformAdmin =
      canBootstrapExisting ||
      (existing.privileges ?? []).includes("platform.admin");
    if (existing.platformAdmin !== nextPlatformAdmin) {
      patch.platformAdmin = nextPlatformAdmin;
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
    platformAdmin: bootstrapAdmin,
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
  // skip any existing membership for (organization, profile). Bounded
  // fail-closed so a huge active-org set cannot truncate the scan silently.
  const activeOrgs = assertBoundedRows(
    await ctx.db
      .query("organizations")
      .withIndex("by_status", (q) => q.eq("status", "active"))
      .take(MAX_AUTO_JOIN_ORGANIZATION_ROWS + 1),
    MAX_AUTO_JOIN_ORGANIZATION_ROWS,
    "Active organizations for profile auto-join",
  );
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
}

/**
 * Better Auth onUpdate sync: only name/email (and a BA-originated ban=true).
 * An unrelated Better Auth update-user call must NEVER clear or alter local
 * suspension state; unbanning is driven by guarded Convex mutations. Also
 * heals the derived `platformAdmin` index flag on legacy rows it touches.
 * Handles a missing profile as a no-op, defaults nullish ban reasons to
 * "No reason provided", and treats null/undefined expiry as permanent.
 */
export async function syncProfileFromAuthUpdate(
  ctx: Pick<MutationCtx, "db">,
  args: SyncProfileFromAuthUpdateArgs,
): Promise<void> {
  const profile = await getProfileByUserId(ctx, args.authUserId);
  if (!profile) return;
  const patch: {
    name?: string;
    email?: string;
    platformAdmin?: boolean;
    accountStatus?: "active" | "suspended";
    banReason?: string | undefined;
    banExpiresAt?: number | undefined;
  } = {};
  if (profile.name !== args.name) patch.name = args.name;
  if (profile.email !== args.email) patch.email = args.email;
  // Heal the derived admin index flag for legacy rows missing it whenever an
  // auth update touches an existing profile (no privileges change here).
  const nextPlatformAdmin = (profile.privileges ?? []).includes(
    "platform.admin",
  );
  if (profile.platformAdmin !== nextPlatformAdmin) {
    patch.platformAdmin = nextPlatformAdmin;
  }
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
}

/**
 * Better Auth onDelete: tombstone the profile so issued tokens stop working
 * here. Missing profiles are a no-op; sets the explicit `accountDeletedAt`
 * tombstone and clears any expiry.
 */
export async function suspendProfileOnAuthDelete(
  ctx: Pick<MutationCtx, "db">,
  args: SuspendProfileOnAuthDeleteArgs,
): Promise<void> {
  const profile = await getProfileByUserId(ctx, args.authUserId);
  if (!profile) return;
  await ctx.db.patch("userProfile", profile._id, {
    accountStatus: "suspended",
    banReason: "Account deleted",
    banExpiresAt: undefined,
    accountDeletedAt: Date.now(),
  });
}

/**
 * Adapter-based Better Auth ban mirror + session revocation (no auth headers).
 * Preserved as an internal mutation endpoint for callers that need the mirror
 * without touching the local profile row.
 */
export async function syncBanToBetterAuth(
  ctx: MirrorBanCtx,
  args: SyncBanToBetterAuthArgs,
): Promise<void> {
  await mirrorBanState(ctx, {
    authUserId: args.authUserId,
    suspended: args.suspended,
    reason: args.reason,
    expiresAt: args.expiresAt,
  });
}

/**
 * Shared guarded-state helper: patch profile ban state and mirror it to the
 * Better Auth component (ban fields + active session revocation) atomically.
 * Missing profiles reject with "User profile not found".
 */
export async function applyProfileBanState(
  ctx: ProfileMutationCtx,
  args: ApplyProfileBanStateArgs,
): Promise<void> {
  const profile = await getProfileById(ctx, args.profileId);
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

/**
 * Keep Better Auth user.name consistent with local profile edits.
 */
export async function syncAuthUserName(
  ctx: MirrorBanCtx,
  args: SyncAuthUserNameArgs,
): Promise<void> {
  await ctx.runMutation(components.betterAuth.adapter.updateOne, {
    input: {
      model: "user",
      where: [{ field: "_id", value: args.authUserId }],
      update: { name: args.name, updatedAt: Date.now() },
    },
  });
}

/**
 * Build the current-profile DTO from an authz-resolved viewer: strips the raw
 * `profilePic` storage id, resolves a gateway-safe `profilePicUrl`, includes
 * only active-organization memberships in deterministic order (bounded
 * fail-closed via `MAX_PROFILE_MEMBERSHIP_ROWS`), and derives the
 * display-only legacy `role` via `displayLegacyRoleForActor` (never an
 * authorization decision; the authz wrapper already authenticated/screened
 * the actor).
 */
export async function getMyProfile(
  ctx: ProfileReadCtx,
  args: { actor: ProfileViewer },
): Promise<MyProfileDto> {
  const { actor } = args;
  const memberships = assertBoundedRows(
    await ctx.db
      .query("memberships")
      .withIndex("by_user", (q) => q.eq("userProfileId", actor.profile._id))
      .take(MAX_PROFILE_MEMBERSHIP_ROWS + 1),
    MAX_PROFILE_MEMBERSHIP_ROWS,
    "Memberships for own-profile summary",
  );
  const orderedMemberships = [...memberships].sort(
    (a, b) =>
      a._creationTime - b._creationTime ||
      (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
  );
  const withOrgNames: MyProfileMembershipSummary[] = [];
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
  const defaultOrg = actor.organization;
  const { profilePic: _profilePic, ...profileWithoutRawPic } = actor.profile;
  return {
    ...profileWithoutRawPic,
    profilePicUrl: await getSafeProfilePicUrl(ctx, actor.profile.profilePic),
    role: displayLegacyRoleForActor(actor),
    orgRole: actor.orgRole,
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
}

/**
 * Return the display-only legacy role for an authz-resolved viewer. This is
 * UI compatibility output only and must never be used for authorization.
 */
export function getMyRole(actor: {
  orgRole: OrgRole | null;
  platformAdmin?: boolean;
  profile: { privileges?: ReadonlyArray<string> };
}): DisplayLegacyRole {
  return displayLegacyRoleForActor(actor);
}

/**
 * Validate and apply own-profile edits. Rejects conflicting profile-picture
 * inputs, resolves legacy storage ids and file-record ids to a gateway claim
 * (claiming for `userProfile`/profileId), releases the previous picture claim
 * when replaced, patches the profile, mirrors name changes to Better Auth via
 * `syncAuthUserName`, and writes the `profile.updated` audit row with the
 * comma-joined patched field names. No-op writes nothing when no fields were
 * supplied.
 */
export async function updateMyProfile(
  ctx: ProfileMutationCtx,
  args: UpdateMyProfileArgs,
): Promise<void> {
  const patch: { name?: string; profilePic?: Id<"_storage"> } = {};
  if (args.name !== undefined) {
    patch.name = normalizeProfileName(args.name);
  }
  if (args.profilePic !== undefined && args.profilePicFileId !== undefined) {
    throw new ConvexError("Specify only one of profilePic or profilePicFileId");
  }
  let targetRecord: Doc<"fileRecords"> | null = null;
  if (args.profilePicFileId !== undefined) {
    targetRecord = await getFileRecordById(ctx, args.profilePicFileId);
    if (!targetRecord) throw new ConvexError("File not found");
  } else if (args.profilePic !== undefined) {
    targetRecord = await getFileRecordByStorageId(ctx, args.profilePic);
    if (!targetRecord) throw new ConvexError("File not found");
  }
  if (targetRecord) {
    const claimed = await claimGatewayFileIds(ctx, {
      fileIds: [targetRecord._id],
      claimedByType: "userProfile",
      claimedById: args.profileId,
      actorProfileId: args.profileId,
      organizationId: targetRecord.organizationId,
    });
    const claimedFile = claimed[0];
    if (!claimedFile) throw new ConvexError("File not found");
    patch.profilePic = claimedFile.storageId;
    if (
      args.previousProfilePic !== undefined &&
      args.previousProfilePic !== claimedFile.storageId
    ) {
      await releaseGatewayFileClaimsByStorageIds(ctx, {
        storageIds: [args.previousProfilePic],
        claimedByType: "userProfile",
        claimedById: args.profileId,
      });
    }
  }
  if (Object.keys(patch).length > 0) {
    await ctx.db.patch("userProfile", args.profileId, patch);
    if (patch.name !== undefined) {
      await ctx.runMutation(internal.identity.profiles.syncAuthUserName, {
        authUserId: args.authUserId,
        name: patch.name,
      });
    }
    await writeAudit(ctx, {
      actorProfileId: args.profileId,
      action: "profile.updated",
      targetType: "userProfile",
      targetId: args.profileId,
      details: Object.keys(patch).join(","),
    });
  }
}

/**
 * Platform-admin ban: rejects self-ban, requires a positive integer
 * `expiresInSeconds` when supplied, rejects missing targets, prevents banning
 * the last effective platform admin (active unsuspended admin other than the
 * target), patches suspended state, mirrors the ban + revokes Better Auth
 * sessions via `syncBanToBetterAuth`, and writes the `profile.ban` audit row.
 * Privilege gating is enforced by the endpoint authz boundary.
 */
export async function requestBanUser(
  ctx: ProfileMutationCtx,
  args: RequestBanUserArgs,
): Promise<void> {
  if (args.profileId === args.actorProfileId) {
    throw new ConvexError("You cannot ban yourself");
  }
  if (
    args.expiresInSeconds !== undefined &&
    (!Number.isInteger(args.expiresInSeconds) || args.expiresInSeconds <= 0)
  ) {
    throw new ConvexError("expiresInSeconds must be a positive integer");
  }
  const target = await getProfileById(ctx, args.profileId);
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
    actorProfileId: args.actorProfileId,
    action: "profile.ban",
    targetType: "userProfile",
    targetId: args.profileId,
    details: reason,
  });
}

/**
 * Platform-admin unban: rejects missing targets and explicit deleted-account
 * tombstones, treats already-unsuspended profiles with no persisted ban state
 * as a no-op (no mirror/audit), otherwise clears ban fields, mirrors the
 * unban to Better Auth via `syncBanToBetterAuth`, and writes the
 * `profile.unban` audit row carrying the previous reason. Privilege gating is
 * enforced by the endpoint authz boundary.
 */
export async function requestUnbanUser(
  ctx: ProfileMutationCtx,
  args: RequestUnbanUserArgs,
): Promise<void> {
  const target = await getProfileById(ctx, args.profileId);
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
    actorProfileId: args.actorProfileId,
    action: "profile.unban",
    targetType: "userProfile",
    targetId: args.profileId,
    details: previousReason,
  });
}
