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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

function MetaItem({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid gap-0.5">
      <dt className="font-mono text-[11px] tracking-wide text-muted-foreground">
        {label.toUpperCase()}
      </dt>
      <dd className="text-sm font-medium">{children}</dd>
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
        <Skeleton className="h-8 w-56" />
        <Skeleton className="h-40 rounded-2xl" />
        <Skeleton className="h-64 rounded-2xl" />
        <Skeleton className="h-48 rounded-2xl" />
      </div>
    );
  }

  if (detailQuery.isError || !detailQuery.data) {
    return (
      <div className="grid gap-6">
        <Button variant="ghost" size="sm" className="w-fit" asChild>
          <Link to="/admin/bookings">
            <ArrowLeft /> Bookings
          </Link>
        </Button>
        <Card className="rounded-2xl border-destructive/40">
          <CardContent className="grid gap-3 px-4 py-6">
            <p className="font-medium text-destructive">
              Couldn&apos;t load this booking.
            </p>
            <p className="text-sm text-muted-foreground">
              {detailQuery.error instanceof Error
                ? detailQuery.error.message
                : "It may have been removed, or you may not have access to it."}
            </p>
            <div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  void detailQuery.refetch();
                }}
              >
                Try again
              </Button>
            </div>
          </CardContent>
        </Card>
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
        <Button variant="ghost" size="sm" className="w-fit px-0" asChild>
          <Link to="/admin/bookings">
            <ArrowLeft /> All bookings
          </Link>
        </Button>
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-medium tracking-tight">
            {detail.title}
          </h1>
          <BookingTypeBadge kind={detail.kind} />
          <BookingStatusPill status={detail.status} />
        </div>
        <p className="font-mono text-[11px] tracking-widest text-muted-foreground">
          BOOKING · {String(bookingId).slice(0, 8).toUpperCase()} · CREATED{" "}
          {formatDateTime(detail.createdAt).toUpperCase()}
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
      </div>

      <BookingMoneyCard
        totalCents={detail.totalCents}
        totalPaidCents={detail.totalPaidCents}
        unverifiedCents={unverifiedCents}
      />

      <Card className="rounded-2xl">
        <CardContent className="px-4 py-4">
          <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
            <MetaItem label="Participant">
              {detail.client.name}
              {detail.client.email ? (
                <span className="block text-xs font-normal text-muted-foreground">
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
            <MetaItem label="Window">{windowText}</MetaItem>
            <MetaItem label="Created">
              {formatDateTime(detail.createdAt)}
            </MetaItem>
            <MetaItem label="Kind">
              {detail.kind === "service_job"
                ? "Service job"
                : detail.kind === "event"
                  ? "Event booking"
                  : "Resource booking"}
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

      <Card className="rounded-2xl">
        <CardHeader>
          <CardTitle className="text-base font-medium">
            Files &amp; attachments
          </CardTitle>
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
            <ul className="grid gap-2">
              {detail.files.map((file) => (
                <li
                  key={file.fileId}
                  className="flex min-w-0 items-baseline gap-3"
                >
                  <a
                    href={file.url}
                    target="_blank"
                    rel="noreferrer"
                    className="min-w-0 truncate font-medium text-primary underline-offset-4 hover:underline"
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

      <Card className="rounded-2xl">
        <CardHeader>
          <CardTitle className="text-base font-medium">Timeline</CardTitle>
          <CardDescription>
            System (outbox) events for this booking, newest first.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {eventsQuery.isPending ? (
            <div className="grid gap-3 px-4 py-4">
              <Skeleton className="h-4 w-48" />
              <Skeleton className="h-4 w-64" />
            </div>
          ) : bookingEvents.length === 0 ? (
            <p className="px-4 py-6 text-sm text-muted-foreground">
              No system events recorded for this booking yet.
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {bookingEvents.map((event) => (
                <li
                  key={event._id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3"
                >
                  <span className="font-mono text-xs font-medium">
                    {event.eventType}
                  </span>
                  <span className="text-sm text-muted-foreground">
                    {formatDateTime(event._creationTime)}
                  </span>
                  {event.attempts > 1 ? (
                    <Badge variant="secondary">{event.attempts} attempts</Badge>
                  ) : null}
                  {event.consumedAt === 0 && event.attempts >= 5 ? (
                    <Badge variant="inverse">Dead-lettered</Badge>
                  ) : event.consumedAt === 0 ? (
                    <Badge variant="warning">Waiting to run</Badge>
                  ) : null}
                  {event.lastError ? (
                    <span className="w-full truncate text-sm text-destructive">
                      {event.lastError}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {(eventsQuery.data?.length ?? 0) >= 100 ? (
            <p className="border-t border-border px-4 py-3 text-sm text-muted-foreground">
              Showing newest 100 organization events — older entries may not
              appear.
            </p>
          ) : null}
          <p className="border-t border-border px-4 py-3 text-sm text-muted-foreground">
            Gap: the timeline shows outbox system events only. Staff actions
            also write audit rows, but there is no per-booking audit query yet.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
