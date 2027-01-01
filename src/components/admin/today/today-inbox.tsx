// Today inbox: waiting work grouped by severity, one next action per row.
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMutation } from "convex/react";
import { Check } from "lucide-react";
import { useEffect, useState } from "react";
import { BookingPeekSheet } from "@/components/admin/bookings/booking-peek-sheet";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { FilterChip } from "@/components/admin/shared/filter-chip";
import { plural } from "@/components/admin/shared/format";
import { PageHeader } from "@/components/admin/shared/page-header";
import { EmptyState, ErrorState } from "@/components/admin/shared/states";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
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
const SKELETON_ROWS = ["a", "b", "c"] as const;
export function TodayInbox() {
  const inboxQuery = useQuery(convexQuery(api.admin.inbox.getStaffInbox, {}));
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const currentProfileId = profileQuery.data?._id;
  const confirmPayment = useMutation(api.bookings.payments.confirmPayment);
  const approveRegistration = useMutation(
    api.events.registrations.approveRegistration,
  );
  const { run } = useAdminAction();
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState<FilterKey>("all");
  const [peekBookingId, setPeekBookingId] = useState<Id<"bookings"> | null>(
    null,
  );
  function markRowBusy(key: string, busy: boolean) {
    setBusyIds((current) => {
      const next = new Set(current);
      if (busy) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  }
  function runRowAction(
    key: string,
    action: () => Promise<unknown>,
    message: string,
  ) {
    const pending = run(action, {
      actionKey: key,
      successMessage: message,
      invalidate: true,
    });
    if (!pending) return;
    markRowBusy(key, true);
    const clearBusy = () => markRowBusy(key, false);
    void pending.then(clearBusy, clearBusy);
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
            {SKELETON_ROWS.map((key) => (
              <Skeleton key={key} className="h-14 rounded-xl" />
            ))}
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
          onRetry={() => void inboxQuery.refetch()}
        />
      </div>
    );
  }
  const data = inboxQuery.data;
  const groups = [
    {
      key: "bookings" as const,
      singular: "booking to review",
      plural: "bookings to review",
      chip: "Bookings",
      zeroCopy: "No bookings are waiting for a decision.",
      rows: data.decisions.map((row) => (
        <DecisionRow
          key={row.bookingId}
          row={row}
          now={now}
          onOpen={setPeekBookingId}
        />
      )),
    },
    {
      key: "payments" as const,
      singular: "payment to confirm",
      plural: "payments to confirm",
      chip: "Payments",
      zeroCopy: "No payments are waiting to be confirmed.",
      rows: data.moneyToVerify.map((row) => (
        <MoneyToVerifyRow
          key={row.paymentId}
          row={row}
          now={now}
          busy={busyIds.has(row.paymentId)}
          onConfirm={(paymentId) =>
            runRowAction(
              paymentId,
              () => confirmPayment({ paymentId }),
              "Payment confirmed",
            )
          }
          onOpen={setPeekBookingId}
        />
      )),
    },
    {
      key: "approvals" as const,
      singular: "registration to approve",
      plural: "registrations to approve",
      chip: "Approvals",
      zeroCopy: "No registrations are waiting for approval.",
      rows: data.pendingApprovals.map((row) => (
        <PendingApprovalRow
          key={row.registrationId}
          row={row}
          now={now}
          busy={busyIds.has(row.registrationId)}
          blockedReason={approvalBlockedReason(row, currentProfileId, now)}
          onApprove={(registrationId) =>
            runRowAction(
              registrationId,
              () => approveRegistration({ registrationId }),
              "Registration approved",
            )
          }
        />
      )),
    },
    {
      key: "holds" as const,
      singular: "hold expiring soon",
      plural: "holds expiring soon",
      chip: "Holds",
      zeroCopy: "No payment holds are expiring soon.",
      rows: data.expiringIntents.map((row) => (
        <ExpiringHoldRow
          key={row.intentId}
          row={row}
          now={now}
          onOpen={setPeekBookingId}
        />
      )),
    },
  ];
  const waitingCount = groups.reduce(
    (sum, group) => sum + group.rows.length,
    0,
  );
  const deliveryTotal =
    data.deliveryFailures.domainEvents.count +
    data.deliveryFailures.webhooks.count +
    data.deliveryFailures.notifications.count;
  const hasDelivery = deliveryTotal > 0;
  const visibleGroups =
    filter === "all"
      ? groups.filter((group) => group.rows.length > 0)
      : groups.filter((group) => group.key === filter);
  const activeGroup =
    filter === "all"
      ? visibleGroups.length === 1
        ? visibleGroups[0]
        : null
      : (groups.find((group) => group.key === filter) ?? null);
  const queueTitle = activeGroup
    ? plural(activeGroup.rows.length, activeGroup.singular, activeGroup.plural)
    : `${plural(waitingCount, "item", "items")} waiting`;
  const queueBody =
    waitingCount === 0 ? null : (
      <div id="queue-body" aria-live="polite">
        {visibleGroups.map((group) =>
          group.rows.length === 0 ? (
            <p
              key={group.key}
              className="px-5 py-9 text-center text-[13px] text-muted-foreground"
            >
              {group.zeroCopy}
            </p>
          ) : (
            <section
              key={group.key}
              aria-label={plural(
                group.rows.length,
                group.singular,
                group.plural,
              )}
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
          <section aria-labelledby="queue-heading" className="min-w-0">
            <div className="overflow-hidden rounded-2xl border border-border bg-card">
              {waitingCount === 0 ? (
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
              ) : (
                <>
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
                          count={group.rows.length}
                          active={filter === group.key}
                          ariaControls="queue-body"
                          onClick={() => setFilter(group.key)}
                        />
                      ))}
                    </fieldset>
                  </div>
                  {queueBody}
                </>
              )}
            </div>
          </section>
        </div>
        <div className="grid min-w-0 gap-4 sm:gap-5">
          <TodayScheduleTimeline
            items={data.todaySchedule.items}
            timeZone={data.todaySchedule.timeZone}
            now={now}
            onSelectBooking={setPeekBookingId}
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
