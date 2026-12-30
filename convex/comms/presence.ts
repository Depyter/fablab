// Comms presence endpoints: thin authz/validator wrappers over service/presence.ts.
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import { authzMutation, authzQuery } from "../lib/authz";
import {
  expirePresence as expirePresenceService,
  heartbeatPresence,
  listPresenceForConversation,
  purgeExpiredPresence as purgeExpiredPresenceService,
} from "./service/presence";

export const heartbeat = authzMutation({
  rateLimit: "heartbeat",
  args: {
    conversationId: v.id("commsConversations"),
    ttlSeconds: v.optional(v.number()),
  },
  handler: async (ctx, args) => await heartbeatPresence(ctx, args),
});

export const listPresence = authzQuery({
  args: { conversationId: v.id("commsConversations") },
  handler: async (ctx, args) => await listPresenceForConversation(ctx, args),
});

export const purgeExpiredPresence = internalMutation({
  args: {
    limit: v.optional(v.number()),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => await purgeExpiredPresenceService(ctx, args),
});

export const expirePresence = internalMutation({
  args: {
    presenceId: v.id("commsPresence"),
    expectedExpiresAt: v.number(),
  },
  handler: async (ctx, args) => await expirePresenceService(ctx, args),
});
