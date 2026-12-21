// Today page secondary rail: delivery failures (loud, red, no fake retry
// buttons — workers retry automatically and dead-letter after 5 attempts)
// and files needing moderation attention. Both return null when clear.
import { Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowRight,
  FileText,
  Image as ImageIcon,
} from "lucide-react";
import { relativeLabel } from "@/components/admin/shared/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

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

type FilesAttention = {
  flagged: Array<{
    fileId: string;
    originalName: string;
    mimeType: string;
    uploadedByName: string;
    createdAt: number;
  }>;
  flaggedCount: number;
  pendingCount: number;
  countsCapped?: boolean;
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
  if (total === 0) return null;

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
        <Badge variant="destructive" className="font-mono tabular-nums">
          {total} failing
        </Badge>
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

export function FilesAttentionSection({ files }: { files: FilesAttention }) {
  if (files.flaggedCount === 0 && files.pendingCount === 0) return null;

  // Collapse repeated flagged entries for the same file uploader + name into
  // one row with a count, matching how the moderation queue groups them.
  const grouped = new Map<
    string,
    { file: FilesAttention["flagged"][number]; count: number }
  >();
  for (const file of files.flagged) {
    const key = `${file.originalName}::${file.uploadedByName}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      grouped.set(key, { file, count: 1 });
    }
  }
  const rows = [...grouped.values()];

  const flaggedOnly = files.flaggedCount > 0;
  const title = flaggedOnly ? "Flagged files" : "Files pending moderation";
  const description = flaggedOnly
    ? `Flagged files can't be claimed or served until they're reviewed.${
        files.pendingCount > 0
          ? " New uploads also pass automated moderation."
          : ""
      }`
    : "Pending files await automated moderation.";
  const actionLabel = flaggedOnly
    ? `Review ${plural(files.flaggedCount, "file", "files")}`
    : "Open file queue";

  return (
    <RailCard labelledBy="files-heading">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <h2
          id="files-heading"
          className="text-[15px] font-semibold tracking-[-0.01em]"
        >
          {title}
        </h2>
        {files.flaggedCount > 0 ? (
          <Badge variant="destructive" className="font-mono tabular-nums">
            {files.flaggedCount} flagged
          </Badge>
        ) : null}
        {files.pendingCount > 0 ? (
          <Badge variant="secondary" className="font-mono tabular-nums">
            {files.pendingCount} pending
          </Badge>
        ) : null}
      </div>
      <p className="mt-1.5 text-[13px] leading-snug text-muted-foreground">
        {description}
        {files.countsCapped ? " (Recent window scanned.)" : ""}
      </p>
      {rows.length > 0 ? (
        <ul className="mt-3.5 divide-y divide-border overflow-hidden rounded-xl border border-border">
          {rows.map(({ file, count }) => {
            const meta = `${file.uploadedByName} · ${relativeLabel(file.createdAt)}`;
            return (
              <li
                key={file.fileId}
                className="flex items-center gap-2.5 px-2.5 py-2"
              >
                <span
                  aria-hidden="true"
                  className="flex size-[30px] shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
                >
                  {file.mimeType.startsWith("image/") ? (
                    <ImageIcon className="size-4" />
                  ) : (
                    <FileText className="size-4" />
                  )}
                </span>
                <span className="grid min-w-0 flex-1">
                  <span
                    className="truncate text-[13px] font-medium"
                    title={file.originalName}
                  >
                    {file.originalName}
                  </span>
                  <span
                    className="truncate text-xs text-muted-foreground"
                    title={meta}
                  >
                    {meta}
                  </span>
                </span>
                {count > 1 ? (
                  <span
                    aria-hidden="true"
                    className="shrink-0 rounded-full bg-destructive/10 px-1.5 py-0.5 font-mono text-xs font-semibold leading-snug text-destructive tabular-nums"
                  >
                    ×{count}
                  </span>
                ) : null}
                <span className="sr-only">
                  {plural(count, "flagged file", "flagged files")}
                </span>
              </li>
            );
          })}
        </ul>
      ) : null}
      <Button variant="outline" asChild className="mt-3.5 w-full bg-card">
        <Link to="/admin/files">
          {actionLabel}
          <ArrowRight aria-hidden="true" />
        </Link>
      </Button>
    </RailCard>
  );
}
