import { createContext, useContext } from "react";
import type { ConversationDto, MyProfileDto, OrgMemberDto } from "./types";

export type ChatLayoutContextValue = {
  conversations: Array<ConversationDto> | undefined;
  conversationsPending: boolean;
  conversationsError: unknown;
  refetchConversations: () => void;
  members: Array<OrgMemberDto> | undefined;
  profile: MyProfileDto | undefined;
  openNewConversation: () => void;
};

export const ChatLayoutContext = createContext<ChatLayoutContextValue | null>(
  null,
);

export function useChatLayout(): ChatLayoutContextValue {
  const value = useContext(ChatLayoutContext);
  if (!value) {
    throw new Error("useChatLayout must be used inside ChatLayout");
  }
  return value;
}
