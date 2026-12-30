import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { formatPHP, plural } from "@/components/admin/shared/format";
import { ErrorState } from "@/components/admin/shared/states";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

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
const KPI_KEYS = ["revenue", "bookings", "occurrences", "feedback"] as const;
type KpiCardProps = { label: string; value: string; sub: string };
type BreakdownProps = {
  title: string;
  items: Array<readonly [string, number]>;
};
function KpiCard({ label, value, sub }: KpiCardProps) {
  return (
    <Card size="sm">
      <CardHeader>
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
      </CardHeader>
      <CardContent>
        <p className="text-2xl font-semibold tracking-tight tabular-nums">
          {value}
        </p>
        <p className="text-xs text-muted-foreground">{sub}</p>
      </CardContent>
    </Card>
  );
}
function Breakdown({ title, items }: BreakdownProps) {
  return (
    <div className="grid gap-2">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      <div className="flex flex-wrap gap-1.5">
        {items.map(([label, value]) => (
          <Badge key={label} variant="outline">
            {label}
            <span className="tabular-nums">{value}</span>
          </Badge>
        ))}
      </div>
    </div>
  );
}
export function KpiCards() {
  const summaryQuery = useQuery(
    convexQuery(api.reporting.exports.getOrgAnalyticsSummary, {}),
  );
  if (summaryQuery.isPending) {
    return (
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {KPI_KEYS.map((key) => (
          <Skeleton key={key} className="h-28 w-full" />
        ))}
      </div>
    );
  }
  if (summaryQuery.isError) {
    return (
      <ErrorState
        title="Couldn’t load the money summary"
        message={cleanErrorMessage(summaryQuery.error)}
        onRetry={() => void summaryQuery.refetch()}
      />
    );
  }
  const summary = summaryQuery.data;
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
          sub={plural(summary.activeRegistrations, "active registration")}
        />
        <KpiCard
          label="Feedback"
          value={
            summary.averageFeedbackRating === null
              ? "—"
              : `${summary.averageFeedbackRating.toFixed(1)} / 5`
          }
          sub={plural(summary.feedbackCount, "response")}
        />
      </div>
      <Card size="sm">
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight">
              Breakdown
            </h2>
            {summary.truncated ? (
              <Badge variant="outline">Partial totals</Badge>
            ) : null}
          </div>
          <CardDescription>
            {summary.openPaymentIntents > 0
              ? `${plural(summary.openPaymentIntents, "open payment intent")} awaiting action.`
              : "No open payment intents."}
            {summary.truncated
              ? " Some figures are capped at 2,000 rows and may be partial."
              : ""}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Breakdown
            title="Bookings by status"
            items={BOOKING_STATUS_LABELS.map(([status, label]) => [
              label,
              summary.bookingsByStatus[status],
            ])}
          />
          <Breakdown
            title="Notifications by status"
            items={NOTIFICATION_STATUS_LABELS.map(([status, label]) => [
              label,
              summary.notificationsByStatus[status],
            ])}
          />
        </CardContent>
      </Card>
    </div>
  );
}
