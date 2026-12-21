// Today inbox: everything waiting on a person, organised as a triage
// board. A count strip summarises the four queues (decisions, money to
// verify, registration approvals, expiring holds) and scrolls to each
// group; delivery failures are promoted above the queues when present,
// and files attention plus the quiet log close the page. Every row
// offers exactly one next legal action.

import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMutation } from "convex/react";
import type { LucideIcon } from "lucide-react";
import {
  ArrowRight,
  Banknote,
  CircleCheck,
  Hourglass,
  LoaderCircle,
  Scale,
  TriangleAlert,
  UserCheck,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { BookingTypeBadge } from "@/components/admin/shared/badges";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import {
  expiresLabel,
  formatPHP,
  initialsOf,
  relativeLabel,
  waitingLabel,
} from "@/components/admin/shared/format";
import {
  DeliveryIssuesSection,
  FilesAttentionSection,
  QuietLogCard,
} from "@/components/admin/today/today-sections";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { bookingTypeColor } from "@/lib/type-colors";

const QUEUE_IDS = {
  decisions: "today-decisions",
  money: "today-money",
  approvals: "today-approvals",
  expiring: "today-expiring",
} as const;

function scrollToQueue(id: string) {
  document
    .getElementById(id)
    ?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function QueueTile({
  label,
  count,
  sub,
  dotClassName,
  icon: Icon,
  iconClassName,
  targetId,
}: {
  label: string;
  count: number;
  sub: string;
  dotClassName: string;
  icon: LucideIcon;
  iconClassName: string;
  targetId: string;
}) {
  const inner = (
    <>
      <span className="flex items-center gap-2">
        <span className={`size-2 shrink-0 rounded-full ${dotClassName}`} />
        <span className="font-mono text-[11px] font-medium tracking-widest text-muted-foreground uppercase">
          {label}
        </span>
        <Icon className={`ml-auto size-4 shrink-0 ${iconClassName}`} />
      </span>
      <span
        className={`text-2xl font-medium tracking-tight tabular-nums ${
          count === 0 ? "text-muted-foreground" : ""
        }`}
      >
        {count}
      </span>
      <span className="text-xs text-muted-foreground">{sub}</span>
    </>
  );
  const className =
    "grid gap-1 rounded-2xl border border-border bg-card p-4 text-left";
  if (count === 0) {
    return <div className={`${className} opacity-70`}>{inner}</div>;
  }
  return (
    <button
      type="button"
      onClick={() => {
        scrollToQueue(targetId);
      }}
      aria-label={`Go to ${label}: ${count} waiting`}
      className={`${className} cursor-pointer transition-colors hover:border-foreground/30 hover:bg-accent/40`}
    >
      {inner}
    </button>
  );
}

function GroupCard({
  id,
  title,
  explainer,
  countLabel,
  icon: Icon,
  iconClassName,
  children,
}: {
  id: string;
  title: string;
  explainer: string;
  countLabel: string;
  icon: LucideIcon;
  iconClassName: string;
  children: React.ReactNode;
}) {
  return (
    <section id={id} aria-label={title} className="min-w-0 scroll-mt-24">
      <Card className="gap-0 overflow-hidden rounded-2xl py-0">
        <div className="flex items-center gap-3 border-b border-border px-4 py-4 sm:px-5">
          <span
            className={`flex size-10 shrink-0 items-center justify-center rounded-xl ${iconClassName}`}
          >
            <Icon className="size-5" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-base font-medium tracking-tight">
              {title}
            </h2>
            <p className="text-sm text-muted-foreground">{explainer}</p>
          </div>
          <span className="shrink-0 rounded-full border border-border px-2.5 py-1 font-mono text-[11px] tracking-wide text-muted-foreground tabular-nums">
            {countLabel}
          </span>
        </div>
        <ul className="divide-y divide-border">{children}</ul>
      </Card>
    </section>
  );
}

function InboxRow({
  lead,
  title,
  meta,
  pill,
  children,
  action,
}: {
  lead: React.ReactNode;
  title: string;
  meta: string;
  pill?: React.ReactNode;
  children?: React.ReactNode;
  action: React.ReactNode;
}) {
  return (
    <li className="grid grid-cols-[2.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-3 px-4 py-4 sm:grid-cols-[2.5rem_minmax(0,1fr)_auto] sm:px-5">
      <div className="shrink-0">{lead}</div>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className="min-w-0 truncate text-[15px] font-medium">{title}</p>
          {pill}
        </div>
        <p className="truncate text-sm text-muted-foreground">{meta}</p>
        {children}
      </div>
      <div className="col-start-2 justify-self-start sm:col-start-3 sm:justify-self-end">
        {action}
      </div>
    </li>
  );
}

function InitialsAvatar({
  name,
  toneClassName,
  style,
}: {
  name: string;
  toneClassName?: string;
  style?: React.CSSProperties;
}) {
  return (
    <span
      aria-hidden="true"
      style={style}
      className={`flex size-10 items-center justify-center rounded-full font-mono text-xs font-medium text-[#302D43] ${toneClassName ?? ""}`}
    >
      {initialsOf(name)}
    </span>
  );
}

function IconChip({
  icon: Icon,
  className,
}: {
  icon: LucideIcon;
  className: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={`flex size-10 items-center justify-center rounded-full ${className}`}
    >
      <Icon className="size-5" />
    </span>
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

  const moneyTotalCents = data
    ? data.moneyToVerify.reduce((sum, row) => sum + row.amountCents, 0)
    : 0;
  const oldestWaitingSince = data?.decisions.reduce<number | null>(
    (oldest, row) =>
      oldest === null ? row.waitingSince : Math.min(oldest, row.waitingSince),
    null,
  );
  const soonestExpiry = data?.expiringIntents.reduce<number | null>(
    (soonest, row) =>
      soonest === null ? row.expiresAt : Math.min(soonest, row.expiresAt),
    null,
  );

  const statusParts: Array<string> = [];
  if (data) {
    if (data.decisions.length > 0) {
      statusParts.push(
        `${data.decisions.length} ${data.decisions.length === 1 ? "decision" : "decisions"} waiting on a call`,
      );
    }
    if (data.moneyToVerify.length > 0) {
      statusParts.push(
        `${data.moneyToVerify.length} ${data.moneyToVerify.length === 1 ? "payment" : "payments"} to verify (${formatPHP(moneyTotalCents)})`,
      );
    }
    if (data.pendingApprovals.length > 0) {
      statusParts.push(
        `${data.pendingApprovals.length} ${data.pendingApprovals.length === 1 ? "registration" : "registrations"} awaiting approval`,
      );
    }
    if (data.expiringIntents.length > 0) {
      statusParts.push(
        `${data.expiringIntents.length} expiring ${data.expiringIntents.length === 1 ? "hold" : "holds"}`,
      );
    }
  }
  const statusLine =
    statusParts.length > 0
      ? `${statusParts.join(" · ")}.`
      : "All clear — nothing is waiting on a person.";

  return (
    <div className="grid gap-6">
      <header className="grid gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="font-mono text-[11px] font-medium tracking-widest text-muted-foreground uppercase">
            Admin · Today
          </p>
          <span className="font-mono text-[11px] tracking-wide text-muted-foreground">
            {dayLine}
          </span>
        </div>
        <h1 className="text-3xl font-medium tracking-tight">Today</h1>
        {!inboxQuery.isPending && data ? (
          <p className="max-w-2xl text-sm text-muted-foreground">
            {statusLine}
          </p>
        ) : null}
      </header>

      {inboxQuery.isPending ? (
        <div className="grid gap-6">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {["decisions", "money", "approvals", "expiring"].map((key) => (
              <Skeleton key={key} className="h-28 rounded-2xl" />
            ))}
          </div>
          <div className="grid gap-3 rounded-2xl border border-border bg-card px-5 py-4">
            <Skeleton className="h-5 w-1/3" />
            <Skeleton className="h-14 rounded-xl" />
            <Skeleton className="h-14 rounded-xl" />
            <Skeleton className="h-14 rounded-xl" />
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
        <div className="grid gap-6">
          <DeliveryIssuesSection failures={data.deliveryFailures} />

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <QueueTile
              label="Decisions"
              count={data.decisions.length}
              sub={
                oldestWaitingSince != null
                  ? waitingLabel(oldestWaitingSince)
                  : "Nothing waiting"
              }
              dotClassName="bg-primary"
              icon={Scale}
              iconClassName="text-primary"
              targetId={QUEUE_IDS.decisions}
            />
            <QueueTile
              label="Money"
              count={data.moneyToVerify.length}
              sub={
                data.moneyToVerify.length > 0
                  ? `${formatPHP(moneyTotalCents)} to verify`
                  : "All verified"
              }
              dotClassName="bg-[#7AD8FF]"
              icon={Banknote}
              iconClassName="text-[#302D43]"
              targetId={QUEUE_IDS.money}
            />
            <QueueTile
              label="Approvals"
              count={data.pendingApprovals.length}
              sub={
                data.pendingApprovals.length > 0
                  ? "Registrations pending"
                  : "No registrations pending"
              }
              dotClassName="bg-[#B9A7FF]"
              icon={UserCheck}
              iconClassName="text-[#302D43]"
              targetId={QUEUE_IDS.approvals}
            />
            <QueueTile
              label="Expiring holds"
              count={data.expiringIntents.length}
              sub={
                soonestExpiry != null
                  ? expiresLabel(soonestExpiry)
                  : "No holds expiring"
              }
              dotClassName="bg-[#EBAA57]"
              icon={Hourglass}
              iconClassName="text-[#7A5200]"
              targetId={QUEUE_IDS.expiring}
            />
          </div>

          {waitingCount === 0 ? (
            <Card className="rounded-2xl">
              <CardContent className="flex flex-col items-center gap-2 px-5 py-10 text-center">
                <span className="mb-1 flex size-12 items-center justify-center rounded-full bg-[#1A7F52]/15 text-[#1A7F52]">
                  <CircleCheck className="size-6" />
                </span>
                <p className="font-medium">Nothing needs you right now.</p>
                <p className="max-w-sm text-sm text-muted-foreground">
                  New bookings, payments and approvals will land here as they
                  arrive.
                </p>
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-6">
              {data.decisions.length > 0 ? (
                <GroupCard
                  id={QUEUE_IDS.decisions}
                  title="Decisions"
                  explainer="Bookings waiting on a yes or no."
                  countLabel={`${data.decisions.length} waiting`}
                  icon={Scale}
                  iconClassName="bg-primary/10 text-primary"
                >
                  {data.decisions.map((row) => (
                    <InboxRow
                      key={row.bookingId}
                      lead={
                        <InitialsAvatar
                          name={row.participantName}
                          style={{
                            backgroundColor: `${bookingTypeColor(row.kind).hex}59`,
                          }}
                        />
                      }
                      title={row.title}
                      meta={`${row.participantName} · ${waitingLabel(row.waitingSince)}`}
                      pill={<BookingTypeBadge kind={row.kind} />}
                      action={
                        <Button asChild>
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
                </GroupCard>
              ) : null}

              {data.moneyToVerify.length > 0 ? (
                <GroupCard
                  id={QUEUE_IDS.money}
                  title="Money to verify"
                  explainer="Payments submitted, awaiting confirmation."
                  countLabel={`${data.moneyToVerify.length} to verify`}
                  icon={Banknote}
                  iconClassName="bg-[#7AD8FF]/30 text-[#302D43]"
                >
                  {data.moneyToVerify.map((row) => (
                    <InboxRow
                      key={row.paymentId}
                      lead={
                        <IconChip
                          icon={Banknote}
                          className="bg-[#7AD8FF]/35 text-[#302D43]"
                        />
                      }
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
                </GroupCard>
              ) : null}

              {data.pendingApprovals.length > 0 ? (
                <GroupCard
                  id={QUEUE_IDS.approvals}
                  title="Approvals"
                  explainer="Registrations waiting on staff sign-off."
                  countLabel={`${data.pendingApprovals.length} pending`}
                  icon={UserCheck}
                  iconClassName="bg-[#B9A7FF]/35 text-[#302D43]"
                >
                  {data.pendingApprovals.map((row) => {
                    const blockedReason = approvalBlockedReason(row);
                    return (
                      <InboxRow
                        key={row.registrationId}
                        lead={
                          <InitialsAvatar
                            name={row.participantName}
                            toneClassName="bg-[#B9A7FF]/40"
                          />
                        }
                        title={row.eventTypeName}
                        meta={`${row.participantName} · ${relativeLabel(row.createdAt)}`}
                        pill={<Badge>Approval needed</Badge>}
                        action={
                          blockedReason ? (
                            <span className="text-sm text-muted-foreground">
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
                </GroupCard>
              ) : null}

              {data.expiringIntents.length > 0 ? (
                <GroupCard
                  id={QUEUE_IDS.expiring}
                  title="Expiring holds"
                  explainer="Open payment holds about to lapse."
                  countLabel={`${data.expiringIntents.length} expiring`}
                  icon={Hourglass}
                  iconClassName="bg-[#EBAA57]/30 text-[#7A5200]"
                >
                  {data.expiringIntents.map((row) => (
                    <InboxRow
                      key={row.intentId}
                      lead={
                        <IconChip
                          icon={Hourglass}
                          className="bg-[#EBAA57]/35 text-[#7A5200]"
                        />
                      }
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
                </GroupCard>
              ) : null}
            </div>
          )}

          <FilesAttentionSection files={data.filesAttention} />
          <QuietLogCard waitingCount={waitingCount} />
        </div>
      )}
    </div>
  );
}
