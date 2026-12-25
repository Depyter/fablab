// Phase 4 comms presence domain service: owns commsPresence table access and
// heartbeat/list/purge business rules. Convex endpoints in ../presence.ts are
// thin authz/validator wrappers over these functions.
import { ConvexError } from "convex/values";
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import { type Actor, requireOrganization } from "../../lib/authz";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";
import {
  isActiveOrgMemberProfile,
  requireConversationForActor,
} from "./access";

const MAX_PRESENCE_MEMBERS = 500;
const HEARTBEAT_PURGE_LIMIT = 500;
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

type WriteCtx = { db: MutationCtx["db"] };
type HeartbeatCtx = WriteCtx & { actor: Actor };
type ListCtx = {
  db: QueryCtx["db"];
  storage: QueryCtx["storage"];
  actor: Actor;
};

/**
 * Delete up to `limit` expired presence rows in bounded batches. Shared by
 * heartbeat opportunistic cleanup and the scheduled purge endpoint.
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
 * archived state and TTL, opportunistically purges expired rows, upserts the
 * caller's presence row and audits online transitions.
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
  // Opportunistically clear expired presence rows in a bounded loop so stale
  // entries never accumulate indefinitely between cron purges.
  await purgeExpiredPresenceRows(ctx, now, HEARTBEAT_PURGE_LIMIT);
  const expiresAt = now + ttl * 1000;
  const existing = await ctx.db
    .query("commsPresence")
    .withIndex("by_conversation_user", (q) =>
      q
        .eq("conversationId", conversation._id)
        .eq("userProfileId", ctx.actor.profile._id),
    )
    .first();
  if (existing) {
    const wasOnline = existing.expiresAt > now;
    await ctx.db.patch("commsPresence", existing._id, {
      lastSeenAt: now,
      expiresAt,
    });
    if (!wasOnline) {
      await writeAudit(ctx, {
        organizationId: org._id,
        actorProfileId: ctx.actor.profile._id,
        action: "presence.online",
        targetType: "commsPresence",
        targetId: existing._id,
        details: conversation._id,
      });
    }
  } else {
    const presenceId = await ctx.db.insert("commsPresence", {
      organizationId: org._id,
      conversationId: conversation._id,
      userProfileId: ctx.actor.profile._id,
      lastSeenAt: now,
      expiresAt,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "presence.online",
      targetType: "commsPresence",
      targetId: presenceId,
      details: conversation._id,
    });
  }
  return { expiresAt };
}

/**
 * List active presence for conversation members only (bounded scan), sorted
 * deterministically by profile id. Stale/outsider/expired rows are skipped.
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
  const memberRows = await ctx.db
    .query("commsMembers")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversationId", conversation._id),
    )
    .take(MAX_PRESENCE_MEMBERS);
  const seen = new Set<Id<"userProfile">>();
  const out: PresenceEntry[] = [];
  // Iterate members (bounded) and query each member's presence pair instead
  // of taking the first 200 presence rows, so stale/outsider rows can never
  // hide an online member.
  for (const memberRow of memberRows) {
    const userProfileId = memberRow.userProfileId;
    if (seen.has(userProfileId)) continue;
    seen.add(userProfileId);
    const row = await ctx.db
      .query("commsPresence")
      .withIndex("by_conversation_user", (q) =>
        q
          .eq("conversationId", conversation._id)
          .eq("userProfileId", userProfileId),
      )
      .order("desc")
      .first();
    if (!row || row.organizationId !== org._id || row.expiresAt <= now) {
      continue;
    }
    const profile = await isActiveOrgMemberProfile(ctx, org._id, userProfileId);
    if (!profile) continue;
    out.push({
      userProfileId,
      name: profile.name,
      profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
      lastSeenAt: row.lastSeenAt,
      expiresAt: row.expiresAt,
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

/** Validate purge args and delete expired presence rows in bounded batches. */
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
  return { removed };
}
