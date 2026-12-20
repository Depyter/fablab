// Phase 4 comms: generic org-scoped conversations, threads, messages and
// read cursors. Every endpoint awaits an org + conversation membership check
// (staff tier may participate via policy; private conversations are
// member-only for non-staff). DTOs never expose emails or internal fields
// to non-staff.
import { ConvexError, v } from "convex/values";
import { idempotencyKey as buildIdempotencyKey } from "../../shared/notifications";
import type { Relationship } from "../../shared/policy";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { writeAudit } from "../lib/audit";
import {
  type Actor,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { isSuspendedProfile } from "../lib/profileHelpers";

type ReadCtx = { db: QueryCtx["db"] };
type WriteCtx = { db: MutationCtx["db"] };

const MAX_CLIENT_REQUEST_ID_LENGTH = 200;
const MAX_MEMBERS = 500;

function isStaffTier(role: Actor["orgRole"]): boolean {
  return role === "owner" || role === "admin" || role === "staff";
}

async function loadConversation(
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

async function loadThread(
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

async function isConversationMember(
  ctx: ReadCtx,
  conversationId: Id<"commsConversations">,
  userProfileId: Id<"userProfile">,
): Promise<boolean> {
  const row = await ctx.db
    .query("commsMembers")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversationId", conversationId).eq("userProfileId", userProfileId),
    )
    .first();
  return row !== null;
}

async function requireConversationAccess(
  ctx: { db: QueryCtx["db"]; actor: Actor },
  conversation: Doc<"commsConversations">,
): Promise<void> {
  const member = await isConversationMember(
    ctx,
    conversation._id,
    ctx.actor.profile._id,
  );
  const relationship: Relationship =
    member || conversation.visibility === "org" ? "member" : "none";
  requirePolicy(ctx.actor, "chat.participate", relationship);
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

/** Returns the profile when it is an active, unsuspended org member. */
export async function isActiveOrgMemberProfile(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileId: Id<"userProfile">,
): Promise<Doc<"userProfile"> | null> {
  const profile = await ctx.db.get("userProfile", profileId);
  if (!profile || isSuspendedProfile(profile)) return null;
  const membership = await ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) =>
      q.eq("organizationId", organizationId).eq("userProfileId", profileId),
    )
    .first();
  if (membership?.status !== "active") return null;
  return profile;
}

async function requireActiveOrgMember(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileId: Id<"userProfile">,
): Promise<Doc<"userProfile">> {
  // Non-distinguishing error oracle: missing profile, suspended profile,
  // non-member and suspended membership all return the same message.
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

function requireConversationManagement(
  actor: Actor,
  conversation: Doc<"commsConversations">,
): void {
  if (isStaffTier(actor.orgRole)) return;
  if (
    conversation.createdBy !== undefined &&
    conversation.createdBy === actor.profile._id
  ) {
    return;
  }
  throw new ConvexError("Forbidden: insufficient-role");
}

function assertTitle(title: string, field: string): string {
  const trimmed = title.trim();
  if (!trimmed) throw new ConvexError(`${field} must not be empty`);
  if (trimmed.length > 200) {
    throw new ConvexError(`${field} must be at most 200 characters`);
  }
  return trimmed;
}

async function deleteMemberTraces(
  ctx: WriteCtx,
  conversationId: Id<"commsConversations">,
  userProfileId: Id<"userProfile">,
  threadIds: Array<Id<"commsThreads">>,
): Promise<void> {
  const presenceRows = await ctx.db
    .query("commsPresence")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversationId", conversationId).eq("userProfileId", userProfileId),
    )
    .take(50);
  for (const row of presenceRows) {
    await ctx.db.delete("commsPresence", row._id);
  }
  for (const threadId of threadIds) {
    const readRows = await ctx.db
      .query("commsReads")
      .withIndex("by_thread_user", (q) =>
        q.eq("threadId", threadId).eq("userProfileId", userProfileId),
      )
      .take(10);
    for (const row of readRows) {
      await ctx.db.delete("commsReads", row._id);
    }
  }
}

export const createConversation = authzMutation({
  rateLimit: "createConversation",
  args: {
    title: v.string(),
    kind: v.optional(
      v.union(v.literal("linked"), v.literal("channel"), v.literal("direct")),
    ),
    visibility: v.optional(v.union(v.literal("private"), v.literal("org"))),
    linkedType: v.optional(v.string()),
    linkedId: v.optional(v.string()),
    memberProfileIds: v.optional(v.array(v.id("userProfile"))),
  },
  handler: async (ctx, args) => {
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
  },
});

export const addConversationMember = authzMutation({
  rateLimit: "conversationMembers",
  args: {
    conversationId: v.id("commsConversations"),
    userProfileId: v.id("userProfile"),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const conversation = await loadConversation(
      ctx,
      args.conversationId,
      org._id,
    );
    await requireConversationAccess(ctx, conversation);
    requireConversationManagement(ctx.actor, conversation);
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
  },
});

export const removeConversationMember = authzMutation({
  rateLimit: "conversationMembers",
  args: {
    conversationId: v.id("commsConversations"),
    userProfileId: v.id("userProfile"),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const conversation = await loadConversation(
      ctx,
      args.conversationId,
      org._id,
    );
    await requireConversationAccess(ctx, conversation);
    requireConversationManagement(ctx.actor, conversation);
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
    await ctx.db.delete("commsMembers", existing._id);
    const threads = await ctx.db
      .query("commsThreads")
      .withIndex("by_conversation", (q) =>
        q.eq("conversationId", conversation._id),
      )
      .take(MAX_MEMBERS);
    await deleteMemberTraces(
      ctx,
      conversation._id,
      args.userProfileId,
      threads.map((t) => t._id),
    );
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "conversation.memberRemoved",
      targetType: "commsConversation",
      targetId: conversation._id,
      details: args.userProfileId,
    });
  },
});

export const listConversationMembers = authzQuery({
  args: { conversationId: v.id("commsConversations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const conversation = await requireConversationForActor(
      ctx,
      args.conversationId,
      org._id,
    );
    const showEmails = isStaffTier(ctx.actor.orgRole);
    const rows = await ctx.db
      .query("commsMembers")
      .withIndex("by_conversation_user", (q) =>
        q.eq("conversationId", conversation._id),
      )
      .take(200);
    const out = [];
    for (const row of rows) {
      const profile = await isActiveOrgMemberProfile(
        ctx,
        org._id,
        row.userProfileId,
      );
      if (!profile) continue;
      out.push({
        userProfileId: profile._id,
        name: profile.name,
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
  },
});

export const listConversations = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const isStaff = isStaffTier(ctx.actor.orgRole);
    const memberRows = await ctx.db
      .query("commsMembers")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", org._id)
          .eq("userProfileId", ctx.actor.profile._id),
      )
      .take(MAX_MEMBERS);
    const memberConversationIds = new Set(
      memberRows.map((row) => row.conversationId),
    );
    let conversations: Array<Doc<"commsConversations">>;
    if (isStaff) {
      // Staff: query the whole org directly, ordered/limited by the index.
      conversations = await ctx.db
        .query("commsConversations")
        .withIndex("by_org_activity", (q) => q.eq("organizationId", org._id))
        .order("desc")
        .take(200);
    } else {
      // Non-staff: filter to accessible conversations BEFORE applying limit.
      const byId = new Map<
        Id<"commsConversations">,
        Doc<"commsConversations">
      >();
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
        .take(200);
      for (const conversation of orgVisible) {
        byId.set(conversation._id, conversation);
      }
      conversations = [...byId.values()]
        .filter(
          (conversation) =>
            conversation.visibility === "org" ||
            memberConversationIds.has(conversation._id),
        )
        .sort((a, b) => {
          const aAt = a.lastMessageAt ?? a._creationTime;
          const bAt = b.lastMessageAt ?? b._creationTime;
          if (bAt !== aAt) return bAt - aAt;
          return b._creationTime - a._creationTime;
        })
        .slice(0, 200);
    }
    const out = [];
    for (const conversation of conversations) {
      const isMember = memberConversationIds.has(conversation._id);
      const threads = await ctx.db
        .query("commsThreads")
        .withIndex("by_conversation", (q) =>
          q.eq("conversationId", conversation._id),
        )
        .take(200);
      let unreadCount = 0;
      for (const thread of threads) {
        const read = await ctx.db
          .query("commsReads")
          .withIndex("by_thread_user", (q) =>
            q
              .eq("threadId", thread._id)
              .eq("userProfileId", ctx.actor.profile._id),
          )
          .first();
        unreadCount += Math.max(
          0,
          thread.messageCount - (read?.lastReadMessageCount ?? 0),
        );
      }
      out.push({
        _id: conversation._id,
        title: conversation.title,
        kind: conversation.kind,
        visibility: conversation.visibility,
        archived: conversation.archived,
        lastMessageAt: conversation.lastMessageAt ?? null,
        unreadCount,
        isMember,
      });
    }
    return out;
  },
});

export const createThread = authzMutation({
  rateLimit: "createThread",
  args: {
    conversationId: v.id("commsConversations"),
    title: v.string(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const conversation = await loadConversation(
      ctx,
      args.conversationId,
      org._id,
    );
    await requireConversationAccess(ctx, conversation);
    if (conversation.archived) {
      throw new ConvexError("Conversation is archived");
    }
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
  },
});

export const listThreads = authzQuery({
  args: {
    conversationId: v.id("commsConversations"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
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
    const out = [];
    for (const thread of threads) {
      const read = await ctx.db
        .query("commsReads")
        .withIndex("by_thread_user", (q) =>
          q
            .eq("threadId", thread._id)
            .eq("userProfileId", ctx.actor.profile._id),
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
  },
});

export const listMessages = authzQuery({
  args: {
    threadId: v.id("commsThreads"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const limit = args.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new ConvexError("limit must be an integer in [1, 100]");
    }
    const thread = await loadThread(ctx, args.threadId, org._id);
    await requireConversationForActor(ctx, thread.conversationId, org._id);
    const rows = await ctx.db
      .query("commsMessages")
      .withIndex("by_thread", (q) => q.eq("threadId", thread._id))
      .order("desc")
      .take(limit);
    const names = new Map<Id<"userProfile">, string>();
    const out = [];
    for (const message of [...rows].reverse()) {
      let senderName = "System";
      if (message.senderKind === "user" && message.senderProfileId) {
        let name = names.get(message.senderProfileId);
        if (name === undefined) {
          const profile = await ctx.db.get(
            "userProfile",
            message.senderProfileId,
          );
          name = profile?.name ?? "Unknown";
          names.set(message.senderProfileId, name);
        }
        senderName = name;
      }
      out.push({
        _id: message._id,
        conversationId: message.conversationId,
        threadId: message.threadId,
        senderKind: message.senderKind,
        senderProfileId: message.senderProfileId ?? null,
        senderName,
        content: message.content,
        createdAt: message._creationTime,
      });
    }
    return out;
  },
});

export const sendMessage = authzMutation({
  rateLimit: "sendMessage",
  args: {
    conversationId: v.id("commsConversations"),
    threadId: v.id("commsThreads"),
    content: v.string(),
    clientRequestId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const conversation = await loadConversation(
      ctx,
      args.conversationId,
      org._id,
    );
    await requireConversationAccess(ctx, conversation);
    if (conversation.archived) {
      throw new ConvexError("Conversation is archived");
    }
    const thread = await loadThread(ctx, args.threadId, org._id);
    if (thread.conversationId !== conversation._id) {
      throw new ConvexError("Thread does not belong to this conversation");
    }
    if (thread.archived) throw new ConvexError("Thread is archived");
    const content = args.content.trim();
    if (!content) throw new ConvexError("Message content must not be empty");
    if (content.length > 4000) {
      throw new ConvexError("Message content must be at most 4000 characters");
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
    const messageId = await ctx.db.insert("commsMessages", {
      organizationId: org._id,
      conversationId: conversation._id,
      threadId: thread._id,
      senderKind: "user",
      senderProfileId: ctx.actor.profile._id,
      content,
      idempotencyKey: dedupKey,
    });
    const nextCount = thread.messageCount + 1;
    await ctx.db.patch("commsThreads", thread._id, {
      messageCount: nextCount,
      lastMessageAt: now,
    });
    await ctx.db.patch("commsConversations", conversation._id, {
      lastMessageAt: now,
    });
    // A sender's own message is already read: upsert their read cursor.
    const senderRead = await ctx.db
      .query("commsReads")
      .withIndex("by_thread_user", (q) =>
        q.eq("threadId", thread._id).eq("userProfileId", ctx.actor.profile._id),
      )
      .first();
    if (senderRead) {
      await ctx.db.patch("commsReads", senderRead._id, {
        lastReadMessageCount: Math.max(
          senderRead.lastReadMessageCount,
          nextCount,
        ),
        lastReadAt: now,
      });
    } else {
      await ctx.db.insert("commsReads", {
        organizationId: org._id,
        threadId: thread._id,
        userProfileId: ctx.actor.profile._id,
        lastReadMessageCount: nextCount,
        lastReadAt: now,
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "message.sent",
      targetType: "commsMessage",
      targetId: messageId,
      details: thread._id,
    });
    return { messageId, deduplicated: false };
  },
});

export const markThreadRead = authzMutation({
  rateLimit: "markThreadRead",
  args: {
    threadId: v.id("commsThreads"),
    // Optional client-observed message count; supports both common names.
    seenMessageCount: v.optional(v.number()),
    readUpToCount: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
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
  },
});

// ---------------------------------------------------------------------------
// Internal helpers used by the outbox consumers (system messages). These are
// generic writable helpers: callers pass data resolved from their own domain.
// ---------------------------------------------------------------------------

export async function ensureEntityConversation(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    linkedType: string;
    linkedId: string;
    title: string;
    memberProfileIds: Array<Id<"userProfile">>;
    createdBy?: Id<"userProfile">;
  },
): Promise<{
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads">;
}> {
  const existing = await ctx.db
    .query("commsConversations")
    .withIndex("by_org_linked", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("linkedType", args.linkedType)
        .eq("linkedId", args.linkedId),
    )
    .first();
  let conversationId: Id<"commsConversations">;
  if (existing) {
    conversationId = existing._id;
    // Linked conversations are system-owned/private. Reusing an existing
    // (possibly pre-fix org-visible or archived) row: force it private,
    // unarchive it (preserving history), and repair linking metadata.
    const patch: Partial<Doc<"commsConversations">> = {};
    if (existing.visibility !== "private") patch.visibility = "private";
    if (existing.kind !== "linked") patch.kind = "linked";
    if (existing.archived) patch.archived = false;
    if (existing.title !== args.title) patch.title = args.title;
    if (existing.linkedType !== args.linkedType) {
      patch.linkedType = args.linkedType;
    }
    if (existing.linkedId !== args.linkedId) patch.linkedId = args.linkedId;
    if (existing.createdBy === undefined && args.createdBy !== undefined) {
      patch.createdBy = args.createdBy;
    }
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

  const uniqueMembers = [...new Set(args.memberProfileIds)];
  const desiredMembers = new Set(uniqueMembers);
  const existingMembers = await ctx.db
    .query("commsMembers")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversationId", conversationId),
    )
    .take(MAX_MEMBERS);
  const existingMemberIds = new Set(
    existingMembers.map((row) => row.userProfileId),
  );
  const threads = await ctx.db
    .query("commsThreads")
    .withIndex("by_conversation", (q) => q.eq("conversationId", conversationId))
    .order("asc")
    .take(MAX_MEMBERS);
  const threadIds = threads.map((t) => t._id);
  for (const row of existingMembers) {
    if (desiredMembers.has(row.userProfileId)) continue;
    await ctx.db.delete("commsMembers", row._id);
    await deleteMemberTraces(ctx, conversationId, row.userProfileId, threadIds);
  }
  for (const userProfileId of uniqueMembers) {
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
  },
): Promise<{ messageId: Id<"commsMessages">; deduplicated: boolean }> {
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
    throw new Error("System message target thread not found");
  }
  const conversation = await ctx.db.get(
    "commsConversations",
    args.conversationId,
  );
  if (!conversation || conversation.organizationId !== args.organizationId) {
    throw new Error("System message target conversation not found");
  }
  const now = Date.now();
  const messageId = await ctx.db.insert("commsMessages", {
    organizationId: args.organizationId,
    conversationId: args.conversationId,
    threadId: args.threadId,
    senderKind: "system",
    content: args.content,
    idempotencyKey: args.idempotencyKey,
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
