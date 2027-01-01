// Comms chat core service: conversations, members, threads, read cursors,
// thread booking status, and conversation listings.
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import { getBookingById } from "../../bookings/service";
import {
  getActiveOrgMember,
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
import { displayLegacyRoleFor } from "../../lib/displayRole";
import { compareStrings, resolveScanLimit } from "../../lib/invariants";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";
import {
  type ActorPresenceWriteCtx,
  type ActorReadCtx,
  type ActorReadStorageCtx,
  type ActorWriteCtx,
  assertConversationWritable,
  assertTitle,
  deleteMemberTraces,
  findConversationMember,
  findReadRow,
  isClosedBookingStatus,
  loadConversationMemberRows,
  loadThread,
  MAX_MEMBERS,
  mapSequential,
  type ReadCtx,
  requireActiveOrgMember,
  requireConversationForActor,
  requireConversationManagement,
  writeReadCursor,
} from "./access";
import { removeMemberPresence } from "./presence";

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
    role: displayLegacyRoleFor(orgRole, profile.privileges),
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
