import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { formatPHP } from "@/components/admin/shared/format";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage } from "./errors";

const BOOKING_STATUS_LABELS = [
  ["pending", "Pending"],
  ["approved", "Approved"],
  ["paid", "Paid"],
  ["completed", "Completed"],
  ["cancelled", "Cancelled"],
  ["rejected", "Rejected"],
  ["claimed", "Claimed"],
] as const;

const NOTIFICATION_STATUS_LABELS = [
  ["pending", "Pending"],
  ["sent", "Sent"],
  ["deadLetter", "Dead letter"],
  ["cancelled", "Cancelled"],
] as const;

function KpiCard({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub: string;
}) {
  return (
    <Card size="sm">
      <CardHeader>
        <p className="font-mono text-[11px] font-medium tracking-widest text-muted-foreground uppercase">
          {label}
        </p>
      </CardHeader>
      <CardContent className="grid gap-1">
        <p className="text-2xl font-medium tracking-tight tabular-nums">
          {value}
        </p>
        <p className="text-xs text-muted-foreground">{sub}</p>
      </CardContent>
    </Card>
  );
}

export function KpiCards() {
  const summaryQuery = useQuery(
    convexQuery(api.reporting.exports.getOrgAnalyticsSummary, {}),
  );
  const summary = summaryQuery.data;

  if (summaryQuery.isPending) {
    return (
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {["revenue", "bookings", "occurrences", "feedback"].map((key) => (
          <Skeleton key={key} className="h-28 w-full" />
        ))}
      </div>
    );
  }

  if (summaryQuery.isError || !summary) {
    return (
      <Card className="border-destructive/30">
        <CardContent className="py-2">
          <p className="text-sm text-destructive">
            {summaryQuery.isError
              ? errorMessage(summaryQuery.error)
              : "Analytics summary unavailable."}
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard
          label="Revenue (net)"
          value={formatPHP(summary.totalRevenueCents)}
          sub={`Recorded ${formatPHP(summary.recordedPaymentsCents)} · Refunds ${formatPHP(summary.refundsCents)}`}
        />
        <KpiCard
          label="Bookings"
          value={String(summary.totalBookings)}
          sub={`${summary.bookingsByStatus.pending} pending · ${summary.bookingsByStatus.approved} approved · ${summary.bookingsByStatus.paid} paid`}
        />
        <KpiCard
          label="Upcoming occurrences"
          value={String(summary.upcomingScheduledOccurrences)}
          sub={`${summary.activeRegistrations} active registrations`}
        />
        <KpiCard
          label="Feedback"
          value={
            summary.averageFeedbackRating === null
              ? "—"
              : `${summary.averageFeedbackRating.toFixed(1)} / 5`
          }
          sub={`${summary.feedbackCount} response${summary.feedbackCount === 1 ? "" : "s"}`}
        />
      </div>

      <Card size="sm">
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base font-medium tracking-tight">
              Breakdown
            </CardTitle>
            {summary.truncated ? (
              <Badge variant="warning">Partial totals</Badge>
            ) : null}
          </div>
          <CardDescription>
            {summary.openPaymentIntents > 0
              ? `${summary.openPaymentIntents} open payment intent${summary.openPaymentIntents === 1 ? "" : "s"} awaiting action.`
              : "No open payment intents."}
            {summary.truncated
              ? " Some figures are capped at 2,000 rows and may be partial."
              : ""}
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <div className="grid gap-2">
            <p className="font-mono text-[11px] font-medium tracking-widest text-muted-foreground uppercase">
              Bookings by status
            </p>
            <div className="flex flex-wrap gap-1.5">
              {BOOKING_STATUS_LABELS.map(([status, label]) => (
                <Badge key={status} variant="outline">
                  {label}
                  <span className="tabular-nums">
                    {summary.bookingsByStatus[status]}
                  </span>
                </Badge>
              ))}
            </div>
          </div>
          <div className="grid gap-2">
            <p className="font-mono text-[11px] font-medium tracking-widest text-muted-foreground uppercase">
              Notifications by status
            </p>
            <div className="flex flex-wrap gap-1.5">
              {NOTIFICATION_STATUS_LABELS.map(([status, label]) => (
                <Badge key={status} variant="outline">
                  {label}
                  <span className="tabular-nums">
                    {summary.notificationsByStatus[status]}
                  </span>
                </Badge>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
