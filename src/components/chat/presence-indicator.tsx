import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useLocation } from "@tanstack/react-router";
import { useMutation, useQuery } from "convex/react";
import { useEffect } from "react";
import { useProfile } from "@/components/sidebar/profile-context";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

const HEARTBEAT_INTERVAL_MS = 25_000;
const PRESENCE_TTL_SECONDS = 45;

function getInitials(name: string): string {
  return name
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join("");
}

interface PresenceIndicatorProps {
  conversationId: Id<"commsConversations">;
}

export function PresenceIndicatorSkeleton() {
  return (
    <div className="flex items-center gap-3 shrink-0">
      {/* Stacked avatars */}
      <div className="flex items-center">
        <Skeleton className="h-8 w-8 rounded-full border-2 border-background shadow-sm shrink-0" />
        <Skeleton className="h-8 w-8 rounded-full border-2 border-background shadow-sm shrink-0 -ml-2.5" />
        <Skeleton className="h-8 w-8 rounded-full border-2 border-background shadow-sm shrink-0 -ml-2.5" />
      </div>

      {/* Online label */}
      <div className="hidden sm:flex items-center gap-2 ml-1">
        <Skeleton className="h-2 w-2 rounded-full shrink-0" />
        <Skeleton className="h-3.5 w-16 rounded-full opacity-50" />
      </div>
    </div>
  );
}

export function PresenceIndicator({ conversationId }: PresenceIndicatorProps) {
  const heartbeat = useMutation(api.comms.presence.heartbeat);
  const presenceState = useQuery(api.comms.presence.listPresence, {
    conversationId,
  });

  useEffect(() => {
    let cancelled = false;

    const sendHeartbeat = () => {
      if (cancelled) return;
      heartbeat({
        conversationId,
        ttlSeconds: PRESENCE_TTL_SECONDS,
      }).catch(() => {
        // Presence is best-effort; archived/left conversations may reject.
      });
    };

    sendHeartbeat();
    const intervalId = window.setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [conversationId, heartbeat]);

  if (!presenceState) return <PresenceIndicatorSkeleton />;

  const online = presenceState;
  if (online.length === 0) return null;

  const visible = online.slice(0, 3);
  const overflow = online.length - 3;

  return (
    <div className="flex items-center gap-3 shrink-0">
      {/* Stacked avatars */}
      <div className="flex items-center">
        {visible.map((presence, i) => {
          const picUrl = presence.profilePicUrl ?? null;
          return (
            <div
              key={presence.userProfileId}
              title={presence.name}
              className={cn(
                "h-8 w-8 rounded-full border-2 border-background bg-sidebar flex items-center justify-center overflow-hidden shrink-0 shadow-sm",
                i > 0 && "-ml-2.5",
              )}
            >
              {picUrl ? (
                <img
                  src={picUrl}
                  alt={presence.name}
                  className="h-full w-full object-cover"
                />
              ) : (
                <span
                  className="text-[10px] font-black leading-none select-none"
                  style={{
                    color: "var(--fab-text-muted)",
                    fontFamily: "var(--font-body)",
                  }}
                >
                  {getInitials(presence.name)}
                </span>
              )}
            </div>
          );
        })}
        {overflow > 0 && (
          <div className="h-8 w-8 rounded-full border-2 border-background bg-sidebar flex items-center justify-center -ml-2.5 shrink-0 shadow-sm">
            <span
              className="text-[10px] font-black leading-none"
              style={{
                color: "var(--fab-text-muted)",
                fontFamily: "var(--font-body)",
              }}
            >
              +{overflow}
            </span>
          </div>
        )}
      </div>

      {/* Online label — subtle and on-brand */}
      <div className="hidden sm:flex items-center gap-2 ml-1">
        <span className="relative flex h-2 w-2 shrink-0">
          <span
            className="animate-ping absolute inline-flex h-full w-full rounded-full opacity-60"
            style={{ background: "var(--fab-teal)" }}
          />
          <span
            className="relative inline-flex rounded-full h-2 w-2"
            style={{ background: "var(--fab-teal)" }}
          />
        </span>
        <span
          className="text-xs font-black uppercase tracking-[0.12em] opacity-50"
          style={{
            color: "var(--fab-text-muted)",
            fontFamily: "var(--font-body)",
          }}
        >
          {online.length} online
        </span>
      </div>
    </div>
  );
}

/**
 * Self-contained widget for the desktop DashboardHeader.
 * Reads the active conversation + thread from the URL and the current user
 * from the profile context.
 */
export function ChatPresenceWidget() {
  const location = useLocation();
  const pathname = location.pathname;
  const { profile } = useProfile();

  const chatMatch = pathname.match(/^\/dashboard\/chat\/([^/]+)\/([^/]+)/);
  const conversationId = chatMatch?.[1] as Id<"commsConversations"> | undefined;

  if (!conversationId || !profile?.name) return null;

  return <PresenceIndicator conversationId={conversationId} />;
}
