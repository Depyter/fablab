// Today inbox: everything waiting on a person, grouped by booking and
// ordered by severity (decisions, money to verify, registration
// approvals, expiring holds). Each row offers exactly one next legal
// action. Delivery issues and today's schedule sit alongside the queue.

import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMutation } from "convex/react";
import { Check } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import { BookingPeekSheet } from "@/components/admin/bookings/booking-peek-sheet";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { FilterChip } from "@/components/admin/shared/filter-chip";
import { plural } from "@/components/admin/shared/format";
import { PageHeader } from "@/components/admin/shared/page-header";
import { EmptyState, ErrorState } from "@/components/admin/shared/states";
import {
  DecisionRow,
  ExpiringHoldRow,
  MoneyToVerifyRow,
  PendingApprovalRow,
} from "@/components/admin/today/today-rows";
import { TodayScheduleTimeline } from "@/components/admin/today/today-schedule";
import { DeliveryIssuesSection } from "@/components/admin/today/today-sections";
import { approvalBlockedReason } from "@/components/admin/today/today-utils";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

type FilterKey = "all" | "bookings" | "payments" | "approvals" | "holds";

export function TodayInbox() {
  const queryClient = useQueryClient();
  const inboxQuery = useQuery(convexQuery(api.admin.inbox.getStaffInbox, {}));
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const currentProfileId = profileQuery.data?._id;
  const confirmPayment = useMutation(api.bookings.payments.confirmPayment);
  const approveRegistration = useMutation(
    api.events.registrations.approveRegistration,
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKey>("all");
  const [peekBookingId, setPeekBookingId] = useState<Id<"bookings"> | null>(
    null,
  );

  const invalidate = () => {
    void queryClient.invalidateQueries();
  };

  async function handleConfirmPayment(paymentId: Id<"payments">) {
    setBusyId(paymentId);
    try {
      await confirmPayment({ paymentId });
      toast.success("Payment confirmed");
      invalidate();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setBusyId(null);
    }
  }

  async function handleApproveRegistration(
    registrationId: Id<"registrations">,
  ) {
    setBusyId(registrationId);
    try {
      await approveRegistration({ registrationId });
      toast.success("Registration approved");
      invalidate();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setBusyId(null);
    }
  }

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const refreshNow = () => setNow(Date.now());
    const interval = window.setInterval(refreshNow, 60_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") refreshNow();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  const todayDate = new Date(now);
  const dayLine = todayDate.toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
  const dayIso = `${todayDate.getFullYear()}-${String(todayDate.getMonth() + 1).padStart(2, "0")}-${String(todayDate.getDate()).padStart(2, "0")}`;

  const header = (
    <PageHeader
      title="Today"
      meta={
        <time dateTime={dayIso} suppressHydrationWarning>
          {dayLine}
        </time>
      }
    />
  );

  if (inboxQuery.isPending) {
    return (
      <div className="grid gap-4">
        {header}
        <div className="max-w-3xl">
          <div className="grid gap-3 rounded-2xl border border-border bg-card p-5">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-4 w-64 max-w-full" />
            <Skeleton className="mt-2 h-14 rounded-xl" />
            <Skeleton className="h-14 rounded-xl" />
            <Skeleton className="h-14 rounded-xl" />
          </div>
        </div>
      </div>
    );
  }

  if (inboxQuery.isError) {
    return (
      <div className="grid gap-4">
        {header}
        <ErrorState
          title="Couldn't load your inbox"
          message={cleanErrorMessage(inboxQuery.error)}
          onRetry={() => {
            void inboxQuery.refetch();
          }}
        />
      </div>
    );
  }

  const data = inboxQuery.data;
  const counts: Record<Exclude<FilterKey, "all">, number> = {
    bookings: data.decisions.length,
    payments: data.moneyToVerify.length,
    approvals: data.pendingApprovals.length,
    holds: data.expiringIntents.length,
  };
  const waitingCount =
    counts.bookings + counts.payments + counts.approvals + counts.holds;

  const groups: Array<{
    key: Exclude<FilterKey, "all">;
    singular: string;
    plural: string;
    chip: string;
    zeroCopy: string;
    count: number;
    rows: Array<ReactNode>;
  }> = [
    {
      key: "bookings",
      singular: "booking to review",
      plural: "bookings to review",
      chip: "Bookings",
      zeroCopy: "No bookings are waiting for a decision.",
      count: counts.bookings,
      rows: data.decisions.map((row) => (
        <DecisionRow
          key={row.bookingId}
          row={row}
          now={now}
          onOpen={(bookingId) => setPeekBookingId(bookingId)}
        />
      )),
    },
    {
      key: "payments",
      singular: "payment to confirm",
      plural: "payments to confirm",
      chip: "Payments",
      zeroCopy: "No payments are waiting to be confirmed.",
      count: counts.payments,
      rows: data.moneyToVerify.map((row) => (
        <MoneyToVerifyRow
          key={row.paymentId}
          row={row}
          now={now}
          busy={busyId === row.paymentId}
          onConfirm={(paymentId) => {
            void handleConfirmPayment(paymentId);
          }}
          onOpen={(bookingId) => setPeekBookingId(bookingId)}
        />
      )),
    },
    {
      key: "approvals",
      singular: "registration to approve",
      plural: "registrations to approve",
      chip: "Approvals",
      zeroCopy: "No registrations are waiting for approval.",
      count: counts.approvals,
      rows: data.pendingApprovals.map((row) => (
        <PendingApprovalRow
          key={row.registrationId}
          row={row}
          now={now}
          busy={busyId === row.registrationId}
          blockedReason={approvalBlockedReason(row, currentProfileId, now)}
          onApprove={(registrationId) => {
            void handleApproveRegistration(registrationId);
          }}
        />
      )),
    },
    {
      key: "holds",
      singular: "hold expiring soon",
      plural: "holds expiring soon",
      chip: "Holds",
      zeroCopy: "No payment holds are expiring soon.",
      count: counts.holds,
      rows: data.expiringIntents.map((row) => (
        <ExpiringHoldRow
          key={row.intentId}
          row={row}
          now={now}
          onOpen={(bookingId) => setPeekBookingId(bookingId)}
        />
      )),
    },
  ];

  const deliveryTotal =
    data.deliveryFailures.domainEvents.count +
    data.deliveryFailures.webhooks.count +
    data.deliveryFailures.notifications.count;
  const hasDelivery = deliveryTotal > 0;

  const visibleGroups =
    filter === "all"
      ? groups.filter((group) => group.count > 0)
      : groups.filter((group) => group.key === filter);
  const activeGroup =
    filter === "all"
      ? visibleGroups.length === 1
        ? visibleGroups[0]
        : null
      : (groups.find((group) => group.key === filter) ?? null);
  const queueTitle = activeGroup
    ? plural(activeGroup.count, activeGroup.singular, activeGroup.plural)
    : `${plural(waitingCount, "item", "items")} waiting`;

  const queueBody =
    waitingCount === 0 ? null : (
      <div id="queue-body" aria-live="polite">
        {visibleGroups.map((group) =>
          group.count === 0 ? (
            <p
              key={group.key}
              className="px-5 py-9 text-center text-[13px] text-muted-foreground"
            >
              {group.zeroCopy}
            </p>
          ) : (
            <section
              key={group.key}
              aria-label={plural(group.count, group.singular, group.plural)}
              className="border-t border-border first:border-t-0"
            >
              <div className="divide-y divide-border">{group.rows}</div>
            </section>
          ),
        )}
      </div>
    );

  return (
    <div className="grid gap-4">
      {header}
      <div className="grid items-start gap-4 sm:gap-5 lg:grid-cols-2">
        <div className="grid min-w-0 gap-4 sm:gap-5">
          {hasDelivery ? (
            <DeliveryIssuesSection failures={data.deliveryFailures} now={now} />
          ) : null}
          {waitingCount === 0 ? (
            <section aria-labelledby="queue-heading" className="min-w-0">
              <div className="overflow-hidden rounded-2xl border border-border bg-card">
                <EmptyState
                  tone="success"
                  titleId="queue-heading"
                  title="You're all caught up"
                  description="Nothing is waiting for a decision, payment check, or approval. New work will appear here as it comes in."
                  icon={<Check />}
                  action={
                    <>
                      <Button variant="outline" asChild>
                        <Link to="/admin/calendar">Open calendar</Link>
                      </Button>
                      <Button variant="outline" asChild>
                        <Link to="/admin/bookings">Browse bookings</Link>
                      </Button>
                    </>
                  }
                />
              </div>
            </section>
          ) : (
            <section aria-labelledby="queue-heading" className="min-w-0">
              <div className="overflow-hidden rounded-2xl border border-border bg-card">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 pt-4 pb-3.5 sm:gap-x-5 sm:px-5 sm:pt-5 sm:pb-4">
                  <div className="min-w-0">
                    <h2
                      id="queue-heading"
                      className="text-base leading-snug font-semibold tracking-[-0.012em]"
                    >
                      {queueTitle}
                    </h2>
                  </div>
                  <fieldset className="m-0 flex min-w-0 flex-wrap gap-1.5 border-0 p-0">
                    <legend className="sr-only">Filter queue</legend>
                    <FilterChip
                      label="All"
                      count={waitingCount}
                      active={filter === "all"}
                      ariaControls="queue-body"
                      onClick={() => setFilter("all")}
                    />
                    {groups.map((group) => (
                      <FilterChip
                        key={group.key}
                        label={group.chip}
                        count={group.count}
                        active={filter === group.key}
                        ariaControls="queue-body"
                        onClick={() => setFilter(group.key)}
                      />
                    ))}
                  </fieldset>
                </div>
                {queueBody}
              </div>
            </section>
          )}
        </div>

        <div className="grid min-w-0 gap-4 sm:gap-5">
          <TodayScheduleTimeline
            items={data.todaySchedule.items}
            timeZone={data.todaySchedule.timeZone}
            now={now}
            onSelectBooking={(bookingId) => setPeekBookingId(bookingId)}
          />
        </div>
      </div>

      <BookingPeekSheet
        bookingId={peekBookingId}
        onOpenChange={(open) => {
          if (!open) setPeekBookingId(null);
        }}
      />
    </div>
  );
}
