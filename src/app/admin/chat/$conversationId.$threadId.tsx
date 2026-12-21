import type { Id } from "@convex/_generated/dataModel";
import { createFileRoute } from "@tanstack/react-router";
import { ChatThreadRoute } from "@/components/admin/chat/chat-thread";

export const Route = createFileRoute("/admin/chat/$conversationId/$threadId")({
  head: () => ({
    meta: [{ title: "Chat · FabLab Admin" }],
  }),
  component: ChatThreadPage,
});

function ChatThreadPage() {
  const { conversationId, threadId } = Route.useParams();
  return (
    <ChatThreadRoute
      conversationId={conversationId as Id<"commsConversations">}
      threadId={threadId as Id<"commsThreads">}
    />
  );
}
