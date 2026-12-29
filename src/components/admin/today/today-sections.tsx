// Today page secondary rail: delivery failures (loud, red, no fake retry
// buttons — workers retry automatically and dead-letter after 5 attempts).
// Returns null when clear.
import { AlertTriangle, X } from "lucide-react";
import { useSyncExternalStore } from "react";
import { relativeLabel } from "@/components/admin/shared/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

const DELIVERY_DISMISSED_KEY = "today-delivery-dismissed-signature";

const dismissalListeners = new Set<() => void>();
let usingMemoryFallback = false;
let memoryDismissedSignature: string | null = null;

function subscribeDismissedSignature(onStoreChange: () => void) {
  dismissalListeners.add(onStoreChange);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === DELIVERY_DISMISSED_KEY) {
      usingMemoryFallback = false;
      memoryDismissedSignature = null;
      onStoreChange();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    dismissalListeners.delete(onStoreChange);
    window.removeEventListener("storage", onStorage);
  };
}

function getDismissedSignatureSnapshot(): string | null {
  if (usingMemoryFallback) {
    return memoryDismissedSignature;
  }
  try {
    return localStorage.getItem(DELIVERY_DISMISSED_KEY);
  } catch {
    return memoryDismissedSignature;
  }
}

function getServerDismissedSignatureSnapshot(): string | null {
  return null;
}

function setStoredDismissedSignature(signature: string) {
  try {
    localStorage.setItem(DELIVERY_DISMISSED_KEY, signature);
    usingMemoryFallback = false;
    memoryDismissedSignature = null;
  } catch {
    // Storage unavailable or full: fall back to session-only dismissal so the
    // Dismiss button still works even when an older key already exists.
    usingMemoryFallback = true;
    memoryDismissedSignature = signature;
  }
  for (const listener of dismissalListeners) {
    listener();
  }
}

type DeliveryFailures = {
  countsCapped?: boolean;
  domainEvents: {
    count: number;
    recent: Array<{
      eventId: string;
      eventType: string;
      attempts: number;
      lastError: string | null;
      createdAt: number;
    }>;
  };
  webhooks: {
    count: number;
    recent: Array<{
      deliveryId: string;
      eventId: string;
      eventType: string;
      status: string;
      attempts: number;
      lastError: string | null;
      createdAt: number;
    }>;
  };
  notifications: {
    count: number;
    recent: Array<{
      notificationId: string;
      templateKey: string;
      channel: string;
      attempts: number;
      lastError: string | null;
      createdAt: number;
    }>;
  };
};

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

type RailCardProps = {
  children: React.ReactNode;
  tone?: "neutral" | "danger";
  labelledBy: string;
};

function RailCard({ children, tone = "neutral", labelledBy }: RailCardProps) {
  return (
    <section aria-labelledby={labelledBy} className="min-w-0">
      <div
        className={
          tone === "danger"
            ? "rounded-[1.25rem] border border-destructive/20 bg-card p-4 sm:p-[1.125rem]"
            : "rounded-[1.25rem] border border-border bg-card p-4 sm:p-[1.125rem]"
        }
      >
        {children}
      </div>
    </section>
  );
}

export function DeliveryIssuesSection({
  failures,
}: {
  failures: DeliveryFailures;
}) {
  const total =
    failures.domainEvents.count +
    failures.webhooks.count +
    failures.notifications.count;

  // Dismissible until the failure set changes: the signature covers the
  // counts and recent item ids, so new failures resurface the card while
  // the same failures stay dismissed across reloads.
  const signature = [
    failures.domainEvents.count,
    failures.webhooks.count,
    failures.notifications.count,
    ...failures.domainEvents.recent.map((event) => event.eventId),
    ...failures.webhooks.recent.map((delivery) => delivery.deliveryId),
    ...failures.notifications.recent.map((n) => n.notificationId),
  ].join("|");
  const dismissedSignature = useSyncExternalStore(
    subscribeDismissedSignature,
    getDismissedSignatureSnapshot,
    getServerDismissedSignatureSnapshot,
  );
  const dismiss = () => {
    setStoredDismissedSignature(signature);
  };

  if (total === 0 || dismissedSignature === signature) return null;

  const rows = [
    ...failures.domainEvents.recent.map((event) => ({
      key: event.eventId,
      title: event.eventType,
      kind: "System event",
      meta: `${event.attempts} attempts · ${relativeLabel(event.createdAt)}`,
      error: event.lastError,
    })),
    ...failures.webhooks.recent.map((delivery) => ({
      key: delivery.deliveryId,
      title: delivery.eventType,
      kind: `Webhook · ${delivery.status}`,
      meta: `${delivery.attempts} attempts · ${relativeLabel(delivery.createdAt)}`,
      error: delivery.lastError,
    })),
    ...failures.notifications.recent.map((notification) => ({
      key: notification.notificationId,
      title: notification.templateKey,
      kind: `Notification (${notification.channel})`,
      meta: `${notification.attempts} attempts · ${relativeLabel(notification.createdAt)}`,
      error: notification.lastError,
    })),
  ];

  return (
    <RailCard tone="danger" labelledBy="delivery-heading">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <h2
          id="delivery-heading"
          className="inline-flex items-center gap-1.5 text-[15px] font-semibold tracking-[-0.01em] text-destructive"
        >
          <AlertTriangle aria-hidden="true" className="size-4" />
          Delivery issues
        </h2>
        <Badge variant="destructive">{total} failing</Badge>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Dismiss delivery issues"
          title="Dismiss"
          className="ml-auto shrink-0"
          onClick={dismiss}
        >
          <X aria-hidden="true" />
        </Button>
      </div>
      <p className="mt-1.5 text-[13px] leading-snug text-muted-foreground">
        Retries continue automatically up to 5 attempts. Dead-lettered items
        stay here until the cause is fixed.
      </p>
      <ul className="mt-3 divide-y divide-destructive/20">
        {rows.map((row) => (
          <li key={row.key} className="py-2.5 first:pt-0.5">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="text-[13px] font-semibold [overflow-wrap:anywhere]">
                {row.title}
              </span>
              <span className="text-xs text-muted-foreground">{row.kind}</span>
              <span className="ml-auto text-xs whitespace-nowrap text-muted-foreground tabular-nums">
                {row.meta}
              </span>
            </div>
            {row.error ? (
              <p className="mt-0.5 text-xs leading-snug text-destructive [overflow-wrap:anywhere]">
                {row.error}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      <p className="mt-2.5 border-t border-destructive/20 pt-2.5 text-xs leading-snug text-muted-foreground">
        {plural(
          failures.domainEvents.count,
          "dead-lettered system event",
          "dead-lettered system events",
        )}{" "}
        ·{" "}
        {plural(
          failures.webhooks.count,
          "failing webhook delivery",
          "failing webhook deliveries",
        )}{" "}
        ·{" "}
        {plural(
          failures.notifications.count,
          "dead-lettered notification",
          "dead-lettered notifications",
        )}
        {failures.countsCapped ? " (recent window scanned)" : ""}
      </p>
    </RailCard>
  );
}
