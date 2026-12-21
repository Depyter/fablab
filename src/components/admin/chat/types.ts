// DTO types derived straight from the Convex chat/presence queries so the
// UI stays aligned with the backend contract (no hand-copied fields).
import type { api } from "@convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

export type ConversationDto = FunctionReturnType<
  typeof api.comms.chat.listConversations
>[number];
export type ChatThreadDto = ConversationDto["threads"][number];
export type ChatMessageDto = FunctionReturnType<
  typeof api.comms.chat.getMessagesPaginated
>["page"][number];
export type ChatMemberDto = FunctionReturnType<
  typeof api.comms.chat.listConversationMembers
>[number];
export type ChatAddableMemberDto = FunctionReturnType<
  typeof api.comms.chat.listAddableMembers
>[number];
export type OrgMemberDto = FunctionReturnType<
  typeof api.identity.memberships.listMembers
>[number];
export type PresenceDto = FunctionReturnType<
  typeof api.comms.presence.listPresence
>[number];
export type MyProfileDto = FunctionReturnType<
  typeof api.identity.profiles.getMyProfile
>;
export type ThreadStatusDto = NonNullable<
  FunctionReturnType<typeof api.comms.chat.getThreadStatus>
>;
