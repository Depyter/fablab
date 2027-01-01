// Comms system-message service: linked entity conversations, locators,
// idempotent system messages, and booking archival/reactivation.
import { ConvexError } from "convex/values";
import { idempotencyKey as buildIdempotencyKey } from "../../../shared/notifications";
import type { Doc, Id } from "../../_generated/dataModel";
import { getBookingById } from "../../bookings/service";
import { writeAudit } from "../../lib/audit";
import {
  assertModerationStatus,
  type ModerationStatus,
} from "../../lib/moderationState";
import {
  deleteMemberTraces,
  isClosedBookingStatus,
  mapSequential,
  type PresenceWriteCtx,
  type ReadCtx,
  type WriteCtx,
} from "./access";
import { removeMemberPresence } from "./presence";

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
