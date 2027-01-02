import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import { authzMutation } from "../lib/authz";
import {
  addConversationMemberForActor,
  applyMessageModeration as applyMessageModerationService,
  archiveConversationForBooking as archiveConversationForBookingService,
  createConversationForActor,
  createThreadForActor,
  disconnectPresence,
  heartbeatPresence,
  markThreadReadForActor,
  removeConversationMemberForActor,
  sendMessageForActor,
  updateConversationTitleForActor,
} from "./helpers";

export const createConversation = authzMutation({
  rateLimit: "createConversation",
  args: {
    title: v.string(),
    kind: v.optional(
      v.union(v.literal("linked"), v.literal("channel"), v.literal("direct")),
    ),
    visibility: v.optional(v.union(v.literal("private"), v.literal("org"))),
    linkedType: v.optional(v.string()),
    linkedId: v.optional(v.string()),
    memberProfileIds: v.optional(v.array(v.id("userProfile"))),
  },
  handler: async (ctx, args) => await createConversationForActor(ctx, args),
});

export const addConversationMember = authzMutation({
  rateLimit: "conversationMembers",
  args: {
    conversationId: v.id("commsConversations"),
    userProfileId: v.id("userProfile"),
  },
  handler: async (ctx, args) => await addConversationMemberForActor(ctx, args),
});

export const removeConversationMember = authzMutation({
  rateLimit: "conversationMembers",
  args: {
    conversationId: v.id("commsConversations"),
    userProfileId: v.id("userProfile"),
  },
  handler: async (ctx, args) =>
    await removeConversationMemberForActor(ctx, args),
});

export const updateConversationTitle = authzMutation({
  rateLimit: "conversationMembers",
  args: {
    conversationId: v.id("commsConversations"),
    title: v.string(),
  },
  handler: async (ctx, args) =>
    await updateConversationTitleForActor(ctx, args),
});

export const createThread = authzMutation({
  rateLimit: "createThread",
  args: {
    conversationId: v.id("commsConversations"),
    title: v.string(),
  },
  handler: async (ctx, args) => await createThreadForActor(ctx, args),
});

export const sendMessage = authzMutation({
  rateLimit: "sendMessage",
  args: {
    conversationId: v.id("commsConversations"),
    threadId: v.id("commsThreads"),
    content: v.string(),
    clientRequestId: v.optional(v.string()),
    attachmentFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) => await sendMessageForActor(ctx, args),
});

export const markThreadRead = authzMutation({
  rateLimit: "markThreadRead",
  args: {
    threadId: v.id("commsThreads"),
    // Optional client-observed message count; supports both common names.
    seenMessageCount: v.optional(v.number()),
    readUpToCount: v.optional(v.number()),
  },
  handler: async (ctx, args) => await markThreadReadForActor(ctx, args),
});

export const applyMessageModeration = internalMutation({
  args: {
    messageId: v.id("commsMessages"),
    status: v.union(
      v.literal("pending"),
      v.literal("clean"),
      v.literal("flagged"),
      v.literal("failed"),
    ),
    category: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await applyMessageModerationService(ctx, args);
  },
});

export const archiveConversationForBooking = internalMutation({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, args) =>
    await archiveConversationForBookingService(ctx, args),
});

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
