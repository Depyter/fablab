import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { BookingTypeBadge } from "@/components/admin/shared/badges";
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

const DISPLAY_LIMIT = 10;

type BookingRow = {
  _id: string;
  title: string;
  kind: string;
  status: string;
  totalCents: number;
  totalPaidCents: number;
  _creationTime: number;
};

function StatusPill({ status }: { status: string }) {
  if (status === "completed")
    return <Badge variant="secondary">Completed</Badge>;
  if (status === "approved") return <Badge variant="success">Approved</Badge>;
  if (status === "pending") return <Badge variant="default">Pending</Badge>;
  return <Badge variant="secondary">{status}</Badge>;
}

export function AttentionList() {
  const approvedQuery = useQuery(
    convexQuery(api.bookings.bookings.listBookings, { status: "approved" }),
  );
  const pendingQuery = useQuery(
    convexQuery(api.bookings.bookings.listBookings, { status: "pending" }),
  );
  const completedQuery = useQuery(
    convexQuery(api.bookings.bookings.listBookings, { status: "completed" }),
  );

  const isPending =
    approvedQuery.isPending ||
    pendingQuery.isPending ||
    completedQuery.isPending;
  const error =
    approvedQuery.isError || pendingQuery.isError || completedQuery.isError
      ? (approvedQuery.error ?? pendingQuery.error ?? completedQuery.error)
      : null;
  // listBookings caps each status at its newest 200 rows.
  const anyListCapped =
    (approvedQuery.data?.length ?? 0) >= 200 ||
    (pendingQuery.data?.length ?? 0) >= 200 ||
    (completedQuery.data?.length ?? 0) >= 200;

  const byId = new Map<string, BookingRow>();
  for (const row of [
    ...(approvedQuery.data ?? []),
    ...(pendingQuery.data ?? []),
    ...(completedQuery.data ?? []),
  ]) {
    byId.set(row._id, row as BookingRow);
  }
  const withDue = [...byId.values()]
    .map((booking) => ({
      booking,
      dueCents: booking.totalCents - booking.totalPaidCents,
    }))
    .filter((entry) => entry.dueCents > 0)
    .sort(
      (a, b) =>
        b.dueCents - a.dueCents ||
        b.booking._creationTime - a.booking._creationTime,
    );
  const shown = withDue.slice(0, DISPLAY_LIMIT);
  const totalDueCents = withDue.reduce((sum, e) => sum + e.dueCents, 0);

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle className="text-base font-medium tracking-tight">
          Outstanding (confirmed basis)
        </CardTitle>
        <CardDescription>
          {isPending
            ? "Loading open bookings…"
            : withDue.length === 0
              ? "No pending, approved or completed booking has an outstanding balance."
              : `${withDue.length} booking${withDue.length === 1 ? "" : "s"} · ${formatPHP(totalDueCents)} outstanding`}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-1">
        {isPending ? (
          <div className="grid gap-3">
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
          </div>
        ) : error ? (
          <p className="text-sm text-destructive">{errorMessage(error)}</p>
        ) : shown.length === 0 ? (
          <p className="py-4 text-sm text-muted-foreground">
            Nothing needs money attention right now — every pending, approved
            and completed booking is fully paid on a confirmed basis.
          </p>
        ) : (
          <>
            {shown.map(({ booking, dueCents }) => (
              <Link
                key={booking._id}
                to="/admin/bookings/$bookingId"
                params={{ bookingId: booking._id }}
                className="group flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg px-2 py-2.5 transition-colors hover:bg-muted/60"
              >
                <span className="min-w-0 flex-1 basis-44 font-medium group-hover:underline">
                  {booking.title}
                </span>
                <span className="shrink-0">
                  <BookingTypeBadge kind={booking.kind} />
                </span>
                <span className="shrink-0">
                  <StatusPill status={booking.status} />
                </span>
                <span className="shrink-0 text-sm whitespace-nowrap text-muted-foreground">
                  Due{" "}
                  <span className="font-medium text-foreground tabular-nums">
                    {formatPHP(dueCents)}
                  </span>
                </span>
                <ArrowRight className="size-4 shrink-0 text-muted-foreground" />
              </Link>
            ))}
            {withDue.length > shown.length ? (
              <p className="px-2 pt-1 text-xs text-muted-foreground">
                +{withDue.length - shown.length} more with a balance due — open
                the bookings page to see all.
              </p>
            ) : null}
          </>
        )}
        {anyListCapped ? (
          <p className="px-2 pt-2 text-xs text-muted-foreground">
            Showing newest 200 per status — totals may be partial.
          </p>
        ) : null}
        <p className="px-2 pt-2 text-xs text-muted-foreground">
          Confirmed basis only — unverified payments may reduce these balances
          once confirmed. Payment intents settle automatically through their
          provider; there is no manual settle action here.
        </p>
      </CardContent>
    </Card>
  );
}
