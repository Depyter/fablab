// Comms presence endpoints: authenticated presence endpoints. Identity is the
// actor's profile id (never caller-asserted); heartbeat and list both require org +
// conversation access through the same awaited membership gate as chat. Table
// access and business rules live in service/presence.ts; these handlers stay
// thin authz/validator wrappers.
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

/** Scheduled expected-expiry deletion for one presence row (TTL invalidation). */
export const expirePresence = internalMutation({
  args: {
    presenceId: v.id("commsPresence"),
    expectedExpiresAt: v.number(),
  },
  handler: async (ctx, args) => await expirePresenceService(ctx, args),
});
