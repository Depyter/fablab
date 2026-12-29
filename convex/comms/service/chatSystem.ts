// Phase 4/7 comms chat system-message domain service: owns system-owned linked
// entity conversations, idempotent system messages, and deadline-guarded
// booking archival/reactivation behavior. Cross-domain callers (bookings
// outbox) and the thin wrappers in ../chat.ts use these documented exports.
//
// Cross-domain booking reads route through the bookings service API; only
// comms table access lives in this module.
import { ConvexError } from "convex/values";
import { idempotencyKey as buildIdempotencyKey } from "../../../shared/notifications";
import type { Doc, Id } from "../../_generated/dataModel";
import { getBookingById } from "../../bookings/service";
import { writeAudit } from "../../lib/audit";
import {
  assertModerationStatus,
  type ModerationStatus,
} from "../../lib/moderationState";
import { deleteMemberTraces, type ReadCtx, type WriteCtx } from "./access";

const TERMINAL_BOOKING_STATUSES = new Set([
  "cancelled",
  "rejected",
  "completed",
  "paid",
  "claimed",
]);

/** Maximum entity references accepted by one batch locator lookup. */
export const MAX_CONVERSATION_LOCATOR_BATCH = 500;

/**
 * Hard safety bound for entity-conversation sync scans (members/threads):
 * pagination continues past the 500-row list caps up to this bound and then
 * fails closed instead of silently skipping stale/archived rows.
 */
export const MAX_ENTITY_SYNC_ROWS = 10_000;

const ENTITY_SYNC_PAGE_SIZE = 200;

/**
 * Drain an index-ordered paginated query in keyset pages up to
 * `MAX_ENTITY_SYNC_ROWS`, failing closed (`ConvexError`) beyond the bound
 * rather than silently truncating the scan.
 */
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

/** Conversation/thread locator for a system-linked comms room. */
export interface ConversationLocator {
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads"> | null;
}

/** Linked-entity reference used by conversation locator lookups. */
export interface ConversationLocatorEntityRef {
  linkedType: string;
  linkedId: string;
}

/** Locator row returned by `listConversationLocatorsForEntities`. */
export interface EntityConversationLocator extends ConversationLocator {
  linkedType: string;
  linkedId: string;
}

/** Arguments for `listConversationLocatorsForEntities`. */
export type ListConversationLocatorsArgs =
  | {
      organizationId: Id<"organizations">;
      /** Explicit linked-entity references (deduped in first-seen order). */
      entities: ReadonlyArray<ConversationLocatorEntityRef>;
      /** Maximum unique refs to resolve (default: all, capped at 500). */
      limit?: number;
    }
  | {
      organizationId: Id<"organizations">;
      /** Shared linkedType paired with `linkedIds`. */
      linkedType: string;
      linkedIds: ReadonlyArray<string>;
      /** Maximum unique refs to resolve (default: all, capped at 500). */
      limit?: number;
    };

/**
 * Locate the conversation and first thread linked to an entity inside an
 * organization using the `by_org_linked` index (`.first()`) then the
 * conversation's first `by_conversation` thread (`.first()`, preserving the
 * existing booking/workshop locator filters and order). Returns `null` when no
 * linked conversation exists; `threadId` is `null` when the conversation has no
 * thread yet. Cross-domain callers (bookings, events) should use this helper
 * instead of reading `commsConversations`/`commsThreads` directly.
 */
export async function getConversationLocatorForEntity(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    linkedType: string;
    linkedId: string;
  },
): Promise<ConversationLocator | null> {
  const conversation = await ctx.db
    .query("commsConversations")
    .withIndex("by_org_linked", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("linkedType", args.linkedType)
        .eq("linkedId", args.linkedId),
    )
    .first();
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

/**
 * Batch version of `getConversationLocatorForEntity` for cross-domain views
 * (e.g. workshop attendees for every active booking in an occurrence). Accepts
 * either explicit `{linkedType, linkedId}` refs or a shared `linkedType` plus
 * `linkedIds`, rejects more than 500 input refs, validates an optional limit in
 * [1, 500] (default all refs), dedupes refs in first-seen order, and returns
 * only entities with an org-scoped linked conversation in input order. Each
 * lookup uses the same `by_org_linked` + first `by_conversation` thread query
 * and ordering as the single locator.
 */
export async function listConversationLocatorsForEntities(
  ctx: ReadCtx,
  args: ListConversationLocatorsArgs,
): Promise<Array<EntityConversationLocator>> {
  const refs: Array<ConversationLocatorEntityRef> =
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
  const uniqueRefs: Array<ConversationLocatorEntityRef> = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const key = `${ref.linkedType}\u0000${ref.linkedId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueRefs.push(ref);
    if (uniqueRefs.length >= limit) break;
  }
  const out: Array<EntityConversationLocator> = [];
  for (const ref of uniqueRefs) {
    const locator = await getConversationLocatorForEntity(ctx, {
      organizationId: args.organizationId,
      linkedType: ref.linkedType,
      linkedId: ref.linkedId,
    });
    if (!locator) continue;
    out.push({
      linkedType: ref.linkedType,
      linkedId: ref.linkedId,
      ...locator,
    });
  }
  return out;
}

/**
 * Ensure the system-owned linked conversation/thread for an entity exists in
 * an organization: reuses and repairs an existing link (forcing
 * private/kind `linked`, repairing metadata, unarchiving only when allowed),
 * or inserts one; synchronizes the desired member set (deleting stale member
 * traces) and ensures at least one "Updates" thread. Member/thread sync
 * paginates in keyset batches past the 500-row list caps up to
 * `MAX_ENTITY_SYNC_ROWS` and fails closed beyond that bound. Cross-domain
 * API used by the bookings outbox.
 */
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
  const wasArchived = existing?.archived === true;
  let allowUnarchive = true;
  if (args.linkedType === "booking") {
    allowUnarchive = false;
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
  if (existing) {
    conversationId = existing._id;
    // Linked conversations are system-owned/private. Reusing an existing
    // (possibly pre-fix org-visible or archived) row: force it private,
    // unarchive it only while the linked booking is non-terminal, and repair
    // linking metadata.
    const patch: Partial<Doc<"commsConversations">> = {};
    if (existing.visibility !== "private") patch.visibility = "private";
    if (existing.kind !== "linked") patch.kind = "linked";
    if (shouldUnarchive) patch.archived = false;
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
  // Paginate the full member/thread sets (keyset pages past the 500-row list
  // caps, bounded at MAX_ENTITY_SYNC_ROWS) so stale members beyond the first
  // 500 are deleted and archived threads beyond the first 500 are unarchived
  // instead of being silently skipped. Scans complete before any
  // delete/insert below, keeping cursors stable.
  const existingMembers = await collectBoundedPages(
    "Conversation members",
    (cursor) =>
      ctx.db
        .query("commsMembers")
        .withIndex("by_conversation_user", (q) =>
          q.eq("conversationId", conversationId),
        )
        .paginate({ numItems: ENTITY_SYNC_PAGE_SIZE, cursor }),
  );
  const existingMemberIds = new Set(
    existingMembers.map((row) => row.userProfileId),
  );
  const threads = await collectBoundedPages("Conversation threads", (cursor) =>
    ctx.db
      .query("commsThreads")
      .withIndex("by_conversation", (q) =>
        q.eq("conversationId", conversationId),
      )
      .paginate({ numItems: ENTITY_SYNC_PAGE_SIZE, cursor }),
  );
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
    await deleteMemberTraces(ctx, conversationId, row.userProfileId);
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

/**
 * Post an idempotent system message into a validated conversation thread
 * (org-scoped thread/conversation checks, dedup by org+idempotencyKey),
 * updating thread messageCount/lastMessageAt and conversation lastMessageAt.
 * Cross-domain API used by the bookings outbox.
 *
 * `moderationStatus` is stored verbatim (validated) and defaults to `clean`
 * ONLY for trusted, non-user-derived system content (e.g. the static
 * thread-archived notice). Callers relaying user-derived content (booking
 * titles, payment references) must pass the source record's moderation
 * status explicitly; the bookings outbox handlers gate on the booking
 * verdict first and pass it through, so flagged/pending user content is
 * never unconditionally marked clean here.
 */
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

/**
 * Archive a terminal booking's linked conversations and unarchived threads
 * after its archival deadline: posts one idempotent `This thread has been
 * archived.` system message per newly archived thread, writes a
 * `comms.threadArchived` audit row, and marks the conversation archived (or
 * bumps `lastMessageAt` when already archived). Returns early for missing,
 * non-terminal, pre-deadline, or unlinked bookings. Used by the bookings
 * outbox scheduler hook.
 */
export async function archiveConversationForBooking(
  ctx: WriteCtx,
  args: { bookingId: Id<"bookings"> },
): Promise<{ archived: boolean; threadsArchived: number }> {
  const booking = await getBookingById(ctx, args.bookingId);
  if (!booking) return { archived: false, threadsArchived: 0 };
  if (
    booking.status !== "cancelled" &&
    booking.status !== "rejected" &&
    booking.status !== "claimed"
  ) {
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
    // Paginate every thread (past the 500-row cap up to the sync safety
    // bound, failing closed beyond it) so threads beyond the first 500 are
    // archived too instead of being silently skipped.
    const threads = await collectBoundedPages(
      "Conversation threads",
      (cursor) =>
        ctx.db
          .query("commsThreads")
          .withIndex("by_conversation", (q) =>
            q.eq("conversationId", conversation._id),
          )
          .paginate({ numItems: ENTITY_SYNC_PAGE_SIZE, cursor }),
    );
    let archivedInConversation = 0;
    for (const thread of threads) {
      if (thread.archived) continue;
      await ctx.db.patch("commsThreads", thread._id, { archived: true });
      await postSystemMessage(ctx, {
        organizationId: conversation.organizationId,
        conversationId: conversation._id,
        threadId: thread._id,
        content: "This thread has been archived.",
        // Trusted static system content (no user-derived text): explicit clean.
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
