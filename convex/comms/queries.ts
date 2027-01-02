import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import { internalQuery } from "../_generated/server";
import { authzQuery } from "../lib/authz";
import {
  getMessageInternal as getMessageInternalService,
  getMessagesPaginatedForActor,
  getThreadStatusForActor,
  listAddableMembersForActor,
  listConversationMembersForActor,
  listConversationsForActor,
  listMessagesForActor,
  listPresenceForConversation,
  listThreadsForActor,
} from "./helpers";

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

export const listConversations = authzQuery({
  args: {},
  handler: async (ctx) => await listConversationsForActor(ctx),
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

export const getThreadStatus = authzQuery({
  args: { threadId: v.id("commsThreads") },
  handler: async (ctx, args) => await getThreadStatusForActor(ctx, args),
});

export const getMessageInternal = internalQuery({
  args: { messageId: v.id("commsMessages") },
  handler: async (ctx, args) => await getMessageInternalService(ctx, args),
});

export const listPresence = authzQuery({
  args: { conversationId: v.id("commsConversations") },
  handler: async (ctx, args) => await listPresenceForConversation(ctx, args),
});
