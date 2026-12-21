// Today inbox: everything waiting on a person, grouped by booking and
// ordered by severity (decisions, money to verify, registration
// approvals, expiring holds). Each row offers exactly one next legal
// action. Delivery issues and files attention sit on the ops rail.

import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMutation } from "convex/react";
import { ArrowRight, Check, ChevronRight, LoaderCircle } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { BookingTypeBadge } from "@/components/admin/shared/badges";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import {
  expiresLabel,
  formatPHP,
  relativeLabel,
  waitingLabel,
} from "@/components/admin/shared/format";
import { PageHeader } from "@/components/admin/shared/page-header";
import { EmptyState, ErrorState } from "@/components/admin/shared/states";
import {
  DeliveryIssuesSection,
  FilesAttentionSection,
} from "@/components/admin/today/today-sections";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

type FilterKey = "all" | "bookings" | "payments" | "approvals" | "holds";

const LINK_ROW_CLASS =
  "group/row flex min-h-16 items-center gap-2.5 px-4 py-3 transition-colors hover:bg-muted/50 focus-visible:outline-offset-[-2px] sm:min-h-[4.125rem] sm:gap-4 sm:px-5";
const STATIC_ROW_CLASS =
  "flex min-h-16 flex-wrap items-start gap-x-2.5 gap-y-2.5 px-4 py-3 sm:min-h-[4.125rem] sm:flex-nowrap sm:items-center sm:gap-4 sm:px-5";
const ROW_ACTION_CLASS =
  "hidden h-9 shrink-0 items-center justify-center gap-1.5 rounded-full border border-input bg-card px-3.5 text-[13px] font-medium whitespace-nowrap sm:inline-flex";

function RowTitle({
  children,
  underlineOnRowHover = false,
}: {
  children: React.ReactNode;
  underlineOnRowHover?: boolean;
}) {
  return (
    <span
      className={cn(
        "text-[15px] leading-snug font-medium tracking-[-0.005em] text-foreground [overflow-wrap:anywhere]",
        underlineOnRowHover &&
          "group-hover/row:underline group-hover/row:underline-offset-3",
      )}
    >
      {children}
    </span>
  );
}

function RowTitleLine({ children }: { children: React.ReactNode }) {
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
      {children}
    </span>
  );
}

function RowMeta({
  items,
}: {
  items: Array<{ key: string; content: React.ReactNode }>;
}) {
  return (
    <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px] leading-snug text-muted-foreground">
      {items.map((item, index) => (
        <span key={item.key} className="contents">
          {index > 0 ? (
            <span aria-hidden="true" className="text-muted-foreground">
              ·
            </span>
          ) : null}
          <span>{item.content}</span>
        </span>
      ))}
    </p>
  );
}

function FilterChip({
  active,
  count,
  label,
  onClick,
}: {
  active: boolean;
  count: number;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-controls="queue-body"
      onClick={onClick}
      className={cn(
        "inline-flex h-11 items-center gap-1.5 rounded-full border px-3 text-[13px] leading-none font-medium whitespace-nowrap transition-colors sm:h-[30px] sm:px-2.5",
        active
          ? "border-foreground bg-foreground text-background hover:border-foreground hover:bg-foreground"
          : "border-input bg-card text-foreground hover:border-foreground/40 hover:bg-muted",
        !active && count === 0 && "text-muted-foreground",
      )}
    >
      {label}
      <span
        className={cn(
          "font-mono text-xs font-medium tabular-nums",
          active
            ? "text-background/70"
            : count === 0
              ? "text-muted-foreground"
              : "text-muted-foreground",
        )}
      >
        {count}
      </span>
    </button>
  );
}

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

  const now = Date.now();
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

  if (inboxQuery.isPending) {
    return (
      <div className="grid gap-6">
        {header}
        <div className="max-w-[48.75rem]">
          <div className="grid gap-3 rounded-[1.25rem] border border-border bg-card p-5">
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

  if (inboxQuery.isError || !inboxQuery.data) {
    return (
      <div className="grid gap-6">
        {header}
        <ErrorState
          title="Couldn't load your inbox"
          message={
            inboxQuery.error
              ? cleanErrorMessage(inboxQuery.error)
              : "The staff inbox is only available to FabLab staff, owners and admins."
          }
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

  const oldestCandidates = [
    ...data.decisions.map((row) => row.waitingSince),
    ...data.pendingApprovals.map((row) => row.createdAt),
  ];
  const oldestSince =
    oldestCandidates.length > 0 ? Math.min(...oldestCandidates) : null;
  const oldestLabel =
    oldestSince === null
      ? null
      : `oldest ${waitingLabel(oldestSince, now).replace(/^Waiting /, "")}`;
  const nextExpiry = data.expiringIntents[0]?.expiresAt ?? null;

  const groups: Array<{
    key: Exclude<FilterKey, "all">;
    label: string;
    chip: string;
    hint: string;
    zeroCopy: string;
    count: number;
    rows: React.ReactNode[];
  }> = [
    {
      key: "bookings",
      label: "Bookings to review",
      chip: "Bookings",
      hint: "Oldest first",
      zeroCopy: "No bookings are waiting for a decision.",
      count: counts.bookings,
      rows: data.decisions.map((row) => (
        <Link
          key={row.bookingId}
          to="/admin/bookings/$bookingId"
          params={{ bookingId: row.bookingId }}
          className={LINK_ROW_CLASS}
        >
          <span className="min-w-0 flex-1">
            <RowTitleLine>
              <RowTitle underlineOnRowHover>{row.title}</RowTitle>
              <BookingTypeBadge kind={row.kind} />
            </RowTitleLine>
            <RowMeta
              items={[
                { key: "participant", content: row.participantName },
                {
                  key: "wait",
                  content: (
                    <span className="tabular-nums">
                      {waitingLabel(row.waitingSince, now)}
                    </span>
                  ),
                },
              ]}
            />
          </span>
          <span className={ROW_ACTION_CLASS}>
            Review
            <ArrowRight
              aria-hidden="true"
              className="size-4 text-muted-foreground transition-transform group-hover/row:translate-x-0.5 group-hover/row:text-primary"
            />
          </span>
          <ChevronRight
            aria-hidden="true"
            className="size-[18px] shrink-0 text-muted-foreground sm:hidden"
          />
        </Link>
      )),
    },
    {
      key: "payments",
      label: "Payments to confirm",
      chip: "Payments",
      hint: "Newest first",
      zeroCopy: "No payments are waiting to be confirmed.",
      count: counts.payments,
      rows: data.moneyToVerify.map((row) => (
        <div key={row.paymentId} className={STATIC_ROW_CLASS}>
          <div className="min-w-0 flex-1">
            <RowTitleLine>
              <RowTitle>{row.title}</RowTitle>
            </RowTitleLine>
            <RowMeta
              items={[
                { key: "kind", content: "Payment" },
                { key: "mode", content: row.mode },
                { key: "ref", content: `ref ${row.reference}` },
                {
                  key: "time",
                  content: relativeLabel(row.createdAt, now),
                },
              ]}
            />
            {row.bookingStatus === "claimed" ? (
              <p className="mt-1 text-xs text-muted-foreground">
                Claimed — confirm via booking detail after unclaim
              </p>
            ) : null}
          </div>
          <div className="w-full shrink-0 sm:w-auto">
            {row.bookingStatus === "claimed" ? (
              <Button
                variant="outline"
                asChild
                className="w-full bg-card sm:w-auto"
              >
                <Link
                  to="/admin/bookings/$bookingId"
                  params={{ bookingId: row.bookingId }}
                >
                  Review
                </Link>
              </Button>
            ) : (
              <Button
                disabled={busyId === row.paymentId}
                onClick={() => {
                  void handleConfirmPayment(row.paymentId);
                }}
                className="h-11 w-full sm:h-10 sm:w-auto"
              >
                {busyId === row.paymentId ? (
                  <LoaderCircle aria-hidden="true" className="animate-spin" />
                ) : null}
                Confirm {formatPHP(row.amountCents)}
              </Button>
            )}
          </div>
        </div>
      )),
    },
    {
      key: "approvals",
      label: "Registrations to approve",
      chip: "Approvals",
      hint: "Oldest first",
      zeroCopy: "No registrations are waiting for approval.",
      count: counts.approvals,
      rows: data.pendingApprovals.map((row) => {
        const blockedReason = approvalBlockedReason(row);
        return (
          <div key={row.registrationId} className={STATIC_ROW_CLASS}>
            <div className="min-w-0 flex-1">
              <RowTitleLine>
                <RowTitle>{row.eventTypeName}</RowTitle>
              </RowTitleLine>
              <RowMeta
                items={[
                  { key: "participant", content: row.participantName },
                  {
                    key: "requested",
                    content: `requested ${relativeLabel(row.createdAt, now)}`,
                  },
                ]}
              />
            </div>
            {blockedReason ? (
              <p className="w-full text-[13px] text-muted-foreground sm:ml-auto sm:w-auto sm:max-w-60 sm:text-right">
                {blockedReason}
              </p>
            ) : (
              <div className="w-full shrink-0 sm:w-auto">
                <Button
                  disabled={busyId === row.registrationId}
                  onClick={() => {
                    void handleApproveRegistration(row.registrationId);
                  }}
                  className="h-11 w-full sm:h-10 sm:w-auto"
                >
                  {busyId === row.registrationId ? (
                    <LoaderCircle aria-hidden="true" className="animate-spin" />
                  ) : null}
                  Approve
                </Button>
              </div>
            )}
          </div>
        );
      }),
    },
    {
      key: "holds",
      label: "Holds expiring soon",
      chip: "Holds",
      hint: "Soonest first",
      zeroCopy: "No payment holds are expiring soon.",
      count: counts.holds,
      rows: data.expiringIntents.map((row) => (
        <Link
          key={row.intentId}
          to="/admin/bookings/$bookingId"
          params={{ bookingId: row.bookingId }}
          className={LINK_ROW_CLASS}
        >
          <span className="min-w-0 flex-1">
            <RowTitleLine>
              <RowTitle underlineOnRowHover>{row.bookingTitle}</RowTitle>
            </RowTitleLine>
            <RowMeta
              items={[
                {
                  key: "amount",
                  content: (
                    <span className="font-semibold text-foreground tabular-nums">
                      {formatPHP(row.amountCents)} hold
                    </span>
                  ),
                },
                { key: "provider", content: row.provider },
                {
                  key: "expires",
                  content: (
                    <span className="font-semibold text-amber-700 dark:text-amber-300 tabular-nums">
                      {expiresLabel(row.expiresAt, now)}
                    </span>
                  ),
                },
              ]}
            />
          </span>
          <span className={ROW_ACTION_CLASS}>
            View booking
            <ArrowRight
              aria-hidden="true"
              className="size-4 text-muted-foreground transition-transform group-hover/row:translate-x-0.5 group-hover/row:text-primary"
            />
          </span>
          <ChevronRight
            aria-hidden="true"
            className="size-[18px] shrink-0 text-muted-foreground sm:hidden"
          />
        </Link>
      )),
    },
  ];

  const filesAttention = data.filesAttention;
  const hasFiles =
    filesAttention.flaggedCount > 0 || filesAttention.pendingCount > 0;
  const deliveryTotal =
    data.deliveryFailures.domainEvents.count +
    data.deliveryFailures.webhooks.count +
    data.deliveryFailures.notifications.count;
  const hasDelivery = deliveryTotal > 0;
  const hasOps = hasDelivery || hasFiles;

  const visibleGroups =
    filter === "all"
      ? groups.filter((group) => group.count > 0)
      : groups.filter((group) => group.key === filter);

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
              aria-labelledby={`group-${group.key}`}
              className="border-t border-border first:border-t-0"
            >
              <div className="flex items-center gap-2 px-4 pt-3 pb-2 sm:px-5">
                <h3
                  id={`group-${group.key}`}
                  className="text-[13px] font-semibold tracking-[0.005em]"
                >
                  {group.label}
                </h3>
                <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-xs leading-snug font-medium text-muted-foreground tabular-nums">
                  {group.count}
                </span>
                <span className="ml-auto text-xs whitespace-nowrap text-muted-foreground">
                  {group.hint}
                </span>
              </div>
              <div className="divide-y divide-border">{group.rows}</div>
            </section>
          ),
        )}
      </div>
    );

  return (
    <div className="grid gap-6">
      {header}
      <div
        className={cn(
          "grid items-start gap-4 sm:gap-5",
          hasOps ? "xl:grid-cols-[minmax(0,1fr)_340px]" : "max-w-[48.75rem]",
        )}
      >
        {waitingCount === 0 ? (
          <section aria-labelledby="queue-heading" className="min-w-0">
            <div className="overflow-hidden rounded-[1.25rem] border border-border bg-card">
              <EmptyState
                tone="success"
                titleId="queue-heading"
                title="You're all caught up"
                description="Nothing is waiting for a decision, payment check, or approval. New work will appear here as it comes in."
                icon={<Check />}
                action={
                  <>
                    <Button
                      variant="outline"
                      asChild
                      className="h-11 bg-card sm:h-10"
                    >
                      <Link to="/admin/calendar">Open calendar</Link>
                    </Button>
                    <Button
                      variant="outline"
                      asChild
                      className="h-11 bg-card sm:h-10"
                    >
                      <Link to="/admin/bookings">Browse bookings</Link>
                    </Button>
                  </>
                }
              />
            </div>
          </section>
        ) : (
          <section aria-labelledby="queue-heading" className="min-w-0">
            <div className="overflow-hidden rounded-[1.25rem] border border-border bg-card">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-4 pt-4 pb-3.5 sm:gap-x-5 sm:px-5 sm:pt-[1.125rem] sm:pb-4">
                <div className="min-w-0">
                  <h2
                    id="queue-heading"
                    className="text-base leading-snug font-semibold tracking-[-0.012em]"
                  >
                    Waiting on you
                  </h2>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[13px] leading-snug text-muted-foreground">
                    <span className="tabular-nums">{waitingCount} waiting</span>
                    {oldestLabel ? (
                      <>
                        <span
                          aria-hidden="true"
                          className="text-muted-foreground"
                        >
                          ·
                        </span>
                        <span>{oldestLabel}</span>
                      </>
                    ) : null}
                    {nextExpiry !== null ? (
                      <>
                        <span
                          aria-hidden="true"
                          className="text-muted-foreground"
                        >
                          ·
                        </span>
                        <span className="font-semibold text-amber-700 dark:text-amber-300 tabular-nums">
                          {expiresLabel(nextExpiry, now)}
                        </span>
                      </>
                    ) : null}
                  </p>
                </div>
                <fieldset className="m-0 flex min-w-0 flex-wrap gap-1.5 border-0 p-0">
                  <legend className="sr-only">Filter queue</legend>
                  <FilterChip
                    label="All"
                    count={waitingCount}
                    active={filter === "all"}
                    onClick={() => setFilter("all")}
                  />
                  {groups.map((group) => (
                    <FilterChip
                      key={group.key}
                      label={group.chip}
                      count={group.count}
                      active={filter === group.key}
                      onClick={() => setFilter(group.key)}
                    />
                  ))}
                </fieldset>
              </div>
              {queueBody}
            </div>
          </section>
        )}

        {hasOps ? (
          <div
            className={cn(
              "grid min-w-0 gap-4 sm:gap-5",
              hasDelivery && hasFiles
                ? "md:grid-cols-2 xl:grid-cols-1"
                : "md:max-w-[340px]",
            )}
          >
            <DeliveryIssuesSection failures={data.deliveryFailures} />
            <FilesAttentionSection files={data.filesAttention} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
