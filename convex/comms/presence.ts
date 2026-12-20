// Phase 4 comms: authenticated presence. Identity is the actor's profile id
// (never caller-asserted); heartbeat and list both require org + conversation
// access through the same awaited membership gate as chat.
import { ConvexError, v } from "convex/values";
import { writeAudit } from "../lib/audit";
import { authzMutation, authzQuery, requireOrganization } from "../lib/authz";
import { getSafeProfilePicUrl } from "../lib/profileHelpers";
import { isActiveOrgMemberProfile, requireConversationForActor } from "./chat";

export const heartbeat = authzMutation({
  rateLimit: "heartbeat",
  args: {
    conversationId: v.id("commsConversations"),
    ttlSeconds: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const conversation = await requireConversationForActor(
      ctx,
      args.conversationId,
      org._id,
    );
    if (conversation.archived) {
      throw new ConvexError("Conversation is archived");
    }
    const ttl = args.ttlSeconds ?? 60;
    if (!Number.isSafeInteger(ttl) || ttl < 5 || ttl > 600) {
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
  },
});

export const listPresence = authzQuery({
  args: { conversationId: v.id("commsConversations") },
  handler: async (ctx, args) => {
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
      .take(500);
    const memberIds = new Set(memberRows.map((row) => row.userProfileId));
    const rows = await ctx.db
      .query("commsPresence")
      .withIndex("by_conversation_user", (q) =>
        q.eq("conversationId", conversation._id),
      )
      .take(200);
    const out = [];
    for (const row of rows) {
      if (row.expiresAt <= now) continue;
      if (!memberIds.has(row.userProfileId)) continue;
      const profile = await isActiveOrgMemberProfile(
        ctx,
        org._id,
        row.userProfileId,
      );
      if (!profile) continue;
      out.push({
        userProfileId: row.userProfileId,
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
  },
});
