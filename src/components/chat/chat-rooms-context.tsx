import type { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import type { FunctionReturnType } from "convex/server";
import * as React from "react";

export type ChatRoomsData = FunctionReturnType<
  typeof api.comms.chat.listConversations
>;
export type ChatRoomSummary = ChatRoomsData[number];
export type ChatThreadSummary = ChatRoomSummary["threads"][number];

interface ChatRoomsContextValue {
  roomList: ChatRoomsData;
  isPending: boolean;
}

const ChatRoomsContext = React.createContext<ChatRoomsContextValue | null>(
  null,
);

export function ChatRoomsProvider({
  children,
  isPending,
  rooms,
}: React.PropsWithChildren<{
  rooms: ChatRoomsData | undefined;
  isPending: boolean;
}>) {
  const roomList = React.useMemo(() => rooms?.filter(Boolean) ?? [], [rooms]);

  return (
    <ChatRoomsContext.Provider value={{ roomList, isPending }}>
      {children}
    </ChatRoomsContext.Provider>
  );
}

export function useChatRooms() {
  const value = React.useContext(ChatRoomsContext);

  if (!value) {
    throw new Error("useChatRooms must be used within a ChatRoomsProvider");
  }

  return value;
}

export function useChatThreadTitle(
  conversationId: Id<"commsConversations">,
  threadId: Id<"commsThreads">,
) {
  const { roomList } = useChatRooms();

  return React.useMemo(() => {
    const room = roomList.find((entry) => entry._id === conversationId);
    return room?.threads?.find((thread) => thread._id === threadId)?.title;
  }, [conversationId, roomList, threadId]);
}
