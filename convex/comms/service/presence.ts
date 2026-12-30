// Comms presence service: owns commsPresence business rules for heartbeat,
// listing, expiry, and purge.
import { ConvexError } from "convex/values";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { type Actor, requireOrganization } from "../../lib/authz";
import {
  assertEpochMs,
  compareStrings,
  resolveScanLimit,
} from "../../lib/invariants";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";
import {
  findConversationMember,
  isActiveOrgMemberProfile,
  loadConversationMemberRows,
  mapSequential,
  requireConversationForActor,
} from "./access";

const MAX_PRESENCE_MEMBERS = 500;
const DEFAULT_PURGE_LIMIT = 1000;
const MAX_PURGE_LIMIT = 2000;
const DEFAULT_HEARTBEAT_TTL_SECONDS = 60;
const MIN_HEARTBEAT_TTL_SECONDS = 5;
const MAX_HEARTBEAT_TTL_SECONDS = 600;

type WriteCtx = { db: MutationCtx["db"] } & {
  scheduler?: Pick<MutationCtx["scheduler"], "runAt" | "runAfter">;
};
type HeartbeatCtx = WriteCtx & { actor: Actor };
type ListCtx = {
  db: QueryCtx["db"];
  storage: QueryCtx["storage"];
  actor: Actor;
};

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

async function purgeExpiredPresenceRows(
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

function sortPresenceEntries<T extends { userProfileId: string }>(
  entries: T[],
): T[] {
  return entries.sort((a, b) =>
    compareStrings(a.userProfileId, b.userProfileId),
  );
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
  const now = Date.now();
  const activeRows = await ctx.db
    .query("commsPresence")
    .withIndex("by_conversation_expiresAt", (q) =>
      q.eq("conversationId", conversation._id).gt("expiresAt", now),
    )
    .take(MAX_PRESENCE_MEMBERS + 1);
  if (activeRows.length === 0) return [];

  if (activeRows.length <= MAX_PRESENCE_MEMBERS) {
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
    return sortPresenceEntries(
      await mapSequential([...winners], async ([userProfileId, presence]) => {
        const member = await findConversationMember(
          ctx,
          conversation._id,
          userProfileId,
        );
        if (!member) return null;
        const profile = await isActiveOrgMemberProfile(
          ctx,
          org._id,
          userProfileId,
        );
        if (!profile) return null;
        return {
          userProfileId,
          name: profile.name,
          profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
          lastSeenAt: presence.lastSeenAt,
          expiresAt: presence.expiresAt,
        };
      }),
    );
  }

  const memberRows = await loadConversationMemberRows(ctx, conversation._id);
  const memberProfileIds = new Set<Id<"userProfile">>();
  for (const row of memberRows) {
    memberProfileIds.add(row.userProfileId);
  }
  return sortPresenceEntries(
    await mapSequential([...memberProfileIds], async (userProfileId) => {
      const profile = await isActiveOrgMemberProfile(
        ctx,
        org._id,
        userProfileId,
      );
      if (!profile) return null;
      const presence = await resolveActivePresenceForMember(ctx, {
        conversationId: conversation._id,
        organizationId: org._id,
        userProfileId,
        now,
      });
      if (!presence) return null;
      return {
        userProfileId,
        name: profile.name,
        profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
        lastSeenAt: presence.lastSeenAt,
        expiresAt: presence.expiresAt,
      };
    }),
  );
}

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

export async function purgeExpiredPresence(
  ctx: WriteCtx,
  args: { limit?: number; now?: number },
): Promise<{ removed: number }> {
  const limit = resolveScanLimit(args.limit, MAX_PURGE_LIMIT, {
    defaultLimit: DEFAULT_PURGE_LIMIT,
  });
  const now = assertEpochMs(args.now ?? Date.now(), "now");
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
