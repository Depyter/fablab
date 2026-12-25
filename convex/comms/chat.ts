// Phase 4 comms: generic org-scoped conversations, threads, messages and read
// cursors. All table access and business rules live in service modules
// (service/access.ts, service/chatCore.ts, service/chatMessages.ts,
// service/chatSystem.ts); handlers in this module are thin authz/validator
// wrappers and cross-domain helper re-exports. Every endpoint awaits an org +
// conversation membership check (staff tier may participate via policy;
// private conversations are member-only for non-staff). DTOs never expose
// emails or internal fields to non-staff.
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
} from "../_generated/server";
import { authzMutation, authzQuery } from "../lib/authz";
import {
  addConversationMemberForActor,
  createConversationForActor,
  createThreadForActor,
  getThreadStatusForActor,
  listAddableMembersForActor,
  listConversationMembersForActor,
  listConversationsForActor,
  listThreadsForActor,
  markThreadReadForActor,
  removeConversationMemberForActor,
  updateConversationTitleForActor,
} from "./service/chatCore";
import {
  applyMessageModeration as applyMessageModerationService,
  getMessageInternal as getMessageInternalService,
  getMessagesPaginatedForActor,
  listMessagesForActor,
  moderateMessageAction,
  sendMessageForActor,
} from "./service/chatMessages";
import { archiveConversationForBooking as archiveConversationForBookingService } from "./service/chatSystem";

export {
  isActiveOrgMemberProfile,
  requireConversationForActor,
} from "./service/access";
export {
  ensureEntityConversation,
  postSystemMessage,
} from "./service/chatSystem";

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

export const listConversationMembers = authzQuery({
  args: { conversationId: v.id("commsConversations") },
  handler: async (ctx, args) =>
    await listConversationMembersForActor(ctx, args),
});

export const listAddableMembers = authzQuery({
  args: {
    conversationId: v.id("commsConversations"),
    search: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => await listAddableMembersForActor(ctx, args),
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

export const listConversations = authzQuery({
  args: {},
  handler: async (ctx) => await listConversationsForActor(ctx),
});

export const createThread = authzMutation({
  rateLimit: "createThread",
  args: {
    conversationId: v.id("commsConversations"),
    title: v.string(),
  },
  handler: async (ctx, args) => await createThreadForActor(ctx, args),
});

export const listThreads = authzQuery({
  args: {
    conversationId: v.id("commsConversations"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => await listThreadsForActor(ctx, args),
});

export const listMessages = authzQuery({
  args: {
    threadId: v.id("commsThreads"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => await listMessagesForActor(ctx, args),
});

export const getMessagesPaginated = authzQuery({
  args: {
    conversationId: v.optional(v.id("commsConversations")),
    threadId: v.id("commsThreads"),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => await getMessagesPaginatedForActor(ctx, args),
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

export const getThreadStatus = authzQuery({
  args: { threadId: v.id("commsThreads") },
  handler: async (ctx, args) => await getThreadStatusForActor(ctx, args),
});

export const getMessageInternal = internalQuery({
  args: { messageId: v.id("commsMessages") },
  handler: async (ctx, args) => await getMessageInternalService(ctx, args),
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

export const moderateMessage = internalAction({
  args: {
    messageId: v.id("commsMessages"),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args) => await moderateMessageAction(ctx, args),
});

export const archiveConversationForBooking = internalMutation({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, args) =>
    await archiveConversationForBookingService(ctx, args),
});
