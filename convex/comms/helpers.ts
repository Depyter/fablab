import { Presence } from "@convex-dev/presence";
import type { PaginationOptions } from "convex/server";
import { ConvexError } from "convex/values";
import type { Relationship } from "../../shared/policy";
import { components } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { env } from "../_generated/server";
import { getBookingById } from "../bookings/bookingsManage";
import { enqueueTargetModeration, isModerationStaff } from "../content/helpers";
import {
  claimGatewayFileIds,
  resolveFileRef,
  textModerationBypassEnabled,
} from "../filesGateway/helpers";
import {
  getActiveOrgMember,
  getMembershipForOrgUser,
  getProfileById,
  isActiveProfileAndMember,
  isProfileSuspendedProfile,
  listOrgMembershipsByRole,
} from "../identity/helpers";
import { writeAudit } from "../lib/audit";
import type { Actor } from "../lib/authz";
import {
  actorCanViewEmails,
  actorIsStaffTier,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { assertBoundedRows } from "../lib/boundedRows";
import { compareStrings, resolveScanLimit } from "../lib/invariants";
import type { ModerationStatus } from "../lib/moderationState";
import {
  assertModerationStatus,
  assertModerationTransition,
  isModerationVisible,
} from "../lib/moderationState";
import { idempotencyKey as buildIdempotencyKey } from "../lib/notifications";
import { getSafeProfilePicUrl } from "../lib/profileHelpers";

const CLOSED_BOOKING_STATUSES = new Set(["cancelled", "rejected", "claimed"]);

export const MAX_MEMBERS = 500;

export type ReadCtx = { db: QueryCtx["db"] };

export type WriteCtx = { db: MutationCtx["db"] };

export type ComponentMutationCtx = Pick<
  MutationCtx,
  "runQuery" | "runMutation"
>;

export type PresenceWriteCtx = WriteCtx & ComponentMutationCtx;

export type ActorReadCtx = ReadCtx & { actor: Actor };

export type ActorWriteCtx = WriteCtx & { actor: Actor };

export type ActorPresenceWriteCtx = PresenceWriteCtx & { actor: Actor };

export type ActorReadStorageCtx = Pick<QueryCtx, "db" | "storage"> & {
  actor: Actor;
};

export async function mapSequential<T, R>(
  items: ReadonlyArray<T>,
  project: (item: T) => Promise<R | null>,
): Promise<R[]> {
  const out: R[] = [];
  for (const item of items) {
    const value = await project(item);
    if (value !== null) out.push(value);
  }
  return out;
}

export function isClosedBookingStatus(status: string): boolean {
  return CLOSED_BOOKING_STATUSES.has(status);
}

export async function removeOrgMemberCommsAccess(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    userProfileId: Id<"userProfile">;
  },
): Promise<{ removedMemberRows: number }> {
  let removedMemberRows = 0;
  for (;;) {
    const rows = await ctx.db
      .query("commsMembers")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("userProfileId", args.userProfileId),
      )
      .take(100);
    for (const row of rows) {
      await ctx.db.delete("commsMembers", row._id);
      removedMemberRows += 1;
    }
    if (rows.length < 100) break;
  }
  return { removedMemberRows };
}

export async function loadConversation(
  ctx: ReadCtx,
  conversationId: Id<"commsConversations">,
  organizationId: Id<"organizations">,
): Promise<Doc<"commsConversations">> {
  const conversation = await ctx.db.get("commsConversations", conversationId);
  if (!conversation || conversation.organizationId !== organizationId) {
    throw new ConvexError("Conversation not found in this organization");
  }
  return conversation;
}

export async function loadThread(
  ctx: ReadCtx,
  threadId: Id<"commsThreads">,
  organizationId: Id<"organizations">,
): Promise<Doc<"commsThreads">> {
  const thread = await ctx.db.get("commsThreads", threadId);
  if (!thread || thread.organizationId !== organizationId) {
    throw new ConvexError("Thread not found in this organization");
  }
  return thread;
}

export async function findConversationMember(
  ctx: ReadCtx,
  conversationId: Id<"commsConversations">,
  userProfileId: Id<"userProfile">,
): Promise<Doc<"commsMembers"> | null> {
  return await ctx.db
    .query("commsMembers")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversationId", conversationId).eq("userProfileId", userProfileId),
    )
    .first();
}

export async function loadConversationMemberRows(
  ctx: ReadCtx,
  conversationId: Id<"commsConversations">,
) {
  return assertBoundedRows(
    await ctx.db
      .query("commsMembers")
      .withIndex("by_conversation_user", (q) =>
        q.eq("conversationId", conversationId),
      )
      .take(MAX_MEMBERS + 1),
    MAX_MEMBERS,
    "Conversation member rows",
  );
}

export async function writeReadCursor(
  ctx: WriteCtx,
  existing: Doc<"commsReads"> | null,
  args: {
    organizationId: Id<"organizations">;
    threadId: Id<"commsThreads">;
    userProfileId: Id<"userProfile">;
    count: number;
    now: number;
  },
): Promise<void> {
  if (existing) {
    await ctx.db.patch("commsReads", existing._id, {
      lastReadMessageCount: args.count,
      lastReadAt: args.now,
    });
    return;
  }
  await ctx.db.insert("commsReads", {
    organizationId: args.organizationId,
    threadId: args.threadId,
    userProfileId: args.userProfileId,
    lastReadMessageCount: args.count,
    lastReadAt: args.now,
  });
}

export async function findReadRow(
  ctx: ReadCtx,
  threadId: Id<"commsThreads">,
  userProfileId: Id<"userProfile">,
): Promise<Doc<"commsReads"> | null> {
  return await ctx.db
    .query("commsReads")
    .withIndex("by_thread_user", (q) =>
      q.eq("threadId", threadId).eq("userProfileId", userProfileId),
    )
    .first();
}

export async function requireConversationAccess(
  ctx: { db: QueryCtx["db"]; actor: Actor },
  conversation: Doc<"commsConversations">,
): Promise<void> {
  const member = await findConversationMember(
    ctx,
    conversation._id,
    ctx.actor.profile._id,
  );
  const relationship: Relationship =
    member !== null || conversation.visibility === "org" ? "member" : "none";
  requirePolicy(ctx.actor, "chat.participate", relationship);
}

export async function assertConversationWritable(
  ctx: Pick<ReadCtx, "db">,
  conversation: Doc<"commsConversations">,
): Promise<void> {
  if (conversation.archived) {
    throw new ConvexError("Conversation is archived");
  }
  if (conversation.linkedType === "booking" && conversation.linkedId) {
    const bookingId = ctx.db.normalizeId("bookings", conversation.linkedId);
    if (bookingId) {
      const booking = await getBookingById(ctx, {
        bookingId,
        organizationId: conversation.organizationId,
      });
      if (booking && isClosedBookingStatus(booking.status)) {
        throw new ConvexError("Conversation is closed for this booking");
      }
    }
  }
}

export async function requireConversationForActor(
  ctx: { db: QueryCtx["db"]; actor: Actor },
  conversationId: Id<"commsConversations">,
  organizationId: Id<"organizations">,
): Promise<Doc<"commsConversations">> {
  const conversation = await loadConversation(
    ctx,
    conversationId,
    organizationId,
  );
  await requireConversationAccess(ctx, conversation);
  return conversation;
}

export async function loadActiveOrgMember(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileId: Id<"userProfile">,
): Promise<{
  profile: Doc<"userProfile">;
  membership: Doc<"memberships">;
} | null> {
  return await getActiveOrgMember(ctx, organizationId, profileId);
}

export async function isActiveOrgMemberProfile(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileId: Id<"userProfile">,
): Promise<Doc<"userProfile"> | null> {
  const active = await getActiveOrgMember(ctx, organizationId, profileId);
  if (!active) return null;
  const eligible = await isActiveProfileAndMember(
    ctx,
    organizationId,
    profileId,
  );
  return eligible ? active.profile : null;
}

export async function requireActiveOrgMember(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileId: Id<"userProfile">,
): Promise<Doc<"userProfile">> {
  const profile = await isActiveOrgMemberProfile(
    ctx,
    organizationId,
    profileId,
  );
  if (!profile) {
    throw new ConvexError("User is not an active member of this organization");
  }
  return profile;
}

export function requireConversationManagement(
  actor: Actor,
  conversation: Doc<"commsConversations">,
): void {
  if (actorIsStaffTier(actor)) return;
  if (
    conversation.createdBy !== undefined &&
    conversation.createdBy === actor.profile._id
  ) {
    return;
  }
  throw new ConvexError("Forbidden: insufficient-role");
}

export function assertTitle(title: string, field: string): string {
  const trimmed = title.trim();
  if (!trimmed) throw new ConvexError(`${field} must not be empty`);
  if (trimmed.length > 200) {
    throw new ConvexError(`${field} must be at most 200 characters`);
  }
  return trimmed;
}

/** Delete all read cursors for a member in a conversation. */
export async function deleteMemberTraces(
  ctx: WriteCtx,
  conversationId: Id<"commsConversations">,
  userProfileId: Id<"userProfile">,
  knownThreadIds?: Array<Id<"commsThreads">>,
): Promise<void> {
  const threadIds = new Set<Id<"commsThreads">>(knownThreadIds ?? []);
  let cursor: string | null = null;
  for (;;) {
    const page = await ctx.db
      .query("commsThreads")
      .withIndex("by_conversation", (q) =>
        q.eq("conversationId", conversationId),
      )
      .paginate({ numItems: 200, cursor });
    for (const thread of page.page) threadIds.add(thread._id);
    if (page.isDone) break;
    cursor = page.continueCursor;
  }
  for (const threadId of threadIds) {
    for (;;) {
      const readRows = await ctx.db
        .query("commsReads")
        .withIndex("by_thread_user", (q) =>
          q.eq("threadId", threadId).eq("userProfileId", userProfileId),
        )
        .take(100);
      for (const row of readRows) {
        await ctx.db.delete("commsReads", row._id);
      }
      if (readRows.length < 100) break;
    }
  }
}

const presence = new Presence<string, Id<"userProfile">>(components.presence);

const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;

const MIN_HEARTBEAT_INTERVAL_MS = 5_000;

const MAX_HEARTBEAT_INTERVAL_MS = 120_000;

const MAX_TOKEN_LENGTH = 128;

const MAX_PRESENCE_MEMBERS = 500;

type HeartbeatCtx = Pick<MutationCtx, "db" | "runQuery" | "runMutation"> & {
  actor: Actor;
};

type DisconnectCtx = Pick<MutationCtx, "runQuery" | "runMutation">;

type ListCtx = Pick<QueryCtx, "db" | "storage" | "runQuery"> & {
  actor: Actor;
};

export function presenceRoomId(
  organizationId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
): string {
  return `${organizationId}:${conversationId}`;
}

function assertNonEmptyToken(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TOKEN_LENGTH) {
    throw new ConvexError(
      `${field} must be a non-empty string of at most ${MAX_TOKEN_LENGTH} characters`,
    );
  }
  return trimmed;
}

export async function heartbeatPresence(
  ctx: HeartbeatCtx,
  args: {
    conversationId: Id<"commsConversations">;
    sessionId?: string;
    intervalMs?: number;
  },
): Promise<{ sessionToken: string }> {
  const org = requireOrganization(ctx.actor);
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  if (conversation.archived) {
    throw new ConvexError("Conversation is archived");
  }
  const intervalMs = args.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < MIN_HEARTBEAT_INTERVAL_MS ||
    intervalMs > MAX_HEARTBEAT_INTERVAL_MS
  ) {
    throw new ConvexError(
      `intervalMs must be an integer in [${MIN_HEARTBEAT_INTERVAL_MS}, ${MAX_HEARTBEAT_INTERVAL_MS}]`,
    );
  }
  const roomId = presenceRoomId(org._id, conversation._id);
  const clientSession =
    args.sessionId !== undefined
      ? assertNonEmptyToken(args.sessionId, "sessionId")
      : "default";
  const sessionId = `${roomId}:${ctx.actor.profile._id}:${clientSession}`;
  const { sessionToken } = await presence.heartbeat(
    ctx,
    roomId,
    ctx.actor.profile._id,
    sessionId,
    intervalMs,
  );
  return { sessionToken };
}

export async function disconnectPresence(
  ctx: DisconnectCtx,
  args: { sessionToken: string },
): Promise<null> {
  const sessionToken = assertNonEmptyToken(args.sessionToken, "sessionToken");
  return await presence.disconnect(ctx, sessionToken);
}

export async function listPresenceForConversation(
  ctx: ListCtx,
  args: { conversationId: Id<"commsConversations"> },
) {
  const org = requireOrganization(ctx.actor);
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  const online = await presence.listRoom(
    ctx,
    presenceRoomId(org._id, conversation._id),
    true,
    MAX_PRESENCE_MEMBERS,
  );
  const entries = await mapSequential(online, async (entry) => {
    const userProfileId = ctx.db.normalizeId("userProfile", entry.userId);
    if (!userProfileId) return null;
    const member = await findConversationMember(
      ctx,
      conversation._id,
      userProfileId,
    );
    if (!member) return null;
    const profile = await isActiveOrgMemberProfile(ctx, org._id, userProfileId);
    if (!profile) return null;
    return {
      userProfileId,
      name: profile.name,
      profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
    };
  });
  return entries.sort((a, b) =>
    compareStrings(a.userProfileId, b.userProfileId),
  );
}

export async function removeMemberPresence(
  ctx: ComponentMutationCtx,
  organizationId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
  userProfileId: Id<"userProfile">,
): Promise<void> {
  await presence.removeRoomUser(
    ctx,
    presenceRoomId(organizationId, conversationId),
    userProfileId,
  );
}

export async function removeConversationPresence(
  ctx: ComponentMutationCtx,
  organizationId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
): Promise<void> {
  await presence.removeRoom(
    ctx,
    presenceRoomId(organizationId, conversationId),
  );
}

const MAX_THREADS_PER_CONVERSATION_LIST = 100;

const MAX_TOTAL_THREADS_PER_LIST = 2000;

const ORG_ROLES = ["owner", "admin", "staff", "member"] as const;

function compareActivityDesc(
  a: { _creationTime: number; _id: string; lastMessageAt?: number },
  b: { _creationTime: number; _id: string; lastMessageAt?: number },
): number {
  const aAt = a.lastMessageAt ?? a._creationTime;
  const bAt = b.lastMessageAt ?? b._creationTime;
  if (bAt !== aAt) return bAt - aAt;
  if (a._creationTime !== b._creationTime) {
    return b._creationTime - a._creationTime;
  }
  return compareStrings(a._id, b._id);
}

async function requireManagedWritableConversation(
  ctx: ActorWriteCtx,
  conversationId: Id<"commsConversations">,
) {
  const org = requireOrganization(ctx.actor);
  const conversation = await requireConversationForActor(
    ctx,
    conversationId,
    org._id,
  );
  requireConversationManagement(ctx.actor, conversation);
  await assertConversationWritable(ctx, conversation);
  return { org, conversation };
}

async function writeCommsAudit(
  ctx: ActorWriteCtx,
  orgId: Id<"organizations">,
  action: string,
  targetType: string,
  targetId: string,
  details: string,
): Promise<void> {
  await writeAudit(ctx, {
    organizationId: orgId,
    actorProfileId: ctx.actor.profile._id,
    action,
    targetType,
    targetId,
    details,
  });
}

async function toMemberDto(
  ctx: ActorReadStorageCtx,
  showEmails: boolean,
  profile: Doc<"userProfile">,
  orgRole: Doc<"memberships">["role"],
) {
  return {
    _id: profile._id,
    userProfileId: profile._id,
    name: profile.name,
    orgRole,
    profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
    ...(showEmails ? { email: profile.email } : {}),
  };
}

function threadSummary(thread: Doc<"commsThreads">, unreadCount: number) {
  return {
    _id: thread._id,
    conversationId: thread.conversationId,
    title: thread.title,
    archived: thread.archived,
    lastMessageAt: thread.lastMessageAt ?? null,
    messageCount: thread.messageCount,
    unreadCount,
  };
}

function unreadCountFor(
  thread: Doc<"commsThreads">,
  read: Doc<"commsReads"> | null,
): number {
  return Math.max(0, thread.messageCount - (read?.lastReadMessageCount ?? 0));
}

function resolveBookingId(
  ctx: ReadCtx,
  conversation: Doc<"commsConversations">,
): Id<"bookings"> | null {
  if (conversation.linkedType !== "booking" || !conversation.linkedId) {
    return null;
  }
  return ctx.db.normalizeId("bookings", conversation.linkedId);
}

export async function createConversationForActor(
  ctx: ActorWriteCtx,
  args: {
    title: string;
    kind?: "linked" | "channel" | "direct";
    visibility?: "private" | "org";
    linkedType?: string;
    linkedId?: string;
    memberProfileIds?: Array<Id<"userProfile">>;
  },
): Promise<{ conversationId: Id<"commsConversations"> }> {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "chat.participate", "member");
  if (args.linkedType !== undefined || args.linkedId !== undefined) {
    throw new ConvexError(
      "linkedType and linkedId are system-managed and cannot be supplied by clients",
    );
  }
  if (args.kind === "linked") {
    throw new ConvexError(
      "Linked conversations can only be created by the system",
    );
  }
  const title = assertTitle(args.title, "title");
  if ((args.memberProfileIds?.length ?? 0) > 100) {
    throw new ConvexError("At most 100 initial members are supported");
  }
  const memberIds = new Set<Id<"userProfile">>([
    ctx.actor.profile._id,
    ...(args.memberProfileIds ?? []),
  ]);
  for (const profileId of memberIds) {
    if (profileId === ctx.actor.profile._id) continue;
    await requireActiveOrgMember(ctx, org._id, profileId);
  }
  const conversationId = await ctx.db.insert("commsConversations", {
    organizationId: org._id,
    title,
    kind: args.kind ?? "channel",
    visibility: args.visibility ?? "private",
    createdBy: ctx.actor.profile._id,
    archived: false,
  });
  for (const userProfileId of memberIds) {
    await ctx.db.insert("commsMembers", {
      organizationId: org._id,
      conversationId,
      userProfileId,
    });
  }
  await writeCommsAudit(
    ctx,
    org._id,
    "conversation.created",
    "commsConversation",
    conversationId,
    title,
  );
  return { conversationId };
}

export async function addConversationMemberForActor(
  ctx: ActorWriteCtx,
  args: {
    conversationId: Id<"commsConversations">;
    userProfileId: Id<"userProfile">;
  },
) {
  const { org, conversation } = await requireManagedWritableConversation(
    ctx,
    args.conversationId,
  );
  await requireActiveOrgMember(ctx, org._id, args.userProfileId);
  const existing = await findConversationMember(
    ctx,
    conversation._id,
    args.userProfileId,
  );
  if (existing) {
    return { memberId: existing._id, alreadyMember: true };
  }
  const memberId = await ctx.db.insert("commsMembers", {
    organizationId: org._id,
    conversationId: conversation._id,
    userProfileId: args.userProfileId,
  });
  await writeCommsAudit(
    ctx,
    org._id,
    "conversation.memberAdded",
    "commsConversation",
    conversation._id,
    args.userProfileId,
  );
  return { memberId, alreadyMember: false };
}

export async function removeConversationMemberForActor(
  ctx: ActorPresenceWriteCtx,
  args: {
    conversationId: Id<"commsConversations">;
    userProfileId: Id<"userProfile">;
  },
): Promise<void> {
  const { org, conversation } = await requireManagedWritableConversation(
    ctx,
    args.conversationId,
  );
  const existing = await findConversationMember(
    ctx,
    conversation._id,
    args.userProfileId,
  );
  if (!existing) {
    throw new ConvexError("User is not a member of this conversation");
  }
  const remainingMembers = await ctx.db
    .query("commsMembers")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversationId", conversation._id),
    )
    .take(2);
  if (remainingMembers.length <= 1) {
    throw new ConvexError("Cannot remove the last member of a conversation");
  }
  await ctx.db.delete("commsMembers", existing._id);
  await removeMemberPresence(
    ctx,
    org._id,
    conversation._id,
    args.userProfileId,
  );
  await deleteMemberTraces(ctx, conversation._id, args.userProfileId);
  await writeCommsAudit(
    ctx,
    org._id,
    "conversation.memberRemoved",
    "commsConversation",
    conversation._id,
    args.userProfileId,
  );
}

export async function listConversationMembersForActor(
  ctx: ActorReadStorageCtx,
  args: { conversationId: Id<"commsConversations"> },
) {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  const showEmails = actorCanViewEmails(ctx.actor);
  const rows = await loadConversationMemberRows(ctx, conversation._id);
  const out = await mapSequential(rows, async (row) => {
    const active = await getActiveOrgMember(ctx, org._id, row.userProfileId);
    if (!active) return null;
    return await toMemberDto(
      ctx,
      showEmails,
      active.profile,
      active.membership.role,
    );
  });
  out.sort((a, b) => compareStrings(a.userProfileId, b.userProfileId));
  return out;
}

export async function listAddableMembersForActor(
  ctx: ActorReadStorageCtx,
  args: {
    conversationId: Id<"commsConversations">;
    search?: string;
    limit?: number;
  },
) {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  requireConversationManagement(ctx.actor, conversation);
  const limit = resolveScanLimit(args.limit, 200, { defaultLimit: 50 });
  const search = args.search?.trim().toLowerCase();
  const showEmails = actorCanViewEmails(ctx.actor);
  const existingMembers = await loadConversationMemberRows(
    ctx,
    conversation._id,
  );
  const existingMemberIds = new Set(
    existingMembers.map((row) => row.userProfileId),
  );

  const roleRows: Array<Doc<"memberships">> = [];
  for (const role of ORG_ROLES) {
    const rows = await listOrgMembershipsByRole(
      ctx,
      org._id,
      role,
      MAX_MEMBERS + 1,
    );
    if (rows.length > MAX_MEMBERS) {
      throw new ConvexError("Organization has too many members to list");
    }
    roleRows.push(...rows);
  }

  const seen = new Set<Id<"userProfile">>();
  const candidates = await mapSequential(roleRows, async (membership) => {
    if (membership.status !== "active") return null;
    if (membership.organizationId !== org._id) return null;
    if (existingMemberIds.has(membership.userProfileId)) return null;
    if (seen.has(membership.userProfileId)) return null;
    const profile = await getProfileById(ctx, membership.userProfileId);
    if (!profile || isProfileSuspendedProfile(profile)) return null;
    if (search) {
      const nameMatch = profile.name.toLowerCase().includes(search);
      const emailMatch =
        showEmails && profile.email.toLowerCase().includes(search);
      if (!nameMatch && !emailMatch) return null;
    }
    seen.add(profile._id);
    return { profile, orgRole: membership.role };
  });
  candidates.sort((a, b) => {
    const byName = compareStrings(
      a.profile.name.toLowerCase(),
      b.profile.name.toLowerCase(),
    );
    return byName !== 0 ? byName : compareStrings(a.profile._id, b.profile._id);
  });
  return await mapSequential(candidates.slice(0, limit), (candidate) =>
    toMemberDto(ctx, showEmails, candidate.profile, candidate.orgRole),
  );
}

export async function updateConversationTitleForActor(
  ctx: ActorWriteCtx,
  args: {
    conversationId: Id<"commsConversations">;
    title: string;
  },
): Promise<{ conversationId: Id<"commsConversations">; title: string }> {
  const { org, conversation } = await requireManagedWritableConversation(
    ctx,
    args.conversationId,
  );
  const title = assertTitle(args.title, "title");
  await ctx.db.patch("commsConversations", conversation._id, { title });
  await writeCommsAudit(
    ctx,
    org._id,
    "conversation.titleUpdated",
    "commsConversation",
    conversation._id,
    title,
  );
  return { conversationId: conversation._id, title };
}

export async function listConversationsForActor(ctx: ActorReadCtx) {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  const isStaff = actorIsStaffTier(ctx.actor);
  const memberRows = assertBoundedRows(
    await ctx.db
      .query("commsMembers")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", org._id)
          .eq("userProfileId", ctx.actor.profile._id),
      )
      .take(MAX_MEMBERS + 1),
    MAX_MEMBERS,
    "Conversation membership rows",
  );
  const memberConversationIds = new Set(
    memberRows.map((row) => row.conversationId),
  );
  const byId = new Map<Id<"commsConversations">, Doc<"commsConversations">>();
  const collect = (rows: Array<Doc<"commsConversations">>) => {
    for (const conversation of rows) {
      if (conversation.organizationId === org._id) {
        byId.set(conversation._id, conversation);
      }
    }
  };
  if (isStaff) {
    collect(
      await ctx.db
        .query("commsConversations")
        .withIndex("by_org_activity", (q) => q.eq("organizationId", org._id))
        .order("desc")
        .take(200),
    );
    collect(
      await ctx.db
        .query("commsConversations")
        .withIndex("by_org_activity", (q) =>
          q.eq("organizationId", org._id).eq("lastMessageAt", undefined),
        )
        .order("desc")
        .take(200),
    );
  } else {
    for (const row of memberRows) {
      const conversation = await ctx.db.get(
        "commsConversations",
        row.conversationId,
      );
      if (conversation) collect([conversation]);
    }
    collect(
      await ctx.db
        .query("commsConversations")
        .withIndex("by_org_visibility", (q) =>
          q.eq("organizationId", org._id).eq("visibility", "org"),
        )
        .order("desc")
        .take(200),
    );
  }
  const conversations = [...byId.values()]
    .filter(
      (conversation) =>
        isStaff ||
        conversation.visibility === "org" ||
        memberConversationIds.has(conversation._id),
    )
    .sort(compareActivityDesc)
    .slice(0, 200);
  let remainingThreadBudget = MAX_TOTAL_THREADS_PER_LIST;
  return await mapSequential(conversations, async (conversation) => {
    const isMember = memberConversationIds.has(conversation._id);
    const linkedType = conversation.linkedType ?? null;
    const linkedId = conversation.linkedId ?? null;
    const bookingId = resolveBookingId(ctx, conversation);
    const threadTake = Math.min(
      MAX_THREADS_PER_CONVERSATION_LIST,
      remainingThreadBudget,
    );
    const threadRows =
      threadTake > 0
        ? await ctx.db
            .query("commsThreads")
            .withIndex("by_conversation", (q) =>
              q.eq("conversationId", conversation._id),
            )
            .order("desc")
            .take(threadTake)
        : [];
    remainingThreadBudget -= threadRows.length;
    const sortedThreads = [...threadRows].sort(compareActivityDesc);
    let unreadCount = 0;
    const threads = await mapSequential(sortedThreads, async (thread) => {
      const read = await findReadRow(ctx, thread._id, ctx.actor.profile._id);
      const threadUnread = unreadCountFor(thread, read);
      unreadCount += threadUnread;
      return {
        ...threadSummary(thread, threadUnread),
        linkedType,
        linkedId,
        bookingId,
      };
    });
    return {
      _id: conversation._id,
      conversationId: conversation._id,
      title: conversation.title,
      kind: conversation.kind,
      visibility: conversation.visibility,
      archived: conversation.archived,
      lastMessageAt: conversation.lastMessageAt ?? null,
      unreadCount,
      isMember,
      linkedType,
      linkedId,
      bookingId,
      threads,
    };
  });
}

export async function createThreadForActor(
  ctx: ActorWriteCtx,
  args: {
    conversationId: Id<"commsConversations">;
    title: string;
  },
): Promise<{ threadId: Id<"commsThreads"> }> {
  const org = requireOrganization(ctx.actor);
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  await assertConversationWritable(ctx, conversation);
  const title = assertTitle(args.title, "title");
  const threadId = await ctx.db.insert("commsThreads", {
    organizationId: org._id,
    conversationId: conversation._id,
    title,
    createdBy: ctx.actor.profile._id,
    archived: false,
    messageCount: 0,
  });
  await writeCommsAudit(
    ctx,
    org._id,
    "thread.created",
    "commsThread",
    threadId,
    title,
  );
  return { threadId };
}

export async function listThreadsForActor(
  ctx: ActorReadCtx,
  args: {
    conversationId: Id<"commsConversations">;
    limit?: number;
  },
) {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  const limit = resolveScanLimit(args.limit, 200, { defaultLimit: 100 });
  const threads = await ctx.db
    .query("commsThreads")
    .withIndex("by_conversation", (q) =>
      q.eq("conversationId", conversation._id),
    )
    .order("desc")
    .take(limit);
  return await mapSequential(threads, async (thread) =>
    threadSummary(
      thread,
      unreadCountFor(
        thread,
        await findReadRow(ctx, thread._id, ctx.actor.profile._id),
      ),
    ),
  );
}

export async function markThreadReadForActor(
  ctx: ActorWriteCtx,
  args: {
    threadId: Id<"commsThreads">;
    seenMessageCount?: number;
    readUpToCount?: number;
  },
): Promise<{ threadId: Id<"commsThreads">; lastReadMessageCount: number }> {
  const org = requireOrganization(ctx.actor);
  const thread = await loadThread(ctx, args.threadId, org._id);
  await requireConversationForActor(ctx, thread.conversationId, org._id);
  const provided = args.seenMessageCount ?? args.readUpToCount;
  if (
    provided !== undefined &&
    (!Number.isSafeInteger(provided) || provided < 0)
  ) {
    throw new ConvexError(
      "seenMessageCount must be a non-negative safe integer",
    );
  }
  const targetCount = Math.min(
    thread.messageCount,
    provided ?? thread.messageCount,
  );
  const existing = await findReadRow(ctx, thread._id, ctx.actor.profile._id);
  const currentCount = existing?.lastReadMessageCount ?? 0;
  const newCount = Math.max(currentCount, targetCount);
  if (existing && newCount === existing.lastReadMessageCount) {
    return { threadId: thread._id, lastReadMessageCount: newCount };
  }
  if (!existing && newCount === 0) {
    return { threadId: thread._id, lastReadMessageCount: 0 };
  }
  await writeReadCursor(ctx, existing, {
    organizationId: org._id,
    threadId: thread._id,
    userProfileId: ctx.actor.profile._id,
    count: newCount,
    now: Date.now(),
  });
  await writeCommsAudit(
    ctx,
    org._id,
    "thread.read",
    "commsThread",
    thread._id,
    String(newCount),
  );
  return { threadId: thread._id, lastReadMessageCount: newCount };
}

export async function getThreadStatusForActor(
  ctx: ActorReadCtx,
  args: { threadId: Id<"commsThreads"> },
) {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  const thread = await loadThread(ctx, args.threadId, org._id);
  const conversation = await requireConversationForActor(
    ctx,
    thread.conversationId,
    org._id,
  );
  const bookingId = resolveBookingId(ctx, conversation);
  if (!bookingId) return null;
  const booking = await getBookingById(ctx, {
    bookingId,
    organizationId: org._id,
  });
  if (!booking || thread.archived || !isClosedBookingStatus(booking.status)) {
    return null;
  }
  return {
    bookingId: booking._id,
    status: booking.status,
    kind: booking.kind,
    type: booking.kind === "event" ? "WORKSHOP" : "FABRICATION",
    archivalDeadline: booking.archivalDeadline ?? null,
  };
}

const MAX_CLIENT_REQUEST_ID_LENGTH = 200;

const MAX_ATTACHMENTS_PER_MESSAGE = 10;

const MAX_PAGINATED_MESSAGES = 100;

const MAX_PAGINATION_ROWS_READ = 1000;

const MAX_PAGINATION_BYTES_READ = 2_000_000;

const MAX_MESSAGE_CONTENT_LENGTH = 4000;

type MessageDtoCache = {
  profiles: Map<Id<"userProfile">, Doc<"userProfile"> | null>;
  roles: Map<Id<"userProfile">, Doc<"memberships">["role"] | null>;
  picUrls: Map<Id<"userProfile">, string | null>;
  files: Map<Id<"fileRecords">, Awaited<ReturnType<typeof resolveFileRef>>>;
};

type MessageDtoContext = Pick<ActorReadStorageCtx, "db" | "storage">;

function createMessageDtoCache(): MessageDtoCache {
  return {
    profiles: new Map(),
    roles: new Map(),
    picUrls: new Map(),
    files: new Map(),
  };
}

async function loadProfileCached(
  ctx: Pick<MessageDtoContext, "db">,
  cache: MessageDtoCache,
  profileId: Id<"userProfile">,
): Promise<Doc<"userProfile"> | null> {
  if (cache.profiles.has(profileId)) {
    return cache.profiles.get(profileId) ?? null;
  }
  const profile = await getProfileById(ctx, profileId);
  cache.profiles.set(profileId, profile);
  return profile;
}

async function senderOrgRoleCached(
  ctx: Pick<MessageDtoContext, "db">,
  organizationId: Id<"organizations">,
  cache: MessageDtoCache,
  profile: Doc<"userProfile">,
): Promise<Doc<"memberships">["role"] | null> {
  const cached = cache.roles.get(profile._id);
  if (cached !== undefined) return cached;
  const membership = await getMembershipForOrgUser(
    ctx,
    organizationId,
    profile._id,
  );
  const role = membership?.role ?? null;
  cache.roles.set(profile._id, role);
  return role;
}

async function senderPicUrlCached(
  ctx: MessageDtoContext,
  cache: MessageDtoCache,
  profile: Doc<"userProfile">,
): Promise<string | null> {
  if (cache.picUrls.has(profile._id)) {
    return cache.picUrls.get(profile._id) ?? null;
  }
  const url = await getSafeProfilePicUrl(ctx, profile.profilePic);
  cache.picUrls.set(profile._id, url);
  return url;
}

async function resolveMessageFileCached(
  ctx: MessageDtoContext,
  cache: MessageDtoCache,
  fileId: Id<"fileRecords">,
  expectedOrganizationId: Id<"organizations">,
) {
  if (cache.files.has(fileId)) {
    return cache.files.get(fileId) ?? null;
  }
  const ref = await resolveFileRef(ctx, fileId, { expectedOrganizationId });
  cache.files.set(fileId, ref);
  return ref;
}

type MessageDtoViewer = {
  profileId: Id<"userProfile">;
  isModerationStaffViewer: boolean;
};

function moderationStatusForViewer(
  viewer: MessageDtoViewer,
  message: Doc<"commsMessages">,
): ModerationStatus | null {
  if (
    viewer.isModerationStaffViewer ||
    message.senderProfileId === viewer.profileId
  ) {
    return message.moderationStatus ?? null;
  }
  return null;
}

async function buildMessageDto(
  ctx: MessageDtoContext,
  organizationId: Id<"organizations">,
  cache: MessageDtoCache,
  viewer: MessageDtoViewer,
  message: Doc<"commsMessages">,
) {
  const hidden = !isModerationVisible(message.moderationStatus);
  let sender = "System";
  let senderOrgRole: Doc<"memberships">["role"] | null = null;
  let senderProfilePicUrl: string | null = null;
  if (message.senderKind === "user" && message.senderProfileId) {
    const profile = await loadProfileCached(
      ctx,
      cache,
      message.senderProfileId,
    );
    if (profile) {
      sender = profile.name;
      senderOrgRole = await senderOrgRoleCached(
        ctx,
        organizationId,
        cache,
        profile,
      );
      senderProfilePicUrl = await senderPicUrlCached(ctx, cache, profile);
    } else {
      sender = "Unknown";
    }
  }

  const files =
    hidden || !message.attachmentFileIds?.length
      ? []
      : await mapSequential(
          [...new Set(message.attachmentFileIds)].slice(
            0,
            MAX_ATTACHMENTS_PER_MESSAGE,
          ),
          async (
            fileId,
          ): Promise<{
            fileId: Id<"fileRecords">;
            fileUrl: string;
            fileType: string | null;
            originalName: string | null;
          } | null> => {
            const resolved = await resolveMessageFileCached(
              ctx,
              cache,
              fileId,
              organizationId,
            );
            if (!resolved?.url) return null;
            return {
              fileId: resolved.fileId,
              fileUrl: resolved.url,
              fileType: resolved.mimeType,
              originalName: resolved.originalName,
            };
          },
        );

  return {
    _id: message._id,
    _creationTime: message._creationTime,
    createdAt: message.createdAt ?? message._creationTime,
    conversationId: message.conversationId,
    threadId: message.threadId,
    senderKind: message.senderKind,
    senderProfileId: message.senderProfileId ?? null,
    sender,
    senderName: sender,
    senderOrgRole,
    senderProfilePicUrl,
    content: hidden ? "" : message.content,
    moderationStatus: moderationStatusForViewer(viewer, message),
    files,
    fileUrl: files[0]?.fileUrl ?? null,
    fileType: files[0]?.fileType ?? null,
    originalName: files[0]?.originalName ?? null,
  };
}

export async function listMessagesForActor(
  ctx: ActorReadStorageCtx,
  args: {
    threadId: Id<"commsThreads">;
    limit?: number;
  },
) {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  const limit = resolveScanLimit(args.limit, 100, { defaultLimit: 50 });
  const thread = await loadThread(ctx, args.threadId, org._id);
  await requireConversationForActor(ctx, thread.conversationId, org._id);
  const rows = await ctx.db
    .query("commsMessages")
    .withIndex("by_thread", (q) => q.eq("threadId", thread._id))
    .order("desc")
    .take(limit);
  const cache = createMessageDtoCache();
  const viewer: MessageDtoViewer = {
    profileId: ctx.actor.profile._id,
    isModerationStaffViewer: isModerationStaff(ctx.actor),
  };
  return await mapSequential([...rows].reverse(), (message) =>
    buildMessageDto(ctx, org._id, cache, viewer, message),
  );
}

function sanitizeMessagePaginationOpts<
  T extends {
    numItems: number;
    cursor: string | null;
    maximumRowsRead?: number;
    maximumBytesRead?: number;
  },
>(opts: T): T {
  if (
    !Number.isSafeInteger(opts.numItems) ||
    opts.numItems < 1 ||
    opts.numItems > MAX_PAGINATED_MESSAGES
  ) {
    throw new ConvexError(
      `paginationOpts.numItems must be an integer in [1, ${MAX_PAGINATED_MESSAGES}]`,
    );
  }
  const clampPositive = (
    value: number | undefined,
    field: string,
    max: number,
  ): number | undefined => {
    if (value === undefined) return undefined;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new ConvexError(`${field} must be a positive safe integer`);
    }
    return Math.min(value, max);
  };
  const maximumRowsRead = clampPositive(
    opts.maximumRowsRead,
    "paginationOpts.maximumRowsRead",
    MAX_PAGINATION_ROWS_READ,
  );
  const maximumBytesRead = clampPositive(
    opts.maximumBytesRead,
    "paginationOpts.maximumBytesRead",
    MAX_PAGINATION_BYTES_READ,
  );
  return {
    ...opts,
    ...(maximumRowsRead !== undefined ? { maximumRowsRead } : {}),
    ...(maximumBytesRead !== undefined ? { maximumBytesRead } : {}),
  };
}

export async function getMessagesPaginatedForActor(
  ctx: ActorReadStorageCtx,
  args: {
    conversationId?: Id<"commsConversations">;
    threadId: Id<"commsThreads">;
    paginationOpts: PaginationOptions;
  },
) {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  const paginationOpts = sanitizeMessagePaginationOpts(args.paginationOpts);
  const thread = await loadThread(ctx, args.threadId, org._id);
  if (
    args.conversationId !== undefined &&
    args.conversationId !== thread.conversationId
  ) {
    throw new ConvexError("Thread does not belong to this conversation");
  }
  await requireConversationForActor(ctx, thread.conversationId, org._id);
  const result = await ctx.db
    .query("commsMessages")
    .withIndex("by_thread_created", (q) => q.eq("threadId", thread._id))
    .order("desc")
    .paginate(paginationOpts);
  const cache = createMessageDtoCache();
  const viewer: MessageDtoViewer = {
    profileId: ctx.actor.profile._id,
    isModerationStaffViewer: isModerationStaff(ctx.actor),
  };
  const page = await mapSequential(result.page, async (message) => {
    if (
      message.organizationId !== org._id ||
      message.conversationId !== thread.conversationId
    ) {
      return null;
    }
    return await buildMessageDto(ctx, org._id, cache, viewer, message);
  });
  return { ...result, page };
}

type SendMessageCtx = MutationCtx & { actor: Actor };

export async function sendMessageForActor(
  ctx: SendMessageCtx,
  args: {
    conversationId: Id<"commsConversations">;
    threadId: Id<"commsThreads">;
    content: string;
    clientRequestId?: string;
    attachmentFileIds?: Array<Id<"fileRecords">>;
  },
) {
  const org = requireOrganization(ctx.actor);
  const conversation = await loadConversation(
    ctx,
    args.conversationId,
    org._id,
  );
  await requireConversationAccess(ctx, conversation);
  await assertConversationWritable(ctx, conversation);
  const thread = await loadThread(ctx, args.threadId, org._id);
  if (thread.conversationId !== conversation._id) {
    throw new ConvexError("Thread does not belong to this conversation");
  }
  if (thread.archived) throw new ConvexError("Thread is archived");
  const rawAttachmentIds = args.attachmentFileIds ?? [];
  if (rawAttachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new ConvexError(
      `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message`,
    );
  }
  const attachmentFileIds = [...new Set(rawAttachmentIds)];
  const content = args.content.trim();
  if (!content && attachmentFileIds.length === 0) {
    throw new ConvexError("Message content must not be empty");
  }
  if (content.length > MAX_MESSAGE_CONTENT_LENGTH) {
    throw new ConvexError(
      `Message content must be at most ${MAX_MESSAGE_CONTENT_LENGTH} characters`,
    );
  }
  const trimmedRequestId = args.clientRequestId?.trim();
  if (
    trimmedRequestId !== undefined &&
    trimmedRequestId.length > MAX_CLIENT_REQUEST_ID_LENGTH
  ) {
    throw new ConvexError(
      `clientRequestId must be at most ${MAX_CLIENT_REQUEST_ID_LENGTH} characters`,
    );
  }
  const clientRequestId =
    trimmedRequestId && trimmedRequestId.length > 0
      ? trimmedRequestId
      : undefined;
  const dedupKey = clientRequestId
    ? buildIdempotencyKey([
        "message",
        ctx.actor.profile._id,
        conversation._id,
        thread._id,
        clientRequestId,
      ])
    : undefined;
  if (dedupKey) {
    const existing = await ctx.db
      .query("commsMessages")
      .withIndex("by_org_idempotency", (q) =>
        q.eq("organizationId", org._id).eq("idempotencyKey", dedupKey),
      )
      .first();
    if (existing) {
      return { messageId: existing._id, deduplicated: true };
    }
  }
  const now = Date.now();
  const bypassModeration = textModerationBypassEnabled();
  const hasProviderKey = Boolean(env.OPENAI_API_KEY?.trim());
  const moderationStatus: "clean" | "pending" | "failed" = bypassModeration
    ? "clean"
    : hasProviderKey
      ? "pending"
      : "failed";
  const messageId = await ctx.db.insert("commsMessages", {
    organizationId: org._id,
    conversationId: conversation._id,
    threadId: thread._id,
    senderKind: "user",
    senderProfileId: ctx.actor.profile._id,
    content,
    idempotencyKey: dedupKey,
    attachmentFileIds:
      attachmentFileIds.length > 0 ? attachmentFileIds : undefined,
    moderationStatus,
    createdAt: now,
  });
  if (attachmentFileIds.length > 0) {
    const claimed = await claimGatewayFileIds(ctx, {
      fileIds: attachmentFileIds,
      claimedByType: "commsMessage",
      claimedById: messageId,
      actorProfileId: ctx.actor.profile._id,
      organizationId: org._id,
    });
    if (claimed.length !== attachmentFileIds.length) {
      throw new ConvexError("Failed to claim one or more attachments");
    }
  }
  const nextCount = thread.messageCount + 1;
  await ctx.db.patch("commsThreads", thread._id, {
    messageCount: nextCount,
    lastMessageAt: now,
  });
  await ctx.db.patch("commsConversations", conversation._id, {
    lastMessageAt: now,
  });
  const senderRead = await findReadRow(ctx, thread._id, ctx.actor.profile._id);
  await writeReadCursor(ctx, senderRead, {
    organizationId: org._id,
    threadId: thread._id,
    userProfileId: ctx.actor.profile._id,
    count: Math.max(senderRead?.lastReadMessageCount ?? 0, nextCount),
    now,
  });
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action: "message.sent",
    targetType: "commsMessage",
    targetId: messageId,
    details: thread._id,
  });
  if (moderationStatus === "pending") {
    await enqueueTargetModeration(ctx, {
      organizationId: org._id,
      targetType: "commsMessage",
      targetId: messageId,
      texts: [content],
    });
  }
  return { messageId, deduplicated: false };
}

export async function getMessageInternal(
  ctx: ReadCtx,
  args: { messageId: Id<"commsMessages"> },
): Promise<Doc<"commsMessages"> | null> {
  return await ctx.db.get("commsMessages", args.messageId);
}

interface MessageModerationTransitionArgs {
  messageId: Id<"commsMessages">;
  moderationStatus: ModerationStatus;
  moderationCategory?: string | undefined;
  organizationId?: Id<"organizations">;
  hasTaskPointerOverride?: boolean;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  clearTaskPointerOnStatusChange?: boolean;
}

async function applyMessageModerationTransition(
  ctx: WriteCtx,
  args: MessageModerationTransitionArgs,
): Promise<boolean> {
  const message = await ctx.db.get("commsMessages", args.messageId);
  if (!message) return false;
  if (
    args.organizationId !== undefined &&
    message.organizationId !== args.organizationId
  ) {
    return false;
  }
  assertModerationStatus(args.moderationStatus);
  const currentStatus = message.moderationStatus;
  if (currentStatus !== undefined && currentStatus !== args.moderationStatus) {
    assertModerationTransition(currentStatus, args.moderationStatus);
  }
  const taskPointer =
    args.hasTaskPointerOverride === true
      ? { moderationTaskId: args.moderationTaskId }
      : args.clearTaskPointerOnStatusChange === true &&
          args.moderationStatus !== currentStatus
        ? { moderationTaskId: undefined }
        : {};
  await ctx.db.patch("commsMessages", message._id, {
    moderationStatus: args.moderationStatus,
    moderationCategory:
      args.moderationStatus === "flagged" && args.moderationCategory
        ? args.moderationCategory
        : undefined,
    ...taskPointer,
  });
  return true;
}

export async function applyMessageModerationState(
  ctx: WriteCtx,
  args: {
    messageId: Id<"commsMessages">;
    moderationStatus: ModerationStatus;
    moderationCategory?: string | undefined;
    moderationTaskId?: Id<"moderationTasks"> | undefined;
    organizationId?: Id<"organizations">;
  },
): Promise<boolean> {
  return await applyMessageModerationTransition(ctx, {
    messageId: args.messageId,
    moderationStatus: args.moderationStatus,
    moderationCategory: args.moderationCategory,
    organizationId: args.organizationId,
    hasTaskPointerOverride: Object.hasOwn(args, "moderationTaskId"),
    moderationTaskId: args.moderationTaskId,
  });
}

export async function clearMessageModerationTaskReference(
  ctx: WriteCtx,
  args: {
    messageId: Id<"commsMessages">;
    moderationTaskId: Id<"moderationTasks">;
  },
): Promise<boolean> {
  const message = await ctx.db.get("commsMessages", args.messageId);
  if (!message || message.moderationTaskId !== args.moderationTaskId) {
    return false;
  }
  await ctx.db.patch("commsMessages", message._id, {
    moderationTaskId: undefined,
  });
  return true;
}

export async function applyMessageModeration(
  ctx: WriteCtx,
  args: {
    messageId: Id<"commsMessages">;
    status: ModerationStatus;
    category?: string;
  },
): Promise<void> {
  await applyMessageModerationTransition(ctx, {
    messageId: args.messageId,
    moderationStatus: args.status,
    moderationCategory: args.category,
    clearTaskPointerOnStatusChange: true,
  });
}

const TERMINAL_BOOKING_STATUSES = new Set([
  "cancelled",
  "rejected",
  "completed",
  "paid",
  "claimed",
]);

export const MAX_CONVERSATION_LOCATOR_BATCH = 500;

export const MAX_ENTITY_SYNC_ROWS = 10_000;

const ENTITY_SYNC_PAGE_SIZE = 200;

async function collectBoundedPages<T>(
  label: string,
  fetchPage: (
    cursor: string | null,
  ) => Promise<{ page: T[]; isDone: boolean; continueCursor: string }>,
): Promise<Array<T>> {
  const rows: Array<T> = [];
  let cursor: string | null = null;
  for (;;) {
    const page = await fetchPage(cursor);
    rows.push(...page.page);
    if (rows.length > MAX_ENTITY_SYNC_ROWS) {
      throw new ConvexError(
        `${label} exceeds the maximum entity conversation sync scan of ${MAX_ENTITY_SYNC_ROWS} rows`,
      );
    }
    if (page.isDone) break;
    cursor = page.continueCursor;
  }
  return rows;
}

async function findLinkedConversation(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    linkedType: string;
    linkedId: string;
  },
): Promise<Doc<"commsConversations"> | null> {
  return await ctx.db
    .query("commsConversations")
    .withIndex("by_org_linked", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("linkedType", args.linkedType)
        .eq("linkedId", args.linkedId),
    )
    .first();
}

async function loadConversationMembers(
  ctx: WriteCtx,
  conversationId: Id<"commsConversations">,
) {
  return await collectBoundedPages("Conversation members", (cursor) =>
    ctx.db
      .query("commsMembers")
      .withIndex("by_conversation_user", (q) =>
        q.eq("conversationId", conversationId),
      )
      .paginate({ numItems: ENTITY_SYNC_PAGE_SIZE, cursor }),
  );
}

async function loadConversationThreads(
  ctx: WriteCtx,
  conversationId: Id<"commsConversations">,
) {
  return await collectBoundedPages("Conversation threads", (cursor) =>
    ctx.db
      .query("commsThreads")
      .withIndex("by_conversation", (q) =>
        q.eq("conversationId", conversationId),
      )
      .paginate({ numItems: ENTITY_SYNC_PAGE_SIZE, cursor }),
  );
}

export async function getConversationLocatorForEntity(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    linkedType: string;
    linkedId: string;
  },
) {
  const conversation = await findLinkedConversation(ctx, args);
  if (!conversation) return null;
  const thread = await ctx.db
    .query("commsThreads")
    .withIndex("by_conversation", (q) =>
      q.eq("conversationId", conversation._id),
    )
    .first();
  return {
    conversationId: conversation._id,
    threadId: thread?._id ?? null,
  };
}

export async function listConversationLocatorsForEntities(
  ctx: ReadCtx,
  args:
    | {
        organizationId: Id<"organizations">;
        entities: ReadonlyArray<{ linkedType: string; linkedId: string }>;
        limit?: number;
      }
    | {
        organizationId: Id<"organizations">;
        linkedType: string;
        linkedIds: ReadonlyArray<string>;
        limit?: number;
      },
) {
  const refs =
    "entities" in args
      ? [...args.entities]
      : args.linkedIds.map((linkedId) => ({
          linkedType: args.linkedType,
          linkedId,
        }));
  if (refs.length > MAX_CONVERSATION_LOCATOR_BATCH) {
    throw new ConvexError(
      `At most ${MAX_CONVERSATION_LOCATOR_BATCH} conversation locator entities are supported`,
    );
  }
  let limit = refs.length;
  if (args.limit !== undefined) {
    if (
      !Number.isSafeInteger(args.limit) ||
      args.limit < 1 ||
      args.limit > MAX_CONVERSATION_LOCATOR_BATCH
    ) {
      throw new ConvexError(
        `limit must be an integer in [1, ${MAX_CONVERSATION_LOCATOR_BATCH}]`,
      );
    }
    limit = Math.min(args.limit, refs.length);
  }
  const seen = new Set<string>();
  const uniqueRefs = refs
    .filter((ref) => {
      const key = `${ref.linkedType}\u0000${ref.linkedId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
  return await mapSequential(uniqueRefs, async (ref) => {
    const locator = await getConversationLocatorForEntity(ctx, {
      organizationId: args.organizationId,
      linkedType: ref.linkedType,
      linkedId: ref.linkedId,
    });
    return locator
      ? { linkedType: ref.linkedType, linkedId: ref.linkedId, ...locator }
      : null;
  });
}

export async function ensureEntityConversation(
  ctx: PresenceWriteCtx,
  args: {
    organizationId: Id<"organizations">;
    linkedType: string;
    linkedId: string;
    title: string;
    memberProfileIds: Array<Id<"userProfile">>;
    createdBy?: Id<"userProfile">;
  },
) {
  const existing = await findLinkedConversation(ctx, args);
  const wasArchived = existing?.archived === true;
  let allowUnarchive = args.linkedType !== "booking";
  if (args.linkedType === "booking") {
    const linkedBookingId = ctx.db.normalizeId("bookings", args.linkedId);
    if (linkedBookingId) {
      const linkedBooking = await getBookingById(ctx, {
        bookingId: linkedBookingId,
        organizationId: args.organizationId,
      });
      if (
        linkedBooking &&
        !TERMINAL_BOOKING_STATUSES.has(linkedBooking.status)
      ) {
        allowUnarchive = true;
      }
    }
  }
  const shouldUnarchive = wasArchived && allowUnarchive;
  let conversationId: Id<"commsConversations">;
  if (existing) {
    conversationId = existing._id;
    const patch: Partial<Doc<"commsConversations">> = {
      ...(existing.visibility !== "private" && { visibility: "private" }),
      ...(existing.kind !== "linked" && { kind: "linked" }),
      ...(shouldUnarchive && { archived: false }),
      ...(existing.title !== args.title && { title: args.title }),
      ...(existing.linkedType !== args.linkedType && {
        linkedType: args.linkedType,
      }),
      ...(existing.linkedId !== args.linkedId && {
        linkedId: args.linkedId,
      }),
      ...(existing.createdBy === undefined &&
        args.createdBy !== undefined && { createdBy: args.createdBy }),
    };
    if (Object.keys(patch).length > 0) {
      await ctx.db.patch("commsConversations", existing._id, patch);
    }
  } else {
    conversationId = await ctx.db.insert("commsConversations", {
      organizationId: args.organizationId,
      title: args.title,
      kind: "linked",
      visibility: "private",
      linkedType: args.linkedType,
      linkedId: args.linkedId,
      createdBy: args.createdBy,
      archived: false,
    });
  }

  const desiredMembers = new Set(args.memberProfileIds);
  const existingMembers = await loadConversationMembers(ctx, conversationId);
  const existingMemberIds = new Set(
    existingMembers.map((row) => row.userProfileId),
  );
  const threads = await loadConversationThreads(ctx, conversationId);
  if (shouldUnarchive) {
    for (const thread of threads) {
      if (thread.archived) {
        await ctx.db.patch("commsThreads", thread._id, { archived: false });
      }
    }
  }
  for (const row of existingMembers) {
    if (desiredMembers.has(row.userProfileId)) continue;
    await ctx.db.delete("commsMembers", row._id);
    await removeMemberPresence(
      ctx,
      args.organizationId,
      conversationId,
      row.userProfileId,
    );
    await deleteMemberTraces(ctx, conversationId, row.userProfileId);
  }
  for (const userProfileId of desiredMembers) {
    if (existingMemberIds.has(userProfileId)) continue;
    await ctx.db.insert("commsMembers", {
      organizationId: args.organizationId,
      conversationId,
      userProfileId,
    });
  }
  let threadId = threads[0]?._id;
  if (!threadId) {
    threadId = await ctx.db.insert("commsThreads", {
      organizationId: args.organizationId,
      conversationId,
      title: "Updates",
      archived: false,
      messageCount: 0,
    });
  }
  return { conversationId, threadId };
}

export async function postSystemMessage(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    conversationId: Id<"commsConversations">;
    threadId: Id<"commsThreads">;
    content: string;
    idempotencyKey: string;
    moderationStatus?: ModerationStatus;
  },
): Promise<{ messageId: Id<"commsMessages">; deduplicated: boolean }> {
  const moderationStatus = args.moderationStatus ?? "clean";
  assertModerationStatus(moderationStatus);
  const existing = await ctx.db
    .query("commsMessages")
    .withIndex("by_org_idempotency", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("idempotencyKey", args.idempotencyKey),
    )
    .first();
  if (existing) {
    return { messageId: existing._id, deduplicated: true };
  }
  const thread = await ctx.db.get("commsThreads", args.threadId);
  if (
    !thread ||
    thread.organizationId !== args.organizationId ||
    thread.conversationId !== args.conversationId
  ) {
    throw new ConvexError("System message target thread not found");
  }
  const conversation = await ctx.db.get(
    "commsConversations",
    args.conversationId,
  );
  if (!conversation || conversation.organizationId !== args.organizationId) {
    throw new ConvexError("System message target conversation not found");
  }
  const now = Date.now();
  const messageId = await ctx.db.insert("commsMessages", {
    organizationId: args.organizationId,
    conversationId: args.conversationId,
    threadId: args.threadId,
    senderKind: "system",
    content: args.content,
    moderationStatus,
    idempotencyKey: args.idempotencyKey,
    createdAt: now,
  });
  await ctx.db.patch("commsThreads", thread._id, {
    messageCount: thread.messageCount + 1,
    lastMessageAt: now,
  });
  await ctx.db.patch("commsConversations", conversation._id, {
    lastMessageAt: now,
  });
  return { messageId, deduplicated: false };
}

export async function archiveConversationForBooking(
  ctx: WriteCtx,
  args: { bookingId: Id<"bookings"> },
): Promise<{ archived: boolean; threadsArchived: number }> {
  const booking = await getBookingById(ctx, args.bookingId);
  if (!booking || !isClosedBookingStatus(booking.status)) {
    return { archived: false, threadsArchived: 0 };
  }
  const now = Date.now();
  if (
    booking.archivalDeadline !== undefined &&
    booking.archivalDeadline > now
  ) {
    return { archived: false, threadsArchived: 0 };
  }
  const conversations = await ctx.db
    .query("commsConversations")
    .withIndex("by_org_linked", (q) =>
      q
        .eq("organizationId", booking.organizationId)
        .eq("linkedType", "booking")
        .eq("linkedId", String(booking._id)),
    )
    .take(50);
  if (conversations.length === 0) {
    return { archived: false, threadsArchived: 0 };
  }
  let threadsArchived = 0;
  for (const conversation of conversations) {
    if (conversation.organizationId !== booking.organizationId) continue;
    const threads = await loadConversationThreads(ctx, conversation._id);
    let archivedInConversation = 0;
    for (const thread of threads) {
      if (thread.archived) continue;
      await ctx.db.patch("commsThreads", thread._id, { archived: true });
      await postSystemMessage(ctx, {
        organizationId: conversation.organizationId,
        conversationId: conversation._id,
        threadId: thread._id,
        content: "This thread has been archived.",
        moderationStatus: "clean",
        idempotencyKey: buildIdempotencyKey([
          "comms-archive",
          String(thread._id),
        ]),
      });
      await writeAudit(ctx, {
        organizationId: conversation.organizationId,
        action: "comms.threadArchived",
        targetType: "commsThread",
        targetId: thread._id,
        details: String(booking._id),
      });
      archivedInConversation++;
      threadsArchived++;
    }
    if (!conversation.archived) {
      await ctx.db.patch("commsConversations", conversation._id, {
        archived: true,
        ...(archivedInConversation > 0 ? { lastMessageAt: now } : {}),
      });
    } else if (archivedInConversation > 0) {
      await ctx.db.patch("commsConversations", conversation._id, {
        lastMessageAt: now,
      });
    }
  }
  return { archived: threadsArchived > 0, threadsArchived };
}
