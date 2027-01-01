// Comms chat access service: shared conversation/thread/member access gates,
// org-member checks, member trace cleanup, and title validation.
import { ConvexError } from "convex/values";
import type { Relationship } from "../../../shared/policy";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { getBookingById } from "../../bookings/service";
import {
  getActiveOrgMember,
  isActiveProfileAndMember,
} from "../../identity/service";
import { type Actor, actorIsStaffTier, requirePolicy } from "../../lib/authz";
import { assertBoundedRows } from "../../lib/boundedRows";

const CLOSED_BOOKING_STATUSES = new Set(["cancelled", "rejected", "claimed"]);

export const MAX_MEMBERS = 500;

export type ReadCtx = { db: QueryCtx["db"] };
export type WriteCtx = { db: MutationCtx["db"] };
export type ActorReadCtx = ReadCtx & { actor: Actor };
export type ActorWriteCtx = WriteCtx & { actor: Actor };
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

/** Delete all presence rows and read cursors for a member in a conversation. */
export async function deleteMemberTraces(
  ctx: WriteCtx,
  conversationId: Id<"commsConversations">,
  userProfileId: Id<"userProfile">,
  knownThreadIds?: Array<Id<"commsThreads">>,
): Promise<void> {
  for (;;) {
    const presenceRows = await ctx.db
      .query("commsPresence")
      .withIndex("by_conversation_user", (q) =>
        q
          .eq("conversationId", conversationId)
          .eq("userProfileId", userProfileId),
      )
      .take(100);
    for (const row of presenceRows) {
      await ctx.db.delete("commsPresence", row._id);
    }
    if (presenceRows.length < 100) break;
  }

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
