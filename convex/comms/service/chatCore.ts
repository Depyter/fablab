// Phase 4/7 comms chat core domain service: owns conversation, member, thread,
// read-cursor, thread-booking-status, and listConversations operations for the
// thin endpoint wrappers in ../chat.ts.
//
// Remaining chat.ts sections deferred to a follow-up pass: messaging
// (sendMessage/listMessages/getMessagesPaginated and message DTO projection),
// message moderation (getMessageInternal/applyMessageModeration/
// moderateMessage), entity conversation/system-message helpers
// (ensureEntityConversation/postSystemMessage), and booking archival
// (archiveConversationForBooking).
//
// Cross-domain booking and identity reads route through the bookings and
// identity service APIs; only comms table access lives in this module.
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import { getBookingById } from "../../bookings/service";
import {
  getProfileById,
  isProfileSuspendedProfile,
  listOrgMembershipsByRole,
} from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import {
  actorCanViewEmails,
  actorIsStaffTier,
  requireOrganization,
  requirePolicy,
} from "../../lib/authz";
import { assertBoundedRows } from "../../lib/boundedRows";
import {
  type DisplayLegacyRole,
  displayLegacyRoleFor,
} from "../../lib/displayRole";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";
import {
  type ActorReadCtx,
  type ActorReadStorageCtx,
  type ActorWriteCtx,
  assertConversationWritable,
  assertTitle,
  deleteMemberTraces,
  loadActiveOrgMember,
  loadConversation,
  loadThread,
  MAX_MEMBERS,
  requireActiveOrgMember,
  requireConversationAccess,
  requireConversationForActor,
  requireConversationManagement,
} from "./access";

const MAX_THREADS_PER_CONVERSATION_LIST = 100;
const MAX_TOTAL_THREADS_PER_LIST = 2000;

/** Member row returned by `listConversationMembers` / `listAddableMembers`. */
export interface ConversationMemberDto {
  _id: Id<"userProfile">;
  userProfileId: Id<"userProfile">;
  name: string;
  role: DisplayLegacyRole;
  orgRole: Doc<"memberships">["role"];
  profilePicUrl: string | null;
  email?: string;
}

/** Thread row embedded in a `listConversations` conversation entry. */
export interface ConversationThreadDto {
  _id: Id<"commsThreads">;
  conversationId: Id<"commsConversations">;
  title: string;
  archived: boolean;
  lastMessageAt: number | null;
  messageCount: number;
  unreadCount: number;
  linkedType: string | null;
  linkedId: string | null;
  bookingId: Id<"bookings"> | null;
}

/** Conversation entry returned by `listConversations`. */
export interface ConversationListEntry {
  _id: Id<"commsConversations">;
  conversationId: Id<"commsConversations">;
  title: string;
  kind: Doc<"commsConversations">["kind"];
  visibility: Doc<"commsConversations">["visibility"];
  archived: boolean;
  lastMessageAt: number | null;
  unreadCount: number;
  isMember: boolean;
  linkedType: string | null;
  linkedId: string | null;
  bookingId: Id<"bookings"> | null;
  threads: Array<ConversationThreadDto>;
}

/** Thread row returned by `listThreads`. */
export interface ThreadListEntry {
  _id: Id<"commsThreads">;
  conversationId: Id<"commsConversations">;
  title: string;
  archived: boolean;
  lastMessageAt: number | null;
  messageCount: number;
  unreadCount: number;
}

/** Booking archival metadata returned by `getThreadStatus`. */
export interface ThreadBookingStatusDto {
  bookingId: Id<"bookings">;
  status: Doc<"bookings">["status"];
  kind: Doc<"bookings">["kind"];
  type: "WORKSHOP" | "FABRICATION";
  archivalDeadline: number | null;
}

/**
 * Create an organization conversation owned by the actor with optional
 * initial members (deduped with the actor, each validated as an active
 * unsuspended org member). Client-supplied link metadata and `kind: "linked"`
 * are rejected (links are system-managed), titles are trimmed/validated,
 * initial members are capped at 100, creator/member rows and the
 * `conversation.created` audit row are written in the same mutation.
 */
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
  // Linked conversations are system-managed (booking/entity sync); clients
  // must never be able to squat a link or pick linkedType/linkedId.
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
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action: "conversation.created",
    targetType: "commsConversation",
    targetId: conversationId,
    details: title,
  });
  return { conversationId };
}

/**
 * Add an active unsuspended org member to a conversation. Requires awaited
 * conversation access, management rights (staff tier or creator), and a
 * writable conversation. Returns the existing member row with
 * `alreadyMember: true` (no audit) on idempotent replay; otherwise inserts the
 * member and `conversation.memberAdded` audit row.
 */
export async function addConversationMemberForActor(
  ctx: ActorWriteCtx,
  args: {
    conversationId: Id<"commsConversations">;
    userProfileId: Id<"userProfile">;
  },
): Promise<{
  memberId: Id<"commsMembers">;
  alreadyMember: boolean;
}> {
  const org = requireOrganization(ctx.actor);
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  requireConversationManagement(ctx.actor, conversation);
  await assertConversationWritable(ctx, conversation);
  await requireActiveOrgMember(ctx, org._id, args.userProfileId);
  const existing = await ctx.db
    .query("commsMembers")
    .withIndex("by_conversation_user", (q) =>
      q
        .eq("conversationId", conversation._id)
        .eq("userProfileId", args.userProfileId),
    )
    .first();
  if (existing) {
    return { memberId: existing._id, alreadyMember: true };
  }
  const memberId = await ctx.db.insert("commsMembers", {
    organizationId: org._id,
    conversationId: conversation._id,
    userProfileId: args.userProfileId,
  });
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action: "conversation.memberAdded",
    targetType: "commsConversation",
    targetId: conversation._id,
    details: args.userProfileId,
  });
  return { memberId, alreadyMember: false };
}

/**
 * Remove a conversation member: requires awaited conversation access,
 * management rights, a writable conversation, an existing membership row, and
 * rejects removing the last member. Deletes the member row, drains all
 * presence/read-cursor traces for the member across every conversation thread,
 * and writes the `conversation.memberRemoved` audit row.
 */
export async function removeConversationMemberForActor(
  ctx: ActorWriteCtx,
  args: {
    conversationId: Id<"commsConversations">;
    userProfileId: Id<"userProfile">;
  },
): Promise<void> {
  const org = requireOrganization(ctx.actor);
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  requireConversationManagement(ctx.actor, conversation);
  await assertConversationWritable(ctx, conversation);
  const existing = await ctx.db
    .query("commsMembers")
    .withIndex("by_conversation_user", (q) =>
      q
        .eq("conversationId", conversation._id)
        .eq("userProfileId", args.userProfileId),
    )
    .first();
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
  await deleteMemberTraces(ctx, conversation._id, args.userProfileId);
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action: "conversation.memberRemoved",
    targetType: "commsConversation",
    targetId: conversation._id,
    details: args.userProfileId,
  });
}

/**
 * List active organization members of a conversation (bounded to 500 member
 * rows; conversations with more member rows fail closed instead of silently
 * truncating the list), skipping suspended/missing profiles and non-active
 * memberships, sorted deterministically by profile id. Emails are included
 * only for callers allowed by `actorCanViewEmails` (staff tier or platform
 * admin).
 */
export async function listConversationMembersForActor(
  ctx: ActorReadStorageCtx,
  args: { conversationId: Id<"commsConversations"> },
): Promise<Array<ConversationMemberDto>> {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  const showEmails = actorCanViewEmails(ctx.actor);
  const rows = assertBoundedRows(
    await ctx.db
      .query("commsMembers")
      .withIndex("by_conversation_user", (q) =>
        q.eq("conversationId", conversation._id),
      )
      .take(MAX_MEMBERS + 1),
    MAX_MEMBERS,
    "Conversation member rows",
  );
  const out: Array<ConversationMemberDto> = [];
  for (const row of rows) {
    const active = await loadActiveOrgMember(ctx, org._id, row.userProfileId);
    if (!active) continue;
    const { profile, membership } = active;
    out.push({
      _id: profile._id,
      userProfileId: profile._id,
      name: profile.name,
      role: displayLegacyRoleFor(membership.role, profile.privileges),
      orgRole: membership.role,
      profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
      ...(showEmails ? { email: profile.email } : {}),
    });
  }
  out.sort((a, b) =>
    a.userProfileId < b.userProfileId
      ? -1
      : a.userProfileId > b.userProfileId
        ? 1
        : 0,
  );
  return out;
}

/**
 * List active org members who can be added to a conversation: requires
 * org.read policy, awaited conversation access, management rights, and a
 * limit in [1, 200] (default 50). Scans each org role bucket with a hard
 * 500-member cap (throws when exceeded), skips existing conversation
 * members, suspended/missing profiles, and non-matches for the lowercased
 * name/email search, sorts by lowercased name then profile id, and returns
 * at most `limit` rows. Emails are visible only per `actorCanViewEmails`.
 */
export async function listAddableMembersForActor(
  ctx: ActorReadStorageCtx,
  args: {
    conversationId: Id<"commsConversations">;
    search?: string;
    limit?: number;
  },
): Promise<Array<ConversationMemberDto>> {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  const conversation = await loadConversation(
    ctx,
    args.conversationId,
    org._id,
  );
  await requireConversationAccess(ctx, conversation);
  requireConversationManagement(ctx.actor, conversation);
  const limit = args.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new ConvexError("limit must be an integer in [1, 200]");
  }
  const search = args.search?.trim().toLowerCase();
  const showEmails = actorCanViewEmails(ctx.actor);

  const existingMembers = assertBoundedRows(
    await ctx.db
      .query("commsMembers")
      .withIndex("by_conversation_user", (q) =>
        q.eq("conversationId", conversation._id),
      )
      .take(MAX_MEMBERS + 1),
    MAX_MEMBERS,
    "Conversation member rows",
  );
  const existingMemberIds = new Set(
    existingMembers.map((row) => row.userProfileId),
  );

  const roleRows: Array<Doc<"memberships">> = [];
  const roles = ["owner", "admin", "staff", "member"] as const;
  for (const role of roles) {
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

  const candidates: Array<{
    profile: Doc<"userProfile">;
    orgRole: Doc<"memberships">["role"];
  }> = [];
  const seen = new Set<Id<"userProfile">>();
  for (const membership of roleRows) {
    if (membership.status !== "active") continue;
    if (membership.organizationId !== org._id) continue;
    if (existingMemberIds.has(membership.userProfileId)) continue;
    if (seen.has(membership.userProfileId)) continue;
    const profile = await getProfileById(ctx, membership.userProfileId);
    if (!profile || isProfileSuspendedProfile(profile)) continue;
    if (search) {
      const nameMatch = profile.name.toLowerCase().includes(search);
      const emailMatch =
        showEmails && profile.email.toLowerCase().includes(search);
      if (!nameMatch && !emailMatch) continue;
    }
    seen.add(profile._id);
    candidates.push({ profile, orgRole: membership.role });
  }
  candidates.sort((a, b) => {
    const aName = a.profile.name.toLowerCase();
    const bName = b.profile.name.toLowerCase();
    if (aName < bName) return -1;
    if (aName > bName) return 1;
    if (a.profile._id < b.profile._id) return -1;
    if (a.profile._id > b.profile._id) return 1;
    return 0;
  });
  const out: Array<ConversationMemberDto> = [];
  for (const candidate of candidates.slice(0, limit)) {
    out.push({
      _id: candidate.profile._id,
      userProfileId: candidate.profile._id,
      name: candidate.profile.name,
      role: displayLegacyRoleFor(
        candidate.orgRole,
        candidate.profile.privileges,
      ),
      orgRole: candidate.orgRole,
      profilePicUrl: await getSafeProfilePicUrl(
        ctx,
        candidate.profile.profilePic,
      ),
      ...(showEmails ? { email: candidate.profile.email } : {}),
    });
  }
  return out;
}

/**
 * Update a conversation title: requires awaited conversation access,
 * management rights, writable conversation (not archived / closed booking),
 * and a trimmed non-empty title of at most 200 characters; patches the title
 * and writes the `conversation.titleUpdated` audit row.
 */
export async function updateConversationTitleForActor(
  ctx: ActorWriteCtx,
  args: {
    conversationId: Id<"commsConversations">;
    title: string;
  },
): Promise<{ conversationId: Id<"commsConversations">; title: string }> {
  const org = requireOrganization(ctx.actor);
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  requireConversationManagement(ctx.actor, conversation);
  await assertConversationWritable(ctx, conversation);
  const title = assertTitle(args.title, "title");
  await ctx.db.patch("commsConversations", conversation._id, { title });
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action: "conversation.titleUpdated",
    targetType: "commsConversation",
    targetId: conversation._id,
    details: title,
  });
  return { conversationId: conversation._id, title };
}

function compareConversationActivityDesc(
  a: Doc<"commsConversations">,
  b: Doc<"commsConversations">,
): number {
  const aAt = a.lastMessageAt ?? a._creationTime;
  const bAt = b.lastMessageAt ?? b._creationTime;
  if (bAt !== aAt) return bAt - aAt;
  if (b._creationTime !== a._creationTime) {
    return b._creationTime - a._creationTime;
  }
  return a._id < b._id ? -1 : a._id > b._id ? 1 : 0;
}

/**
 * List conversations visible to the actor in the organization, ordered by
 * activity descending (lastMessageAt then creation time then id) and capped at
 * 200. Staff tier (via `actorIsStaffTier`, includes platform admins) sees all
 * org conversations including private/archived/empty ones; non-staff see only
 * explicitly joined conversations plus org-visible conversations. Each entry
 * includes up to 100 threads (total thread scan bounded to 2000 across the
 * list) sorted deterministically and per-thread unread counts derived from the
 * actor's read cursor (monotonic max(0, messageCount - lastReadMessageCount)).
 * Actors with more than 500 membership rows fail closed (`ConvexError`)
 * instead of silently omitting conversations past the cap; the DTO has no
 * truncation marker, so a partial list is never returned as if complete.
 */
export async function listConversationsForActor(
  ctx: ActorReadCtx,
): Promise<Array<ConversationListEntry>> {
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
  let conversations: Array<Doc<"commsConversations">>;
  if (isStaff) {
    // Staff: query the whole org directly, bounded by index/caps. Include
    // empty conversations (no lastMessageAt yet) ordered by creation time.
    const withActivity = await ctx.db
      .query("commsConversations")
      .withIndex("by_org_activity", (q) => q.eq("organizationId", org._id))
      .order("desc")
      .take(200);
    const withoutActivity = await ctx.db
      .query("commsConversations")
      .withIndex("by_org_activity", (q) =>
        q.eq("organizationId", org._id).eq("lastMessageAt", undefined),
      )
      .order("desc")
      .take(200);
    const byId = new Map<Id<"commsConversations">, Doc<"commsConversations">>();
    for (const conversation of [...withActivity, ...withoutActivity]) {
      if (conversation.organizationId !== org._id) continue;
      byId.set(conversation._id, conversation);
    }
    conversations = [...byId.values()]
      .sort(compareConversationActivityDesc)
      .slice(0, 200);
  } else {
    // Non-staff: filter to accessible conversations BEFORE applying limit.
    const byId = new Map<Id<"commsConversations">, Doc<"commsConversations">>();
    for (const row of memberRows) {
      const conversation = await ctx.db.get(
        "commsConversations",
        row.conversationId,
      );
      if (!conversation || conversation.organizationId !== org._id) continue;
      byId.set(conversation._id, conversation);
    }
    const orgVisible = await ctx.db
      .query("commsConversations")
      .withIndex("by_org_visibility", (q) =>
        q.eq("organizationId", org._id).eq("visibility", "org"),
      )
      .order("desc")
      .take(200);
    for (const conversation of orgVisible) {
      if (conversation.organizationId !== org._id) continue;
      byId.set(conversation._id, conversation);
    }
    conversations = [...byId.values()]
      .filter(
        (conversation) =>
          conversation.visibility === "org" ||
          memberConversationIds.has(conversation._id),
      )
      .sort(compareConversationActivityDesc)
      .slice(0, 200);
  }
  const out: Array<ConversationListEntry> = [];
  let remainingThreadBudget = MAX_TOTAL_THREADS_PER_LIST;
  for (const conversation of conversations) {
    const isMember = memberConversationIds.has(conversation._id);
    const linkedType = conversation.linkedType ?? null;
    const linkedId = conversation.linkedId ?? null;
    const bookingId =
      linkedType === "booking" && linkedId
        ? ctx.db.normalizeId("bookings", linkedId)
        : null;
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
    const sortedThreads = [...threadRows].sort((a, b) => {
      const aAt = a.lastMessageAt ?? a._creationTime;
      const bAt = b.lastMessageAt ?? b._creationTime;
      if (bAt !== aAt) return bAt - aAt;
      if (b._creationTime !== a._creationTime) {
        return b._creationTime - a._creationTime;
      }
      return a._id < b._id ? -1 : a._id > b._id ? 1 : 0;
    });
    const threads: Array<ConversationThreadDto> = [];
    let unreadCount = 0;
    for (const thread of sortedThreads) {
      const read = await ctx.db
        .query("commsReads")
        .withIndex("by_thread_user", (q) =>
          q
            .eq("threadId", thread._id)
            .eq("userProfileId", ctx.actor.profile._id),
        )
        .first();
      const threadUnread = Math.max(
        0,
        thread.messageCount - (read?.lastReadMessageCount ?? 0),
      );
      unreadCount += threadUnread;
      threads.push({
        _id: thread._id,
        conversationId: thread.conversationId,
        title: thread.title,
        archived: thread.archived,
        lastMessageAt: thread.lastMessageAt ?? null,
        messageCount: thread.messageCount,
        unreadCount: threadUnread,
        linkedType,
        linkedId,
        bookingId,
      });
    }
    out.push({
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
    });
  }
  return out;
}

/**
 * Create a thread in a conversation: requires awaited conversation access, a
 * writable conversation (not archived / closed booking), and a trimmed
 * non-empty title of at most 200 characters; inserts the thread with
 * `messageCount: 0`, `archived: false`, and the actor as creator, then writes
 * the `thread.created` audit row.
 */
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
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action: "thread.created",
    targetType: "commsThread",
    targetId: threadId,
    details: title,
  });
  return { threadId };
}

/**
 * List threads for an authorized conversation member (requires org.read
 * policy, await conversation access, and limit in [1, 200] default 100),
 * newest first, each with the actor's unread count
 * `max(0, messageCount - lastReadMessageCount)`.
 */
export async function listThreadsForActor(
  ctx: ActorReadCtx,
  args: {
    conversationId: Id<"commsConversations">;
    limit?: number;
  },
): Promise<Array<ThreadListEntry>> {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  const limit = args.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new ConvexError("limit must be an integer in [1, 200]");
  }
  const threads = await ctx.db
    .query("commsThreads")
    .withIndex("by_conversation", (q) =>
      q.eq("conversationId", conversation._id),
    )
    .order("desc")
    .take(limit);
  const out: Array<ThreadListEntry> = [];
  for (const thread of threads) {
    const read = await ctx.db
      .query("commsReads")
      .withIndex("by_thread_user", (q) =>
        q.eq("threadId", thread._id).eq("userProfileId", ctx.actor.profile._id),
      )
      .first();
    out.push({
      _id: thread._id,
      conversationId: thread.conversationId,
      title: thread.title,
      archived: thread.archived,
      lastMessageAt: thread.lastMessageAt ?? null,
      messageCount: thread.messageCount,
      unreadCount: Math.max(
        0,
        thread.messageCount - (read?.lastReadMessageCount ?? 0),
      ),
    });
  }
  return out;
}

/**
 * Mark a thread read up to an optional client-observed message count
 * (`seenMessageCount` or `readUpToCount`, validated as a non-negative safe
 * integer; defaulting to the full thread count) clamped to the thread's
 * messageCount. Read cursors are monotonic per actor/thread: stale lower
 * counts never regress, equal counts and zero-count no-row calls return
 * without writes/audit, and upgrades patch/insert the `commsReads` row and
 * write the `thread.read` audit row.
 */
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
  const existing = await ctx.db
    .query("commsReads")
    .withIndex("by_thread_user", (q) =>
      q.eq("threadId", thread._id).eq("userProfileId", ctx.actor.profile._id),
    )
    .first();
  const currentCount = existing?.lastReadMessageCount ?? 0;
  const newCount = Math.max(currentCount, targetCount);
  if (existing && newCount === existing.lastReadMessageCount) {
    return { threadId: thread._id, lastReadMessageCount: newCount };
  }
  if (!existing && newCount === 0) {
    return { threadId: thread._id, lastReadMessageCount: 0 };
  }
  const now = Date.now();
  if (existing) {
    await ctx.db.patch("commsReads", existing._id, {
      lastReadMessageCount: newCount,
      lastReadAt: now,
    });
  } else {
    await ctx.db.insert("commsReads", {
      organizationId: org._id,
      threadId: thread._id,
      userProfileId: ctx.actor.profile._id,
      lastReadMessageCount: newCount,
      lastReadAt: now,
    });
  }
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action: "thread.read",
    targetType: "commsThread",
    targetId: thread._id,
    details: String(newCount),
  });
  return { threadId: thread._id, lastReadMessageCount: newCount };
}

/**
 * Return booking archival/status metadata for a booking-linked conversation
 * thread: `null` unless the thread is unarchived, the conversation is linked
 * to a booking in the same organization, and the booking status is closed
 * (`cancelled`/`rejected`/`claimed`). Exposes only booking id/status/kind,
 * legacy UI type label, and archival deadline.
 */
export async function getThreadStatusForActor(
  ctx: ActorReadCtx,
  args: { threadId: Id<"commsThreads"> },
): Promise<ThreadBookingStatusDto | null> {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  const thread = await loadThread(ctx, args.threadId, org._id);
  const conversation = await requireConversationForActor(
    ctx,
    thread.conversationId,
    org._id,
  );
  if (conversation.linkedType !== "booking") return null;
  const bookingId = conversation.linkedId
    ? ctx.db.normalizeId("bookings", conversation.linkedId)
    : null;
  if (!bookingId) return null;
  const booking = await getBookingById(ctx, {
    bookingId,
    organizationId: org._id,
  });
  if (!booking) return null;
  if (thread.archived) return null;
  if (
    booking.status !== "cancelled" &&
    booking.status !== "rejected" &&
    booking.status !== "claimed"
  ) {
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
