// Today page secondary sections: delivery failures (loud, red, no fake
// retry buttons — workers retry automatically and dead-letter after 5
// attempts), files attention, and the quiet-log footer summary.
import { Link } from "@tanstack/react-router";
import { Clock, FolderOpen } from "lucide-react";
import { relativeLabel } from "@/components/admin/shared/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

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

function FailureRow({
  title,
  meta,
  error,
}: {
  title: string;
  meta: string;
  error: string | null;
}) {
  return (
    <li className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-3">
      <span className="font-medium">{title}</span>
      <span className="text-sm text-muted-foreground">{meta}</span>
      {error ? (
        <span className="w-full truncate text-sm text-destructive">
          {error}
        </span>
      ) : null}
    </li>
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

  return (
    <section aria-label="Delivery issues" className="grid gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="flex items-center gap-2 text-base font-medium tracking-tight text-destructive">
          <Clock className="size-4" />
          Delivery issues
        </h2>
        <span className="font-mono text-[11px] tracking-wide text-muted-foreground">
          {total} DEAD-LETTERED / FAILING
          {failures.countsCapped ? " (recent window)" : ""}
        </span>
      </div>
      <Card className="rounded-2xl border-destructive/40">
        <CardHeader>
          <CardTitle className="text-base font-medium">
            Background deliveries need attention
          </CardTitle>
          <CardDescription>
            These retry automatically — outbox events every 30 seconds,
            notifications, reminders and webhooks every minute — and dead-letter
            after 5 attempts. Dead-lettered items stay put until the underlying
            fault is fixed; there is no manual retry.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <ul className="divide-y divide-border">
            {failures.domainEvents.recent.map((event) => (
              <FailureRow
                key={event.eventId}
                title={event.eventType}
                meta={`system event · ${event.attempts} attempts · ${relativeLabel(event.createdAt)}`}
                error={event.lastError}
              />
            ))}
            {failures.webhooks.recent.map((delivery) => (
              <FailureRow
                key={delivery.deliveryId}
                title={delivery.eventType}
                meta={`webhook · ${delivery.status} · ${delivery.attempts} attempts · ${relativeLabel(delivery.createdAt)}`}
                error={delivery.lastError}
              />
            ))}
            {failures.notifications.recent.map((notification) => (
              <FailureRow
                key={notification.notificationId}
                title={notification.templateKey}
                meta={`notification (${notification.channel}) · ${notification.attempts} attempts · ${relativeLabel(notification.createdAt)}`}
                error={notification.lastError}
              />
            ))}
          </ul>
          <p className="border-t border-border px-4 py-3 text-sm text-muted-foreground">
            {failures.domainEvents.count} dead-lettered system events ·{" "}
            {failures.webhooks.count} failing webhook deliveries ·{" "}
            {failures.notifications.count} dead-lettered notifications
          </p>
        </CardContent>
      </Card>
    </section>
  );
}

export function FilesAttentionSection({ files }: { files: FilesAttention }) {
  if (files.flaggedCount === 0 && files.pendingCount === 0) return null;
  return (
    <section aria-label="Files attention" className="grid gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="flex items-center gap-2 text-base font-medium tracking-tight">
          <FolderOpen className="size-4" />
          Files attention
        </h2>
        <span className="font-mono text-[11px] tracking-wide text-muted-foreground">
          {files.flaggedCount} FLAGGED · {files.pendingCount} PENDING
          {files.countsCapped ? " (recent window)" : ""}
        </span>
      </div>
      <Card className="rounded-2xl">
        <CardContent className="flex flex-wrap items-center gap-3 px-4 py-4">
          <div className="min-w-0 flex-1">
            <p className="text-sm">
              {files.flaggedCount > 0 ? (
                <>
                  <span className="font-medium text-destructive">
                    {files.flaggedCount} flagged{" "}
                    {files.flaggedCount === 1 ? "file" : "files"}
                  </span>{" "}
                  can't be claimed or served until reviewed.
                </>
              ) : (
                "No flagged files."
              )}{" "}
              {files.pendingCount}{" "}
              {files.pendingCount === 1 ? "file is" : "files are"} still pending
              moderation.
            </p>
            {files.flagged.length > 0 ? (
              <p className="mt-1 truncate text-sm text-muted-foreground">
                {files.flagged.map((file) => file.originalName).join(" · ")}
              </p>
            ) : null}
          </div>
          <Button variant="outline" size="sm" asChild>
            <Link to="/admin/files">Review files</Link>
          </Button>
        </CardContent>
      </Card>
    </section>
  );
}

export function QuietLogCard({ waitingCount }: { waitingCount: number }) {
  // Text-only summary from the inbox sections above — no derived counts
  // from other queries (a created-today filter over a capped booking list
  // would present truncated numbers as exact).
  return (
    <Card className="rounded-2xl">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base font-medium">Quiet log</CardTitle>
          <Badge variant="secondary">Done</Badge>
        </div>
        <CardDescription>
          {waitingCount === 0
            ? "Nothing needs you right now. New bookings, payments and approvals will land above as they arrive."
            : `${waitingCount} ${waitingCount === 1 ? "thing needs" : "things need"} you above. Everything else is quiet — new activity will land here as it arrives.`}
        </CardDescription>
      </CardHeader>
    </Card>
  );
}
