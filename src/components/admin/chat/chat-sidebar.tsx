import { Link, useMatch, useNavigate } from "@tanstack/react-router";
import {
  Hash,
  Link2,
  Lock,
  MessageCircle,
  MessagesSquare,
  Plus,
  Search,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { FilterChip } from "@/components/admin/shared/filter-chip";
import { plural } from "@/components/admin/shared/format";
import { UserAvatar } from "@/components/admin/shared/user-avatar";
import { UserSettingsDialog } from "@/components/admin/shell/user-settings-dialog";
import { Badge } from "@/components/ui/badge";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useChatLayout } from "./chat-context";
import {
  formatThreadActivity,
  kindLabel,
  toggleInSet,
  visibilityLabel,
} from "./chat-utils";
import { ChatSearchInput } from "./member-picker";
import { NewThreadDialog } from "./new-thread-dialog";
import type { ChatThreadDto, ConversationDto } from "./types";

type FilterKey = "all" | "unread";

const SKELETON_ROWS = [0, 1, 2, 3, 4];
const EMPTY_ACTION_CLASS =
  "inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full border border-input bg-card px-3.5 text-[13px] font-medium transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-8";
const KIND_ICON_CLASS = "size-4 shrink-0 text-muted-foreground";

function SidebarSkeleton() {
  return (
    <div className="grid gap-3 p-3" aria-hidden>
      <Skeleton className="h-9 w-full rounded-full" />
      <div className="flex gap-2">
        <Skeleton className="h-8 w-16 rounded-full" />
        <Skeleton className="h-8 w-20 rounded-full" />
      </div>
      <div className="mt-1 grid gap-2">
        {SKELETON_ROWS.map((row) => (
          <Skeleton key={row} className="h-10 w-full" />
        ))}
      </div>
    </div>
  );
}

function SidebarEmpty({
  icon,
  title,
  description,
  action,
  dense = false,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
  dense?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex h-full flex-col items-center justify-center p-6 text-center",
        dense ? "gap-2" : "gap-3",
      )}
    >
      <span
        aria-hidden
        className="flex size-11 items-center justify-center rounded-full bg-muted text-muted-foreground"
      >
        {icon}
      </span>
      <div className={dense ? "grid gap-2" : "grid gap-1"}>
        <p className="text-sm font-medium">{title}</p>
        <p className="text-xs leading-snug text-muted-foreground">
          {description}
        </p>
      </div>
      {action}
    </div>
  );
}

function filterConversations(
  items: Array<ConversationDto>,
  search: string,
  filter: FilterKey,
): Array<{ conversation: ConversationDto; threads: Array<ChatThreadDto> }> {
  const query = search.trim().toLowerCase();
  return items.flatMap((conversation) => {
    const matches = !query || conversation.title.toLowerCase().includes(query);
    const threads = conversation.threads.filter((thread) => {
      if (filter === "unread" && thread.unreadCount === 0) return false;
      return matches || thread.title.toLowerCase().includes(query);
    });
    const keep =
      (filter === "all" ||
        conversation.unreadCount > 0 ||
        threads.length > 0) &&
      (matches || threads.length > 0);
    return keep ? [{ conversation, threads }] : [];
  });
}

export function ChatSidebar() {
  const navigate = useNavigate();
  const threadMatch = useMatch({
    from: "/admin/chat/$conversationId/$threadId",
    shouldThrow: false,
  });
  const activeConvId = threadMatch?.params.conversationId;
  const activeThreadId = threadMatch?.params.threadId;
  const { conversations, conversationsPending, profile, openNewConversation } =
    useChatLayout();

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<FilterKey>("all");
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const [newThreadConv, setNewThreadConv] = useState<ConversationDto | null>(
    null,
  );
  const [userSettingsOpen, setUserSettingsOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const refreshNow = () => setNow(Date.now());
    const interval = window.setInterval(refreshNow, 60_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshNow();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const items = conversations ?? [];
  const unreadConvos = items.filter((c) => c.unreadCount > 0).length;
  const filtered = filterConversations(items, search, filter);
  const hasActiveFilter = search.trim().length > 0 || filter !== "all";

  return (
    <>
      <div className="flex h-14 shrink-0 items-center gap-1 border-b border-border px-2 md:hidden">
        <SidebarTrigger size="icon" aria-label="Open navigation" />
        <span className="ml-1 text-[15px] font-semibold tracking-tight">
          FabLab
        </span>
        <span aria-hidden className="mx-1 text-muted-foreground">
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
          <UserAvatar
            name={profile?.name}
            src={profile?.profilePicUrl}
            size="sm"
          />
        </button>
      </div>
      <h2 className="sr-only">Conversations</h2>
      <div className="grid gap-2.5 border-b border-border p-3">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <ChatSearchInput
              value={search}
              onChange={setSearch}
              placeholder="Search conversations…"
              ariaLabel="Search conversations and threads"
              clearLabel="Clear search"
            />
          </div>
          <button
            type="button"
            aria-label="New conversation"
            title="New conversation"
            onClick={openNewConversation}
            className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full border border-input bg-card text-foreground transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-9"
          >
            <Plus className="size-4" />
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(
            [
              ["all", "All", items.length],
              ["unread", "Unread", unreadConvos],
            ] as const
          ).map(([key, label, count]) => (
            <FilterChip
              key={key}
              label={label}
              count={count}
              active={filter === key}
              onClick={() => setFilter(key)}
            />
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1">
        {conversationsPending ? (
          <SidebarSkeleton />
        ) : items.length === 0 ? (
          <SidebarEmpty
            icon={<MessagesSquare className="size-5" />}
            title="No conversations yet"
            description="Start a channel for the lab team or a private direct conversation."
            action={
              <button
                type="button"
                onClick={openNewConversation}
                className={EMPTY_ACTION_CLASS}
              >
                <Plus className="size-4" />
                New conversation
              </button>
            }
          />
        ) : filtered.length === 0 ? (
          <SidebarEmpty
            dense
            icon={<Search className="size-5" />}
            title={
              filter === "unread"
                ? "No unread conversations"
                : "No conversations match"
            }
            description={
              filter === "unread"
                ? "You’re all caught up on messages."
                : "Try a different search or clear the filters."
            }
            action={
              hasActiveFilter ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearch("");
                    setFilter("all");
                  }}
                  className={EMPTY_ACTION_CLASS}
                >
                  Clear filters
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className="h-full overflow-y-auto overscroll-contain">
            <div className="min-w-0 py-1.5">
              {filtered.map(({ conversation: c, threads }) => {
                const collapsed = collapsedIds.has(c._id);
                const isActiveConv = activeConvId === c._id;
                return (
                  <div
                    key={c._id}
                    className="border-b border-border last:border-b-0"
                  >
                    <div className="flex items-center pr-1.5">
                      <h3 className="min-w-0 flex-1">
                        <button
                          type="button"
                          aria-expanded={!collapsed}
                          aria-controls={`conversation-threads-${c._id}`}
                          title={`${kindLabel(c.kind)} · ${visibilityLabel(c.visibility)}`}
                          onClick={() =>
                            setCollapsedIds((prev) => toggleInSet(prev, c._id))
                          }
                          className="flex min-h-11 w-full cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
                        >
                          {c.linkedType ? (
                            <Link2 className={KIND_ICON_CLASS} />
                          ) : c.kind === "direct" ? (
                            <MessageCircle className={KIND_ICON_CLASS} />
                          ) : (
                            <Hash className={KIND_ICON_CLASS} />
                          )}
                          <span
                            className={cn(
                              "min-w-0 flex-1 truncate text-sm font-medium",
                              c.archived &&
                                "text-muted-foreground line-through",
                            )}
                          >
                            {c.title}
                          </span>
                          {c.visibility === "private" ? (
                            <Lock className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : null}
                          {c.unreadCount > 0 ? (
                            <Badge aria-label={`${c.unreadCount} unread`}>
                              {c.unreadCount}
                            </Badge>
                          ) : null}
                        </button>
                      </h3>
                      <button
                        type="button"
                        aria-label={`New thread in ${c.title}`}
                        title="New thread"
                        onClick={() => setNewThreadConv(c)}
                        className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-8"
                      >
                        <Plus className="size-4" />
                      </button>
                    </div>
                    {collapsed ? null : threads.length === 0 ? (
                      <p className="px-4 pr-3 pb-3 pl-9 text-xs text-muted-foreground">
                        No threads in this view.
                      </p>
                    ) : (
                      <ul
                        id={`conversation-threads-${c._id}`}
                        aria-label={`${c.title} threads`}
                        className={cn("pb-1.5", isActiveConv && "bg-muted/20")}
                      >
                        {threads.map((t) => {
                          const isActive =
                            activeThreadId === t._id && isActiveConv;
                          return (
                            <li key={t._id}>
                              <Link
                                to="/admin/chat/$conversationId/$threadId"
                                params={{
                                  conversationId: c._id,
                                  threadId: t._id,
                                }}
                                aria-current={isActive ? "page" : undefined}
                                title={`${t.title} · ${plural(t.messageCount, "message")}`}
                                className={cn(
                                  "flex min-h-11 w-full cursor-pointer items-center gap-2 border-l-2 py-2 pr-3 pl-5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset",
                                  isActive
                                    ? "border-primary bg-muted font-medium text-foreground"
                                    : "border-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                                )}
                              >
                                <Hash
                                  className={cn(
                                    "size-3.5 shrink-0",
                                    isActive
                                      ? "text-foreground"
                                      : "text-muted-foreground",
                                  )}
                                />
                                <span
                                  className={cn(
                                    "min-w-0 flex-1 truncate text-sm",
                                    t.unreadCount > 0 &&
                                      !isActive &&
                                      "font-semibold text-foreground",
                                  )}
                                >
                                  {t.title}
                                </span>
                                {t.archived ? (
                                  <Badge variant="secondary">Archived</Badge>
                                ) : t.unreadCount > 0 ? (
                                  <Badge aria-label={`${t.unreadCount} unread`}>
                                    {t.unreadCount}
                                  </Badge>
                                ) : (
                                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                                    {formatThreadActivity(t.lastMessageAt, now)}
                                  </span>
                                )}
                              </Link>
                            </li>
                          );
                        })}
                      </ul>
                    )}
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
        open={newThreadConv !== null}
        onOpenChange={(open) => {
          if (!open) setNewThreadConv(null);
        }}
        conversation={newThreadConv}
        onCreated={(conversationId, threadId) => {
          setNewThreadConv(null);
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
