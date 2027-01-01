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
import { timeIdTieBreakFilter } from "../../lib/pagination";
import {
  getSafeProfilePicUrl,
  isSuspendedProfile,
} from "../../lib/profileHelpers";
import { sanitizeProviderErrorMessage } from "../../lib/providers/errors";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
async function audit(
  ctx: Pick<MutationCtx, "db">,
  action: string,
  targetType: string,
  targetId: string,
  fields: {
    organizationId?: Id<"organizations">;
    actorProfileId?: Id<"userProfile">;
    details?: string;
  } = {},
): Promise<void> {
  await writeAudit(ctx, { action, targetType, targetId, ...fields });
}
type ProfileReadCtx = Pick<QueryCtx, "db" | "storage">;
type MirrorBanCtx = Pick<MutationCtx, "runMutation">;
type BanSchedulerCtx = {
  scheduler?: Pick<MutationCtx["scheduler"], "runAt" | "runAfter">;
};
type ProfileMutationCtx = Pick<MutationCtx, "db" | "runMutation"> &
  Partial<Pick<MutationCtx, "scheduler">>;
const MAX_PROFILE_NAME_LENGTH = 200;
export const MAX_BAN_EXPIRES_IN_SECONDS = 10 * 365 * 24 * 60 * 60;
export const BAN_LIFT_RETRY_DELAY_MS = 60_000;
export const MAX_BAN_LIFT_ATTEMPTS = 5;
export const MAX_PLATFORM_ADMIN_ROWS = 1000;
export const AUTO_JOIN_ORGANIZATION_BATCH_SIZE = 200;
export const MAX_AUTO_JOIN_ORGANIZATION_SCAN = 10000;
export const PROFILE_MEMBERSHIP_BATCH_SIZE = 200;
export const MAX_PROFILE_MEMBERSHIP_SCAN = 10000;
export const MAX_PROFILE_MEMBERSHIP_SUMMARIES = 10000;
export const BACKFILL_PROFILE_BATCH_SIZE = 100;
export const MAX_BACKFILL_PROFILE_SCAN = 1000;
export interface ProfileViewer {
  profile: Doc<"userProfile">;
  organization: Doc<"organizations"> | null;
  orgRole: OrgRole | null;
  platformAdmin?: boolean;
}
export interface MyProfileMembershipSummary {
  organizationId: Id<"organizations">;
  organizationName: string;
  organizationSlug: string;
  role: Doc<"memberships">["role"];
  status: Doc<"memberships">["status"];
}
export interface MyProfileOrganizationSummary {
  _id: Id<"organizations">;
  name: string;
  slug: string;
  description: string | null;
  websiteUrl: string | null;
  timeZone: string;
  currency: string;
}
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
  emailVerified?: boolean;
}
export interface ContinueAutoJoinProfileArgs {
  profileId: Id<"userProfile">;
  cursorCreationTime?: number;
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
export type SuspendProfileOnAuthDeleteArgs = { authUserId: string };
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
export type SyncAuthUserNameArgs = { authUserId: string; name: string };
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
/** Raw profile source helper (returns null when missing; tombstoned rows included). */
export async function getProfileById(
  ctx: DbCtx,
  profileId: Id<"userProfile">,
): Promise<Doc<"userProfile"> | null> {
  return await ctx.db.get("userProfile", profileId);
}
export async function getProfileByUserId(
  ctx: DbCtx,
  userId: string,
): Promise<Doc<"userProfile"> | null> {
  return await ctx.db
    .query("userProfile")
    .withIndex("by_userId", (q) => q.eq("userId", userId))
    .first();
}
export async function getProfilesByUserIds(
  ctx: DbCtx,
  userIds: ReadonlyArray<string>,
): Promise<Array<Doc<"userProfile"> | null>> {
  return await Promise.all(
    userIds.map((userId) => getProfileByUserId(ctx, userId)),
  );
}
export async function getProfileNamesByIds(
  ctx: DbCtx,
  profileIds: ReadonlyArray<Id<"userProfile">>,
): Promise<Array<string | null>> {
  const profiles = await Promise.all(
    profileIds.map((profileId) => getProfileById(ctx, profileId)),
  );
  return profiles.map((profile) => profile?.name ?? null);
}
export async function getProfileDisplayName(
  ctx: DbCtx,
  profileId: Id<"userProfile">,
  fallback = "Unknown",
): Promise<string> {
  return (await getProfileById(ctx, profileId))?.name ?? fallback;
}
/** Tombstoned or suspended-and-unexpired profiles are suspended; missing/null rows are not. */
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
/** Strict email normalization for new input; rejects control characters. */
export function normalizeEmail(email: string): string {
  assertNoControlChars(email, "email");
  return email.trim().toLowerCase();
}
/** Lenient normalization for already-stored email values; never throws. */
export function normalizeStoredEmail(email: string): string {
  return email.trim().toLowerCase();
}
/** Verified-email PLATFORM_ADMIN_EMAILS allowlist; unset/empty fails closed. */
function isAllowlistedPlatformAdminEmail(email: string): boolean {
  // Auth input is not a stored value: control whitespace (e.g. a trailing
  // newline) must never be trimmed into an allowlist match.
  if (/[\p{Cc}]/u.test(email)) return false;
  const normalizedEmail = normalizeStoredEmail(email);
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
  if (!args.suspended) return;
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
  if (args.attempt !== undefined) validateBanLiftAttempt(args.attempt);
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
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => (cursor === null ? true : timeIdTieBreakFilter(q, cursor)))
      .take(AUTO_JOIN_ORGANIZATION_BATCH_SIZE);
    if (rows.length === 0) {
      return { scanned, joined, isDone: true, nextCursor: null };
    }
    for (const org of rows) {
      scanned += 1;
      cursor = { creationTime: org._creationTime, id: org._id };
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
      await audit(ctx, "member.autoJoined", "membership", membershipId, {
        organizationId: org._id,
        actorProfileId: profileId,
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
    if (typeof ctx.db.normalizeId !== "function") {
      throw new ConvexError("Invalid cursorId");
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
async function auditBootstrapAdmin(
  ctx: Pick<MutationCtx, "db">,
  targetId: Id<"userProfile">,
  email: string,
): Promise<void> {
  await audit(ctx, "profile.bootstrapAdmin", "userProfile", targetId, {
    details: normalizeStoredEmail(email),
  });
}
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
      await auditBootstrapAdmin(ctx, existing._id, args.email);
    }
    return existing._id;
  }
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
    await auditBootstrapAdmin(ctx, profileId, args.email);
  }
  await driveAutoJoinScan(ctx, profileId, null);
  return profileId;
}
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
  await audit(
    ctx,
    "profile.backfillPlatformAdminFlags",
    "userProfile",
    "platformAdminBackfill",
    {
      details: `scanned=${scanned};updated=${updated};truncated=${truncated}`,
    },
  );
  return {
    scanned,
    updated,
    truncated,
    isDone: !truncated,
    continueCursor: truncated ? continueCursor : null,
  };
}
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
    patch.banExpiresAt = args.banExpiresAt ?? undefined;
  }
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
export async function applyProfileBanState(
  ctx: ProfileMutationCtx,
  args: ApplyProfileBanStateArgs,
): Promise<void> {
  const profile = await getProfileById(ctx, args.profileId);
  if (!profile) throw new ConvexError("User profile not found");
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
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => (cursor === null ? true : timeIdTieBreakFilter(q, cursor)))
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
/** Display-only legacy role (never used for authorization). */
export const getMyRole = displayLegacyRoleForActor;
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
  if (Object.keys(patch).length === 0) return;
  await ctx.db.patch("userProfile", args.profileId, patch);
  if (patch.name !== undefined) {
    await syncAuthUserName(ctx, {
      authUserId: args.authUserId,
      name: patch.name,
    });
  }
  await audit(ctx, "profile.updated", "userProfile", args.profileId, {
    actorProfileId: args.profileId,
    details: Object.keys(patch).join(","),
  });
}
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
  await audit(ctx, "profile.ban", "userProfile", args.profileId, {
    actorProfileId: args.actorProfileId,
    details: reason,
  });
}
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
      await audit(
        ctx,
        "profile.banExpiryFailed",
        "userProfile",
        args.profileId,
        {
          details: `attempt=${attempt};maxAttempts=${MAX_BAN_LIFT_ATTEMPTS};expectedBanExpiresAt=${args.expectedBanExpiresAt};error=${sanitizedError}`,
        },
      );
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
  await audit(ctx, "profile.banExpired", "userProfile", args.profileId, {
    ...(previousReason !== undefined ? { details: previousReason } : {}),
  });
  return { lifted: true, rescheduled: false };
}
export async function requestUnbanUser(
  ctx: ProfileMutationCtx,
  args: RequestUnbanUserArgs,
): Promise<void> {
  const target = await getProfileById(ctx, args.profileId);
  if (!target) throw new ConvexError("User profile not found");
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
  await audit(ctx, "profile.unban", "userProfile", args.profileId, {
    actorProfileId: args.actorProfileId,
    details: previousReason,
  });
}
