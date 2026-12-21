// Today inbox: everything waiting on a person, organised as a triage
// board. One "Needs a person" card groups the queues (decisions, money
// to verify, registration approvals, expiring holds) and states the
// total waiting count once in its header; delivery failures are
// promoted above the queues when present, and files attention plus
// the quiet log close the page. Every row offers exactly one next
// legal action.

import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMutation } from "convex/react";
import { ArrowRight, LoaderCircle, TriangleAlert } from "lucide-react";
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
import {
  DeliveryIssuesSection,
  FilesAttentionSection,
  QuietLogCard,
} from "@/components/admin/today/today-sections";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

function QueueGroup({
  title,
  first = false,
  children,
}: {
  title: string;
  first?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className={`min-w-0 ${first ? "" : "border-t border-border"}`}
    >
      <div className="px-4 pt-4 pb-1 sm:px-5">
        <h3 className="text-[15px] font-medium tracking-tight">{title}</h3>
      </div>
      <ul className="divide-y divide-border">{children}</ul>
    </section>
  );
}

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
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3.5 sm:px-5">
      <div className="min-w-0 flex-1 basis-52">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className="min-w-0 truncate text-[15px] font-medium">{title}</p>
          {pill}
        </div>
        <p className="truncate text-sm text-muted-foreground">{meta}</p>
        {children}
      </div>
      <div className="min-w-0 shrink-0">{action}</div>
    </li>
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

  return (
    <div className="grid gap-6">
      <header>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="text-3xl font-medium tracking-tight">Today</h1>
          <span className="font-mono text-xs tracking-wide text-muted-foreground tabular-nums">
            {dayLine}
          </span>
        </div>
      </header>

      {inboxQuery.isPending ? (
        <div className="grid gap-3 rounded-2xl border border-border bg-card px-5 py-4">
          <Skeleton className="h-5 w-1/3" />
          <Skeleton className="h-14 rounded-xl" />
          <Skeleton className="h-14 rounded-xl" />
          <Skeleton className="h-14 rounded-xl" />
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

          {waitingCount === 0 ? (
            <Card className="rounded-2xl">
              <CardContent className="flex flex-col items-center gap-2 px-5 py-10 text-center">
                <p className="font-medium">Nothing needs you right now.</p>
                <p className="max-w-sm text-sm text-muted-foreground">
                  New bookings, payments and approvals will land here as they
                  arrive.
                </p>
              </CardContent>
            </Card>
          ) : (
            <Card className="gap-0 overflow-hidden rounded-2xl py-0">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-4 py-4 sm:px-5">
                <h2 className="text-base font-medium tracking-tight">
                  Needs a person
                </h2>
                <span className="font-mono text-[11px] tracking-wide text-muted-foreground tabular-nums">
                  {waitingCount} waiting
                </span>
              </div>
              <div className="border-t border-border">
                {data.decisions.length > 0 ? (
                  <QueueGroup title="Decisions" first>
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
                  </QueueGroup>
                ) : null}

                {data.moneyToVerify.length > 0 ? (
                  <QueueGroup
                    title="Money to verify"
                    first={data.decisions.length === 0}
                  >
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
                  </QueueGroup>
                ) : null}

                {data.pendingApprovals.length > 0 ? (
                  <QueueGroup
                    title="Approvals"
                    first={
                      data.decisions.length === 0 &&
                      data.moneyToVerify.length === 0
                    }
                  >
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
                  </QueueGroup>
                ) : null}

                {data.expiringIntents.length > 0 ? (
                  <QueueGroup
                    title="Expiring holds"
                    first={
                      data.decisions.length === 0 &&
                      data.moneyToVerify.length === 0 &&
                      data.pendingApprovals.length === 0
                    }
                  >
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
                  </QueueGroup>
                ) : null}
              </div>
            </Card>
          )}

          <FilesAttentionSection files={data.filesAttention} />
          <QuietLogCard />
        </div>
      )}
    </div>
  );
}
