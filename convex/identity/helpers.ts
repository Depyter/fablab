import { ConvexError } from "convex/values";
import { getAll } from "convex-helpers/server/relationships";
import type { OrgRole } from "../../shared/policy";
import { isRecord } from "../../shared/primitives";
import { components, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { env } from "../_generated/server";
import { removeOrgMemberCommsAccess } from "../comms/helpers";
import { normalizeBoundedText } from "../content/helpers";
import {
  claimGatewayFileIds,
  getFileRecordById,
  getFileRecordByStorageId,
  releaseGatewayFileClaimsByStorageIds,
} from "../filesGateway/service";
import { writeAudit } from "../lib/audit";
import type { Actor } from "../lib/authz";
import { assertBoundedRows } from "../lib/boundedRows";
import {
  assertEpochMs,
  assertNoControlChars,
  compareByCreationAsc,
  compareStrings,
  MAX_DATE_MS,
  normalizeOptionalDescription,
  resolveRequiredScanLimit,
  resolveScanLimit,
} from "../lib/invariants";
import {
  getSafeProfilePicUrl,
  isSuspendedProfile,
} from "../lib/profileHelpers";
import { sanitizeProviderErrorMessage } from "../lib/providers/errors";
import { slugifyGeneric } from "../lib/text";

const MAX_ORG_DESCRIPTION_LENGTH = 2000;

const MAX_ORG_WEBSITE_URL_LENGTH = 500;

export const MAX_ACTIVE_ORGANIZATIONS_LIST = 500;

const MAX_ARCHIVE_INVITATION_SCAN = 1000;

export const MAX_LIST_SCAN = 1000;

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

export interface MyOrganizationSummary {
  _id: Id<"organizations">;
  name: string;
  slug: string;
  description: string | null;
  websiteUrl: string | null;
  timeZone: string;
  currency: string;
  status: Doc<"organizations">["status"];
  role: Doc<"memberships">["role"];
  membershipStatus: Doc<"memberships">["status"];
}

/** Raw org source helper (returns null when missing; archived rows included). */
export async function getOrganizationById(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
): Promise<Doc<"organizations"> | null> {
  return await ctx.db.get("organizations", organizationId);
}

export async function getOrganizationBySlug(
  ctx: DbCtx,
  slug: string,
): Promise<Doc<"organizations"> | null> {
  return await ctx.db
    .query("organizations")
    .withIndex("by_slug", (q) => q.eq("slug", slug))
    .first();
}

export async function getActiveOrganizationBySlug(
  ctx: DbCtx,
  orgSlug: string | undefined,
): Promise<Doc<"organizations"> | null> {
  if (orgSlug === undefined) return null;
  const slug = orgSlug.trim();
  if (!slug) return null;
  const organization = await getOrganizationBySlug(ctx, slug);
  return isOrganizationActive(organization) ? organization : null;
}

export type ListActiveOrganizationsArgs = { limit: number };

export interface ListActiveOrganizationsResult {
  organizations: Array<Doc<"organizations">>;
  truncated: boolean;
}

export async function listActiveOrganizations(
  ctx: DbCtx,
  args: ListActiveOrganizationsArgs,
): Promise<ListActiveOrganizationsResult> {
  const limit = resolveScanLimit(args.limit, MAX_ACTIVE_ORGANIZATIONS_LIST);
  const raw = await ctx.db
    .query("organizations")
    .withIndex("by_status", (q) => q.eq("status", "active"))
    .order("asc")
    .take(limit + 1);
  const truncated = raw.length > limit;
  return {
    organizations: truncated ? raw.slice(0, limit) : raw,
    truncated,
  };
}

export async function getOldestActiveOrganization(
  ctx: DbCtx,
  scanLimit?: number,
): Promise<Doc<"organizations"> | null> {
  const query = ctx.db
    .query("organizations")
    .withIndex("by_status", (q) => q.eq("status", "active"))
    .order("asc");
  if (scanLimit === undefined) return await query.first();
  const rows = await query.take(
    resolveScanLimit(scanLimit, MAX_ACTIVE_ORGANIZATIONS_LIST, {
      field: "scanLimit",
    }),
  );
  return [...rows].sort(compareByCreationAsc)[0] ?? null;
}

export const isOrganizationActive = (
  organization: Doc<"organizations"> | null | undefined,
): boolean => organization?.status === "active";

export function getOrganizationForActor(actor: Actor): Doc<"organizations"> {
  if (!actor.organization) throw new ConvexError("Organization required");
  return actor.organization;
}

function validateTimeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new ConvexError(`Invalid time zone: ${timeZone}`);
  }
  return timeZone;
}

function validateCurrency(currency: string): string {
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new ConvexError("Currency must be a 3-letter uppercase ISO code");
  }
  return currency;
}

function normalizeWebsiteUrl(websiteUrl: string): string | undefined {
  const trimmed = websiteUrl.trim();
  if (trimmed === "") return undefined;
  if (trimmed.length > MAX_ORG_WEBSITE_URL_LENGTH) {
    throw new ConvexError(
      `websiteUrl must be at most ${MAX_ORG_WEBSITE_URL_LENGTH} characters`,
    );
  }
  if (/[\p{Cc}]/u.test(websiteUrl)) {
    throw new ConvexError("websiteUrl must not contain control characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ConvexError("websiteUrl must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConvexError("websiteUrl must use http or https");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConvexError("websiteUrl must not contain credentials");
  }
  return parsed.toString();
}

function validateOrganizationName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new ConvexError("Organization name must not be empty");
  if (name.length > 200) {
    throw new ConvexError("Organization name must be at most 200 characters");
  }
  return name;
}

export interface CreateOrganizationArgs {
  actorProfileId: Id<"userProfile">;
  name: string;
  slug?: string;
  timeZone?: string;
  currency?: string;
}

export async function createOrganization(
  ctx: Pick<MutationCtx, "db">,
  args: CreateOrganizationArgs,
): Promise<{ organizationId: Id<"organizations">; slug: string }> {
  const name = validateOrganizationName(args.name);
  let slug: string;
  if (args.slug !== undefined) {
    slug = slugifyGeneric(args.slug);
    if (!slug) {
      throw new ConvexError("Organization slug must not be empty");
    }
  } else {
    slug = slugifyGeneric(name) || `org-${Date.now().toString(36)}`;
  }
  const timeZone = validateTimeZone(args.timeZone ?? "Asia/Manila");
  const currency = validateCurrency(args.currency ?? "PHP");
  if (await getOrganizationBySlug(ctx, slug)) {
    throw new ConvexError(`Organization slug already taken: ${slug}`);
  }
  const organizationId = await ctx.db.insert("organizations", {
    name,
    slug,
    timeZone,
    currency,
    status: "active",
  });
  await ctx.db.insert("memberships", {
    organizationId,
    userProfileId: args.actorProfileId,
    role: "owner",
    status: "active",
  });
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "org.created",
    targetType: "organization",
    targetId: organizationId,
    details: name,
  });
  return { organizationId, slug };
}

function resolveMyOrganizationsLimit(limit: number | undefined): number {
  return resolveScanLimit(limit, MAX_LIST_SCAN);
}

export async function listMyOrganizations(
  ctx: Pick<QueryCtx, "db">,
  args: { userProfileId: Id<"userProfile">; limit?: number },
): Promise<MyOrganizationSummary[]> {
  const limit = resolveMyOrganizationsLimit(args.limit);
  const orgCache = new Map<Id<"organizations">, Doc<"organizations"> | null>();
  const loadOrg = async (
    organizationId: Id<"organizations">,
  ): Promise<Doc<"organizations"> | null> => {
    if (!orgCache.has(organizationId)) {
      orgCache.set(
        organizationId,
        await ctx.db.get("organizations", organizationId),
      );
    }
    return orgCache.get(organizationId) ?? null;
  };
  const items: MyOrganizationSummary[] = [];
  let scanned = 0;
  for await (const membership of ctx.db
    .query("memberships")
    .withIndex("by_user", (q) => q.eq("userProfileId", args.userProfileId))
    .order("asc")) {
    scanned += 1;
    if (scanned > MAX_LIST_SCAN) {
      throw new ConvexError(
        `Too many memberships for this profile (max ${MAX_LIST_SCAN})`,
      );
    }
    const org = await loadOrg(membership.organizationId);
    if (!org) continue;
    items.push({
      _id: org._id,
      name: org.name,
      slug: org.slug,
      description: org.description ?? null,
      websiteUrl: org.websiteUrl ?? null,
      timeZone: org.timeZone,
      currency: org.currency,
      status: org.status,
      role: membership.role,
      membershipStatus: membership.status,
    });
    if (items.length >= limit) break;
  }
  return items;
}

export interface UpdateOrganizationArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  name?: string;
  timeZone?: string;
  currency?: string;
  description?: string;
  websiteUrl?: string;
}

export async function updateOrganization(
  ctx: Pick<MutationCtx, "db">,
  args: UpdateOrganizationArgs,
): Promise<void> {
  const patch = {
    ...(args.name !== undefined
      ? { name: validateOrganizationName(args.name) }
      : {}),
    ...(args.timeZone !== undefined
      ? { timeZone: validateTimeZone(args.timeZone) }
      : {}),
    ...(args.currency !== undefined
      ? { currency: validateCurrency(args.currency) }
      : {}),
    ...(args.description !== undefined
      ? {
          description: normalizeOptionalDescription(args.description, {
            maxLength: MAX_ORG_DESCRIPTION_LENGTH,
          }),
        }
      : {}),
    ...(args.websiteUrl !== undefined
      ? { websiteUrl: normalizeWebsiteUrl(args.websiteUrl) }
      : {}),
  };
  if (Object.keys(patch).length === 0) return;
  await ctx.db.patch("organizations", args.organizationId, patch);
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "org.updated",
    targetType: "organization",
    targetId: args.organizationId,
    details: Object.keys(patch).join(","),
  });
}

export interface ArchiveOrganizationArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
}

export async function archiveOrganization(
  ctx: Pick<MutationCtx, "db">,
  args: ArchiveOrganizationArgs,
): Promise<void> {
  await ctx.db.patch("organizations", args.organizationId, {
    status: "archived",
  });
  const pendingInvitations = assertBoundedRows(
    await ctx.db
      .query("invitations")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", args.organizationId).eq("status", "pending"),
      )
      .take(MAX_ARCHIVE_INVITATION_SCAN + 1),
    MAX_ARCHIVE_INVITATION_SCAN,
    "Pending invitations for organization archive",
  );
  for (const invitation of pendingInvitations) {
    await ctx.db.patch("invitations", invitation._id, { status: "expired" });
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "org.archived",
    targetType: "organization",
    targetId: args.organizationId,
  });
}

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

export const AUTO_JOIN_ORGANIZATION_BATCH_SIZE = 500;

export const MAX_PROFILE_MEMBERSHIP_SCAN = 10000;

export const MAX_PROFILE_MEMBERSHIP_SUMMARIES = 10000;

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
  const profiles = await getAll(ctx.db, "userProfile", profileIds);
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
  const raw = env.PLATFORM_ADMIN_EMAILS;
  if (!raw) return false;
  const allowed = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  return allowed.includes(normalizedEmail);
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
      internal.identity.mutations.liftExpiredBanInternal,
      scheduledArgs,
    );
    return true;
  }
  await ctx.scheduler.runAt(
    expectedBanExpiresAt,
    internal.identity.mutations.liftExpiredBanInternal,
    scheduledArgs,
  );
  return true;
}

type AutoJoinMutationCtx = Pick<MutationCtx, "db"> & BanSchedulerCtx;

export interface AutoJoinCursor {
  creationTime: number;
  id: Id<"organizations">;
}

async function processAutoJoinOrganizationBatch(
  ctx: AutoJoinMutationCtx,
  profileId: Id<"userProfile">,
  cursor: AutoJoinCursor | null,
): Promise<AutoJoinCursor | null> {
  const rows = await ctx.db
    .query("organizations")
    .withIndex("by_autoJoinRole_status", (q) => {
      const base = q.eq("autoJoinRole", "member").eq("status", "active");
      return cursor !== null
        ? base.gte("_creationTime", cursor.creationTime)
        : base;
    })
    .order("asc")
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) =>
      cursor === null
        ? true
        : q.or(
            q.gt(q.field("_creationTime"), cursor.creationTime),
            q.and(
              q.eq(q.field("_creationTime"), cursor.creationTime),
              q.gt(q.field("_id"), cursor.id),
            ),
          ),
    )
    .take(AUTO_JOIN_ORGANIZATION_BATCH_SIZE + 1);
  const hasMore = rows.length > AUTO_JOIN_ORGANIZATION_BATCH_SIZE;
  const batch = hasMore
    ? rows.slice(0, AUTO_JOIN_ORGANIZATION_BATCH_SIZE)
    : rows;
  for (const org of batch) {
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
    await audit(ctx, "member.autoJoined", "membership", membershipId, {
      organizationId: org._id,
      actorProfileId: profileId,
      details: `profile=${profileId}; role=member`,
    });
  }
  const last = batch[batch.length - 1];
  return hasMore && last !== undefined
    ? { creationTime: last._creationTime, id: last._id }
    : null;
}

async function scheduleAutoJoinContinuation(
  ctx: AutoJoinMutationCtx,
  profileId: Id<"userProfile">,
  cursor: AutoJoinCursor,
): Promise<void> {
  if (!ctx.scheduler) {
    throw new ConvexError("Scheduler unavailable for auto-join continuation");
  }
  await ctx.scheduler.runAfter(
    0,
    internal.identity.mutations.continueAutoJoinProfileOrganizations,
    { profileId, cursor },
  );
}

export async function continueAutoJoinProfileOrganizations(
  ctx: AutoJoinMutationCtx,
  args: { profileId: Id<"userProfile">; cursor: AutoJoinCursor },
): Promise<void> {
  const profile = await ctx.db.get("userProfile", args.profileId);
  if (!profile) return;
  const next = await processAutoJoinOrganizationBatch(
    ctx,
    args.profileId,
    args.cursor,
  );
  if (next !== null) {
    await scheduleAutoJoinContinuation(ctx, args.profileId, next);
  }
}

async function autoJoinProfileOrganizations(
  ctx: AutoJoinMutationCtx,
  profileId: Id<"userProfile">,
): Promise<void> {
  const next = await processAutoJoinOrganizationBatch(ctx, profileId, null);
  if (next !== null) {
    await scheduleAutoJoinContinuation(ctx, profileId, next);
  }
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
  await autoJoinProfileOrganizations(ctx, profileId);
  return profileId;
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
  let scanned = 0;
  for await (const m of ctx.db
    .query("memberships")
    .withIndex("by_user", (q) => q.eq("userProfileId", actor.profile._id))
    .order("asc")) {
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
  const defaultOrg = actor.organization;
  const { profilePic: _profilePic, ...profileWithoutRawPic } = actor.profile;
  return {
    ...profileWithoutRawPic,
    profilePicUrl: await getSafeProfilePicUrl(ctx, actor.profile.profilePic),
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

const INVITE_TTL_MS = 7 * 24 * 3600_000;

export const MAX_ORG_MEMBERSHIP_LIST_LIMIT = MAX_LIST_SCAN;

const MAX_ROLE_MEMBERSHIP_SCAN = 1000;

const MAX_DEFAULT_ORG_MEMBERSHIP_SCAN = 10000;

const MAX_ORG_EMAIL_INVITATION_SCAN = 1000;

const INVITE_PROFILE_SEARCH_WINDOW = 101;

export type MembershipRole = Doc<"memberships">["role"];

export type InvitationRole = Doc<"invitations">["role"];

export interface OrgMemberListEntry {
  membershipId: Id<"memberships">;
  userProfileId: Id<"userProfile">;
  name: string;
  email: string | null;
  role: MembershipRole;
  status: Doc<"memberships">["status"];
  profilePicUrl: string | null;
}

export interface AssignableStaffEntry {
  _id: Id<"userProfile">;
  userProfileId: Id<"userProfile">;
  name: string;
  profilePicUrl: string | null;
}

export interface InviteMemberArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  email: string;
  role: InvitationRole;
}

export interface AcceptInvitationArgs {
  invitationId: Id<"invitations">;
  actorProfile: Doc<"userProfile">;
}

export interface RevokeInvitationArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  invitationId: Id<"invitations">;
}

export interface ListMembersArgs {
  organizationId: Id<"organizations">;
  includeEmails: boolean;
}

export type ListAssignableStaffArgs = { organizationId: Id<"organizations"> };

type MemberMutationScope = {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsOwner: boolean;
  actorIsPlatformAdmin: boolean;
  membershipId: Id<"memberships">;
};

export type UpdateMemberRoleArgs = MemberMutationScope & {
  role: MembershipRole;
};

export type RemoveMemberArgs = MemberMutationScope;

export type SuspendMemberArgs = RemoveMemberArgs;

export type UnsuspendMemberArgs = RemoveMemberArgs;

function assertValidEmail(email: string): string {
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ConvexError("Invalid email address");
  }
  return email;
}

/** Raw membership lookup by org + user (includes suspended; no org archive check). */
export async function getMembershipForOrgUser(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
): Promise<Doc<"memberships"> | null> {
  return await ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) =>
      q.eq("organizationId", organizationId).eq("userProfileId", userProfileId),
    )
    .first();
}

export const getMembership = getMembershipForOrgUser;

export const isActiveOrgMembership = (
  membership: Doc<"memberships"> | null | undefined,
): boolean => membership?.status === "active";

function resolveOrgMembershipListLimit(limit: number | undefined): number {
  return resolveScanLimit(limit, MAX_ORG_MEMBERSHIP_LIST_LIMIT);
}

export async function listOrgMemberships(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  options?: { limit?: number },
): Promise<Array<Doc<"memberships">>> {
  const limit = resolveOrgMembershipListLimit(options?.limit);
  return await ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) => q.eq("organizationId", organizationId))
    .order("asc")
    .take(limit);
}

export async function listOrgMembershipsByRole(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  role: MembershipRole,
  limit: number,
): Promise<Array<Doc<"memberships">>> {
  const resolvedLimit = resolveRequiredScanLimit(
    limit,
    MAX_ORG_MEMBERSHIP_LIST_LIMIT,
  );
  return await ctx.db
    .query("memberships")
    .withIndex("by_org_role", (q) =>
      q.eq("organizationId", organizationId).eq("role", role),
    )
    .order("asc")
    .take(resolvedLimit);
}

export async function resolveDefaultOrganizationMembershipForProfile(
  ctx: DbCtx,
  userProfileId: Id<"userProfile">,
): Promise<{
  membership: Doc<"memberships">;
  organization: Doc<"organizations">;
} | null> {
  let scanned = 0;
  for await (const membership of ctx.db
    .query("memberships")
    .withIndex("by_user", (q) => q.eq("userProfileId", userProfileId))
    .order("asc")) {
    scanned++;
    if (scanned > MAX_DEFAULT_ORG_MEMBERSHIP_SCAN) {
      throw new ConvexError(
        `Memberships for default organization resolution exceeds the maximum of ${MAX_DEFAULT_ORG_MEMBERSHIP_SCAN} rows; archive old memberships`,
      );
    }
    if (membership.status !== "active") continue;
    const organization = await getOrganizationById(
      ctx,
      membership.organizationId,
    );
    if (organization && isOrganizationActive(organization)) {
      return { membership, organization };
    }
  }
  return null;
}

export const resolveDefaultOrganizationMembership =
  resolveDefaultOrganizationMembershipForProfile;

export async function countEffectiveMembersWithRole(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  role: MembershipRole,
  excludeMembershipId?: Id<"memberships">,
  now: number = Date.now(),
): Promise<number> {
  const rows = assertBoundedRows(
    await ctx.db
      .query("memberships")
      .withIndex("by_org_role", (q) =>
        q.eq("organizationId", organizationId).eq("role", role),
      )
      .take(MAX_ROLE_MEMBERSHIP_SCAN + 1),
    MAX_ROLE_MEMBERSHIP_SCAN,
    "Role memberships for effective member count",
  );
  let count = 0;
  for (const row of rows) {
    if (row._id === excludeMembershipId) continue;
    if (row.status !== "active") continue;
    const profile = await getProfileById(ctx, row.userProfileId);
    if (!profile) continue;
    if (isProfileSuspendedProfile(profile, now)) continue;
    count++;
  }
  return count;
}

export const countMembersWithRole = (
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  role: MembershipRole,
  now: number = Date.now(),
): Promise<number> =>
  countEffectiveMembersWithRole(ctx, organizationId, role, undefined, now);

export async function hasActiveOrgMembership(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
): Promise<boolean> {
  const organization = await getOrganizationById(ctx, organizationId);
  if (!isOrganizationActive(organization)) return false;
  return isActiveOrgMembership(
    await getMembershipForOrgUser(ctx, organizationId, userProfileId),
  );
}

export interface ActiveOrgMember {
  profile: Doc<"userProfile">;
  membership: Doc<"memberships">;
}

export async function getActiveOrgMember(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  now: number = Date.now(),
): Promise<ActiveOrgMember | null> {
  const profile = await getProfileById(ctx, userProfileId);
  if (!profile) return null;
  if (profile.accountDeletedAt !== undefined) return null;
  if (isProfileSuspendedProfile(profile, now)) return null;
  const membership = await getMembershipForOrgUser(
    ctx,
    organizationId,
    userProfileId,
  );
  if (!membership || !isActiveOrgMembership(membership)) return null;
  return { profile, membership };
}

export async function isActiveProfileAndMember(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  now: number = Date.now(),
): Promise<boolean> {
  const organization = await getOrganizationById(ctx, organizationId);
  if (!isOrganizationActive(organization)) return false;
  return (
    (await getActiveOrgMember(ctx, organizationId, userProfileId, now)) !== null
  );
}

export async function listOrgMemberProfileIds(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
): Promise<Array<Id<"userProfile">>> {
  const rows = await ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) => q.eq("organizationId", organizationId))
    .order("asc")
    .take(MAX_ORG_MEMBERSHIP_LIST_LIMIT + 1);
  if (rows.length > MAX_ORG_MEMBERSHIP_LIST_LIMIT) {
    throw new ConvexError(
      `Organization has more than ${MAX_ORG_MEMBERSHIP_LIST_LIMIT} memberships`,
    );
  }
  const seen = new Set<Id<"userProfile">>();
  const ids: Array<Id<"userProfile">> = [];
  for (const row of rows) {
    if (!isActiveOrgMembership(row)) continue;
    if (seen.has(row.userProfileId)) continue;
    seen.add(row.userProfileId);
    ids.push(row.userProfileId);
  }
  return ids;
}

export async function inviteMember(
  ctx: Pick<MutationCtx, "db">,
  args: InviteMemberArgs,
): Promise<{ invitationId: Id<"invitations"> }> {
  const email = assertValidEmail(normalizeEmail(args.email));
  const candidates = await ctx.db
    .query("userProfile")
    .withSearchIndex("search_email", (q) => q.search("email", email))
    .take(INVITE_PROFILE_SEARCH_WINDOW);
  const matchingProfiles = candidates.filter(
    (p) => normalizeStoredEmail(p.email) === email,
  );
  if (candidates.length >= INVITE_PROFILE_SEARCH_WINDOW) {
    throw new ConvexError(
      "Too many matching profiles for this email to safely check membership; invitation rejected",
    );
  }
  const nonDeleted = matchingProfiles.filter(
    (p) => p.accountDeletedAt === undefined,
  );
  const activeNonDeleted = nonDeleted.filter(
    (p) => !isProfileSuspendedProfile(p),
  );
  const profilesToCheck =
    activeNonDeleted.length > 0 ? activeNonDeleted : nonDeleted;
  for (const orgProfile of profilesToCheck) {
    const existing = await getMembershipForOrgUser(
      ctx,
      args.organizationId,
      orgProfile._id,
    );
    if (existing)
      throw new ConvexError("User is already a member of this organization");
  }
  const now = Date.now();
  const pending = assertBoundedRows(
    await ctx.db
      .query("invitations")
      .withIndex("by_org_email", (q) =>
        q.eq("organizationId", args.organizationId).eq("email", email),
      )
      .take(MAX_ORG_EMAIL_INVITATION_SCAN + 1),
    MAX_ORG_EMAIL_INVITATION_SCAN,
    "Invitations for organization email",
  );
  if (pending.some((i) => i.status === "pending" && i.expiresAt > now)) {
    throw new ConvexError("A pending invitation already exists for this email");
  }
  const invitationId = await ctx.db.insert("invitations", {
    organizationId: args.organizationId,
    email,
    role: args.role,
    invitedBy: args.actorProfileId,
    status: "pending",
    expiresAt: now + INVITE_TTL_MS,
  });
  await audit(ctx, "member.invited", "invitation", invitationId, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    details: `${email} as ${args.role}`,
  });
  return { invitationId };
}

export async function acceptInvitation(
  ctx: MutationCtx,
  args: AcceptInvitationArgs,
): Promise<{
  membershipId: Id<"memberships">;
  alreadyMember: boolean;
}> {
  const { actorProfile } = args;
  const invitation = await ctx.db.get("invitations", args.invitationId);
  if (!invitation) throw new ConvexError("Invitation not found");
  if (invitation.status !== "pending") {
    throw new ConvexError("Invitation is no longer pending");
  }
  if (invitation.expiresAt <= Date.now()) {
    throw new ConvexError("Invitation has expired");
  }
  const invitationEmail = normalizeEmail(invitation.email);
  if (normalizeEmail(actorProfile.email) !== invitationEmail) {
    throw new ConvexError("Invitation email does not match your account");
  }
  const authUser: unknown = await ctx.runQuery(
    components.betterAuth.adapter.findOne,
    {
      model: "user",
      where: [{ field: "_id", value: actorProfile.userId }],
    },
  );
  if (!isRecord(authUser)) {
    throw new ConvexError("Account not found");
  }
  const authRecord = authUser;
  if (authRecord.emailVerified !== true) {
    throw new ConvexError(
      "Email must be verified before accepting invitations",
    );
  }
  const authEmail =
    typeof authRecord.email === "string"
      ? normalizeEmail(authRecord.email)
      : "";
  if (authEmail !== invitationEmail) {
    throw new ConvexError("Invitation email does not match your account");
  }
  const org = await getOrganizationById(ctx, invitation.organizationId);
  if (!org) throw new ConvexError("Organization not found");
  if (!isOrganizationActive(org)) {
    throw new ConvexError("Organization archived");
  }
  const existing = await getMembershipForOrgUser(
    ctx,
    org._id,
    actorProfile._id,
  );
  if (existing) {
    await ctx.db.patch("invitations", invitation._id, {
      status: "accepted",
      acceptedBy: actorProfile._id,
    });
    await audit(
      ctx,
      "member.invitationAccepted",
      "invitation",
      invitation._id,
      {
        organizationId: org._id,
        actorProfileId: actorProfile._id,
        details: `alreadyMember; role=${invitation.role}`,
      },
    );
    return { membershipId: existing._id, alreadyMember: true };
  }
  const membershipId = await ctx.db.insert("memberships", {
    organizationId: org._id,
    userProfileId: actorProfile._id,
    role: invitation.role,
    status: "active",
  });
  await ctx.db.patch("invitations", invitation._id, {
    status: "accepted",
    acceptedBy: actorProfile._id,
  });
  await audit(ctx, "member.joined", "membership", membershipId, {
    organizationId: org._id,
    actorProfileId: actorProfile._id,
    details: invitation.role,
  });
  return { membershipId, alreadyMember: false };
}

export async function revokeInvitation(
  ctx: Pick<MutationCtx, "db">,
  args: RevokeInvitationArgs,
): Promise<void> {
  const invitation = await ctx.db.get("invitations", args.invitationId);
  if (!invitation || invitation.organizationId !== args.organizationId) {
    throw new ConvexError("Invitation not found in this organization");
  }
  if (invitation.status !== "pending") {
    throw new ConvexError("Invitation is no longer pending");
  }
  await ctx.db.patch("invitations", invitation._id, { status: "revoked" });
  await audit(ctx, "member.invitationRevoked", "invitation", invitation._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    details: invitation.email,
  });
}

export async function listMembers(
  ctx: Pick<QueryCtx, "db" | "storage">,
  args: ListMembersArgs,
): Promise<OrgMemberListEntry[]> {
  const rows = await ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) =>
      q.eq("organizationId", args.organizationId),
    )
    .order("asc")
    .take(MAX_LIST_SCAN + 1);
  if (rows.length > MAX_LIST_SCAN) {
    throw new ConvexError(
      `Too many memberships for this organization (max ${MAX_LIST_SCAN})`,
    );
  }
  const items: OrgMemberListEntry[] = [];
  for (const m of rows) {
    const profile = await getProfileById(ctx, m.userProfileId);
    if (!profile) continue;
    items.push({
      membershipId: m._id,
      userProfileId: profile._id,
      name: profile.name,
      email: args.includeEmails ? profile.email : null,
      role: m.role,
      status: m.status,
      profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
    });
  }
  return items;
}

export async function listAssignableStaff(
  ctx: Pick<QueryCtx, "db" | "storage">,
  args: ListAssignableStaffArgs,
): Promise<AssignableStaffEntry[]> {
  const seen = new Set<string>();
  const out: AssignableStaffEntry[] = [];
  let remainingBudget = MAX_ORG_MEMBERSHIP_LIST_LIMIT;
  for (const role of ["owner", "admin", "staff"] as const) {
    const rows = await ctx.db
      .query("memberships")
      .withIndex("by_org_role", (q) =>
        q.eq("organizationId", args.organizationId).eq("role", role),
      )
      .order("asc")
      .take(remainingBudget + 1);
    if (rows.length > remainingBudget) {
      throw new ConvexError(
        `Too many staff memberships for this organization (max ${MAX_ORG_MEMBERSHIP_LIST_LIMIT})`,
      );
    }
    remainingBudget -= rows.length;
    for (const membership of rows) {
      if (membership.status !== "active") continue;
      if (seen.has(membership.userProfileId)) continue;
      const profile = await getProfileById(ctx, membership.userProfileId);
      if (!profile || isProfileSuspendedProfile(profile)) continue;
      seen.add(profile._id);
      out.push({
        _id: profile._id,
        userProfileId: profile._id,
        name: profile.name,
        profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
      });
    }
  }
  return out.sort(
    (a, b) =>
      compareStrings(a.name, b.name) ||
      compareStrings(a.userProfileId, b.userProfileId),
  );
}

function assertCanMutateOwner(
  args: { actorIsOwner: boolean; actorIsPlatformAdmin: boolean },
  message: string,
): void {
  if (!args.actorIsOwner && !args.actorIsPlatformAdmin) {
    throw new ConvexError(message);
  }
}

async function assertNotLastOwner(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    target: Doc<"memberships">;
    message: string;
  },
): Promise<void> {
  const otherOwners = await countEffectiveMembersWithRole(
    ctx,
    args.organizationId,
    "owner",
    args.target._id,
  );
  if (otherOwners === 0) {
    throw new ConvexError(args.message);
  }
}

export async function updateMemberRole(
  ctx: Pick<MutationCtx, "db">,
  args: UpdateMemberRoleArgs,
): Promise<void> {
  const target = await ctx.db.get("memberships", args.membershipId);
  if (!target || target.organizationId !== args.organizationId) {
    throw new ConvexError("Membership not found in this organization");
  }
  if (target.role === args.role) return;
  if (args.role === "owner") {
    assertCanMutateOwner(args, "Only an owner can grant the owner role");
  }
  if (target.role === "owner" && args.role !== "owner") {
    assertCanMutateOwner(args, "Only an owner can change an owner's role");
    await assertNotLastOwner(ctx, {
      organizationId: args.organizationId,
      target,
      message: "Cannot demote the last owner of an organization",
    });
  }
  await ctx.db.patch("memberships", target._id, { role: args.role });
  await audit(ctx, "member.roleUpdated", "membership", target._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    details: `${target.role} -> ${args.role}`,
  });
}

export async function removeMember(
  ctx: Pick<MutationCtx, "db">,
  args: RemoveMemberArgs,
): Promise<void> {
  const target = await ctx.db.get("memberships", args.membershipId);
  if (!target || target.organizationId !== args.organizationId) {
    throw new ConvexError("Membership not found in this organization");
  }
  if (target.role === "owner") {
    assertCanMutateOwner(args, "Only an owner can remove an owner");
    await assertNotLastOwner(ctx, {
      organizationId: args.organizationId,
      target,
      message: "Cannot remove the last owner of an organization",
    });
  }
  const targetProfile = await getProfileById(ctx, target.userProfileId);
  await ctx.db.delete("memberships", target._id);
  await removeOrgMemberCommsAccess(ctx, {
    organizationId: args.organizationId,
    userProfileId: target.userProfileId,
  });
  const targetEmail = targetProfile
    ? normalizeStoredEmail(targetProfile.email)
    : "";
  if (targetEmail !== "") {
    const orgEmailInvitations = assertBoundedRows(
      await ctx.db
        .query("invitations")
        .withIndex("by_org_email", (q) =>
          q.eq("organizationId", args.organizationId).eq("email", targetEmail),
        )
        .take(MAX_ORG_EMAIL_INVITATION_SCAN + 1),
      MAX_ORG_EMAIL_INVITATION_SCAN,
      "Invitations for removed member email",
    );
    for (const invitation of orgEmailInvitations) {
      if (invitation.status !== "pending") continue;
      await ctx.db.patch("invitations", invitation._id, {
        status: "expired",
      });
    }
  }
  await audit(ctx, "member.removed", "membership", target._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    details: `profile=${target.userProfileId}; email=${targetProfile?.email ?? "unknown"}; role=${target.role}`,
  });
}

export async function suspendMember(
  ctx: Pick<MutationCtx, "db">,
  args: SuspendMemberArgs,
): Promise<void> {
  const target = await ctx.db.get("memberships", args.membershipId);
  if (!target || target.organizationId !== args.organizationId) {
    throw new ConvexError("Membership not found in this organization");
  }
  if (target.userProfileId === args.actorProfileId) {
    throw new ConvexError("You cannot suspend yourself");
  }
  if (target.status === "suspended") return;
  if (target.role === "owner") {
    assertCanMutateOwner(args, "Forbidden: insufficient-role");
    await assertNotLastOwner(ctx, {
      organizationId: args.organizationId,
      target,
      message: "Cannot suspend the last owner of an organization",
    });
  }
  await ctx.db.patch("memberships", target._id, { status: "suspended" });
  await audit(ctx, "member.suspended", "membership", target._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
  });
}

export async function unsuspendMember(
  ctx: Pick<MutationCtx, "db">,
  args: UnsuspendMemberArgs,
): Promise<void> {
  const target = await ctx.db.get("memberships", args.membershipId);
  if (!target || target.organizationId !== args.organizationId) {
    throw new ConvexError("Membership not found in this organization");
  }
  if (
    target.role === "owner" &&
    !args.actorIsOwner &&
    !args.actorIsPlatformAdmin
  ) {
    throw new ConvexError("Forbidden: insufficient-role");
  }
  if (target.status === "active") return;
  await ctx.db.patch("memberships", target._id, { status: "active" });
  await audit(ctx, "member.unsuspended", "membership", target._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
  });
}
