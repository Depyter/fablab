// Booking detail ("Booking 360"): header, money equation, meta grid,
// legal actions, frozen lines, payments, attachments, and the outbox
// timeline for this booking.

import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import { BookingActions } from "@/components/admin/bookings/booking-actions";
import { BookingLinesTable } from "@/components/admin/bookings/booking-lines-table";
import { BookingMoneyCard } from "@/components/admin/bookings/booking-money-card";
import { BookingPaymentsList } from "@/components/admin/bookings/booking-payments-list";
import {
  BookingStatusPill,
  BookingTypeBadge,
} from "@/components/admin/shared/badges";
import { formatDateTime } from "@/components/admin/shared/format";
import { ErrorState } from "@/components/admin/shared/states";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

function BackLink() {
  return (
    <Link
      to="/admin/bookings"
      className="inline-flex min-h-11 w-fit items-center gap-1.5 rounded-full px-2 -ml-2 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-none sm:min-h-9"
    >
      <ArrowLeft aria-hidden="true" className="size-4" />
      All bookings
    </Link>
  );
}

function MetaItem({
  label,
  children,
  className,
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={className ?? "grid gap-0.5"}>
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium break-words">{children}</dd>
    </div>
  );
}

export function BookingDetail({ bookingId }: { bookingId: Id<"bookings"> }) {
  const detailQuery = useQuery(
    convexQuery(api.bookings.queries.getBookingDetails, { bookingId }),
  );
  const eventsQuery = useQuery({
    ...convexQuery(api.bookings.outbox.listDomainEvents, {}),
    retry: false,
  });

  if (detailQuery.isPending) {
    return (
      <div className="grid gap-6">
        <Skeleton className="h-6 w-32" />
        <Skeleton className="h-10 w-72" />
        <Skeleton className="h-40 rounded-2xl" />
        <Skeleton className="h-64 rounded-2xl" />
        <Skeleton className="h-48 rounded-2xl" />
      </div>
    );
  }

  if (detailQuery.isError || !detailQuery.data) {
    return (
      <div className="grid gap-4">
        <BackLink />
        <ErrorState
          title="Couldn’t load this booking"
          message={
            detailQuery.error instanceof Error
              ? detailQuery.error.message
              : "It may have been removed, or you may not have access to it."
          }
          onRetry={() => void detailQuery.refetch()}
        />
      </div>
    );
  }

  const detail = detailQuery.data;
  const unverifiedCents = detail.payments
    .filter(
      (payment) =>
        payment.kind === "payment" && payment.status === "unverified",
    )
    .reduce((sum, payment) => sum + payment.amountCents, 0);
  const dueCents = detail.totalCents - detail.totalPaidCents;
  const canConfirmPayments =
    detail.status !== "cancelled" &&
    detail.status !== "rejected" &&
    detail.status !== "claimed";

  const bookingEvents = (eventsQuery.data ?? []).filter(
    (event) =>
      event.aggregateType === "booking" &&
      event.aggregateId === String(bookingId),
  );

  const windowText =
    detail.bookingStartTime !== null && detail.bookingEndTime !== null
      ? `${formatDateTime(detail.bookingStartTime)} – ${formatDateTime(detail.bookingEndTime)}`
      : "—";

  return (
    <div className="grid gap-6">
      <div className="grid gap-3">
        <BackLink />
        <header className="grid gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <h1 className="text-[1.625rem] leading-tight font-medium tracking-tight sm:text-[1.875rem]">
              {detail.title}
            </h1>
            <BookingTypeBadge kind={detail.kind} />
            <BookingStatusPill status={detail.status} />
          </div>
          <p className="text-[13px] text-muted-foreground tabular-nums">
            Booking {String(bookingId).slice(0, 8)} · Created{" "}
            {formatDateTime(detail.createdAt)}
          </p>
          {detail.description ? (
            <p className="max-w-3xl text-sm text-muted-foreground">
              {detail.description}
            </p>
          ) : null}
          {detail.notes ? (
            <p className="max-w-3xl text-sm text-muted-foreground">
              <span className="font-medium text-foreground">Notes · </span>
              {detail.notes}
            </p>
          ) : null}
        </header>
      </div>

      <BookingMoneyCard
        totalCents={detail.totalCents}
        totalPaidCents={detail.totalPaidCents}
        unverifiedCents={unverifiedCents}
      />

      <Card>
        <CardHeader>
          <h2 className="text-base font-semibold tracking-tight">Details</h2>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
            <MetaItem label="Participant">
              {detail.client.name}
              {detail.client.email ? (
                <span className="block text-sm font-normal text-muted-foreground break-all">
                  {detail.client.email}
                </span>
              ) : null}
            </MetaItem>
            <MetaItem label="Assignee">
              {detail.assignedMaker?.name ?? "Unassigned"}
            </MetaItem>
            <MetaItem label="Event type">
              {detail.eventType?.name ?? detail.service?.name ?? "—"}
            </MetaItem>
            <MetaItem label="Kind">
              {detail.kind === "service_job"
                ? "Service job"
                : detail.kind === "event"
                  ? "Event booking"
                  : "Resource booking"}
            </MetaItem>
            <MetaItem label="Window" className="sm:col-span-2">
              {windowText}
            </MetaItem>
            <MetaItem label="Created">
              {formatDateTime(detail.createdAt)}
            </MetaItem>
          </dl>
        </CardContent>
      </Card>

      <BookingActions
        bookingId={bookingId}
        kind={detail.kind}
        status={detail.status}
        participantProfileId={detail.participantProfileId}
        assignedStaffProfileId={detail.assignedStaffProfileId}
        dueCents={dueCents}
        unverifiedCents={unverifiedCents}
      />

      <BookingLinesTable lines={detail.lines} />

      <BookingPaymentsList
        payments={detail.payments}
        canConfirm={canConfirmPayments}
        bookingStatus={detail.status}
      />

      <Card>
        <CardHeader>
          <h2 className="text-base font-semibold tracking-tight">
            Files &amp; attachments
          </h2>
          <CardDescription>
            Uploads attached to this booking, resolved through the files
            gateway.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {detail.files.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No files attached to this booking.
            </p>
          ) : (
            <ul className="grid gap-2.5">
              {detail.files.map((file) => (
                <li
                  key={file.fileId}
                  className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5"
                >
                  <a
                    href={file.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex min-h-11 items-center font-medium break-all text-primary underline-offset-4 hover:underline sm:min-h-6"
                  >
                    {file.originalName}
                  </a>
                  <span className="shrink-0 text-sm text-muted-foreground">
                    {file.mimeType}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <h2 className="text-base font-semibold tracking-tight">Timeline</h2>
          <CardDescription>
            System (outbox) events for this booking, newest first.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {eventsQuery.isPending ? (
            <div className="grid gap-3 px-5 py-4">
              <Skeleton className="h-4 w-48" />
              <Skeleton className="h-4 w-64" />
            </div>
          ) : bookingEvents.length === 0 ? (
            <p className="px-5 py-6 text-sm text-muted-foreground">
              No system events recorded for this booking yet.
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {bookingEvents.map((event) => (
                <li
                  key={event._id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 py-3"
                >
                  <span className="font-mono text-xs font-medium">
                    {event.eventType}
                  </span>
                  <span className="text-sm text-muted-foreground tabular-nums">
                    {formatDateTime(event._creationTime)}
                  </span>
                  {event.attempts > 1 ? (
                    <Badge variant="secondary">{event.attempts} attempts</Badge>
                  ) : null}
                  {event.consumedAt === 0 && event.attempts >= 5 ? (
                    <Badge variant="default">Dead-lettered</Badge>
                  ) : event.consumedAt === 0 ? (
                    <Badge
                      variant="outline"
                      className="border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300"
                    >
                      Waiting to run
                    </Badge>
                  ) : null}
                  {event.lastError ? (
                    <span className="w-full text-sm break-words text-destructive">
                      {event.lastError}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {(eventsQuery.data?.length ?? 0) >= 100 ? (
            <p className="border-t border-border px-5 py-3 text-sm text-muted-foreground">
              Showing newest 100 organization events — older entries may not
              appear.
            </p>
          ) : null}
          <p className="border-t border-border px-5 py-3 text-sm text-muted-foreground">
            Gap: the timeline shows outbox system events only. Staff actions
            also write audit rows, but there is no per-booking audit query yet.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
