// Today inbox: everything waiting on a person, grouped by booking and
// ordered by severity (decisions, money to verify, registration
// approvals, expiring holds). Each row offers exactly one next legal
// action. Delivery issues, files attention, and the quiet log follow.

import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMutation } from "convex/react";
import { LoaderCircle } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { BookingTypeBadge } from "@/components/admin/shared/badges";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import {
  expiresLabel,
  formatDayLine,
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

function RowShell({
  title,
  meta,
  pill,
  children,
  action,
}: {
  title: string;
  meta: string;
  pill: React.ReactNode;
  children?: React.ReactNode;
  action: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{title}</p>
        <p className="truncate text-sm text-muted-foreground">{meta}</p>
        {children}
      </div>
      <div className="hidden shrink-0 sm:block">{pill}</div>
      <div className="shrink-0">{action}</div>
    </div>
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
    <div className="grid gap-8">
      <header className="grid gap-1">
        <h1 className="text-3xl font-medium tracking-tight">Today</h1>
        <p className="font-mono text-[11px] tracking-widest text-muted-foreground">
          {formatDayLine(new Date())} · MAIN LAB
        </p>
        {data && waitingCount > 0 ? (
          <p className="text-sm text-muted-foreground">
            {waitingCount} {waitingCount === 1 ? "thing needs" : "things need"}{" "}
            you.
          </p>
        ) : null}
      </header>

      {inboxQuery.isPending ? (
        <Card className="rounded-2xl">
          <CardContent className="grid gap-3 px-4 py-4">
            <Skeleton className="h-5 w-1/3" />
            <Skeleton className="h-14 rounded-xl" />
            <Skeleton className="h-14 rounded-xl" />
            <Skeleton className="h-14 rounded-xl" />
          </CardContent>
        </Card>
      ) : inboxQuery.isError || !data ? (
        <Card className="rounded-2xl border-destructive/40">
          <CardContent className="grid gap-3 px-4 py-6">
            <p className="font-medium text-destructive">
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
                size="sm"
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
        <>
          <section aria-label="Needs a person" className="grid gap-3">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h2 className="text-base font-medium tracking-tight">
                Needs a person
              </h2>
              <span className="font-mono text-[11px] tracking-wide text-muted-foreground">
                {waitingCount > 0 ? `${waitingCount} WAITING` : "ALL CLEAR"}
              </span>
            </div>
            {waitingCount === 0 ? (
              <Card className="rounded-2xl">
                <CardContent className="px-4 py-6 text-center">
                  <p className="font-medium">Nothing needs you right now.</p>
                  <p className="mt-1 text-sm text-muted-foreground">
                    New bookings, payments and approvals will land here.
                  </p>
                </CardContent>
              </Card>
            ) : (
              <Card className="rounded-2xl">
                <CardContent className="divide-y divide-border p-0">
                  {data.decisions.map((row) => (
                    <RowShell
                      key={row.bookingId}
                      title={row.title}
                      meta={`${row.participantName} · ${waitingLabel(row.waitingSince)}`}
                      pill={<Badge>Waiting for review</Badge>}
                      action={
                        <Button size="sm" asChild>
                          <Link
                            to="/admin/bookings/$bookingId"
                            params={{ bookingId: row.bookingId }}
                          >
                            Review
                          </Link>
                        </Button>
                      }
                    >
                      <div className="mt-1.5">
                        <BookingTypeBadge kind={row.kind} />
                      </div>
                    </RowShell>
                  ))}

                  {data.moneyToVerify.map((row) => (
                    <RowShell
                      key={row.paymentId}
                      title={row.title}
                      meta={`Payment · ${row.mode} · ref ${row.reference} · ${relativeLabel(row.createdAt)}`}
                      pill={<Badge variant="info">Money to verify</Badge>}
                      action={
                        row.bookingStatus === "claimed" ? (
                          <Button size="sm" variant="outline" asChild>
                            <Link
                              to="/admin/bookings/$bookingId"
                              params={{ bookingId: row.bookingId }}
                            >
                              Review
                            </Link>
                          </Button>
                        ) : (
                          <Button
                            size="sm"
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
                    </RowShell>
                  ))}

                  {data.pendingApprovals.map((row) => {
                    const blockedReason = approvalBlockedReason(row);
                    return (
                      <RowShell
                        key={row.registrationId}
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
                              size="sm"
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
                    <RowShell
                      key={row.intentId}
                      title={row.bookingTitle}
                      meta={`${formatPHP(row.amountCents)} hold · ${row.provider} · ${expiresLabel(row.expiresAt)}`}
                      pill={<Badge variant="warning">Expiring hold</Badge>}
                      action={
                        <Button size="sm" variant="outline" asChild>
                          <Link
                            to="/admin/bookings/$bookingId"
                            params={{ bookingId: row.bookingId }}
                          >
                            View booking
                          </Link>
                        </Button>
                      }
                    />
                  ))}
                </CardContent>
              </Card>
            )}
          </section>

          <DeliveryIssuesSection failures={data.deliveryFailures} />
          <FilesAttentionSection files={data.filesAttention} />
          <QuietLogCard waitingCount={waitingCount} />
        </>
      )}
    </div>
  );
}
