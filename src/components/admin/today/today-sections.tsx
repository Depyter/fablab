// Today page secondary sections: delivery failures (loud, red, no fake
// retry buttons — workers retry automatically and dead-letter after 5
// attempts), files attention, and the quiet-log footer summary.
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { relativeLabel } from "@/components/admin/shared/format";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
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
    <li className="min-w-0 px-4 py-3.5 sm:px-5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="font-mono text-[13px] font-medium break-all">
          {title}
        </span>
        <span className="text-sm text-muted-foreground">{meta}</span>
      </div>
      {error ? (
        <p className="mt-0.5 truncate text-sm text-destructive">{error}</p>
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
    <section
      id="today-delivery"
      aria-label="Delivery issues"
      className="min-w-0 scroll-mt-24"
    >
      <Card className="gap-0 overflow-hidden rounded-2xl border-destructive/40 py-0">
        <CardHeader className="px-4 pt-5 pb-4 sm:px-5">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 className="text-base font-medium tracking-tight text-destructive">
              Delivery issues
            </h2>
            <p className="font-mono text-[11px] tracking-wide text-muted-foreground tabular-nums">
              {total} dead-lettered / failing
              {failures.countsCapped ? " (recent window)" : ""}
            </p>
          </div>
          <CardDescription className="mt-1">
            Background deliveries need attention. These retry automatically —
            outbox events every 30 seconds, notifications, reminders and
            webhooks every minute — and dead-letter after 5 attempts.
            Dead-lettered items stay put until the underlying fault is fixed;
            there is no manual retry.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          <ul className="divide-y divide-border border-t border-border">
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
        </CardContent>
      </Card>
    </section>
  );
}

export function FilesAttentionSection({ files }: { files: FilesAttention }) {
  if (files.flaggedCount === 0 && files.pendingCount === 0) return null;
  return (
    <section
      id="today-files"
      aria-label="Files attention"
      className="min-w-0 scroll-mt-24"
    >
      <Card className="gap-0 rounded-2xl py-0">
        <CardContent className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-4 sm:px-5">
          <div className="min-w-0 flex-1 basis-64">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h2 className="text-base font-medium tracking-tight">
                Files attention
              </h2>
              <span className="font-mono text-[11px] tracking-wide text-muted-foreground tabular-nums">
                {files.flaggedCount} flagged · {files.pendingCount} pending
                {files.countsCapped ? " (recent window)" : ""}
              </span>
            </div>
            <p className="mt-1 text-sm">
              {files.flaggedCount > 0 ? (
                <>
                  <span className="font-medium text-destructive">
                    Flagged files
                  </span>{" "}
                  can&apos;t be claimed or served until reviewed.
                </>
              ) : (
                "No flagged files."
              )}{" "}
              {files.pendingCount > 0
                ? "Files are still pending moderation."
                : null}
            </p>
          </div>
          <div className="shrink-0">
            <Button variant="outline" asChild>
              <Link to="/admin/files">
                Review files
                <ArrowRight />
              </Link>
            </Button>
          </div>
        </CardContent>
      </Card>
    </section>
  );
}

export function QuietLogCard() {
  // Number-free footer: waiting counts are stated once, in the
  // "Needs a person" card header above.
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1">
      <span className="font-mono text-[11px] font-medium tracking-widest text-muted-foreground uppercase">
        Quiet log
      </span>
      <p className="text-sm text-muted-foreground">
        Everything else is quiet — new activity will appear here.
      </p>
    </div>
  );
}
