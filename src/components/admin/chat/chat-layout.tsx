import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Outlet, useNavigate, useRouterState } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { ErrorState } from "@/components/admin/shared/states";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { ChatLayoutContext } from "./chat-context";
import { ChatSidebar } from "./chat-sidebar";
import { chatErrorMessage } from "./errors";
import { NewConversationDialog } from "./new-conversation-dialog";

export function ChatLayout() {
  const navigate = useNavigate();
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const normalizedPath = pathname.replace(/\/+$/, "");
  const isThreadOpen = normalizedPath !== "/admin/chat";
  const [newConversationOpen, setNewConversationOpen] = useState(false);

  const conversationsQuery = useQuery(
    convexQuery(api.comms.chat.listConversations, {}),
  );
  const membersQuery = useQuery(
    convexQuery(api.identity.memberships.listMembers, {}),
  );
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );

  const contextValue = useMemo(
    () => ({
      conversations: conversationsQuery.data,
      conversationsPending: conversationsQuery.isPending,
      conversationsError: conversationsQuery.isError
        ? conversationsQuery.error
        : null,
      refetchConversations: () => {
        void conversationsQuery.refetch();
      },
      members: membersQuery.data,
      profile: profileQuery.data,
      openNewConversation: () => setNewConversationOpen(true),
    }),
    [
      conversationsQuery.data,
      conversationsQuery.isPending,
      conversationsQuery.isError,
      conversationsQuery.error,
      conversationsQuery.refetch,
      membersQuery.data,
      profileQuery.data,
    ],
  );

  return (
    <ChatLayoutContext.Provider value={contextValue}>
      <div className="flex h-[calc(100svh-3.5rem)] min-w-0 flex-col p-3 sm:p-4 md:h-svh">
        <h1 className="sr-only">Chat</h1>
        {conversationsQuery.isError ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-auto rounded-[1.25rem] border border-border bg-card p-4 sm:p-5">
            <ErrorState
              title="Couldn’t load conversations"
              message={chatErrorMessage(conversationsQuery.error)}
              onRetry={() => void conversationsQuery.refetch()}
            />
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 overflow-hidden rounded-[1.25rem] border border-border bg-card md:grid-cols-[19rem_minmax(0,1fr)] xl:grid-cols-[21rem_minmax(0,1fr)]">
            <aside
              aria-label="Conversations"
              className={cn(
                "flex min-h-0 min-w-0 flex-col border-border md:flex md:border-r",
                isThreadOpen && "hidden",
              )}
            >
              <ChatSidebar />
            </aside>
            <section
              aria-label="Active thread"
              className={cn(
                "min-h-0 min-w-0 md:flex",
                isThreadOpen ? "flex" : "hidden",
              )}
            >
              <Outlet />
            </section>
          </div>
        )}
      </div>

      <NewConversationDialog
        open={newConversationOpen}
        onOpenChange={setNewConversationOpen}
        onCreated={(conversationId, threadId) => {
          setNewConversationOpen(false);
          void navigate({
            to: "/admin/chat/$conversationId/$threadId",
            params: {
              conversationId: conversationId as Id<"commsConversations">,
              threadId: threadId as Id<"commsThreads">,
            },
          });
        }}
      />
    </ChatLayoutContext.Provider>
  );
}

export function ChatLayoutSkeleton() {
  return (
    <div className="flex h-[calc(100svh-3.5rem)] min-w-0 flex-col p-3 sm:p-4 md:h-svh">
      <div className="grid min-h-0 flex-1 overflow-hidden rounded-[1.25rem] border border-border bg-card md:grid-cols-[19rem_minmax(0,1fr)] xl:grid-cols-[21rem_minmax(0,1fr)]">
        <div className="hidden gap-3 border-r border-border p-4 md:grid">
          <Skeleton className="h-9 w-full rounded-full" />
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
        </div>
        <div className="hidden gap-3 p-5 md:grid">
          <Skeleton className="h-8 w-56" />
          <Skeleton className="mt-auto h-20 w-full rounded-2xl" />
        </div>
      </div>
    </div>
  );
}
