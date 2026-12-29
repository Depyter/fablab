// Phase 1 identity memberships domain service: owns memberships, invitations,
// related userProfile reads, member-listing DTOs, and comms offboarding cleanup
// through the comms domain service API. Convex endpoints in ../memberships.ts
// stay thin authz/validator wrappers over these functions; other domains
// should call the exported helpers below instead of reading or writing these
// tables directly.
import { ConvexError } from "convex/values";
import { components } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { removeOrgMemberCommsAccess } from "../../comms/service";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import { assertNoControlChars, resolveScanLimit } from "../../lib/invariants";
import {
  decodeCursorTimeFields,
  decodeJsonCursorObject,
  encodeCursorTimeFields,
} from "../../lib/pagination";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";
import {
  getOrganizationById,
  isOrganizationActive,
  MAX_LIST_SCAN,
} from "./organizations";
import { getProfileById, isProfileSuspendedProfile } from "./profiles";

const INVITE_TTL_MS = 7 * 24 * 3600_000;
/** Hard cap for bounded membership list queries. */
export const MAX_ORG_MEMBERSHIP_LIST_LIMIT = MAX_LIST_SCAN;
/** Fail-closed cap for role-membership aggregates (last-owner guards). */
const MAX_ROLE_MEMBERSHIP_SCAN = 1000;
/**
 * Absolute safety bound for default-org membership resolution per profile.
 * Resolution scans the `by_user` index oldest-first in small keyset batches
 * and only fails closed once this many rows have been scanned without finding
 * an active membership in an active organization.
 */
const MAX_DEFAULT_ORG_MEMBERSHIP_SCAN = 10000;
/** Batch size for the keyset default-org membership scan. */
const DEFAULT_ORG_MEMBERSHIP_PAGE_SIZE = 100;
/** Fail-closed cap for invitations checked per organization+email. */
const MAX_ORG_EMAIL_INVITATION_SCAN = 1000;
/**
 * Search window for the invite duplicate check: fetch one row past the
 * 100-candidate threshold so an exact match buried beyond the window fails
 * closed instead of silently inviting a possible existing member.
 */
const INVITE_PROFILE_SEARCH_WINDOW = 101;

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

/** Organization membership role (owner/admin/staff/member). */
export type MembershipRole = Doc<"memberships">["role"];

/** Role that can be granted through an email invitation. */
export type InvitationRole = Doc<"invitations">["role"];

/** Member row returned by `listMembers`. */
export interface OrgMemberListEntry {
  membershipId: Id<"memberships">;
  userProfileId: Id<"userProfile">;
  name: string;
  email: string | null;
  role: MembershipRole;
  status: Doc<"memberships">["status"];
  profilePicUrl: string | null;
}

/** Staff-tier profile row returned by `listAssignableStaff`. */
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

export interface ListAssignableStaffArgs {
  organizationId: Id<"organizations">;
}

export interface UpdateMemberRoleArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsOwner: boolean;
  actorIsPlatformAdmin: boolean;
  membershipId: Id<"memberships">;
  role: MembershipRole;
}

export interface RemoveMemberArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsOwner: boolean;
  actorIsPlatformAdmin: boolean;
  membershipId: Id<"memberships">;
}

export interface SuspendMemberArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsOwner: boolean;
  actorIsPlatformAdmin: boolean;
  membershipId: Id<"memberships">;
}

export interface UnsuspendMemberArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsOwner: boolean;
  actorIsPlatformAdmin: boolean;
  membershipId: Id<"memberships">;
}

function normalizeEmail(email: string): string {
  assertNoControlChars(email, "email");
  const normalized = email.trim().toLowerCase();
  if (
    normalized.length > 320 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)
  ) {
    throw new ConvexError("Invalid email address");
  }
  return normalized;
}

/**
 * Load a membership by id. Returns `null` when it does not exist. Raw read:
 * includes suspended memberships and does not check organization archive
 * state. Cross-domain callers should use this source helper instead of reading
 * the `memberships` table directly.
 */
export async function getMembershipById(
  ctx: DbCtx,
  membershipId: Id<"memberships">,
): Promise<Doc<"memberships"> | null> {
  return await ctx.db.get("memberships", membershipId);
}

/**
 * Load the membership row for one profile within an organization using the
 * `by_org_user` index. Returns `null` when the profile has no membership row
 * in that organization (including deleted/missing profiles). Raw read: returns
 * suspended memberships too and does not check organization archive state;
 * gate with `isActiveOrgMembership` / the active helpers.
 */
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

/** Backwards-compatible alias for `getMembershipForOrgUser`. */
export async function getMembership(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
): Promise<Doc<"memberships"> | null> {
  return await getMembershipForOrgUser(ctx, organizationId, userProfileId);
}

/**
 * True when a membership exists and its status is `"active"`. A suspended or
 * missing membership is not active. Raw row check only; organization archive
 * state and profile suspension are checked separately (or use
 * `hasActiveOrgMembership` / `isActiveProfileAndMember`).
 */
export function isActiveOrgMembership(
  membership: Doc<"memberships"> | null | undefined,
): boolean {
  return membership?.status === "active";
}

interface OrgMembershipPageCursor {
  userProfileId: Id<"userProfile">;
  creationTime: number;
  id: Id<"memberships">;
}

function normalizeCursorId<TableName extends "userProfile" | "memberships">(
  ctx: DbCtx,
  table: TableName,
  value: unknown,
): Id<TableName> | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return typeof ctx.db.normalizeId === "function"
    ? ctx.db.normalizeId(table, value)
    : (value as Id<TableName>);
}

function decodeOrgMembershipPageCursor(
  ctx: DbCtx,
  raw: string,
): OrgMembershipPageCursor {
  const message = "Invalid organization membership page cursor";
  const obj = decodeJsonCursorObject(raw, message);
  const keys = Object.keys(obj);
  const allowedKeys = new Set([
    "userProfileId",
    "creationTime",
    "creationTimeFraction",
    "id",
  ]);
  if (
    keys.length < 3 ||
    keys.length > 4 ||
    keys.some((key) => !allowedKeys.has(key))
  ) {
    throw new ConvexError(message);
  }
  const userProfileId = normalizeCursorId(
    ctx,
    "userProfile",
    obj.userProfileId,
  );
  const id = normalizeCursorId(ctx, "memberships", obj.id);
  const creationTime = decodeCursorTimeFields(obj, message);
  if (userProfileId === null || id === null) {
    throw new ConvexError(message);
  }
  return {
    userProfileId,
    creationTime,
    id,
  };
}

function encodeOrgMembershipPageCursor(membership: Doc<"memberships">): string {
  return JSON.stringify({
    userProfileId: membership.userProfileId,
    ...encodeCursorTimeFields(membership._creationTime),
    id: membership._id,
  });
}

function resolveOrgMembershipListLimit(limit: number | undefined): number {
  return resolveScanLimit(limit, MAX_ORG_MEMBERSHIP_LIST_LIMIT);
}

/** Arguments for `listOrgMembershipsPage`. */
export interface ListOrgMembershipsPageArgs {
  organizationId: Id<"organizations">;
  /** Requested page size in `[1, MAX_ORG_MEMBERSHIP_LIST_LIMIT]`; defaults to max. */
  limit?: number;
  /** Opaque continuation cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

/** Bounded cursor-paginated result for `listOrgMembershipsPage`. */
export interface ListOrgMembershipsPageResult {
  items: Array<Doc<"memberships">>;
  rows: Array<Doc<"memberships">>;
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}

/**
 * Cursor-paginated list of membership rows for an organization in
 * `by_org_user` (`userProfileId`, `_creationTime`, `_id`) keyset order,
 * without filtering by role or status. Never crashes past `MAX_LIST_SCAN`.
 */
export async function listOrgMembershipsPage(
  ctx: DbCtx,
  args: ListOrgMembershipsPageArgs,
): Promise<ListOrgMembershipsPageResult> {
  const limit = resolveOrgMembershipListLimit(args.limit);
  const cursor =
    args.cursor !== undefined
      ? decodeOrgMembershipPageCursor(ctx, args.cursor)
      : null;
  let raw: Array<Doc<"memberships">>;
  if (cursor === null) {
    raw = await ctx.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q.eq("organizationId", args.organizationId),
      )
      .order("asc")
      .take(limit + 1);
  } else {
    const sameProfile = await ctx.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("userProfileId", cursor.userProfileId)
          .gte("_creationTime", cursor.creationTime),
      )
      .order("asc")
      // Keyset cursor tie-break skips same-time rows at/before the cursor id.
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) =>
        q.or(
          q.gt(q.field("_creationTime"), cursor.creationTime),
          q.and(
            q.eq(q.field("_creationTime"), cursor.creationTime),
            q.gt(q.field("_id"), cursor.id),
          ),
        ),
      )
      .take(limit + 1);
    if (sameProfile.length > limit) {
      raw = sameProfile;
    } else {
      const remaining = Math.min(
        limit - sameProfile.length,
        MAX_ORG_MEMBERSHIP_LIST_LIMIT,
      );
      const laterProfiles = await ctx.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .gt("userProfileId", cursor.userProfileId),
        )
        .order("asc")
        .take(remaining + 1);
      raw = [...sameProfile, ...laterProfiles];
    }
  }
  const truncated = raw.length > limit;
  const items = truncated ? raw.slice(0, limit) : raw;
  const last = items[items.length - 1];
  return {
    items,
    rows: items,
    truncated,
    hasMore: truncated,
    ...(truncated && last !== undefined
      ? { nextCursor: encodeOrgMembershipPageCursor(last) }
      : {}),
  };
}

/**
 * List membership rows for an organization in `by_org_user` index order,
 * without filtering by role or status. Returns a bounded first page of up to
 * `options.limit` (default `MAX_LIST_SCAN`) rows without crashing when an
 * organization has more memberships; use `listOrgMembershipsPage` for
 * multi-page cursor traversal.
 */
export async function listOrgMemberships(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  options?: { limit?: number },
): Promise<Array<Doc<"memberships">>> {
  const page = await listOrgMembershipsPage(ctx, {
    organizationId,
    limit: options?.limit,
  });
  return page.items;
}

/**
 * Bounded raw membership lookup for one organization and role using the
 * `by_org_role` index in ascending index order. Returns at most `limit` rows
 * (suspended memberships and missing-profile rows included, no status filter;
 * organization archive state is not checked). Callers that must detect
 * overflow can request `limit + 1` and inspect length.
 */
export async function listOrgMembershipsByRole(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  role: MembershipRole,
  limit: number,
): Promise<Array<Doc<"memberships">>> {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_ORG_MEMBERSHIP_LIST_LIMIT
  ) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_ORG_MEMBERSHIP_LIST_LIMIT}]`,
    );
  }
  return await ctx.db
    .query("memberships")
    .withIndex("by_org_role", (q) =>
      q.eq("organizationId", organizationId).eq("role", role),
    )
    .order("asc")
    .take(limit);
}

/**
 * Resolve a profile's default organization membership: the oldest active
 * membership (by `_creationTime`, then `_id`) whose organization exists and is
 * active. Scans the profile's rows via the `by_user` index in ascending
 * (oldest-first) index order in small keyset batches — never loading every
 * row at once — skipping suspended memberships and missing/archived
 * organizations, and returns `null` when no active membership points at an
 * active organization. Fails closed only after scanning
 * `MAX_DEFAULT_ORG_MEMBERSHIP_SCAN` rows without a match. Mirrors
 * `lib/authz` actor default-org resolution.
 */
export async function resolveDefaultOrganizationMembershipForProfile(
  ctx: DbCtx,
  userProfileId: Id<"userProfile">,
): Promise<{
  membership: Doc<"memberships">;
  organization: Doc<"organizations">;
} | null> {
  // Keyset batches via .take(), not .paginate(): Convex allows only one
  // paginated query per query execution, and this resolver runs inside
  // authzQuery/authzMutation wrappers. The index range seeks to the cursor
  // (_creationTime, then _id) like listActiveOrganizations.
  let cursor: { creationTime: number; id: Id<"memberships"> } | null = null;
  let scanned = 0;
  for (;;) {
    const rows = await ctx.db
      .query("memberships")
      .withIndex("by_user", (q) => {
        const base = q.eq("userProfileId", userProfileId);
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
      .take(DEFAULT_ORG_MEMBERSHIP_PAGE_SIZE);
    for (const membership of rows) {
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
    if (rows.length < DEFAULT_ORG_MEMBERSHIP_PAGE_SIZE) return null;
    const last = rows[rows.length - 1];
    if (last === undefined) return null;
    cursor = { creationTime: last._creationTime, id: last._id };
  }
}

/** Backwards-compatible alias for `resolveDefaultOrganizationMembershipForProfile`. */
export async function resolveDefaultOrganizationMembership(
  ctx: DbCtx,
  userProfileId: Id<"userProfile">,
): Promise<{
  membership: Doc<"memberships">;
  organization: Doc<"organizations">;
} | null> {
  return await resolveDefaultOrganizationMembershipForProfile(
    ctx,
    userProfileId,
  );
}

/**
 * Count effective members with a role: active membership, existing profile,
 * and profile not currently suspended (raw `accountStatus` is not enough —
 * expired bans lift via `isProfileSuspendedProfile` at the explicit `now`).
 * Optionally excludes one membership row (the mutation target) for
 * target-aware last-owner guards.
 */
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

/** Backwards-compatible alias for effective member counting. */
export async function countMembersWithRole(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  role: MembershipRole,
  now: number = Date.now(),
): Promise<number> {
  return await countEffectiveMembersWithRole(
    ctx,
    organizationId,
    role,
    undefined,
    now,
  );
}

/**
 * True when the organization exists and is active and the profile holds an
 * active membership row. Does not check profile existence or suspension; pair
 * with `getProfileById`/`isProfileSuspendedProfile` for diagnostics or use
 * `isActiveProfileAndMember` for the full active-profile gate. Archived or
 * missing organizations always return false.
 */
export async function hasActiveOrgMembership(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
): Promise<boolean> {
  const organization = await getOrganizationById(ctx, organizationId);
  if (!isOrganizationActive(organization)) return false;
  const membership = await getMembershipForOrgUser(
    ctx,
    organizationId,
    userProfileId,
  );
  return isActiveOrgMembership(membership);
}

/** Active profile + active membership pair returned by `getActiveOrgMember`. */
export interface ActiveOrgMember {
  profile: Doc<"userProfile">;
  membership: Doc<"memberships">;
}

/**
 * Load an active, eligible organization member pair for one profile id:
 * profile must exist, not be an `accountDeletedAt` tombstone, and not be
 * suspended at the explicit `now` (expired bans lift); membership status must
 * be `"active"`. Returns `null` otherwise. Does not check organization archive
 * state, so archived orgs can still resolve here — use
 * `isActiveProfileAndMember` or `isOrganizationActive` when org status must
 * also gate access.
 */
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

/**
 * Combined eligibility gate for notifications/reminders/events: requires the
 * organization to exist and be active, the membership to be active, and the
 * profile to exist, not be tombstoned, and not be suspended at the explicit
 * `now` (optional, defaults to `Date.now()`). Returns false for missing rows,
 * cross-org memberships, suspended memberships/profiles, archived orgs, and
 * deleted-account tombstones.
 */
export async function isActiveProfileAndMember(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  now: number = Date.now(),
): Promise<boolean> {
  const organization = await getOrganizationById(ctx, organizationId);
  if (!isOrganizationActive(organization)) return false;
  const active = await getActiveOrgMember(
    ctx,
    organizationId,
    userProfileId,
    now,
  );
  return active !== null;
}

const ORG_MEMBER_PROFILE_IDS_LOOKAHEAD_BATCH = 64;
const ORG_MEMBER_PROFILE_IDS_PROBE_LIMIT = 32;

interface OrgMemberProfileIdsCursor extends OrgMembershipPageCursor {
  lastEmittedProfileId: Id<"userProfile"> | null;
}

function decodeOrgMemberProfileIdsCursor(
  ctx: DbCtx,
  raw: string,
): OrgMemberProfileIdsCursor {
  const message = "Invalid organization member profile ids cursor";
  const obj = decodeJsonCursorObject(raw, message);
  const keys = Object.keys(obj);
  const allowedKeys = new Set([
    "userProfileId",
    "creationTime",
    "creationTimeFraction",
    "id",
    "lastEmittedProfileId",
  ]);
  if (
    keys.length < 4 ||
    keys.length > 5 ||
    keys.some((key) => !allowedKeys.has(key))
  ) {
    throw new ConvexError(message);
  }
  const userProfileId = normalizeCursorId(
    ctx,
    "userProfile",
    obj.userProfileId,
  );
  const id = normalizeCursorId(ctx, "memberships", obj.id);
  const lastEmittedProfileId =
    obj.lastEmittedProfileId === null
      ? null
      : normalizeCursorId(ctx, "userProfile", obj.lastEmittedProfileId);
  const creationTime = decodeCursorTimeFields(obj, message);
  if (
    userProfileId === null ||
    id === null ||
    (obj.lastEmittedProfileId !== null && lastEmittedProfileId === null)
  ) {
    throw new ConvexError(message);
  }
  return {
    userProfileId,
    creationTime,
    id,
    lastEmittedProfileId,
  };
}

function encodeOrgMemberProfileIdsCursor(
  membership: Doc<"memberships">,
  lastEmittedProfileId: Id<"userProfile"> | null,
): string {
  return JSON.stringify({
    userProfileId: membership.userProfileId,
    ...encodeCursorTimeFields(membership._creationTime),
    id: membership._id,
    lastEmittedProfileId,
  });
}

async function queryOrgMembershipBatch(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  cursor: OrgMembershipPageCursor | null,
  batchSize: number,
): Promise<Array<Doc<"memberships">>> {
  if (cursor === null) {
    return await ctx.db
      .query("memberships")
      .withIndex("by_org_user", (q) => q.eq("organizationId", organizationId))
      .order("asc")
      .take(batchSize);
  }
  const sameProfile = await ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) =>
      q
        .eq("organizationId", organizationId)
        .eq("userProfileId", cursor.userProfileId)
        .gte("_creationTime", cursor.creationTime),
    )
    .order("asc")
    // Keyset cursor tie-break skips same-time rows at/before the cursor id.
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) =>
      q.or(
        q.gt(q.field("_creationTime"), cursor.creationTime),
        q.and(
          q.eq(q.field("_creationTime"), cursor.creationTime),
          q.gt(q.field("_id"), cursor.id),
        ),
      ),
    )
    .take(batchSize);
  if (sameProfile.length >= batchSize) {
    return sameProfile;
  }
  const remaining = batchSize - sameProfile.length;
  const laterProfiles = await ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) =>
      q
        .eq("organizationId", organizationId)
        .gt("userProfileId", cursor.userProfileId),
    )
    .order("asc")
    .take(remaining);
  return [...sameProfile, ...laterProfiles];
}

/** Arguments for `listOrgMemberProfileIdsPage`. */
export interface ListOrgMemberProfileIdsPageArgs {
  organizationId: Id<"organizations">;
  /** Requested page size in `[1, MAX_ORG_MEMBERSHIP_LIST_LIMIT]`; defaults to max. */
  limit?: number;
  /** Opaque continuation cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

/** Bounded cursor-paginated result for `listOrgMemberProfileIdsPage`. */
export interface ListOrgMemberProfileIdsPageResult {
  items: Array<Id<"userProfile">>;
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}

/**
 * Cursor-paginated list of distinct profile ids holding an active membership
 * in an organization, sorted ascending by profile id via `by_org_user`.
 * Skips suspended/duplicate membership rows while advancing the keyset scan
 * cursor so non-matching rows are never re-scanned and callers never receive
 * silent drops.
 */
export async function listOrgMemberProfileIdsPage(
  ctx: DbCtx,
  args: ListOrgMemberProfileIdsPageArgs,
): Promise<ListOrgMemberProfileIdsPageResult> {
  const limit = resolveOrgMembershipListLimit(args.limit);
  const decodedCursor =
    args.cursor !== undefined
      ? decodeOrgMemberProfileIdsCursor(ctx, args.cursor)
      : null;
  let scanCursor: OrgMembershipPageCursor | null = decodedCursor
    ? {
        userProfileId: decodedCursor.userProfileId,
        creationTime: decodedCursor.creationTime,
        id: decodedCursor.id,
      }
    : null;
  let lastEmittedProfileId: Id<"userProfile"> | null =
    decodedCursor?.lastEmittedProfileId ?? null;
  const seen = new Set<Id<"userProfile">>();
  if (lastEmittedProfileId !== null) {
    seen.add(lastEmittedProfileId);
  }
  const items: Array<Id<"userProfile">> = [];
  let scanned = 0;
  let truncated = false;
  let lastConsumedRow: Doc<"memberships"> | undefined;

  while (scanned < MAX_ORG_MEMBERSHIP_LIST_LIMIT) {
    const remainingBudget = MAX_ORG_MEMBERSHIP_LIST_LIMIT - scanned;
    const desired =
      scanned === 0
        ? Math.min(limit + 1, MAX_ORG_MEMBERSHIP_LIST_LIMIT)
        : Math.max(
            limit - items.length + 1,
            ORG_MEMBER_PROFILE_IDS_LOOKAHEAD_BATCH,
          );
    const batchSize = Math.min(Math.max(desired, 1), remainingBudget);
    const batch = await queryOrgMembershipBatch(
      ctx,
      args.organizationId,
      scanCursor,
      batchSize,
    );
    if (batch.length === 0) break;

    for (const row of batch) {
      scanned += 1;
      if (!isActiveOrgMembership(row) || seen.has(row.userProfileId)) {
        lastConsumedRow = row;
        continue;
      }
      if (items.length >= limit) {
        truncated = true;
        break;
      }
      seen.add(row.userProfileId);
      items.push(row.userProfileId);
      lastEmittedProfileId = row.userProfileId;
      lastConsumedRow = row;
    }

    if (truncated) break;
    const batchLast = batch[batch.length - 1];
    if (batchLast === undefined || batch.length < batchSize) break;
    scanCursor = {
      userProfileId: batchLast.userProfileId,
      creationTime: batchLast._creationTime,
      id: batchLast._id,
    };
    if (scanned >= MAX_ORG_MEMBERSHIP_LIST_LIMIT) {
      const probe = await queryOrgMembershipBatch(
        ctx,
        args.organizationId,
        scanCursor,
        ORG_MEMBER_PROFILE_IDS_PROBE_LIMIT,
      );
      let foundMore = false;
      for (const row of probe) {
        if (!isActiveOrgMembership(row) || seen.has(row.userProfileId)) {
          lastConsumedRow = row;
          continue;
        }
        foundMore = true;
        break;
      }
      if (foundMore || probe.length >= ORG_MEMBER_PROFILE_IDS_PROBE_LIMIT) {
        truncated = true;
      }
      break;
    }
  }

  return {
    items,
    truncated,
    hasMore: truncated,
    ...(truncated && lastConsumedRow !== undefined
      ? {
          nextCursor: encodeOrgMemberProfileIdsCursor(
            lastConsumedRow,
            lastEmittedProfileId,
          ),
        }
      : {}),
  };
}

/**
 * List distinct profile ids that hold an active membership in an organization,
 * sorted by profile id for deterministic output. Does not load profiles, so
 * missing or suspended profiles are not filtered out here; use `listMembers`
 * or load the profile when suspension/existence matters. Organization archive
 * state is not checked, so archived orgs still return their active member ids.
 * Fails closed rather than silently dropping members when an organization
 * exceeds `MAX_ORG_MEMBERSHIP_LIST_LIMIT` memberships; callers handling large
 * organizations should paginate via `listOrgMemberProfileIdsPage`.
 */
export async function listOrgMemberProfileIds(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
): Promise<Array<Id<"userProfile">>> {
  const page = await listOrgMemberProfileIdsPage(ctx, { organizationId });
  if (page.truncated) {
    throw new ConvexError(
      `Organization has more than ${MAX_ORG_MEMBERSHIP_LIST_LIMIT} memberships for listOrgMemberProfileIds; use listOrgMemberProfileIdsPage`,
    );
  }
  return page.items;
}

/**
 * Load an invitation by id. Returns `null` when it does not exist.
 * Cross-domain callers should use this source helper instead of reading the
 * `invitations` table directly.
 */
export async function getInvitationById(
  ctx: DbCtx,
  invitationId: Id<"invitations">,
): Promise<Doc<"invitations"> | null> {
  return await ctx.db.get("invitations", invitationId);
}

/**
 * Create a pending email invitation valid for 7 days. Normalizes and validates
 * the email, rejects profiles that already belong to the organization
 * (preferring active non-deleted matches when duplicate profiles exist), and
 * rejects a duplicate unexpired pending invitation for the same org/email.
 * Fails closed when the bounded profile search window fills without an exact
 * match, rather than risking an invite to a possible existing member buried
 * past the window. Writes the `member.invited` audit row.
 */
export async function inviteMember(
  ctx: Pick<MutationCtx, "db">,
  args: InviteMemberArgs,
): Promise<{ invitationId: Id<"invitations"> }> {
  const email = normalizeEmail(args.email);

  // Bounded search-index lookup followed by an exact case-insensitive match
  // (the search index can return partial token matches/false positives).
  // Fail closed when the window fills without an exact match: the true
  // profile may sit just past a crowd of decoys sharing search tokens, and
  // inviting anyway could duplicate an existing member.
  const candidates = await ctx.db
    .query("userProfile")
    .withSearchIndex("search_email", (q) => q.search("email", email))
    .take(INVITE_PROFILE_SEARCH_WINDOW);
  const matchingProfiles = candidates.filter(
    (p) => p.email.trim().toLowerCase() === email,
  );
  // A full search-index window cannot prove all exact matches were seen; fail
  // closed regardless of whether one exact match appeared inside the window.
  if (candidates.length >= INVITE_PROFILE_SEARCH_WINDOW) {
    throw new ConvexError(
      "Too many matching profiles for this email to safely check membership; invitation rejected",
    );
  }
  // Deleted tombstones share emails with re-created accounts. Prefer active
  // non-deleted profiles; ignore tombstoned duplicates for membership checks.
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
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "member.invited",
    targetType: "invitation",
    targetId: invitationId,
    details: `${email} as ${args.role}`,
  });
  return { invitationId };
}

/**
 * Accept a pending, unexpired invitation for the authenticated profile.
 * Requires the profile email and verified Better Auth email to match the
 * invitation email, and the organization to exist and be active. Existing
 * memberships are marked accepted with an audit row (`alreadyMember: true`);
 * otherwise a new active membership is created with the invited role. No
 * invitation write happens if validation fails (mutation rollback preserves
 * the pending state).
 */
export async function acceptInvitation(
  ctx: MutationCtx,
  args: AcceptInvitationArgs,
): Promise<{
  membershipId: Id<"memberships">;
  alreadyMember: boolean;
}> {
  const { actorProfile } = args;
  const invitation = await getInvitationById(ctx, args.invitationId);
  if (!invitation) throw new ConvexError("Invitation not found");
  if (invitation.status !== "pending") {
    throw new ConvexError("Invitation is no longer pending");
  }
  if (invitation.expiresAt <= Date.now()) {
    // Keep status pending; throwing rolls back any write in this mutation.
    throw new ConvexError("Invitation has expired");
  }
  const invitationEmail = invitation.email.trim().toLowerCase();
  if (actorProfile.email.trim().toLowerCase() !== invitationEmail) {
    throw new ConvexError("Invitation email does not match your account");
  }
  const authUser: unknown = await ctx.runQuery(
    components.betterAuth.adapter.findOne,
    {
      model: "user",
      where: [{ field: "_id", value: actorProfile.userId }],
    },
  );
  if (authUser === null || typeof authUser !== "object") {
    throw new ConvexError("Account not found");
  }
  const authRecord = authUser as Record<string, unknown>;
  if (authRecord.emailVerified !== true) {
    throw new ConvexError(
      "Email must be verified before accepting invitations",
    );
  }
  const authEmail =
    typeof authRecord.email === "string"
      ? authRecord.email.trim().toLowerCase()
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
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: actorProfile._id,
      action: "member.invitationAccepted",
      targetType: "invitation",
      targetId: invitation._id,
      details: `alreadyMember; role=${invitation.role}`,
    });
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
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: actorProfile._id,
    action: "member.joined",
    targetType: "membership",
    targetId: membershipId,
    details: invitation.role,
  });
  return { membershipId, alreadyMember: false };
}

/**
 * Revoke a pending invitation scoped to an organization and write the
 * `member.invitationRevoked` audit row.
 */
export async function revokeInvitation(
  ctx: Pick<MutationCtx, "db">,
  args: RevokeInvitationArgs,
): Promise<void> {
  const invitation = await getInvitationById(ctx, args.invitationId);
  if (!invitation || invitation.organizationId !== args.organizationId) {
    throw new ConvexError("Invitation not found in this organization");
  }
  if (invitation.status !== "pending") {
    throw new ConvexError("Invitation is no longer pending");
  }
  await ctx.db.patch("invitations", invitation._id, { status: "revoked" });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "member.invitationRevoked",
    targetType: "invitation",
    targetId: invitation._id,
    details: invitation.email,
  });
}

/** Arguments for cursor-paginated `listMembersPage`. */
export interface ListMembersPageArgs extends ListMembersArgs {
  /** Requested page size in `[1, MAX_ORG_MEMBERSHIP_LIST_LIMIT]`; defaults to max. */
  limit?: number;
  /** Opaque continuation cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

/** Bounded cursor-paginated result for `listMembersPage`. */
export interface ListMembersPageResult {
  items: OrgMemberListEntry[];
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}

/**
 * Cursor-paginated organization member list with profile names and
 * gateway-safe profile-pic URLs (`by_org_user` ascending). Emails are included
 * only when `includeEmails` is true (staff-tier viewers); otherwise `email` is
 * `null`. Rows whose profile no longer exists are skipped.
 */
export async function listMembersPage(
  ctx: Pick<QueryCtx, "db" | "storage">,
  args: ListMembersPageArgs,
): Promise<ListMembersPageResult> {
  const page = await listOrgMembershipsPage(ctx, {
    organizationId: args.organizationId,
    limit: args.limit,
    cursor: args.cursor,
  });
  const items: OrgMemberListEntry[] = [];
  for (const m of page.items) {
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
  return {
    items,
    truncated: page.truncated,
    hasMore: page.hasMore,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}

/**
 * List organization members with profile names and gateway-safe profile-pic
 * URLs. Emails are included only when `includeEmails` is true (staff-tier
 * viewers); otherwise the `email` field is `null`. Rows whose profile no
 * longer exists are skipped. Fails closed when an organization exceeds
 * `MAX_ORG_MEMBERSHIP_LIST_LIMIT` raw membership rows so stale membership rows
 * cannot silently starve later live members out of the array response;
 * callers needing explicit truncation metadata should use `listMembersPage`.
 * Organization archive state is not checked here; callers must gate on the
 * active organization via authz/helpers.
 */
export async function listMembers(
  ctx: Pick<QueryCtx, "db" | "storage">,
  args: ListMembersArgs,
): Promise<OrgMemberListEntry[]> {
  const page = await listMembersPage(ctx, args);
  if (page.truncated) {
    throw new ConvexError(
      `Too many memberships for this organization (max ${MAX_LIST_SCAN}); use listMembersPage`,
    );
  }
  return page.items;
}

/**
 * List active, unsuspended staff-tier profiles (owner/admin/staff role) that
 * can be assigned to sessions, deduplicated by profile, excluding raw emails,
 * and sorted by name then profile id. Scans the `owner`, `admin`, and `staff`
 * role buckets through `by_org_role` under one shared
 * `MAX_ORG_MEMBERSHIP_LIST_LIMIT` (1,000) raw-row budget, failing closed when
 * the budget is exceeded rather than silently truncating or reading past
 * transaction limits. Missing or suspended profiles are skipped. Organization
 * archive state is not checked here; callers must gate on the active
 * organization via authz/helpers.
 */
export async function listAssignableStaff(
  ctx: Pick<QueryCtx, "db" | "storage">,
  args: ListAssignableStaffArgs,
): Promise<AssignableStaffEntry[]> {
  const staffRoles = ["owner", "admin", "staff"] as const;
  const memberships: Array<Doc<"memberships">> = [];
  let remainingBudget = MAX_ORG_MEMBERSHIP_LIST_LIMIT;
  for (const role of staffRoles) {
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
    memberships.push(...rows);
  }
  const seen = new Set<string>();
  const out: AssignableStaffEntry[] = [];
  for (const membership of memberships) {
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
  out.sort((a, b) => {
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    if (a.userProfileId < b.userProfileId) return -1;
    if (a.userProfileId > b.userProfileId) return 1;
    return 0;
  });
  return out;
}

/**
 * Change a membership role scoped to an organization. No-op when the role is
 * unchanged (no audit). Enforces owner/platform-admin guards for granting
 * owner or changing an owner's role, rejects demoting the last effective
 * owner, and writes the `member.roleUpdated` audit row.
 */
export async function updateMemberRole(
  ctx: Pick<MutationCtx, "db">,
  args: UpdateMemberRoleArgs,
): Promise<void> {
  const target = await getMembershipById(ctx, args.membershipId);
  if (!target || target.organizationId !== args.organizationId) {
    throw new ConvexError("Membership not found in this organization");
  }
  if (target.role === args.role) return;
  if (
    args.role === "owner" &&
    !args.actorIsOwner &&
    !args.actorIsPlatformAdmin
  ) {
    throw new ConvexError("Only an owner can grant the owner role");
  }
  if (target.role === "owner" && args.role !== "owner") {
    if (!args.actorIsOwner && !args.actorIsPlatformAdmin) {
      throw new ConvexError("Only an owner can change an owner's role");
    }
    const otherOwners = await countEffectiveMembersWithRole(
      ctx,
      args.organizationId,
      "owner",
      target._id,
    );
    if (otherOwners === 0) {
      throw new ConvexError("Cannot demote the last owner of an organization");
    }
  }
  await ctx.db.patch("memberships", target._id, { role: args.role });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "member.roleUpdated",
    targetType: "membership",
    targetId: target._id,
    details: `${target.role} -> ${args.role}`,
  });
}

/**
 * Remove an organization membership. Enforces owner/platform-admin guards and
 * the last-owner removal guard. Offboarding also removes the target profile's
 * direct comms memberships in the same transaction through the comms service
 * so a later re-invite cannot regain access to private conversations, and
 * expires any still-pending invitations for the target profile's email in
 * this organization so a stale invite cannot recreate the membership.
 * Writes the `member.removed` audit row with a profile/email/role snapshot.
 */
export async function removeMember(
  ctx: Pick<MutationCtx, "db">,
  args: RemoveMemberArgs,
): Promise<void> {
  const target = await getMembershipById(ctx, args.membershipId);
  if (!target || target.organizationId !== args.organizationId) {
    throw new ConvexError("Membership not found in this organization");
  }
  if (target.role === "owner") {
    if (!args.actorIsOwner && !args.actorIsPlatformAdmin) {
      throw new ConvexError("Only an owner can remove an owner");
    }
    const otherOwners = await countEffectiveMembersWithRole(
      ctx,
      args.organizationId,
      "owner",
      target._id,
    );
    if (otherOwners === 0) {
      throw new ConvexError("Cannot remove the last owner of an organization");
    }
  }
  const targetProfile = await getProfileById(ctx, target.userProfileId);
  await ctx.db.delete("memberships", target._id);
  // Offboarding cascade: remove org comms memberships through the comms
  // service so a later re-invite cannot regain access to private conversations.
  await removeOrgMemberCommsAccess(ctx, {
    organizationId: args.organizationId,
    userProfileId: target.userProfileId,
  });
  // Expire pending invitations for the removed profile's email in this org
  // (same transaction, bounded + fail-closed like archiveOrganization) so
  // accepting a stale invite cannot recreate the just-removed membership.
  const targetEmail = targetProfile?.email.trim().toLowerCase() ?? "";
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
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "member.removed",
    targetType: "membership",
    targetId: target._id,
    details: `profile=${target.userProfileId}; email=${targetProfile?.email ?? "unknown"}; role=${target.role}`,
  });
}

/**
 * Suspend an organization membership. Rejects suspending yourself, treats an
 * already-suspended membership as a no-op, requires owner/platform-admin to
 * suspend an owner, rejects suspending the last effective owner, and writes
 * the `member.suspended` audit row.
 */
export async function suspendMember(
  ctx: Pick<MutationCtx, "db">,
  args: SuspendMemberArgs,
): Promise<void> {
  const target = await getMembershipById(ctx, args.membershipId);
  if (!target || target.organizationId !== args.organizationId) {
    throw new ConvexError("Membership not found in this organization");
  }
  if (target.userProfileId === args.actorProfileId) {
    throw new ConvexError("You cannot suspend yourself");
  }
  if (target.status === "suspended") return;
  if (target.role === "owner") {
    if (!args.actorIsOwner && !args.actorIsPlatformAdmin) {
      throw new ConvexError("Forbidden: insufficient-role");
    }
    const otherOwners = await countEffectiveMembersWithRole(
      ctx,
      args.organizationId,
      "owner",
      target._id,
    );
    if (otherOwners === 0) {
      throw new ConvexError("Cannot suspend the last owner of an organization");
    }
  }
  await ctx.db.patch("memberships", target._id, { status: "suspended" });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "member.suspended",
    targetType: "membership",
    targetId: target._id,
  });
}

/**
 * Reactivate a suspended organization membership. Requires owner/platform-admin
 * to unsuspend an owner-role membership, treats an already-active membership as
 * a no-op, and writes the `member.unsuspended` audit row.
 */
export async function unsuspendMember(
  ctx: Pick<MutationCtx, "db">,
  args: UnsuspendMemberArgs,
): Promise<void> {
  const target = await getMembershipById(ctx, args.membershipId);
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
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "member.unsuspended",
    targetType: "membership",
    targetId: target._id,
  });
}
