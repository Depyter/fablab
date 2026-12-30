import { ConvexError } from "convex/values";
import { isRecord } from "../../../shared/primitives";
import { components } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { removeOrgMemberCommsAccess } from "../../comms/service";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import {
  compareStrings,
  resolveRequiredScanLimit,
  resolveScanLimit,
} from "../../lib/invariants";
import {
  collectFilteredKeysetPage,
  decodeCursorTimeFields,
  decodeJsonCursorObject,
  encodeCursorTimeFields,
  normalizeCursorIdWithFakeFallback,
  timeIdTieBreakFilter,
  toLookaheadItemsPage,
} from "../../lib/pagination";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";
import {
  getOrganizationById,
  isOrganizationActive,
  MAX_LIST_SCAN,
} from "./organizations";
import {
  getProfileById,
  isProfileSuspendedProfile,
  normalizeEmail,
  normalizeStoredEmail,
} from "./profiles";

const INVITE_TTL_MS = 7 * 24 * 3600_000;
export const MAX_ORG_MEMBERSHIP_LIST_LIMIT = MAX_LIST_SCAN;
const MAX_ROLE_MEMBERSHIP_SCAN = 1000;
const MAX_DEFAULT_ORG_MEMBERSHIP_SCAN = 10000;
const DEFAULT_ORG_MEMBERSHIP_PAGE_SIZE = 100;
const MAX_ORG_EMAIL_INVITATION_SCAN = 1000;
const INVITE_PROFILE_SEARCH_WINDOW = 101;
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
interface OrgMembershipPageCursor {
  userProfileId: Id<"userProfile">;
  creationTime: number;
  id: Id<"memberships">;
}
const ORG_MEMBERSHIP_PAGE_CURSOR_KEYS: ReadonlySet<string> = new Set([
  "userProfileId",
  "creationTime",
  "creationTimeFraction",
  "id",
]);
const ORG_MEMBER_PROFILE_IDS_CURSOR_KEYS: ReadonlySet<string> = new Set([
  ...ORG_MEMBERSHIP_PAGE_CURSOR_KEYS,
  "lastEmittedProfileId",
]);
async function decodeCursorId<TableName extends "userProfile" | "memberships">(
  ctx: DbCtx,
  table: TableName,
  value: unknown,
  message: string,
): Promise<Id<TableName>> {
  if (typeof value !== "string" || value.length === 0) {
    throw new ConvexError(message);
  }
  return await normalizeCursorIdWithFakeFallback<Id<TableName>>(
    value,
    message,
    {
      ...(typeof ctx.db.normalizeId === "function"
        ? { normalizeId: (id: string) => ctx.db.normalizeId(table, id) }
        : {}),
      ...(typeof ctx.db.get === "function"
        ? {
            lookup: (id: Id<TableName>) =>
              table === "userProfile"
                ? ctx.db.get("userProfile", id as Id<"userProfile">)
                : ctx.db.get("memberships", id as Id<"memberships">),
          }
        : {}),
    },
  );
}
async function decodeOrgMembershipCursorFields(
  ctx: DbCtx,
  obj: Record<string, unknown>,
  message: string,
): Promise<OrgMembershipPageCursor> {
  const userProfileId = await decodeCursorId(
    ctx,
    "userProfile",
    obj.userProfileId,
    message,
  );
  const id = await decodeCursorId(ctx, "memberships", obj.id, message);
  const creationTime = decodeCursorTimeFields(obj, message);
  return { userProfileId, creationTime, id };
}
async function decodeOrgMembershipPageCursor(
  ctx: DbCtx,
  raw: string,
): Promise<OrgMembershipPageCursor> {
  const message = "Invalid organization membership page cursor";
  const obj = decodeJsonCursorObject(raw, message);
  const keys = Object.keys(obj);
  if (
    keys.length < 3 ||
    keys.length > 4 ||
    keys.some((key) => !ORG_MEMBERSHIP_PAGE_CURSOR_KEYS.has(key))
  ) {
    throw new ConvexError(message);
  }
  return await decodeOrgMembershipCursorFields(ctx, obj, message);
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
export interface ListOrgMembershipsPageArgs {
  organizationId: Id<"organizations">;
  limit?: number;
  cursor?: string;
}
export interface ListOrgMembershipsPageResult {
  items: Array<Doc<"memberships">>;
  rows: Array<Doc<"memberships">>;
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}
export async function listOrgMembershipsPage(
  ctx: DbCtx,
  args: ListOrgMembershipsPageArgs,
): Promise<ListOrgMembershipsPageResult> {
  const limit = resolveOrgMembershipListLimit(args.limit);
  const cursor =
    args.cursor !== undefined
      ? await decodeOrgMembershipPageCursor(ctx, args.cursor)
      : null;
  const raw = await queryOrgMembershipBatch(
    ctx,
    args.organizationId,
    cursor,
    limit + 1,
  );
  const page = toLookaheadItemsPage(raw, limit, encodeOrgMembershipPageCursor);
  return {
    items: page.items,
    rows: page.items,
    truncated: page.truncated,
    hasMore: page.hasMore,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}
export async function listOrgMemberships(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  options?: { limit?: number },
): Promise<Array<Doc<"memberships">>> {
  return (
    await listOrgMembershipsPage(ctx, { organizationId, limit: options?.limit })
  ).items;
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
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => (cursor === null ? true : timeIdTieBreakFilter(q, cursor)))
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
const ORG_MEMBER_PROFILE_IDS_LOOKAHEAD_BATCH = 64;
const ORG_MEMBER_PROFILE_IDS_PROBE_LIMIT = 32;
interface OrgMemberProfileIdsCursor extends OrgMembershipPageCursor {
  lastEmittedProfileId: Id<"userProfile"> | null;
}
async function decodeOrgMemberProfileIdsCursor(
  ctx: DbCtx,
  raw: string,
): Promise<OrgMemberProfileIdsCursor> {
  const message = "Invalid organization member profile ids cursor";
  const obj = decodeJsonCursorObject(raw, message);
  const keys = Object.keys(obj);
  if (
    keys.length < 4 ||
    keys.length > 5 ||
    keys.some((key) => !ORG_MEMBER_PROFILE_IDS_CURSOR_KEYS.has(key))
  ) {
    throw new ConvexError(message);
  }
  const base = await decodeOrgMembershipCursorFields(ctx, obj, message);
  const lastEmittedProfileId =
    obj.lastEmittedProfileId === null
      ? null
      : await decodeCursorId(
          ctx,
          "userProfile",
          obj.lastEmittedProfileId,
          message,
        );
  return { ...base, lastEmittedProfileId };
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
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) => timeIdTieBreakFilter(q, cursor))
    .take(batchSize);
  if (sameProfile.length >= batchSize) return sameProfile;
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
export interface ListOrgMemberProfileIdsPageArgs {
  organizationId: Id<"organizations">;
  limit?: number;
  cursor?: string;
}
export interface ListOrgMemberProfileIdsPageResult {
  items: Array<Id<"userProfile">>;
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}
export async function listOrgMemberProfileIdsPage(
  ctx: DbCtx,
  args: ListOrgMemberProfileIdsPageArgs,
): Promise<ListOrgMemberProfileIdsPageResult> {
  const limit = resolveOrgMembershipListLimit(args.limit);
  const decoded =
    args.cursor !== undefined
      ? await decodeOrgMemberProfileIdsCursor(ctx, args.cursor)
      : null;
  let lastEmittedProfileId: Id<"userProfile"> | null =
    decoded?.lastEmittedProfileId ?? null;
  const seen = new Set<Id<"userProfile">>();
  if (lastEmittedProfileId !== null) {
    seen.add(lastEmittedProfileId);
  }
  return await collectFilteredKeysetPage<
    Doc<"memberships">,
    Id<"userProfile">,
    OrgMembershipPageCursor
  >({
    initialCursor: decoded
      ? {
          userProfileId: decoded.userProfileId,
          creationTime: decoded.creationTime,
          id: decoded.id,
        }
      : null,
    limit,
    maxScan: MAX_ORG_MEMBERSHIP_LIST_LIMIT,
    batchSize: ORG_MEMBER_PROFILE_IDS_LOOKAHEAD_BATCH,
    probeLimit: ORG_MEMBER_PROFILE_IDS_PROBE_LIMIT,
    fetchBatch: (cursor, take) =>
      queryOrgMembershipBatch(ctx, args.organizationId, cursor, take),
    predicate: (row) =>
      isActiveOrgMembership(row) && !seen.has(row.userProfileId),
    map: (row) => {
      seen.add(row.userProfileId);
      lastEmittedProfileId = row.userProfileId;
      return row.userProfileId;
    },
    toCursor: (row) => ({
      userProfileId: row.userProfileId,
      creationTime: row._creationTime,
      id: row._id,
    }),
    encodeCursor: (row) =>
      encodeOrgMemberProfileIdsCursor(row, lastEmittedProfileId),
  });
}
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
  const invitationEmail = normalizeStoredEmail(invitation.email);
  if (normalizeStoredEmail(actorProfile.email) !== invitationEmail) {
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
      ? normalizeStoredEmail(authRecord.email)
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
export interface ListMembersPageArgs extends ListMembersArgs {
  limit?: number;
  cursor?: string;
}
export interface ListMembersPageResult {
  items: OrgMemberListEntry[];
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}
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
