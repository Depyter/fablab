// Today inbox: everything waiting on a person, in the reference
// layout anatomy — quiet header (total waiting stated once in the
// subtitle), a flat day-timeline band of today's scheduled sessions,
// the Waiting / Files & delivery summary card row, a flat
// "Needs a person" list (the only place rows are actionable), and a
// flat quiet-log footer. Every actionable row offers exactly one
// next legal action.

import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMutation } from "convex/react";
import {
  ArrowRight,
  ChevronRight,
  LoaderCircle,
  TriangleAlert,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { BookingTypeBadge } from "@/components/admin/shared/badges";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import {
  expiresLabel,
  formatPHP,
  isSameLocalDay,
  relativeLabel,
  waitingLabel,
} from "@/components/admin/shared/format";
import {
  DayTimelineBand,
  FilesDeliveryCard,
  QuietLogSection,
  WaitingSummaryCard,
} from "@/components/admin/today/today-sections";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

function InboxRow({
  title,
  meta,
  pill,
  children,
  action,
}: {
  title: string;
  meta: string;
  pill?: React.ReactNode;
  children?: React.ReactNode;
  action: React.ReactNode;
}) {
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-border py-3.5">
      <div className="min-w-0 flex-1 basis-52">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className="min-w-0 truncate text-[15px] font-semibold">{title}</p>
          {pill}
        </div>
        <p className="truncate text-sm text-muted-foreground">{meta}</p>
        {children}
      </div>
      <div className="min-w-0">{action}</div>
    </li>
  );
}

function oldestLabel(since: number, now: number): string {
  const diffMs = Math.max(0, now - since);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function TodayInbox() {
  const queryClient = useQueryClient();
  const inboxQuery = useQuery(convexQuery(api.admin.inbox.getStaffInbox, {}));
  const occurrencesQuery = useQuery(
    convexQuery(api.events.occurrences.listUpcomingOccurrences, {
      limit: 100,
    }),
  );
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const currentProfileId = profileQuery.data?._id;
  const confirmPayment = useMutation(api.bookings.payments.confirmPayment);
  const approveRegistration = useMutation(
    api.events.registrations.approveRegistration,
  );
  const [busyId, setBusyId] = useState<string | null>(null);

  const invalidate = () => {
    void queryClient.invalidateQueries();
  };

  async function handleConfirmPayment(paymentId: string) {
    setBusyId(paymentId);
    try {
      await confirmPayment({ paymentId: paymentId as Id<"payments"> });
      toast.success("Payment confirmed");
      invalidate();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setBusyId(null);
    }
  }

  async function handleApproveRegistration(registrationId: string) {
    setBusyId(registrationId);
    try {
      await approveRegistration({
        registrationId: registrationId as Id<"registrations">,
      });
      toast.success("Registration approved");
      invalidate();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setBusyId(null);
    }
  }

  const data = inboxQuery.data;
  const waitingCount = data
    ? data.decisions.length +
      data.moneyToVerify.length +
      data.pendingApprovals.length +
      data.expiringIntents.length
    : 0;

  const now = Date.now();
  const dayLine = new Date().toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });

  const todayOccurrences = (occurrencesQuery.data ?? []).filter((occurrence) =>
    isSameLocalDay(occurrence.startsAt, new Date()),
  );

  const oldestWaitingSince = data
    ? Math.min(
        ...data.decisions.map((row) => row.waitingSince),
        ...data.moneyToVerify.map((row) => row.createdAt),
        ...data.pendingApprovals.map((row) => row.createdAt),
        Number.POSITIVE_INFINITY,
      )
    : Number.POSITIVE_INFINITY;
  const headerSubtitle = !data
    ? null
    : waitingCount === 0
      ? "Nothing waiting"
      : Number.isFinite(oldestWaitingSince)
        ? `${waitingCount} waiting · oldest ${oldestLabel(oldestWaitingSince, now)}`
        : `${waitingCount} waiting`;

  const approvalBlockedReason = (row: {
    participantId: string;
    occurrenceStatus: string | null;
    occurrenceStartsAt: number | null;
    eventTypeStatus: string | null;
  }): string | null => {
    if (currentProfileId && row.participantId === currentProfileId) {
      return "You can't approve your own registration.";
    }
    if (row.eventTypeStatus === null) return "Event unavailable";
    if (row.eventTypeStatus !== "active")
      return "This event is no longer active.";
    if (row.occurrenceStatus === null) return "This session is unavailable.";
    if (row.occurrenceStatus !== "scheduled")
      return "This session is no longer scheduled.";
    if (row.occurrenceStartsAt !== null && row.occurrenceStartsAt <= now)
      return "This session has already started.";
    return null;
  };

  const deliveryTotal = data
    ? data.deliveryFailures.domainEvents.count +
      data.deliveryFailures.webhooks.count +
      data.deliveryFailures.notifications.count
    : 0;

  return (
    <div className="grid gap-8">
      <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <h1 className="text-2xl font-semibold tracking-tight">Today</h1>
            <span className="font-mono text-xs tracking-wide text-muted-foreground tabular-nums">
              {dayLine}
            </span>
          </div>
          {headerSubtitle ? (
            <p className="mt-1 text-sm text-muted-foreground">
              {headerSubtitle}
            </p>
          ) : null}
        </div>
        <Button variant="outline" asChild className="shrink-0">
          <Link to="/admin/settings">Pause routine updates</Link>
        </Button>
      </header>

      {inboxQuery.isPending ? (
        <div aria-busy="true" className="grid gap-8">
          <span className="sr-only">Loading…</span>
          <Skeleton className="h-[104px] w-full rounded-xl" />
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
            <Skeleton className="h-44 w-full rounded-2xl" />
            <Skeleton className="h-44 w-full rounded-2xl" />
          </div>
          <div className="grid gap-3">
            <Skeleton className="h-5 w-40 max-w-full" />
            <Skeleton className="h-14 w-full rounded-xl" />
            <Skeleton className="h-14 w-full rounded-xl" />
            <Skeleton className="h-14 w-full rounded-xl" />
          </div>
        </div>
      ) : inboxQuery.isError || !data ? (
        <Card className="rounded-2xl border-destructive/40">
          <CardContent className="grid gap-3 px-5 py-6">
            <p className="flex items-center gap-2 font-medium text-destructive">
              <TriangleAlert className="size-4 shrink-0" />
              Couldn&apos;t load your inbox.
            </p>
            <p className="text-sm text-muted-foreground">
              {inboxQuery.error
                ? cleanErrorMessage(inboxQuery.error)
                : "The staff inbox is only available to FabLab staff, owners and admins."}
            </p>
            <div>
              <Button
                variant="outline"
                onClick={() => {
                  void inboxQuery.refetch();
                }}
              >
                Try again
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-8">
          <DayTimelineBand
            occurrences={todayOccurrences}
            isPending={occurrencesQuery.isPending}
            isError={occurrencesQuery.isError}
          />

          <div className="grid items-stretch gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
            <WaitingSummaryCard
              counts={{
                decisions: data.decisions.length,
                money: data.moneyToVerify.length,
                approvals: data.pendingApprovals.length,
                expiring: data.expiringIntents.length,
              }}
              total={waitingCount}
            />
            <FilesDeliveryCard
              files={data.filesAttention}
              deliveryTotal={deliveryTotal}
              deliveryCountsCapped={data.deliveryFailures.countsCapped ?? false}
            />
          </div>

          <section
            id="needs-person"
            aria-label="Needs a person"
            className="min-w-0 scroll-mt-24"
          >
            <div className="flex items-start justify-between gap-x-4 gap-y-2">
              <div className="min-w-0 flex-1">
                <h2 className="text-base font-semibold tracking-tight">
                  Needs a person
                </h2>
              </div>
              <Button variant="ghost" size="sm" asChild className="shrink-0">
                <Link to="/admin/bookings">
                  Details
                  <ChevronRight />
                </Link>
              </Button>
            </div>
            {waitingCount === 0 ? (
              <div className="mt-4 border-t border-border">
                <p className="border-b border-border py-4 text-sm text-muted-foreground">
                  Nothing needs you right now — new bookings, payments and
                  approvals will land here as they arrive.
                </p>
              </div>
            ) : (
              <ul className="mt-3 border-t border-border">
                {data.decisions.map((row) => (
                  <InboxRow
                    key={row.bookingId}
                    title={row.title}
                    meta={`${row.participantName} · ${waitingLabel(row.waitingSince)}`}
                    pill={<BookingTypeBadge kind={row.kind} />}
                    action={
                      <Button variant="outline" asChild>
                        <Link
                          to="/admin/bookings/$bookingId"
                          params={{ bookingId: row.bookingId }}
                        >
                          Review
                          <ArrowRight />
                        </Link>
                      </Button>
                    }
                  />
                ))}

                {data.moneyToVerify.map((row) => (
                  <InboxRow
                    key={row.paymentId}
                    title={row.title}
                    meta={`Payment · ${row.mode} · ref ${row.reference} · ${relativeLabel(row.createdAt)}`}
                    pill={<Badge variant="info">Money to verify</Badge>}
                    action={
                      row.bookingStatus === "claimed" ? (
                        <Button variant="outline" asChild>
                          <Link
                            to="/admin/bookings/$bookingId"
                            params={{ bookingId: row.bookingId }}
                          >
                            Review
                            <ArrowRight />
                          </Link>
                        </Button>
                      ) : (
                        <Button
                          disabled={busyId === row.paymentId}
                          onClick={() => {
                            void handleConfirmPayment(row.paymentId);
                          }}
                        >
                          {busyId === row.paymentId ? (
                            <LoaderCircle className="animate-spin" />
                          ) : null}
                          Confirm {formatPHP(row.amountCents)}
                        </Button>
                      )
                    }
                  >
                    {row.bookingStatus === "claimed" ? (
                      <p className="mt-1 text-sm text-muted-foreground">
                        Claimed — confirm via booking detail after unclaim
                      </p>
                    ) : null}
                  </InboxRow>
                ))}

                {data.pendingApprovals.map((row) => {
                  const blockedReason = approvalBlockedReason(row);
                  return (
                    <InboxRow
                      key={row.registrationId}
                      title={row.eventTypeName}
                      meta={`${row.participantName} · ${relativeLabel(row.createdAt)}`}
                      pill={<Badge>Approval needed</Badge>}
                      action={
                        blockedReason ? (
                          <span className="block text-sm text-muted-foreground sm:text-right">
                            {blockedReason}
                          </span>
                        ) : (
                          <Button
                            disabled={busyId === row.registrationId}
                            onClick={() => {
                              void handleApproveRegistration(
                                row.registrationId,
                              );
                            }}
                          >
                            {busyId === row.registrationId ? (
                              <LoaderCircle className="animate-spin" />
                            ) : null}
                            Approve
                          </Button>
                        )
                      }
                    />
                  );
                })}

                {data.expiringIntents.map((row) => (
                  <InboxRow
                    key={row.intentId}
                    title={row.bookingTitle}
                    meta={`${formatPHP(row.amountCents)} hold · ${row.provider} · ${expiresLabel(row.expiresAt)}`}
                    pill={<Badge variant="warning">Expiring hold</Badge>}
                    action={
                      <Button variant="outline" asChild>
                        <Link
                          to="/admin/bookings/$bookingId"
                          params={{ bookingId: row.bookingId }}
                        >
                          View booking
                          <ArrowRight />
                        </Link>
                      </Button>
                    }
                  />
                ))}
              </ul>
            )}
          </section>

          <QuietLogSection />
        </div>
      )}
    </div>
  );
}
