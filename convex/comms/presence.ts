// Comms presence endpoints: thin authz/validator wrappers over service/presence.ts.
import { v } from "convex/values";
import { authzMutation, authzQuery } from "../lib/authz";
import {
  disconnectPresence,
  heartbeatPresence,
  listPresenceForConversation,
} from "./service/presence";

export const heartbeat = authzMutation({
  rateLimit: "heartbeat",
  args: {
    conversationId: v.id("commsConversations"),
    sessionId: v.optional(v.string()),
    intervalMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => await heartbeatPresence(ctx, args),
});

export const disconnect = authzMutation({
  rateLimit: "heartbeat",
  args: { sessionToken: v.string() },
  handler: async (ctx, args) => await disconnectPresence(ctx, args),
});

export const listPresence = authzQuery({
  args: { conversationId: v.id("commsConversations") },
  handler: async (ctx, args) => await listPresenceForConversation(ctx, args),
});
