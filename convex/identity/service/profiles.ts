// Identity profiles domain service: owns userProfile table reads/writes and
// business rules (Better Auth trigger sync, explicit allowlist platform-admin
// bootstrap, platform ban/unban with Better Auth mirroring + session
// revocation, own-profile DTOs and edits, profile picture gateway
// claim/release, and audit rows). Convex endpoints in ../profiles.ts stay thin
// authz/validator wrappers over these functions; other domains should call the
// exported profile lookup helpers below instead of reading or writing the
// userProfile table directly.
//
// Cross-domain file reads/claims/releases route through the files-gateway
// domain service; this service owns only identity table access.
import { ConvexError } from "convex/values";
import type { OrgRole } from "../../../shared/policy";
import { isRecord } from "../../../shared/primitives";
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
  assertEpochMs,
  assertNoControlChars,
  MAX_DATE_MS,
  resolveScanLimit,
} from "../../lib/invariants";
import {
  getSafeProfilePicUrl,
  isSuspendedProfile,
} from "../../lib/profileHelpers";
import { sanitizeProviderErrorMessage } from "../../lib/providers/errors";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type ProfileReadCtx = Pick<QueryCtx, "db" | "storage">;
type MirrorBanCtx = Pick<MutationCtx, "runMutation">;
type BanSchedulerCtx = {
  scheduler?: Pick<MutationCtx["scheduler"], "runAt" | "runAfter">;
};
type ProfileMutationCtx = Pick<MutationCtx, "db" | "runMutation"> &
  Partial<Pick<MutationCtx, "scheduler">>;

const MAX_PROFILE_NAME_LENGTH = 200;
/** Hard ceiling for temporary ban durations (10 years) keeps expiry arithmetic safe. */
export const MAX_BAN_EXPIRES_IN_SECONDS = 10 * 365 * 24 * 60 * 60;
/** Base delay for exponential backoff when a timed-ban lift mirror fails. */
export const BAN_LIFT_RETRY_DELAY_MS = 60_000;
/** Maximum timed-ban lift attempts (initial + 4 retries) before stopping. */
export const MAX_BAN_LIFT_ATTEMPTS = 5;

/**
 * Fail-closed ceiling for the indexed platform-admin candidate query used by
 * the last-admin guard. Exceeding it aborts the ban mutation rather than
 * truncating the count and possibly allowing the last admin to be removed.
 */
export const MAX_PLATFORM_ADMIN_ROWS = 1000;

/** Batch size for keyset scans of active organizations during profile auto-join. */
export const AUTO_JOIN_ORGANIZATION_BATCH_SIZE = 200;

/**
 * Per-invocation safety bound on active organizations scanned during
 * auto-join. Profile creation never fails because the active-org count
 * exceeds this bound: when a scan stops at the bound with more rows
 * remaining, the remaining work defers to a scheduled
 * `continueAutoJoinProfile` hop (see `driveAutoJoinScan`) instead of
 * throwing or silently dropping auto-joins.
 */
export const MAX_AUTO_JOIN_ORGANIZATION_SCAN = 10000;

/** Batch size for keyset scans of memberships in the own-profile summary. */
export const PROFILE_MEMBERSHIP_BATCH_SIZE = 200;

/**
 * Safety bound on total membership rows scanned by `getMyProfile`.
 * Memberships are paginated in keyset batches, so a profile with more
 * rows than this bound fails closed rather than scanning unboundedly;
 * profiles with many inactive/archived memberships but few
 * active-organization ones are unaffected below the bound.
 */
export const MAX_PROFILE_MEMBERSHIP_SCAN = 10000;

/** Safety bound on active-organization summaries returned by `getMyProfile`. */
export const MAX_PROFILE_MEMBERSHIP_SUMMARIES = 10000;

/** Default page size for the platformAdmin-flag backfill scan. */
export const BACKFILL_PROFILE_BATCH_SIZE = 100;

/** Fail-closed ceiling for rows scanned by one backfill call (resume via cursor). */
export const MAX_BACKFILL_PROFILE_SCAN = 1000;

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
  /**
   * Better Auth `user.emailVerified` threaded from the onCreate trigger.
   * Platform-admin bootstrap requires `emailVerified === true`; omitted or
   * false never bootstraps (non-bootstrap upserts are unaffected).
   */
  emailVerified?: boolean;
}

export interface ContinueAutoJoinProfileArgs {
  profileId: Id<"userProfile">;
  /** Keyset cursor (`_creationTime` of the last scanned org); pair with `cursorId`. */
  cursorCreationTime?: number;
  /** Keyset cursor (`_id` of the last scanned org); pair with `cursorCreationTime`. */
  cursorId?: Id<"organizations">;
}

export interface ContinueAutoJoinProfileResult {
  scanned: number;
  joined: number;
  isDone: boolean;
  continueCursorCreationTime: number | null;
  continueCursorId: Id<"organizations"> | null;
}

export interface BackfillProfilePlatformAdminFlagsArgs {
  cursor?: string | null;
  batchSize?: number;
  maxScan?: number;
}

export interface BackfillProfilePlatformAdminFlagsResult {
  scanned: number;
  updated: number;
  truncated: boolean;
  isDone: boolean;
  continueCursor: string | null;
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
 * Load multiple user profiles by id. The returned array is positionally
 * aligned with `profileIds`, with `null` for ids that do not exist. Duplicate
 * inputs produce repeated lookups/docs.
 */
async function getProfilesByIds(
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
 * profile is tombstoned (`accountDeletedAt` set, regardless of ban expiry or
 * status), or suspended and its ban has not expired at `now`. Missing/null
 * profiles are not suspended. Tombstone semantics live here (not in
 * `lib/profileHelpers.isSuspendedProfile`) so timed-ban expiry can never
 * resurrect a deleted account.
 */
export function isProfileSuspendedProfile(
  profile:
    | Pick<
        Doc<"userProfile">,
        "accountStatus" | "banExpiresAt" | "accountDeletedAt"
      >
    | null
    | undefined,
  now: number = Date.now(),
): boolean {
  if (!profile) return false;
  if (profile.accountDeletedAt !== undefined) return true;
  return isSuspendedProfile(profile, now);
}

/**
 * Canonical email normalization shared by identity services: reject control
 * characters and trim/lowercase the address.
 */
export function normalizeEmail(email: string): string {
  assertNoControlChars(email, "email");
  return email.trim().toLowerCase();
}

/**
 * Explicit bootstrap allowlist: PLATFORM_ADMIN_EMAILS is a comma-separated
 * list of email addresses (trimmed, case-insensitive, empty entries ignored).
 * Unset or empty means fail closed — no automatic platform admin promotion.
 */
function isAllowlistedPlatformAdminEmail(email: string): boolean {
  const normalizedEmail = normalizeEmail(email);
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
      p.accountDeletedAt === undefined &&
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
      const rawResult: unknown = await ctx.runMutation(
        components.betterAuth.adapter.deleteMany,
        {
          input: {
            model: "session",
            where: [{ field: "userId", value: args.authUserId }],
          },
          paginationOpts: { cursor, numItems: 100 },
        },
      );
      if (!isRecord(rawResult)) {
        throw new Error("Unexpected Better Auth deleteMany result");
      }
      const record = rawResult;
      if (record.isDone === true) break;
      if (typeof record.continueCursor !== "string") {
        throw new Error("Unexpected Better Auth deleteMany cursor");
      }
      cursor = record.continueCursor;
    }
  }
}

function validateBanLiftAttempt(attempt: number | undefined): number {
  if (attempt === undefined) return 1;
  if (
    !Number.isSafeInteger(attempt) ||
    attempt < 1 ||
    attempt > MAX_BAN_LIFT_ATTEMPTS
  ) {
    throw new ConvexError(
      `attempt must be an integer between 1 and ${MAX_BAN_LIFT_ATTEMPTS}`,
    );
  }
  return attempt;
}

/**
 * Single scheduling helper for timed-ban expiry lifts. Every timed-ban writer
 * schedules through here with the exact stored expiry so `liftExpiredBan`
 * remains a strict OCC-guarded no-op when superseded. Early fires and failed
 * mirrors use the same helper (with an optional retry delay and next attempt
 * number) instead of dropping the lift; `attempt` is omitted from scheduled
 * args when not supplied so initial schedules and early-fire reschedules stay
 * unchanged. Returns `true` when a job was scheduled, `false` when no
 * scheduler was provided.
 */
async function scheduleBanExpiryLift(
  ctx: BanSchedulerCtx,
  args: {
    profileId: Id<"userProfile">;
    expectedBanExpiresAt: number;
    retryDelayMs?: number;
    attempt?: number;
  },
): Promise<boolean> {
  const expectedBanExpiresAt = assertEpochMs(
    args.expectedBanExpiresAt,
    "expectedBanExpiresAt",
  );
  if (args.attempt !== undefined) {
    validateBanLiftAttempt(args.attempt);
  }
  if (args.retryDelayMs !== undefined) {
    if (!Number.isSafeInteger(args.retryDelayMs) || args.retryDelayMs < 0) {
      throw new ConvexError("retryDelayMs must be a non-negative safe integer");
    }
  }
  if (!ctx.scheduler) return false;
  const scheduledArgs = {
    profileId: args.profileId,
    expectedBanExpiresAt,
    ...(args.attempt !== undefined ? { attempt: args.attempt } : {}),
  };
  if (args.retryDelayMs !== undefined) {
    await ctx.scheduler.runAfter(
      args.retryDelayMs,
      internal.identity.profiles.liftExpiredBanInternal,
      scheduledArgs,
    );
    return true;
  }
  await ctx.scheduler.runAt(
    expectedBanExpiresAt,
    internal.identity.profiles.liftExpiredBanInternal,
    scheduledArgs,
  );
  return true;
}

type AutoJoinCursor = {
  creationTime: number;
  id: Id<"organizations">;
};

type AutoJoinMutationCtx = Pick<MutationCtx, "db"> &
  Partial<Pick<MutationCtx, "scheduler">>;

/**
 * One auto-join scan invocation: keyset-batches over active organizations
 * (`by_status`, ascending `_creationTime`/`_id`) in
 * `AUTO_JOIN_ORGANIZATION_BATCH_SIZE` pages, joining only
 * `autoJoinRole: "member"` orgs idempotently. Stops after
 * `MAX_AUTO_JOIN_ORGANIZATION_SCAN` rows with `isDone: false` and a
 * keyset `nextCursor` when a full batch ends exactly at the bound (more
 * rows may remain); the caller defers the remainder instead of failing.
 * Keyset `.take()` batches (not `.paginate()`, which allows only one
 * paginated call per query execution) mirror
 * `resolveDefaultOrganizationMembershipForProfile` in `./memberships`.
 */
async function runAutoJoinScan(
  ctx: Pick<MutationCtx, "db">,
  profileId: Id<"userProfile">,
  initialCursor: AutoJoinCursor | null,
): Promise<{
  scanned: number;
  joined: number;
  isDone: boolean;
  nextCursor: AutoJoinCursor | null;
}> {
  let cursor: AutoJoinCursor | null = initialCursor;
  let scanned = 0;
  let joined = 0;
  for (;;) {
    const rows = await ctx.db
      .query("organizations")
      .withIndex("by_status", (q) => {
        const base = q.eq("status", "active");
        return cursor !== null
          ? base.gte("_creationTime", cursor.creationTime)
          : base;
      })
      .order("asc")
      // Keyset cursor tie-break skips rows at or before the cursor;
      // the index range already seeks to the cursor key.
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => {
        if (cursor === null) return true;
        return q.or(
          q.gt(q.field("_creationTime"), cursor.creationTime),
          q.and(
            q.eq(q.field("_creationTime"), cursor.creationTime),
            q.gt(q.field("_id"), cursor.id),
          ),
        );
      })
      .take(AUTO_JOIN_ORGANIZATION_BATCH_SIZE);
    if (rows.length === 0) {
      return { scanned, joined, isDone: true, nextCursor: null };
    }
    for (const org of rows) {
      scanned += 1;
      cursor = { creationTime: org._creationTime, id: org._id };
      // Schema restricts autoJoinRole to the literal "member"; orgs without
      // it are invite-only.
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
      joined += 1;
      await writeAudit(ctx, {
        organizationId: org._id,
        actorProfileId: profileId,
        action: "member.autoJoined",
        targetType: "membership",
        targetId: membershipId,
        details: `profile=${profileId}; role=member`,
      });
    }
    if (rows.length < AUTO_JOIN_ORGANIZATION_BATCH_SIZE) {
      return { scanned, joined, isDone: true, nextCursor: null };
    }
    if (scanned >= MAX_AUTO_JOIN_ORGANIZATION_SCAN) {
      return { scanned, joined, isDone: false, nextCursor: cursor };
    }
  }
}

/**
 * Drive auto-join scans to completion without ever bricking profile
 * creation on a large active-org count. Each invocation scans at most
 * `MAX_AUTO_JOIN_ORGANIZATION_SCAN` organizations; when more remain, the
 * remainder is scheduled as a `continueAutoJoinProfile` hop keyed by the
 * last scanned org's (`_creationTime`, `_id`) cursor, preserving
 * creation-order joins across hops. When no scheduler is available
 * (direct service calls), the scan simply continues in the same mutation
 * rather than silently dropping auto-joins.
 */
async function driveAutoJoinScan(
  ctx: AutoJoinMutationCtx,
  profileId: Id<"userProfile">,
  initialCursor: AutoJoinCursor | null,
): Promise<ContinueAutoJoinProfileResult> {
  let cursor: AutoJoinCursor | null = initialCursor;
  let scanned = 0;
  let joined = 0;
  for (;;) {
    const chunk = await runAutoJoinScan(ctx, profileId, cursor);
    scanned += chunk.scanned;
    joined += chunk.joined;
    if (chunk.isDone || chunk.nextCursor === null) {
      return {
        scanned,
        joined,
        isDone: true,
        continueCursorCreationTime: null,
        continueCursorId: null,
      };
    }
    if (ctx.scheduler) {
      await ctx.scheduler.runAfter(
        0,
        internal.identity.profiles.continueAutoJoinProfile,
        {
          profileId,
          cursorCreationTime: chunk.nextCursor.creationTime,
          cursorId: chunk.nextCursor.id,
        },
      );
      return {
        scanned,
        joined,
        isDone: false,
        continueCursorCreationTime: chunk.nextCursor.creationTime,
        continueCursorId: chunk.nextCursor.id,
      };
    }
    cursor = chunk.nextCursor;
  }
}

/**
 * Deferred auto-join continuation scheduled by `driveAutoJoinScan` when an
 * invocation hits `MAX_AUTO_JOIN_ORGANIZATION_SCAN`. Resumes the keyset
 * scan strictly after the cursor org, so joins stay in org creation
 * order across hops and replays are idempotent (existing memberships are
 * skipped). A missing profile is a no-op done. Cursor halves must be
 * supplied together.
 */
export async function continueAutoJoinProfile(
  ctx: AutoJoinMutationCtx,
  args: ContinueAutoJoinProfileArgs,
): Promise<ContinueAutoJoinProfileResult> {
  const hasCreationTime = args.cursorCreationTime !== undefined;
  const hasCursorId = args.cursorId !== undefined;
  if (hasCreationTime !== hasCursorId) {
    throw new ConvexError(
      "cursorCreationTime and cursorId must be provided together",
    );
  }
  let cursor: AutoJoinCursor | null = null;
  if (args.cursorCreationTime !== undefined && args.cursorId !== undefined) {
    const creationTime = args.cursorCreationTime;
    if (!Number.isFinite(creationTime) || creationTime < 0) {
      throw new ConvexError("cursorCreationTime must be a finite number >= 0");
    }
    const cursorId = ctx.db.normalizeId("organizations", args.cursorId);
    if (cursorId === null) {
      throw new ConvexError("Invalid cursorId");
    }
    cursor = { creationTime, id: cursorId };
  }
  const profile = await getProfileById(ctx, args.profileId);
  if (!profile) {
    return {
      scanned: 0,
      joined: 0,
      isDone: true,
      continueCursorCreationTime: null,
      continueCursorId: null,
    };
  }
  return await driveAutoJoinScan(ctx, args.profileId, cursor);
}

/**
 * Idempotent profile upsert used by the Better Auth onCreate trigger. Syncs
 * name/email on repeats, bootstraps platform privileges only for explicitly
 * allowlisted *verified* emails (`emailVerified === true`) on active
 * non-deleted privilege-less profiles, audits every bootstrap, and
 * auto-joins active orgs that opt new accounts in via
 * `autoJoinRole: "member"` with deterministic ordering and idempotent
 * memberships. The auto-join scan never fails profile creation: it
 * keyset-batches up to `MAX_AUTO_JOIN_ORGANIZATION_SCAN` orgs per
 * invocation and defers any remainder via `continueAutoJoinProfile`.
 */
export async function upsertProfileFromAuthUser(
  ctx: AutoJoinMutationCtx,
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
      args.emailVerified === true &&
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
        details: normalizeEmail(args.email),
      });
    }
    return existing._id;
  }
  // Bootstrap platform admin only for explicitly allowlisted *verified*
  // emails. Better Auth roles are never consulted. An active non-deleted
  // profile with no privileges can be promoted once; replays are idempotent.
  // Re-created auth users with an allowlisted verified email receive a fresh
  // grant by configuration.
  const bootstrapAdmin =
    args.emailVerified === true && isAllowlistedPlatformAdminEmail(args.email);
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
      details: normalizeEmail(args.email),
    });
  }
  // Auto-join active organizations that opt new accounts in. Idempotent:
  // skip any existing membership for (organization, profile). The scan
  // keyset-batches in creation order and defers (never drops) any orgs
  // beyond the per-invocation scan bound via a scheduled continuation,
  // so a huge active-org set cannot brick profile creation.
  await driveAutoJoinScan(ctx, profileId, null);
  return profileId;
}

/**
 * Backfill the derived `platformAdmin` index flag from raw `privileges` for
 * legacy rows that predate the denormalization (missing or stale flag). Safe
 * and idempotent: only rows whose flag differs from
 * `privileges.includes("platform.admin")` are patched, in bounded pagination
 * batches. One call scans at most `maxScan` rows (default/capped by
 * `MAX_BACKFILL_PROFILE_SCAN`) starting at `cursor`; when the cap is hit at a
 * page boundary the result is `truncated` with a `continueCursor` to resume
 * from. Writes a single summary audit row per call (never per-row audits).
 */
export async function backfillProfilePlatformAdminFlags(
  ctx: Pick<MutationCtx, "db">,
  args: BackfillProfilePlatformAdminFlagsArgs = {},
): Promise<BackfillProfilePlatformAdminFlagsResult> {
  const batchSize = resolveScanLimit(
    args.batchSize,
    BACKFILL_PROFILE_BATCH_SIZE * 5,
    {
      defaultLimit: BACKFILL_PROFILE_BATCH_SIZE,
      field: "batchSize",
    },
  );
  const maxScan = resolveScanLimit(
    args.maxScan,
    MAX_BACKFILL_PROFILE_SCAN * 10,
    {
      defaultLimit: MAX_BACKFILL_PROFILE_SCAN,
      field: "maxScan",
    },
  );
  let cursor: string | null = args.cursor ?? null;
  let scanned = 0;
  let updated = 0;
  let truncated = false;
  let continueCursor: string | null = null;
  for (;;) {
    // Indexed full-table scan via `by_userId`: `gte("userId", "")` covers
    // every profile — the empty string is the minimum string bound, so it
    // also includes a theoretically-empty userId (schema requires
    // `v.string()` with no minimum length).
    const page = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) => q.gte("userId", ""))
      .paginate({ numItems: batchSize, cursor });
    for (const profile of page.page) {
      scanned += 1;
      const nextPlatformAdmin = (profile.privileges ?? []).includes(
        "platform.admin",
      );
      if (profile.platformAdmin !== nextPlatformAdmin) {
        await ctx.db.patch("userProfile", profile._id, {
          platformAdmin: nextPlatformAdmin,
        });
        updated += 1;
      }
    }
    if (page.isDone) {
      truncated = false;
      continueCursor = null;
      break;
    }
    continueCursor = page.continueCursor;
    if (scanned >= maxScan) {
      truncated = true;
      break;
    }
    cursor = page.continueCursor;
  }
  await writeAudit(ctx, {
    action: "profile.backfillPlatformAdminFlags",
    targetType: "userProfile",
    targetId: "platformAdminBackfill",
    details: `scanned=${scanned};updated=${updated};truncated=${truncated}`,
  });
  return {
    scanned,
    updated,
    truncated,
    isDone: !truncated,
    continueCursor: truncated ? continueCursor : null,
  };
}

/**
 * Better Auth onUpdate sync: only name/email (and a BA-originated ban=true).
 * An unrelated Better Auth update-user call must NEVER clear or alter local
 * suspension state; unbanning is driven by guarded Convex mutations. Also
 * heals the derived `platformAdmin` index flag on legacy rows it touches.
 * Handles a missing profile as a no-op, defaults nullish ban reasons to
 * "No reason provided", treats null/undefined expiry as permanent, and
 * schedules the expiry lift for BA-originated timed bans (except tombstones).
 */
export async function syncProfileFromAuthUpdate(
  ctx: Pick<MutationCtx, "db"> & BanSchedulerCtx,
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
  if (
    args.banned === true &&
    args.banExpiresAt !== undefined &&
    args.banExpiresAt !== null
  ) {
    assertEpochMs(args.banExpiresAt, "banExpiresAt");
  }
  if (args.banned === true && profile.accountDeletedAt === undefined) {
    patch.accountStatus = "suspended";
    patch.banReason = args.banReason ?? "No reason provided";
    // null/undefined expiry means permanent: explicitly clear any stored
    // expiry instead of coalescing to the old value. Tombstoned profiles
    // remain terminal and are not rewritten by Better Auth ban updates.
    patch.banExpiresAt = args.banExpiresAt ?? undefined;
  }
  // banned === false is intentionally ignored here.
  if (Object.keys(patch).length > 0) {
    await ctx.db.patch("userProfile", profile._id, patch);
  }
  if (
    patch.banExpiresAt !== undefined &&
    profile.accountDeletedAt === undefined
  ) {
    await scheduleBanExpiryLift(ctx, {
      profileId: profile._id,
      expectedBanExpiresAt: patch.banExpiresAt,
    });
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
 * Shared ban-state writer: patch the authoritative profile row, mirror the
 * state (and revoke sessions on ban) to Better Auth, and schedule the expiry
 * lift for timed bans. Callers perform their own precondition/guard checks
 * before invoking this helper.
 */
async function writeProfileBanState(
  ctx: ProfileMutationCtx,
  args: {
    profile: Doc<"userProfile">;
    suspended: boolean;
    reason?: string;
    expiresAt?: number;
  },
): Promise<void> {
  if (args.suspended) {
    const reason = args.reason ?? "No reason provided";
    await ctx.db.patch("userProfile", args.profile._id, {
      accountStatus: "suspended",
      banReason: reason,
      banExpiresAt: args.expiresAt,
    });
    await mirrorBanState(ctx, {
      authUserId: args.profile.userId,
      suspended: true,
      reason,
      expiresAt: args.expiresAt,
    });
    if (args.expiresAt !== undefined) {
      await scheduleBanExpiryLift(ctx, {
        profileId: args.profile._id,
        expectedBanExpiresAt: args.expiresAt,
      });
    }
    return;
  }
  await ctx.db.patch("userProfile", args.profile._id, {
    accountStatus: "active",
    banReason: undefined,
    banExpiresAt: undefined,
  });
  await mirrorBanState(ctx, {
    authUserId: args.profile.userId,
    suspended: false,
  });
}

/**
 * Shared guarded-state helper: patch profile ban state and mirror it to the
 * Better Auth component (ban fields + active session revocation) atomically.
 * Missing profiles reject with "User profile not found"; tombstoned
 * (`accountDeletedAt`) profiles reject on both branches.
 */
export async function applyProfileBanState(
  ctx: ProfileMutationCtx,
  args: ApplyProfileBanStateArgs,
): Promise<void> {
  const profile = await getProfileById(ctx, args.profileId);
  if (!profile) throw new ConvexError("User profile not found");
  // Tombstones are terminal: neither (re-)banning nor unbanning may rewrite a
  // deleted account's state. The only legitimate tombstone setter is
  // `suspendProfileOnAuthDelete` (Better Auth onDelete trigger).
  if (profile.accountDeletedAt !== undefined) {
    throw new ConvexError("Cannot change ban state for a deleted account");
  }
  const expiresAt =
    args.suspended && args.expiresAt !== undefined
      ? assertEpochMs(args.expiresAt, "expiresAt")
      : undefined;
  await writeProfileBanState(ctx, {
    profile,
    suspended: args.suspended,
    reason: args.reason,
    expiresAt,
  });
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
 * only active-organization memberships in deterministic order, and derives
 * the display-only legacy `role` via `displayLegacyRoleForActor` (never an
 * authorization decision; the authz wrapper already authenticated/screened
 * the actor). Memberships are keyset-batched over `by_user` (ascending
 * `_creationTime`/`_id`, the same order the previous in-memory sort
 * produced) up to `MAX_PROFILE_MEMBERSHIP_SCAN` scanned rows, so profiles
 * with >1,000 total memberships mostly pointing at archived orgs still
 * succeed; scanning past the bound, or collecting more than
 * `MAX_PROFILE_MEMBERSHIP_SUMMARIES` active-organization summaries, fails
 * closed. Keyset `.take()` batches (not `.paginate()`, which allows only
 * one paginated call per query execution) mirror
 * `resolveDefaultOrganizationMembershipForProfile` in `./memberships`.
 */
export async function getMyProfile(
  ctx: ProfileReadCtx,
  args: { actor: ProfileViewer },
): Promise<MyProfileDto> {
  const { actor } = args;
  const withOrgNames: MyProfileMembershipSummary[] = [];
  let cursor: { creationTime: number; id: Id<"memberships"> } | null = null;
  let scanned = 0;
  for (;;) {
    const rows = await ctx.db
      .query("memberships")
      .withIndex("by_user", (q) => {
        const base = q.eq("userProfileId", actor.profile._id);
        return cursor !== null
          ? base.gte("_creationTime", cursor.creationTime)
          : base;
      })
      .order("asc")
      // Keyset cursor tie-break skips rows at or before the cursor;
      // the index range already seeks to the cursor key.
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => {
        if (cursor === null) return true;
        return q.or(
          q.gt(q.field("_creationTime"), cursor.creationTime),
          q.and(
            q.eq(q.field("_creationTime"), cursor.creationTime),
            q.gt(q.field("_id"), cursor.id),
          ),
        );
      })
      .take(PROFILE_MEMBERSHIP_BATCH_SIZE);
    for (const m of rows) {
      scanned += 1;
      if (scanned > MAX_PROFILE_MEMBERSHIP_SCAN) {
        throw new ConvexError(
          `Memberships for own-profile summary exceeds the maximum of ${MAX_PROFILE_MEMBERSHIP_SCAN} rows`,
        );
      }
      const org = await ctx.db.get("organizations", m.organizationId);
      if (org?.status !== "active") continue;
      withOrgNames.push({
        organizationId: m.organizationId,
        organizationName: org.name,
        organizationSlug: org.slug,
        role: m.role,
        status: m.status,
      });
      if (withOrgNames.length > MAX_PROFILE_MEMBERSHIP_SUMMARIES) {
        throw new ConvexError(
          `Active membership summaries for own-profile summary exceeds the maximum of ${MAX_PROFILE_MEMBERSHIP_SUMMARIES} rows`,
        );
      }
    }
    if (rows.length < PROFILE_MEMBERSHIP_BATCH_SIZE) break;
    const last = rows[rows.length - 1];
    if (last === undefined) break;
    cursor = { creationTime: last._creationTime, id: last._id };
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
    if (!targetRecord || targetRecord.uploadedBy !== args.profileId) {
      throw new ConvexError("File not found");
    }
  } else if (args.profilePic !== undefined) {
    targetRecord = await getFileRecordByStorageId(ctx, args.profilePic);
    if (!targetRecord || targetRecord.uploadedBy !== args.profileId) {
      throw new ConvexError("File not found");
    }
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
      await syncAuthUserName(ctx, {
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
 * Platform-admin ban: rejects self-ban, requires a safe positive integer
 * `expiresInSeconds` within `MAX_BAN_EXPIRES_IN_SECONDS` when supplied,
 * rejects missing targets, prevents banning the last effective platform admin
 * (active unsuspended admin other than the target), patches suspended state,
 * mirrors the ban + revokes Better Auth sessions via `syncBanToBetterAuth`,
 * schedules automatic expiry lifting through the shared scheduling helper when
 * `expiresAt` is set, and writes the `profile.ban` audit row. Privilege gating
 * is enforced by the endpoint authz boundary.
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
    (!Number.isSafeInteger(args.expiresInSeconds) ||
      args.expiresInSeconds <= 0 ||
      args.expiresInSeconds > MAX_BAN_EXPIRES_IN_SECONDS)
  ) {
    throw new ConvexError(
      `expiresInSeconds must be a positive integer no greater than ${MAX_BAN_EXPIRES_IN_SECONDS}`,
    );
  }
  const target = await getProfileById(ctx, args.profileId);
  if (!target) throw new ConvexError("User profile not found");
  if (target.accountDeletedAt !== undefined) {
    throw new ConvexError("Cannot ban a deleted account");
  }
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
      ? assertEpochMs(Date.now() + args.expiresInSeconds * 1000, "banExpiresAt")
      : undefined;
  const reason = args.reason ?? "No reason provided";
  await writeProfileBanState(ctx, {
    profile: target,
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
 * Scheduled ban-expiry lift: transitions a timed suspension back to `"active"`
 * when `expectedBanExpiresAt` still matches the stored `banExpiresAt` and the
 * profile is not tombstoned. Early fires reschedule for the stored expiry
 * preserving the current attempt; a failed Better Auth mirror retries with
 * exponential backoff up to `MAX_BAN_LIFT_ATTEMPTS` and then fails closed
 * (profile stays suspended) with a sanitized `profile.banExpiryFailed` audit
 * instead of looping forever. A superseded/expired-mismatched job no-ops under
 * the OCC guard. Timed-ban authz paths still consult the clock when evaluating
 * a stored expiry; the scheduled write ensures reactive query subscribers
 * observe the transition without relying on polling.
 */
export async function liftExpiredBan(
  ctx: ProfileMutationCtx,
  args: {
    profileId: Id<"userProfile">;
    expectedBanExpiresAt: number;
    attempt?: number;
  },
): Promise<{ lifted: boolean; rescheduled: boolean }> {
  const attempt = validateBanLiftAttempt(args.attempt);
  const target = await getProfileById(ctx, args.profileId);
  if (!target || target.accountDeletedAt !== undefined) {
    return { lifted: false, rescheduled: false };
  }
  if (
    target.accountStatus !== "suspended" ||
    target.banExpiresAt !== args.expectedBanExpiresAt
  ) {
    return { lifted: false, rescheduled: false };
  }
  const now = Date.now();
  if (target.banExpiresAt > now) {
    const rescheduled = await scheduleBanExpiryLift(ctx, {
      profileId: args.profileId,
      expectedBanExpiresAt: target.banExpiresAt,
      ...(args.attempt !== undefined ? { attempt: args.attempt } : {}),
    });
    return { lifted: false, rescheduled };
  }
  try {
    await syncBanToBetterAuth(ctx, {
      authUserId: target.userId,
      suspended: false,
    });
  } catch (error) {
    const remainingMs = MAX_DATE_MS - now;
    if (attempt >= MAX_BAN_LIFT_ATTEMPTS || remainingMs <= 0) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const sanitizedError = sanitizeProviderErrorMessage(rawMessage, {
        fallback: "Ban expiry lift failed",
        maxLength: 500,
      });
      await writeAudit(ctx, {
        action: "profile.banExpiryFailed",
        targetType: "userProfile",
        targetId: args.profileId,
        details: `attempt=${attempt};maxAttempts=${MAX_BAN_LIFT_ATTEMPTS};expectedBanExpiresAt=${args.expectedBanExpiresAt};error=${sanitizedError}`,
      });
      return { lifted: false, rescheduled: false };
    }
    if (!ctx.scheduler) throw error;
    const retryDelayMs = Math.min(
      BAN_LIFT_RETRY_DELAY_MS * 2 ** (attempt - 1),
      remainingMs,
    );
    await scheduleBanExpiryLift(ctx, {
      profileId: args.profileId,
      expectedBanExpiresAt: args.expectedBanExpiresAt,
      retryDelayMs,
      attempt: attempt + 1,
    });
    return { lifted: false, rescheduled: true };
  }
  const previousReason = target.banReason;
  await ctx.db.patch("userProfile", args.profileId, {
    accountStatus: "active",
    banReason: undefined,
    banExpiresAt: undefined,
  });
  await writeAudit(ctx, {
    action: "profile.banExpired",
    targetType: "userProfile",
    targetId: args.profileId,
    ...(previousReason !== undefined ? { details: previousReason } : {}),
  });
  return { lifted: true, rescheduled: false };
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
  await writeProfileBanState(ctx, {
    profile: target,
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
