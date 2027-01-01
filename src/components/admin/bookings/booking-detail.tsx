// Booking detail ("Booking 360"): header, money, actions, lines, and timeline.
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type { ReactNode } from "react";
import { BookingActions } from "@/components/admin/bookings/booking-actions";
import { BookingLinesTable } from "@/components/admin/bookings/booking-lines-table";
import { BookingMoneyCard } from "@/components/admin/bookings/booking-money-card";
import { BookingPaymentsList } from "@/components/admin/bookings/booking-payments-list";
import { getOutboxDeliveryState } from "@/components/admin/bookings/ui-helpers";
import { FileAttachmentGallery } from "@/components/admin/shared/attachments";
import {
  BookingStatusPill,
  BookingTypeBadge,
} from "@/components/admin/shared/badges";
import { DetailItem } from "@/components/admin/shared/detail-item";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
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

const KIND_LABELS: Record<string, string> = {
  service_job: "Service job",
  event: "Event booking",
  resource_booking: "Resource booking",
};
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
function SectionCard({
  title,
  description,
  children,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <h2 className="text-base font-semibold tracking-tight">{title}</h2>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}
export function BookingDetail({
  bookingId,
  inPeek = false,
}: {
  bookingId: Id<"bookings">;
  /** Rendered inside the Today side-peek sheet: hide the page back-link. */
  inPeek?: boolean;
}) {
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
        {inPeek ? null : <Skeleton className="h-6 w-32" />}
        <Skeleton className="h-10 w-72" />
        <Skeleton className="h-40 rounded-2xl" />
        <Skeleton className="h-64 rounded-2xl" />
        <Skeleton className="h-48 rounded-2xl" />
      </div>
    );
  }
  if (detailQuery.isError) {
    return (
      <div className="grid gap-4">
        {inPeek ? null : <BackLink />}
        <ErrorState
          title="Couldn’t load this booking"
          message={cleanErrorMessage(detailQuery.error)}
          onRetry={() => void detailQuery.refetch()}
        />
      </div>
    );
  }
  const detail = detailQuery.data;
  const unverifiedCents = detail.payments.reduce(
    (sum, payment) =>
      payment.kind === "payment" && payment.status === "unverified"
        ? sum + payment.amountCents
        : sum,
    0,
  );
  const dueCents = detail.totalCents - detail.totalPaidCents;
  const canConfirmPayments = !["cancelled", "rejected", "claimed"].includes(
    detail.status,
  );
  const bookingEvents = (eventsQuery.data ?? []).filter(
    (event) =>
      event.aggregateType === "booking" &&
      event.aggregateId === String(bookingId),
  );
  const windowText =
    detail.bookingStartTime !== null && detail.bookingEndTime !== null
      ? `${formatDateTime(detail.bookingStartTime)} – ${formatDateTime(detail.bookingEndTime)}`
      : "—";
  const detailItems: Array<[string, ReactNode, string?]> = [
    [
      "Participant",
      <>
        {detail.client.name}
        {detail.client.email ? (
          <span className="block text-sm font-normal text-muted-foreground break-all">
            {detail.client.email}
          </span>
        ) : null}
      </>,
    ],
    ["Assignee", detail.assignedMaker?.name ?? "Unassigned"],
    ["Event type", detail.eventType?.name ?? detail.service?.name ?? "—"],
    [
      "Kind",
      Object.hasOwn(KIND_LABELS, detail.kind)
        ? (KIND_LABELS[detail.kind] ?? "Resource booking")
        : "Resource booking",
    ],
    ["Window", windowText, "sm:col-span-2"],
    ["Created", formatDateTime(detail.createdAt)],
  ];
  return (
    <div className="grid gap-6">
      <div className="grid gap-3">
        {inPeek ? null : <BackLink />}
        <header className="grid gap-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <h1 className="text-[1.625rem] leading-tight font-medium tracking-tight sm:text-[1.875rem]">
              {detail.title}
            </h1>
            <BookingTypeBadge kind={detail.kind} />
            <BookingStatusPill status={detail.status} />
            {detail.truncated ? (
              <Badge variant="secondary">Partial details</Badge>
            ) : null}
          </div>
          <p className="text-[13px] text-muted-foreground tabular-nums">
            Created {formatDateTime(detail.createdAt)}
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
      >
        <BookingActions
          embedded
          bookingId={bookingId}
          kind={detail.kind}
          status={detail.status}
          participantProfileId={detail.participantProfileId}
          assignedStaffProfileId={detail.assignedStaffProfileId}
          dueCents={dueCents}
          unverifiedCents={unverifiedCents}
        />
      </BookingMoneyCard>
      <SectionCard title="Details">
        <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
          {detailItems.map(([label, value, className]) => (
            <DetailItem
              key={label}
              label={label}
              value={value}
              className={className}
            />
          ))}
        </dl>
      </SectionCard>
      <BookingLinesTable lines={detail.lines} />
      <BookingPaymentsList
        payments={detail.payments}
        canConfirm={canConfirmPayments}
        bookingStatus={detail.status}
      />
      <SectionCard
        title="Files & attachments"
        description="Uploads attached to this booking, resolved through the files gateway."
      >
        {detail.files.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No files attached to this booking.
          </p>
        ) : (
          <FileAttachmentGallery files={detail.files} />
        )}
      </SectionCard>
      <SectionCard
        title="Timeline"
        description="Automated booking and system events for this booking, newest first."
      >
        {eventsQuery.isPending ? (
          <div className="grid gap-3 px-5 py-4">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-4 w-64" />
          </div>
        ) : eventsQuery.isError ? (
          <ErrorState
            title="Couldn’t load timeline events"
            message={cleanErrorMessage(eventsQuery.error)}
            onRetry={() => void eventsQuery.refetch()}
            className="m-4"
          />
        ) : bookingEvents.length === 0 ? (
          <p className="px-5 py-6 text-sm text-muted-foreground">
            No system events recorded for this booking yet.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {bookingEvents.map((event) => {
              const deliveryState = getOutboxDeliveryState(event);
              return (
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
                  {deliveryState === "dead_letter" ? (
                    <Badge variant="destructive">Dead-lettered</Badge>
                  ) : deliveryState === "pending" ? (
                    <Badge variant="outline">Waiting to run</Badge>
                  ) : null}
                  {event.lastError ? (
                    <span className="w-full text-sm wrap-break-word text-destructive">
                      {event.lastError}
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {(eventsQuery.data?.length ?? 0) >= 100 ? (
          <p className="border-t border-border px-5 py-3 text-sm text-muted-foreground">
            Showing newest 100 organization events — older entries may not
            appear.
          </p>
        ) : null}
      </SectionCard>
    </div>
  );
}
