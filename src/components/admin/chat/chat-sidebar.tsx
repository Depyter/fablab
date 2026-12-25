import type { Id } from "@convex/_generated/dataModel";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Hash,
  Link2,
  Lock,
  MessageCircle,
  MessagesSquare,
  Plus,
  Search,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { initialsOf } from "@/components/admin/shared/format";
import { UserSettingsDialog } from "@/components/admin/shell/user-settings-dialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useChatLayout } from "./chat-context";
import { formatThreadActivity, kindLabel, visibilityLabel } from "./chat-utils";
import { NewThreadDialog } from "./new-thread-dialog";
import type { ChatThreadDto, ConversationDto } from "./types";

type FilterKey = "all" | "unread";

function FilterChip({
  active,
  count,
  label,
  onClick,
}: {
  active: boolean;
  count: number;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-11 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-[13px] leading-none font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:h-8",
        active
          ? "border-foreground bg-foreground text-background"
          : "border-input bg-card text-foreground hover:border-foreground/40 hover:bg-muted",
      )}
    >
      {label}
      <span
        className={cn(
          "font-mono text-xs font-medium tabular-nums",
          active ? "text-background/70" : "text-muted-foreground",
        )}
      >
        {count}
      </span>
    </button>
  );
}

function ConversationKindIcon({
  conversation,
}: {
  conversation: ConversationDto;
}) {
  const className = "size-4 shrink-0 text-muted-foreground";
  if (conversation.linkedType) {
    return <Link2 aria-hidden="true" className={className} />;
  }
  if (conversation.kind === "direct") {
    return <MessageCircle aria-hidden="true" className={className} />;
  }
  return <Hash aria-hidden="true" className={className} />;
}

function SidebarSkeleton() {
  return (
    <div className="grid gap-3 p-3" aria-hidden="true">
      <Skeleton className="h-9 w-full rounded-full" />
      <div className="flex gap-2">
        <Skeleton className="h-8 w-16 rounded-full" />
        <Skeleton className="h-8 w-20 rounded-full" />
      </div>
      <div className="mt-1 grid gap-2">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-10 w-full" />
      </div>
    </div>
  );
}

export function ChatSidebar() {
  const navigate = useNavigate();
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const { conversations, conversationsPending, profile, openNewConversation } =
    useChatLayout();

  const segments = pathname.split("/").filter(Boolean);
  const activeConversationId =
    segments[0] === "admin" &&
    segments[1] === "chat" &&
    segments[2] !== undefined
      ? segments[2]
      : undefined;
  const activeThreadId = activeConversationId ? segments[3] : undefined;

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<FilterKey>("all");
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const [newThreadConversation, setNewThreadConversation] =
    useState<ConversationDto | null>(null);
  const [userSettingsOpen, setUserSettingsOpen] = useState(false);

  const items = conversations ?? [];
  const unreadConversationCount = items.filter(
    (conversation) => conversation.unreadCount > 0,
  ).length;

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return items
      .map((conversation) => {
        const conversationMatches =
          !query || conversation.title.toLowerCase().includes(query);
        const threads = conversation.threads.filter((thread) => {
          if (filter === "unread" && thread.unreadCount === 0) return false;
          if (conversationMatches) return true;
          return thread.title.toLowerCase().includes(query);
        });
        const keep =
          (filter === "all" ||
            conversation.unreadCount > 0 ||
            threads.length > 0) &&
          (conversationMatches || threads.length > 0);
        return { conversation, threads, keep };
      })
      .filter((entry) => entry.keep);
  }, [items, search, filter]);

  const toggleCollapsed = (conversationId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(conversationId)) next.delete(conversationId);
      else next.add(conversationId);
      return next;
    });
  };

  const clearFilters = () => {
    setSearch("");
    setFilter("all");
  };

  const hasActiveFilter = search.trim().length > 0 || filter !== "all";

  return (
    <>
      <div className="flex h-14 shrink-0 items-center gap-1 border-b border-border px-2 md:hidden">
        <SidebarTrigger size="icon" aria-label="Open navigation" />
        <span className="ml-1 text-[15px] font-semibold tracking-tight">
          FabLab
        </span>
        <span aria-hidden="true" className="mx-1 text-muted-foreground">
          /
        </span>
        <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
          Chat
        </span>
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label="User settings"
          title="User settings"
          onClick={() => setUserSettingsOpen(true)}
          className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <Avatar size="sm">
            {profile?.profilePicUrl ? (
              <AvatarImage src={profile.profilePicUrl} alt={profile.name} />
            ) : null}
            <AvatarFallback className="bg-primary text-xs font-semibold text-primary-foreground">
              {initialsOf(profile?.name)}
            </AvatarFallback>
          </Avatar>
        </button>
      </div>
      <h2 className="sr-only">Conversations</h2>
      <div className="grid gap-2.5 border-b border-border p-3">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <InputGroup>
              <InputGroupAddon>
                <Search aria-hidden="true" />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search conversations…"
                aria-label="Search conversations and threads"
              />
              {search ? (
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    size="icon-xs"
                    aria-label="Clear search"
                    onClick={() => setSearch("")}
                  >
                    <X aria-hidden="true" />
                  </InputGroupButton>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
          </div>
          <button
            type="button"
            aria-label="New conversation"
            title="New conversation"
            onClick={openNewConversation}
            className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full border border-input bg-card text-foreground transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-9"
          >
            <Plus aria-hidden="true" className="size-4" />
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <FilterChip
            label="All"
            count={items.length}
            active={filter === "all"}
            onClick={() => setFilter("all")}
          />
          <FilterChip
            label="Unread"
            count={unreadConversationCount}
            active={filter === "unread"}
            onClick={() => setFilter("unread")}
          />
        </div>
      </div>

      <div className="min-h-0 flex-1">
        {conversationsPending ? (
          <SidebarSkeleton />
        ) : items.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <span
              aria-hidden="true"
              className="flex size-11 items-center justify-center rounded-full bg-muted text-muted-foreground"
            >
              <MessagesSquare className="size-5" />
            </span>
            <div className="grid gap-1">
              <p className="text-sm font-medium">No conversations yet</p>
              <p className="text-xs leading-snug text-muted-foreground">
                Start a channel for the lab team or a private direct
                conversation.
              </p>
            </div>
            <button
              type="button"
              onClick={openNewConversation}
              className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full border border-input bg-card px-3.5 text-[13px] font-medium transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-8"
            >
              <Plus aria-hidden="true" className="size-4" />
              New conversation
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
            <span
              aria-hidden="true"
              className="flex size-11 items-center justify-center rounded-full bg-muted text-muted-foreground"
            >
              <Search className="size-5" />
            </span>
            <p className="text-sm font-medium">
              {filter === "unread"
                ? "No unread conversations"
                : "No conversations match"}
            </p>
            <p className="text-xs leading-snug text-muted-foreground">
              {filter === "unread"
                ? "You’re all caught up on messages."
                : "Try a different search or clear the filters."}
            </p>
            {hasActiveFilter ? (
              <button
                type="button"
                onClick={clearFilters}
                className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full border border-input bg-card px-3.5 text-[13px] font-medium transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-8"
              >
                Clear filters
              </button>
            ) : null}
          </div>
        ) : (
          <div className="h-full overflow-y-auto overscroll-contain">
            <div className="min-w-0 py-1.5">
              {filtered.map(({ conversation, threads }) => {
                const collapsed = collapsedIds.has(conversation._id);
                const conversationActive =
                  activeConversationId === conversation._id;
                return (
                  <div
                    key={conversation._id}
                    className="border-b border-border last:border-b-0"
                  >
                    <div className="flex items-center pr-1.5">
                      <h3 className="min-w-0 flex-1">
                        <button
                          type="button"
                          aria-expanded={!collapsed}
                          aria-controls={`conversation-threads-${conversation._id}`}
                          title={`${kindLabel(conversation.kind)} · ${visibilityLabel(conversation.visibility)}`}
                          onClick={() => toggleCollapsed(conversation._id)}
                          className="flex min-h-11 w-full cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
                        >
                          <ConversationKindIcon conversation={conversation} />
                          <span
                            className={cn(
                              "min-w-0 flex-1 truncate text-sm font-medium",
                              conversation.archived &&
                                "text-muted-foreground line-through",
                            )}
                          >
                            {conversation.title}
                          </span>
                          {conversation.visibility === "private" ? (
                            <Lock
                              aria-hidden="true"
                              className="size-3.5 shrink-0 text-muted-foreground"
                            />
                          ) : null}
                          {conversation.unreadCount > 0 ? (
                            <Badge
                              aria-label={`${conversation.unreadCount} unread`}
                            >
                              {conversation.unreadCount}
                            </Badge>
                          ) : null}
                        </button>
                      </h3>
                      <button
                        type="button"
                        aria-label={`New thread in ${conversation.title}`}
                        title="New thread"
                        onClick={() => setNewThreadConversation(conversation)}
                        className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-8"
                      >
                        <Plus aria-hidden="true" className="size-4" />
                      </button>
                    </div>
                    {!collapsed ? (
                      threads.length === 0 ? (
                        <p className="px-4 pr-3 pb-3 pl-9 text-xs text-muted-foreground">
                          No threads in this view.
                        </p>
                      ) : (
                        <ul
                          id={`conversation-threads-${conversation._id}`}
                          aria-label={`${conversation.title} threads`}
                          className={cn(
                            "pb-1.5",
                            conversationActive && "bg-muted/20",
                          )}
                        >
                          {threads.map((thread) => (
                            <ThreadRow
                              key={thread._id}
                              conversationId={conversation._id}
                              thread={thread}
                              isActive={
                                activeThreadId === thread._id &&
                                activeConversationId === conversation._id
                              }
                            />
                          ))}
                        </ul>
                      )
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <UserSettingsDialog
        open={userSettingsOpen}
        onOpenChange={setUserSettingsOpen}
        profile={profile}
      />
      <NewThreadDialog
        open={newThreadConversation !== null}
        onOpenChange={(open) => {
          if (!open) setNewThreadConversation(null);
        }}
        conversation={newThreadConversation}
        onCreated={(conversationId, threadId) => {
          setNewThreadConversation(null);
          setCollapsedIds((prev) => {
            if (!prev.has(conversationId)) return prev;
            const next = new Set(prev);
            next.delete(conversationId);
            return next;
          });
          void navigate({
            to: "/admin/chat/$conversationId/$threadId",
            params: { conversationId, threadId },
          });
        }}
      />
    </>
  );
}

function ThreadRow({
  conversationId,
  thread,
  isActive,
}: {
  conversationId: Id<"commsConversations">;
  thread: ChatThreadDto;
  isActive: boolean;
}) {
  return (
    <li>
      <Link
        to="/admin/chat/$conversationId/$threadId"
        params={{ conversationId, threadId: thread._id }}
        aria-current={isActive ? "page" : undefined}
        className={cn(
          "flex min-h-11 w-full cursor-pointer items-center gap-2 border-l-2 py-2 pr-3 pl-5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset",
          isActive
            ? "border-primary bg-muted font-medium text-foreground"
            : "border-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
        )}
        title={`${thread.title} · ${thread.messageCount} message${thread.messageCount === 1 ? "" : "s"}`}
      >
        <Hash
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0",
            isActive ? "text-foreground" : "text-muted-foreground",
          )}
        />
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-sm",
            thread.unreadCount > 0 &&
              !isActive &&
              "font-semibold text-foreground",
          )}
        >
          {thread.title}
        </span>
        {thread.archived ? (
          <Badge variant="secondary">Archived</Badge>
        ) : thread.unreadCount > 0 ? (
          <Badge aria-label={`${thread.unreadCount} unread`}>
            {thread.unreadCount}
          </Badge>
        ) : (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {formatThreadActivity(thread.lastMessageAt)}
          </span>
        )}
      </Link>
    </li>
  );
}
