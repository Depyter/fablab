// Phase 4 comms presence domain service: owns commsPresence table access and
// heartbeat/list/purge business rules. Convex endpoints in ../presence.ts are
// thin authz/validator wrappers over these functions.
import { ConvexError } from "convex/values";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { type Actor, requireOrganization } from "../../lib/authz";
import { assertBoundedRows } from "../../lib/boundedRows";
import { assertEpochMs } from "../../lib/invariants";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";
import {
  isActiveOrgMemberProfile,
  requireConversationForActor,
} from "./access";

const MAX_PRESENCE_MEMBERS = 500;
const DEFAULT_PURGE_LIMIT = 1000;
const MAX_PURGE_LIMIT = 2000;
const DEFAULT_HEARTBEAT_TTL_SECONDS = 60;
const MIN_HEARTBEAT_TTL_SECONDS = 5;
const MAX_HEARTBEAT_TTL_SECONDS = 600;

export interface PresenceEntry {
  userProfileId: Id<"userProfile">;
  name: string;
  profilePicUrl: string | null;
  lastSeenAt: number;
  expiresAt: number;
}

type WriteCtx = { db: MutationCtx["db"] } & {
  scheduler?: Pick<MutationCtx["scheduler"], "runAt" | "runAfter">;
};
type HeartbeatCtx = WriteCtx & { actor: Actor };
type ListCtx = {
  db: QueryCtx["db"];
  storage: QueryCtx["storage"];
  actor: Actor;
};

/**
 * Schedule the expected-expiry write for a presence row: a mutation that
 * deletes the row only when its stored `expiresAt` still matches and the
 * expiry has passed (or reschedules on an early fire). The DB write at expiry
 * invalidates reactive presence queries instead of leaving cached results
 * online indefinitely.
 */
async function schedulePresenceExpiry(
  ctx: WriteCtx,
  args: { presenceId: Id<"commsPresence">; expectedExpiresAt: number },
): Promise<void> {
  const expectedExpiresAt = assertEpochMs(
    args.expectedExpiresAt,
    "expectedExpiresAt",
  );
  if (!ctx.scheduler) return;
  await ctx.scheduler.runAt(
    expectedExpiresAt,
    internal.comms.presence.expirePresence,
    { presenceId: args.presenceId, expectedExpiresAt },
  );
}

/**
 * Delete up to `limit` expired presence rows in bounded batches for the
 * scheduled purge endpoint.
 */
export async function purgeExpiredPresenceRows(
  ctx: WriteCtx,
  now: number,
  limit: number,
): Promise<number> {
  let removed = 0;
  while (removed < limit) {
    const take = Math.min(100, limit - removed);
    const rows = await ctx.db
      .query("commsPresence")
      .withIndex("by_expiresAt", (q) => q.lte("expiresAt", now))
      .order("asc")
      .take(take);
    for (const row of rows) {
      await ctx.db.delete("commsPresence", row._id);
    }
    removed += rows.length;
    if (rows.length < take) break;
  }
  return removed;
}

/**
 * Authenticated presence heartbeat: resolves org/conversation access, checks
 * archived state and TTL, and upserts the caller's presence row. Expired rows
 * are swept by the scheduled purge endpoint (which self-schedules bounded
 * continuation chunks while behind), not on hot heartbeat writes; the
 * heartbeat itself schedules an expected-expiry deletion for its row so TTL
 * expiry always produces a write that invalidates reactive queries.
 */
export async function heartbeatPresence(
  ctx: HeartbeatCtx,
  args: { conversationId: Id<"commsConversations">; ttlSeconds?: number },
): Promise<{ expiresAt: number }> {
  const org = requireOrganization(ctx.actor);
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  if (conversation.archived) {
    throw new ConvexError("Conversation is archived");
  }
  const ttl = args.ttlSeconds ?? DEFAULT_HEARTBEAT_TTL_SECONDS;
  if (
    !Number.isSafeInteger(ttl) ||
    ttl < MIN_HEARTBEAT_TTL_SECONDS ||
    ttl > MAX_HEARTBEAT_TTL_SECONDS
  ) {
    throw new ConvexError("ttlSeconds must be an integer in [5, 600]");
  }
  const now = Date.now();
  const expiresAt = now + ttl * 1000;
  const existing = await ctx.db
    .query("commsPresence")
    .withIndex("by_conversation_user", (q) =>
      q
        .eq("conversationId", conversation._id)
        .eq("userProfileId", ctx.actor.profile._id),
    )
    .first();
  let presenceId: Id<"commsPresence">;
  if (existing) {
    await ctx.db.patch("commsPresence", existing._id, {
      lastSeenAt: now,
      expiresAt,
    });
    presenceId = existing._id;
  } else {
    presenceId = await ctx.db.insert("commsPresence", {
      organizationId: org._id,
      conversationId: conversation._id,
      userProfileId: ctx.actor.profile._id,
      lastSeenAt: now,
      expiresAt,
    });
  }
  await schedulePresenceExpiry(ctx, {
    presenceId,
    expectedExpiresAt: expiresAt,
  });
  return { expiresAt };
}

/**
 * Resolve one conversation member's active presence row through
 * `by_conversation_user`, skipping expired/cross-org duplicates without
 * consuming the shared member/row budget. Ordered newest-first to match the
 * index's `_creationTime` order so duplicate active rows pick the latest write.
 */
async function resolveActivePresenceForMember(
  ctx: ListCtx,
  args: {
    conversationId: Id<"commsConversations">;
    organizationId: Id<"organizations">;
    userProfileId: Id<"userProfile">;
    now: number;
  },
): Promise<Doc<"commsPresence"> | null> {
  const rows = await ctx.db
    .query("commsPresence")
    .withIndex("by_conversation_user", (q) =>
      q
        .eq("conversationId", args.conversationId)
        .eq("userProfileId", args.userProfileId),
    )
    .order("desc")
    // Expired/cross-org duplicate rows are skipped while resolving this
    // member's active presence instead of consuming a shared row budget.
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) =>
      q.and(
        q.eq(q.field("organizationId"), args.organizationId),
        q.gt(q.field("expiresAt"), args.now),
      ),
    )
    .take(1);
  return rows[0] ?? null;
}

function sortPresenceEntries(entries: PresenceEntry[]): PresenceEntry[] {
  return entries.sort((a, b) =>
    a.userProfileId < b.userProfileId
      ? -1
      : a.userProfileId > b.userProfileId
        ? 1
        : 0,
  );
}

/**
 * List active presence for authorized conversation members only.
 *
 * Reads the bounded active-presence window first (failing over past
 * `MAX_PRESENCE_MEMBERS` active rows). When the window is complete, only
 * online users (O(online)) are checked for room membership and active org
 * membership instead of scanning every offline member. If the active window
 * overflows, falls back to the bounded conversation member scan (failing
 * closed past `MAX_PRESENCE_MEMBERS` member rows) and resolves each member's
 * presence through `by_conversation_user`, so duplicate, outsider, or
 * offboarded presence rows cannot starve live members out of the first page.
 * Deterministic output is sorted by profile id; outsiders remain unable to
 * read or inject presence.
 */
export async function listPresenceForConversation(
  ctx: ListCtx,
  args: { conversationId: Id<"commsConversations"> },
): Promise<PresenceEntry[]> {
  const org = requireOrganization(ctx.actor);
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  const now = Date.now();
  // Bounded read through the conversation expiry index: the `+1` lookahead
  // distinguishes "complete set of active rows" from "overflowed window".
  const activeRows = await ctx.db
    .query("commsPresence")
    .withIndex("by_conversation_expiresAt", (q) =>
      q.eq("conversationId", conversation._id).gt("expiresAt", now),
    )
    .take(MAX_PRESENCE_MEMBERS + 1);
  if (activeRows.length === 0) return [];

  const out: PresenceEntry[] = [];
  const pushEntry = async (
    userProfileId: Id<"userProfile">,
    profile: Doc<"userProfile">,
    presence: Doc<"commsPresence">,
  ): Promise<void> => {
    out.push({
      userProfileId,
      name: profile.name,
      profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
      lastSeenAt: presence.lastSeenAt,
      expiresAt: presence.expiresAt,
    });
  };

  if (activeRows.length <= MAX_PRESENCE_MEMBERS) {
    // O(online) fast path: every active row for this conversation is present
    // in the window, so only those online users need verification. Deduplicate
    // by the newest `_creationTime` write, matching `resolveActivePresenceForMember`.
    const winners = new Map<Id<"userProfile">, Doc<"commsPresence">>();
    for (const row of activeRows) {
      if (row.organizationId !== org._id) continue;
      const current = winners.get(row.userProfileId);
      if (
        !current ||
        row._creationTime > current._creationTime ||
        (row._creationTime === current._creationTime && row._id > current._id)
      ) {
        winners.set(row.userProfileId, row);
      }
    }
    for (const [userProfileId, presence] of winners) {
      const member = await ctx.db
        .query("commsMembers")
        .withIndex("by_conversation_user", (q) =>
          q
            .eq("conversationId", conversation._id)
            .eq("userProfileId", userProfileId),
        )
        .first();
      if (!member) continue;
      const profile = await isActiveOrgMemberProfile(
        ctx,
        org._id,
        userProfileId,
      );
      if (!profile) continue;
      await pushEntry(userProfileId, profile, presence);
    }
    return sortPresenceEntries(out);
  }

  // Starvation-proof fallback: the active window overflowed (possibly with
  // duplicate/outsider/cross-org rows), so iterate the bounded member set and
  // resolve each member's own active presence row.
  const memberRows = assertBoundedRows(
    await ctx.db
      .query("commsMembers")
      .withIndex("by_conversation_user", (q) =>
        q.eq("conversationId", conversation._id),
      )
      .order("asc")
      .take(MAX_PRESENCE_MEMBERS + 1),
    MAX_PRESENCE_MEMBERS,
    "Conversation member rows",
  );
  const memberProfileIds = new Set<Id<"userProfile">>();
  for (const row of memberRows) {
    memberProfileIds.add(row.userProfileId);
  }
  for (const userProfileId of memberProfileIds) {
    const profile = await isActiveOrgMemberProfile(ctx, org._id, userProfileId);
    if (!profile) continue;
    const presence = await resolveActivePresenceForMember(ctx, {
      conversationId: conversation._id,
      organizationId: org._id,
      userProfileId,
      now,
    });
    if (!presence) continue;
    await pushEntry(userProfileId, profile, presence);
  }
  return sortPresenceEntries(out);
}

/**
 * Scheduled expected-expiry deletion for one presence row. Deletes only when
 * the row still exists with the exact `expectedExpiresAt` and is expired; if
 * fired early it reschedules for the stored expiry, and if the row was
 * extended/deleted/replaced it is a no-op under the expected-expiry guard.
 */
export async function expirePresence(
  ctx: WriteCtx,
  args: { presenceId: Id<"commsPresence">; expectedExpiresAt: number },
): Promise<{ removed: boolean }> {
  const expectedExpiresAt = assertEpochMs(
    args.expectedExpiresAt,
    "expectedExpiresAt",
  );
  const row = await ctx.db.get("commsPresence", args.presenceId);
  if (!row || row.expiresAt !== expectedExpiresAt) {
    return { removed: false };
  }
  if (row.expiresAt > Date.now()) {
    await schedulePresenceExpiry(ctx, {
      presenceId: row._id,
      expectedExpiresAt: row.expiresAt,
    });
    return { removed: false };
  }
  await ctx.db.delete("commsPresence", row._id);
  return { removed: true };
}

/**
 * Validate purge args and delete expired presence rows in bounded batches.
 * When a chunk fills the requested limit, schedule a bounded continuation
 * chunk so a backlog larger than the daily cron limit drains until caught up
 * without introducing idle polling.
 */
export async function purgeExpiredPresence(
  ctx: WriteCtx,
  args: { limit?: number; now?: number },
): Promise<{ removed: number }> {
  const limit = args.limit ?? DEFAULT_PURGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PURGE_LIMIT) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_PURGE_LIMIT}]`,
    );
  }
  const now = args.now ?? Date.now();
  if (!Number.isSafeInteger(now)) {
    throw new ConvexError("now must be an epoch-ms safe integer");
  }
  const removed = await purgeExpiredPresenceRows(ctx, now, limit);
  if (removed >= limit && ctx.scheduler) {
    const remaining = await ctx.db
      .query("commsPresence")
      .withIndex("by_expiresAt", (q) => q.lte("expiresAt", now))
      .order("asc")
      .first();
    if (remaining !== null) {
      await ctx.scheduler.runAfter(
        0,
        internal.comms.presence.purgeExpiredPresence,
        { limit, now },
      );
    }
  }
  return { removed };
}
