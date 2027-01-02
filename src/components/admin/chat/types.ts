// DTO types derived straight from the Convex chat/presence queries so the
// UI stays aligned with the backend contract (no hand-copied fields).
import type { api } from "@convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

export type ConversationDto = FunctionReturnType<
  typeof api.comms.queries.listConversations
>[number];
export type ChatThreadDto = ConversationDto["threads"][number];
export type ChatMessageDto = FunctionReturnType<
  typeof api.comms.queries.getMessagesPaginated
>["page"][number];
export type ChatMemberDto = FunctionReturnType<
  typeof api.comms.queries.listConversationMembers
>[number];
export type ChatAddableMemberDto = FunctionReturnType<
  typeof api.comms.queries.listAddableMembers
>[number];
export type OrgMemberDto = FunctionReturnType<
  typeof api.identity.queries.listMembers
>[number];
export type PresenceDto = FunctionReturnType<
  typeof api.comms.queries.listPresence
>[number];
export type MyProfileDto = FunctionReturnType<
  typeof api.identity.queries.getMyProfile
>;
export type ThreadStatusDto = NonNullable<
  FunctionReturnType<typeof api.comms.queries.getThreadStatus>
>;
