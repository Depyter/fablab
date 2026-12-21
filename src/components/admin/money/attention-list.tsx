import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { BookingTypeBadge } from "@/components/admin/shared/badges";
import { formatPHP } from "@/components/admin/shared/format";
import { ErrorState } from "@/components/admin/shared/states";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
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
  if (status === "approved")
    return (
      <Badge
        variant="outline"
        className="border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300"
      >
        Approved
      </Badge>
    );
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
        <h2 className="text-base font-semibold tracking-tight">
          Outstanding balances
        </h2>
        <CardDescription>
          {isPending
            ? "Loading open bookings…"
            : withDue.length === 0
              ? "No pending, approved or completed booking has an outstanding balance."
              : `Confirmed basis · ${withDue.length} booking${withDue.length === 1 ? "" : "s"} · ${formatPHP(totalDueCents)} outstanding`}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-1">
        {isPending ? (
          <div className="grid gap-3">
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
          </div>
        ) : error ? (
          <ErrorState
            title="Couldn’t load outstanding balances"
            message={errorMessage(error)}
            onRetry={() => {
              void approvedQuery.refetch();
              void pendingQuery.refetch();
              void completedQuery.refetch();
            }}
          />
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
                className="group -mx-2 flex min-h-11 items-center gap-3 rounded-xl px-2 py-2.5 transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span className="min-w-0 flex-1">
                  <span className="block font-medium break-words group-hover:underline">
                    {booking.title}
                  </span>
                  <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <BookingTypeBadge kind={booking.kind} />
                    <StatusPill status={booking.status} />
                  </span>
                </span>
                <span className="shrink-0 text-right text-xs text-muted-foreground">
                  Due
                  <span className="block text-sm font-semibold text-foreground tabular-nums">
                    {formatPHP(dueCents)}
                  </span>
                </span>
                <ArrowRight
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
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
