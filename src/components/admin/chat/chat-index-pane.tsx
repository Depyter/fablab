import { useNavigate } from "@tanstack/react-router";
import { MessagesSquare } from "lucide-react";
import { useEffect, useRef } from "react";
import { EmptyState } from "@/components/admin/shared/states";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useChatLayout } from "./chat-context";

import type { ConversationDto } from "./types";

function findFirstThread(conversations: Array<ConversationDto> | undefined) {
  const items = conversations ?? [];
  // Prefer an unread active thread, then any active thread, then archived.
  for (const conversation of items) {
    for (const thread of conversation.threads) {
      if (!thread.archived && thread.unreadCount > 0) {
        return { conversation, thread };
      }
    }
  }
  for (const conversation of items) {
    for (const thread of conversation.threads) {
      if (!thread.archived) return { conversation, thread };
    }
  }
  for (const conversation of items) {
    const thread = conversation.threads[0];
    if (thread) return { conversation, thread };
  }
  return null;
}

export function ChatIndexPane() {
  const navigate = useNavigate();
  const { conversations, conversationsPending, openNewConversation } =
    useChatLayout();
  const attemptedRef = useRef(false);

  const firstThread = findFirstThread(conversations);
  const firstConversationId = firstThread?.conversation._id ?? null;
  const firstThreadId = firstThread?.thread._id ?? null;

  useEffect(() => {
    if (
      attemptedRef.current ||
      conversationsPending ||
      firstConversationId === null ||
      firstThreadId === null
    ) {
      return;
    }
    if (typeof window === "undefined") return;
    if (!window.matchMedia("(min-width: 768px)").matches) return;
    attemptedRef.current = true;
    void navigate({
      to: "/admin/chat/$conversationId/$threadId",
      params: {
        conversationId: firstConversationId,
        threadId: firstThreadId,
      },
      replace: true,
    });
  }, [conversationsPending, firstConversationId, firstThreadId, navigate]);

  if (conversationsPending) {
    return (
      <div className="flex h-full w-full flex-col p-5">
        <div className="flex items-center gap-3">
          <Skeleton className="size-9 rounded-full" />
          <div className="grid gap-1.5">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-3.5 w-56" />
          </div>
        </div>
        <div className="flex flex-1 items-center justify-center">
          <Skeleton className="h-28 w-full max-w-sm rounded-2xl" />
        </div>
      </div>
    );
  }

  const hasConversations = (conversations?.length ?? 0) > 0;

  return (
    <div className="flex h-full w-full items-center justify-center p-4 sm:p-6">
      {!hasConversations ? (
        <EmptyState
          icon={<MessagesSquare />}
          title="Start the first conversation"
          description="Create a channel for lab updates or a private conversation with your team. Every conversation can hold as many topic threads as you need."
          action={
            <Button type="button" onClick={openNewConversation}>
              New conversation
            </Button>
          }
        />
      ) : firstThread ? (
        <EmptyState
          icon={<MessagesSquare />}
          title="Opening your latest thread…"
          description="Choose any thread in the conversation list to read and reply."
        />
      ) : (
        <EmptyState
          icon={<MessagesSquare />}
          title="No threads yet"
          description="Open a conversation and use the plus button beside its title to add the first thread."
        />
      )}
    </div>
  );
}
