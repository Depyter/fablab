import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  type PaginationStatus,
  useMutation,
  usePaginatedQuery,
} from "convex/react";
import {
  ArrowDown,
  ArrowLeft,
  Clock,
  Loader2,
  Lock,
  MessagesSquare,
  Users,
} from "lucide-react";
import {
  Component,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { formatDateTime } from "@/components/admin/shared/format";
import { EmptyState, ErrorState } from "@/components/admin/shared/states";
import { UserAvatar } from "@/components/admin/shared/user-avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ChatComposer } from "./chat-composer";
import { useChatLayout } from "./chat-context";
import { ChatMessages } from "./chat-messages";
import { kindLabel, threadStatusLabel, visibilityLabel } from "./chat-utils";
import { ConversationSettingsSheet } from "./conversation-settings-sheet";
import type {
  ChatMessageDto,
  ChatThreadDto,
  ConversationDto,
  PresenceDto,
  ThreadStatusDto,
} from "./types";

const PRESENCE_TTL_SECONDS = 45;
const HEARTBEAT_INTERVAL_MS = 25_000;
const MESSAGE_PAGE_SIZE = 50;

function PresenceIndicator({
  presence,
  pending,
}: {
  presence: Array<PresenceDto>;
  pending: boolean;
}) {
  if (pending) {
    return (
      <div className="flex items-center gap-2" aria-hidden="true">
        <Skeleton className="size-6 rounded-full" />
        <Skeleton className="size-6 rounded-full" />
        <Skeleton className="h-3.5 w-14 rounded-full" />
      </div>
    );
  }
  if (presence.length === 0) return null;
  const visible = presence.slice(0, 3);
  const overflow = presence.length - visible.length;
  const names = presence.map((entry) => entry.name).join(", ");
  return (
    <div className="flex shrink-0 items-center gap-2" title={names}>
      <span className="sr-only">
        {presence.length} online: {names}
      </span>
      <div
        aria-hidden="true"
        className="hidden items-center -space-x-1.5 sm:flex"
      >
        {visible.map((entry) => (
          <span
            key={entry.userProfileId}
            className="rounded-full ring-2 ring-card"
          >
            <UserAvatar name={entry.name} src={entry.profilePicUrl} size="sm" />
          </span>
        ))}
        {overflow > 0 ? (
          <span className="flex size-6 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground ring-2 ring-card">
            +{overflow}
          </span>
        ) : null}
      </div>
      <span
        aria-hidden="true"
        className="flex items-center gap-1.5 text-xs text-muted-foreground"
      >
        <span className="size-1.5 rounded-full bg-emerald-500" />
        {presence.length}
        <span className="hidden sm:inline">online</span>
      </span>
    </div>
  );
}

function MessagesLoadingSkeleton() {
  return (
    <div className="grid gap-5 p-4 sm:p-5" aria-hidden="true">
      <span className="sr-only">Loading messages…</span>
      {[0, 1, 2, 3].map((index) => (
        <div key={index} className="flex items-start gap-3">
          <Skeleton className="size-8 shrink-0 rounded-full" />
          <div className="grid w-full max-w-md gap-2">
            <Skeleton className="h-3.5 w-32" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        </div>
      ))}
    </div>
  );
}

class ThreadErrorBoundary extends Component<
  { children: ReactNode },
  { error: unknown }
> {
  override state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  override render() {
    if (this.state.error !== null) {
      return (
        <div className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-4 sm:p-6">
          <div className="w-full max-w-md">
            <ErrorState
              title="Couldn’t load this thread"
              message={cleanErrorMessage(this.state.error)}
              onRetry={() => this.setState({ error: null })}
            />
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function ThreadNotFound() {
  return (
    <div className="flex h-full w-full items-center justify-center p-4 sm:p-6">
      <EmptyState
        icon={<MessagesSquare />}
        title="Thread not found"
        description="This thread may belong to a conversation you can’t access, or the link is out of date. Pick another thread from the conversation list."
        action={
          <Button asChild variant="outline">
            <Link to="/admin/chat">Back to conversations</Link>
          </Button>
        }
      />
    </div>
  );
}

function ThreadHeader({
  conversation,
  thread,
  presence,
  presencePending,
  onOpenSettings,
}: {
  conversation: ConversationDto;
  thread: ChatThreadDto;
  presence: Array<PresenceDto>;
  presencePending: boolean;
  onOpenSettings: () => void;
}) {
  return (
    <header className="flex flex-wrap items-center gap-2.5 border-b border-border px-4 py-3 sm:px-5">
      <Link
        to="/admin/chat"
        aria-label="Back to conversations"
        className="-ml-2 flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:hidden"
      >
        <ArrowLeft aria-hidden="true" className="size-5" />
      </Link>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="truncate text-base font-semibold tracking-tight">
            {thread.title}
          </h2>
          {thread.archived ? <Badge variant="secondary">Archived</Badge> : null}
        </div>
        <p className="mt-0.5 truncate text-xs text-muted-foreground">
          {conversation.title} · {kindLabel(conversation.kind)} ·{" "}
          {visibilityLabel(conversation.visibility)}
        </p>
      </div>
      <PresenceIndicator presence={presence} pending={presencePending} />
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onOpenSettings}
      >
        <Users aria-hidden="true" />
        Details
      </Button>
    </header>
  );
}

function ThreadStatusBanner({
  conversation,
  thread,
  threadStatus,
}: {
  conversation: ConversationDto;
  thread: ChatThreadDto;
  threadStatus: ThreadStatusDto | null;
}) {
  const archived = thread.archived || conversation.archived;
  return (
    <>
      {archived ? (
        <div
          role="status"
          className="flex items-start gap-2 border-b border-border bg-muted/40 px-4 py-2.5 text-sm text-muted-foreground sm:px-5"
        >
          <Lock aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <p>
            {conversation.archived
              ? "This conversation is archived. Its threads are read-only."
              : "This thread is archived and read-only."}
          </p>
        </div>
      ) : null}

      {threadStatus ? (
        <div
          role="status"
          className="flex items-start gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-900 sm:px-5 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200"
        >
          <Clock aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <p>
            This booking is{" "}
            <span className="font-medium">
              {threadStatusLabel(threadStatus.status).toLowerCase()}
            </span>
            .{" "}
            {threadStatus.archivalDeadline
              ? `This thread is read-only and will archive on ${formatDateTime(threadStatus.archivalDeadline)}.`
              : "This thread is read-only."}
          </p>
        </div>
      ) : null}
    </>
  );
}

function MessageLog({
  threadTitle,
  messages,
  status,
  currentProfileId,
  isEmpty,
  atBottom,
  jumpVisible,
  scrollRef,
  onScroll,
  onLoadOlder,
  onMediaLoaded,
  onJumpToLatest,
}: {
  threadTitle: string;
  messages: Array<ChatMessageDto>;
  status: PaginationStatus;
  currentProfileId: string | undefined;
  isEmpty: boolean;
  atBottom: boolean;
  jumpVisible: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  onLoadOlder: () => void;
  onMediaLoaded: () => void;
  onJumpToLatest: () => void;
}) {
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={onScroll}
        role="log"
        aria-label={`${threadTitle} messages`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: The scrollable message log needs keyboard focus for arrow-key scrolling.
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        {status === "LoadingFirstPage" ? (
          <MessagesLoadingSkeleton />
        ) : isEmpty ? (
          <div className="flex h-full items-center justify-center p-4 sm:p-6">
            <EmptyState
              icon={<MessagesSquare />}
              titleAs="h3"
              title="No messages yet"
              description="Start the conversation — say hello or share an update with the team."
            />
          </div>
        ) : (
          <>
            {status === "CanLoadMore" ? (
              <div className="flex justify-center px-4 pt-4">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onLoadOlder}
                >
                  Load older messages
                </Button>
              </div>
            ) : status === "LoadingMore" ? (
              <div
                role="status"
                className="flex items-center justify-center gap-2 px-4 pt-4 text-xs text-muted-foreground"
              >
                <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
                Loading older messages…
              </div>
            ) : messages.length > 0 ? (
              <p className="px-4 pt-4 text-center text-xs text-muted-foreground">
                Beginning of conversation
              </p>
            ) : null}
            <ChatMessages
              messages={messages}
              currentProfileId={currentProfileId}
              onMediaLoaded={onMediaLoaded}
            />
          </>
        )}
      </div>

      {!atBottom && !isEmpty && status !== "LoadingFirstPage" ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-4 z-10 flex justify-center">
          <Button
            type="button"
            size="sm"
            className="pointer-events-auto shadow-md"
            onClick={onJumpToLatest}
          >
            <ArrowDown aria-hidden="true" />
            {jumpVisible ? "New messages" : "Jump to latest"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function ChatThreadView({
  conversation,
  thread,
}: {
  conversation: ConversationDto;
  thread: ChatThreadDto;
}) {
  const { profile } = useChatLayout();
  const queryClient = useQueryClient();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const heartbeat = useMutation(api.comms.presence.heartbeat);
  const markThreadRead = useMutation(api.comms.chat.markThreadRead);

  const { results, status, loadMore } = usePaginatedQuery(
    api.comms.chat.getMessagesPaginated,
    { conversationId: conversation._id, threadId: thread._id },
    { initialNumItems: MESSAGE_PAGE_SIZE },
  );

  const threadStatusQuery = useQuery(
    convexQuery(api.comms.chat.getThreadStatus, { threadId: thread._id }),
  );
  const presenceQuery = useQuery(
    convexQuery(api.comms.presence.listPresence, {
      conversationId: conversation._id,
    }),
  );

  const messages = [...results].reverse();
  const newestMessageId = results[0]?._id;
  const threadStatus = threadStatusQuery.data ?? null;

  // Presence heartbeat while this thread is open and visible. Best-effort:
  // archived conversations reject heartbeats and the UI already shows them
  // as read-only.
  useEffect(() => {
    if (conversation.archived) return;
    let cancelled = false;
    const beat = () => {
      if (cancelled || document.visibilityState === "hidden") return;
      heartbeat({
        conversationId: conversation._id,
        ttlSeconds: PRESENCE_TTL_SECONDS,
      }).catch(() => {
        // Presence is best-effort and may fail on archived conversations.
      });
    };
    beat();
    const interval = window.setInterval(beat, HEARTBEAT_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") beat();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [conversation._id, conversation.archived, heartbeat]);

  // Mark the thread read as soon as it opens and again whenever live
  // messages arrive while it stays open; the backend keeps the cursor
  // monotonic so repeated calls are harmless.
  useEffect(() => {
    if (thread.unreadCount === 0) return;
    markThreadRead({
      threadId: thread._id,
      seenMessageCount: thread.messageCount,
    }).catch(() => {
      // A failed read receipt should never block reading the thread.
    });
  }, [thread._id, thread.messageCount, thread.unreadCount, markThreadRead]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const initialScrollDoneRef = useRef(false);
  const nearBottomRef = useRef(true);
  const loadingOlderRef = useRef(false);
  const savedScrollHeightRef = useRef(0);
  const lastMessageCountRef = useRef(0);
  const [atBottom, setAtBottom] = useState(true);
  const [jumpVisible, setJumpVisible] = useState(false);

  // Auto-scroll to the newest message on first load and when the reader is
  // already near the bottom.
  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    if (messages.length === 0) return;

    if (!initialScrollDoneRef.current) {
      container.scrollTop = container.scrollHeight;
      initialScrollDoneRef.current = true;
      lastMessageCountRef.current = messages.length;
      return;
    }

    if (
      loadingOlderRef.current &&
      messages.length > lastMessageCountRef.current
    ) {
      const previousHeight = savedScrollHeightRef.current;
      const newHeight = container.scrollHeight;
      container.scrollTop += newHeight - previousHeight;
      loadingOlderRef.current = false;
      lastMessageCountRef.current = messages.length;
      return;
    }

    lastMessageCountRef.current = messages.length;
    if (nearBottomRef.current) {
      container.scrollTo({ top: container.scrollHeight, behavior: "smooth" });
    }
  }, [messages]);

  // When a new message arrives while reading older history, offer a jump
  // button instead of yanking the scroll position.
  const previousNewestRef = useRef<string | undefined>(newestMessageId);
  useEffect(() => {
    if (
      previousNewestRef.current !== undefined &&
      newestMessageId !== previousNewestRef.current &&
      !nearBottomRef.current
    ) {
      setJumpVisible(true);
    }
    previousNewestRef.current = newestMessageId;
  }, [newestMessageId]);

  useEffect(() => {
    if (status === "LoadingMore") {
      loadingOlderRef.current = true;
      savedScrollHeightRef.current = scrollRef.current?.scrollHeight ?? 0;
    }
  }, [status]);

  const handleScroll = () => {
    const container = scrollRef.current;
    if (!container) return;
    const near =
      container.scrollHeight - container.scrollTop - container.clientHeight <
      120;
    nearBottomRef.current = near;
    setAtBottom((prev) => (prev === near ? prev : near));
    if (near) setJumpVisible(false);
  };

  const scrollToLatest = (behavior: ScrollBehavior = "smooth") => {
    const container = scrollRef.current;
    if (!container) return;
    container.scrollTo({ top: container.scrollHeight, behavior });
    nearBottomRef.current = true;
    setAtBottom(true);
    setJumpVisible(false);
  };

  const handleLoadOlder = () => {
    if (status !== "CanLoadMore") return;
    savedScrollHeightRef.current = scrollRef.current?.scrollHeight ?? 0;
    loadingOlderRef.current = true;
    loadMore(MESSAGE_PAGE_SIZE);
  };

  const handleMediaLoaded = () => {
    if (nearBottomRef.current && initialScrollDoneRef.current) {
      scrollToLatest("auto");
    }
  };

  const readOnly =
    thread.archived || conversation.archived || threadStatus !== null;
  const isEmpty = status !== "LoadingFirstPage" && messages.length === 0;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <ThreadHeader
        conversation={conversation}
        thread={thread}
        presence={presenceQuery.data ?? []}
        presencePending={presenceQuery.isPending}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <ThreadStatusBanner
        conversation={conversation}
        thread={thread}
        threadStatus={threadStatus}
      />

      <MessageLog
        threadTitle={thread.title}
        messages={messages}
        status={status}
        currentProfileId={profile?._id}
        isEmpty={isEmpty}
        atBottom={atBottom}
        jumpVisible={jumpVisible}
        scrollRef={scrollRef}
        onScroll={handleScroll}
        onLoadOlder={handleLoadOlder}
        onMediaLoaded={handleMediaLoaded}
        onJumpToLatest={() => scrollToLatest()}
      />

      {readOnly ? (
        <div className="flex items-center gap-2 border-t border-border bg-muted/30 px-4 py-3.5 text-sm text-muted-foreground sm:px-5">
          <Lock aria-hidden="true" className="size-4 shrink-0" />
          This thread is read-only.
        </div>
      ) : (
        <ChatComposer
          key={`${conversation._id}:${thread._id}`}
          conversationId={conversation._id}
          threadId={thread._id}
          onSent={() => {
            scrollToLatest("smooth");
            void queryClient.invalidateQueries({
              queryKey: convexQuery(api.comms.chat.listConversations, {})
                .queryKey,
            });
          }}
        />
      )}

      <ConversationSettingsSheet
        open={settingsOpen}
        onOpenChange={setSettingsOpen}
        conversation={conversation}
      />
    </div>
  );
}

export function ChatThreadRoute({
  conversationId,
  threadId,
}: {
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads">;
}) {
  const { conversations, conversationsPending } = useChatLayout();
  const conversation = conversations?.find(
    (item) => item._id === conversationId,
  );
  const thread = conversation?.threads.find((item) => item._id === threadId);

  if (conversationsPending) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-3 border-b border-border px-4 py-3 sm:px-5">
          <Skeleton className="size-8 rounded-full" />
          <div className="grid flex-1 gap-1.5">
            <Skeleton className="h-5 w-48 max-w-full" />
            <Skeleton className="h-3.5 w-64 max-w-full" />
          </div>
        </div>
        <div className="min-h-0 flex-1">
          <MessagesLoadingSkeleton />
        </div>
        <div className="border-t border-border p-4">
          <Skeleton className="h-24 w-full rounded-xl" />
        </div>
      </div>
    );
  }

  if (!conversation || !thread) {
    return <ThreadNotFound />;
  }

  return (
    <ThreadErrorBoundary key={`${conversation._id}:${thread._id}`}>
      <ChatThreadView conversation={conversation} thread={thread} />
    </ThreadErrorBoundary>
  );
}
