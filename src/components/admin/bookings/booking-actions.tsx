// Booking actions bar: only the legal next actions for the booking's
// kind, status, and the viewer's role. Illegal moves are hidden and
// explained in plain words instead of surfacing as backend errors.

import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { LoaderCircle } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
  MarkPaidDialog,
  RecordPaymentDialog,
} from "@/components/admin/bookings/payment-dialogs";
import {
  canStaffAct as canStaffActOnBooking,
  viewerIsOrgAdmin as profileIsOrgAdmin,
} from "@/components/admin/bookings/ui-helpers";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { ErrorState } from "@/components/admin/shared/states";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";

type BookingStatus =
  | "pending"
  | "approved"
  | "completed"
  | "paid"
  | "claimed"
  | "rejected"
  | "cancelled";

type StatusAction = {
  to: BookingStatus;
  label: string;
  variant: "default" | "outline" | "destructive";
  confirm?: { title: string; description: string };
  toast: string;
};

function statusActions(kind: string, status: string): Array<StatusAction> {
  const approve: StatusAction = {
    to: "approved",
    label: "Approve",
    variant: "default",
    toast: "Booking approved",
  };
  const reject: StatusAction = {
    to: "rejected",
    label: "Reject",
    variant: "destructive",
    confirm: {
      title: "Reject this booking?",
      description:
        "The participant will be notified and any held seat or materials are released. You can reactivate it later from this page.",
    },
    toast: "Booking rejected",
  };
  const cancel: StatusAction = {
    to: "cancelled",
    label: "Cancel booking",
    variant: "destructive",
    confirm: {
      title: "Cancel this booking?",
      description:
        "The participant will be notified and any held seat or materials are released. You can reactivate it later from this page.",
    },
    toast: "Booking cancelled",
  };
  const complete: StatusAction = {
    to: "completed",
    label: "Mark completed",
    variant: "default",
    toast: "Marked completed",
  };
  const backToPending: StatusAction = {
    to: "pending",
    label: "Back to pending",
    variant: "outline",
    toast: "Moved back to pending",
  };
  const reactivate: StatusAction = {
    to: "pending",
    label: "Reactivate",
    variant: "default",
    toast: "Booking reactivated",
  };

  if (kind === "service_job") {
    switch (status) {
      case "pending":
        return [approve, reject, cancel];
      case "approved":
        return [complete, backToPending, cancel];
      case "completed":
        return [
          {
            ...backToPending,
            to: "approved",
            label: "Back to approved",
            toast: "Moved back to approved",
          },
        ];
      case "paid":
        return [
          {
            to: "claimed",
            label: "Mark claimed",
            variant: "default",
            toast: "Marked claimed",
          },
          {
            to: "completed",
            label: "Back to completed",
            variant: "outline",
            toast: "Moved back to completed",
          },
        ];
      case "claimed":
        return [
          {
            to: "paid",
            label: "Back to paid",
            variant: "outline",
            toast: "Moved back to paid",
          },
        ];
      case "rejected":
      case "cancelled":
        return [reactivate];
      default:
        return [];
    }
  }

  if (kind === "event") {
    switch (status) {
      case "pending":
        return [approve, reject, cancel];
      case "approved":
        return [complete, backToPending, cancel];
      case "completed":
        return [
          {
            ...backToPending,
            to: "approved",
            label: "Back to approved",
            toast: "Moved back to approved",
          },
        ];
      case "paid":
        return [
          {
            to: "completed",
            label: "Back to completed",
            variant: "outline",
            toast: "Moved back to completed",
          },
        ];
      case "rejected":
      case "cancelled":
        return [reactivate];
      default:
        return [];
    }
  }

  // resource_booking
  switch (status) {
    case "pending":
      return [approve, reject, cancel];
    case "approved":
      return [
        complete,
        {
          to: "cancelled",
          label: "Cancel booking",
          variant: "destructive",
          confirm: cancel.confirm,
          toast: "Booking cancelled",
        },
      ];
    case "paid":
      return [
        {
          to: "completed",
          label: "Back to completed",
          variant: "outline",
          toast: "Moved back to completed",
        },
      ];
    case "rejected":
    case "cancelled":
      return [reactivate];
    default:
      return [];
  }
}

export function BookingActions({
  bookingId,
  kind,
  status,
  participantProfileId,
  assignedStaffProfileId,
  dueCents,
  unverifiedCents,
  embedded = false,
}: {
  bookingId: Id<"bookings">;
  kind: string;
  status: string;
  participantProfileId: string;
  assignedStaffProfileId: string | null;
  dueCents: number;
  unverifiedCents: number;
  /** Render bare action sections (no Card) for embedding in the money card. */
  embedded?: boolean;
}) {
  const queryClient = useQueryClient();
  const profileQuery = useQuery({
    ...convexQuery(api.identity.profiles.getMyProfile, {}),
    retry: false,
  });
  const updateBookingStatus = useMutation(
    api.bookings.bookings.updateBookingStatus,
  );
  const [busy, setBusy] = useState<string | null>(null);

  const profile = profileQuery.data;
  const viewerId = profile?._id;
  const isParticipant = viewerId === participantProfileId;
  const canStaffAct = canStaffActOnBooking(profile, participantProfileId);

  const staffQuery = useQuery({
    ...convexQuery(api.identity.memberships.listAssignableStaff, {}),
    enabled: canStaffAct,
    retry: false,
  });

  if (profileQuery.isPending) {
    const skeleton = (
      <div className="grid gap-2">
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-9 w-64 max-w-full rounded-full" />
      </div>
    );
    return embedded ? (
      skeleton
    ) : (
      <Card>
        <CardContent>{skeleton}</CardContent>
      </Card>
    );
  }

  if (profileQuery.isError) {
    const errorState = (
      <ErrorState
        title="Couldn’t load your account permissions"
        message={cleanErrorMessage(profileQuery.error)}
        onRetry={() => void profileQuery.refetch()}
      />
    );
    return embedded ? (
      errorState
    ) : (
      <Card>
        <CardContent>{errorState}</CardContent>
      </Card>
    );
  }

  if (!canStaffAct) {
    const message = (
      <p className="text-sm text-muted-foreground">
        {isParticipant
          ? "This is your booking — FabLab staff handle approvals and payments here. We'll notify you when anything changes."
          : "Staff actions aren't available on your account. This page is read-only for you."}
      </p>
    );
    return embedded ? (
      message
    ) : (
      <Card>
        <CardContent>{message}</CardContent>
      </Card>
    );
  }

  const actions = statusActions(kind, status);
  const viewerIsOrgAdmin = profileIsOrgAdmin(profile);
  const viewerIsAssignee = viewerId === assignedStaffProfileId;
  const makerAssigned = assignedStaffProfileId !== null;

  const approveBlockedReason =
    kind === "service_job" && status === "pending"
      ? !makerAssigned
        ? "Assign a maker before approving — fabrication jobs need one."
        : !(viewerIsAssignee || viewerIsOrgAdmin)
          ? "Only the assigned maker or an owner/admin can approve this booking."
          : null
      : null;

  const terminal =
    status === "cancelled" || status === "rejected" || status === "claimed";
  const showRecordPayment = !terminal && status !== "paid" && dueCents > 0;
  const showMarkPaid =
    dueCents > 0 &&
    (status === "pending" || status === "approved" || status === "completed");
  // Recorded payments alone leave a balance, but unverified payments
  // already cover it on paper — marking paid now would double-count them
  // once confirmed. Block until they are confirmed or voided.
  const frontendRemainingCents = dueCents - unverifiedCents;
  const markPaidBlockedByUnverified =
    showMarkPaid && frontendRemainingCents <= 0;

  const reasons: Array<string> = [];
  if (markPaidBlockedByUnverified) {
    reasons.push("Confirm or void unverified payments first");
  }
  if (approveBlockedReason) reasons.push(approveBlockedReason);
  if (terminal) {
    reasons.push(`Payments can't be recorded on a ${status} booking.`);
  }
  if (!terminal && status !== "paid" && dueCents <= 0) {
    reasons.push("Nothing is due, so there's no payment to record.");
  }
  if (status === "paid") {
    reasons.push("This booking is paid in full.");
  }
  if (kind === "resource_booking" && status === "completed") {
    reasons.push(
      "This booking moves to Paid automatically once recorded payments cover the total.",
    );
  }

  async function runTransition(action: StatusAction) {
    setBusy(action.to);
    try {
      await updateBookingStatus({ bookingId, status: action.to });
      toast.success(action.toast);
      void queryClient.invalidateQueries();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setBusy(null);
    }
  }

  async function runAssign(makerId: Id<"userProfile"> | null) {
    setBusy("assign");
    try {
      await updateBookingStatus({ bookingId, makerId });
      toast.success(makerId ? "Maker assigned" : "Maker unassigned");
      void queryClient.invalidateQueries();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setBusy(null);
    }
  }

  const assignableStaff = staffQuery.data ?? [];

  const content = (
    <div className="grid gap-5">
      {actions.length > 0 ? (
        <div className="flex flex-nowrap gap-2 overflow-x-auto pb-1">
          {actions.map((action) => {
            const blocked =
              action.to === "approved" && approveBlockedReason !== null;
            const button = (
              <Button
                variant={action.variant}
                disabled={busy !== null || blocked}
                title={blocked ? approveBlockedReason : undefined}
              >
                {busy === action.to ? (
                  <LoaderCircle className="animate-spin" />
                ) : null}
                {action.label}
              </Button>
            );
            if (action.confirm) {
              return (
                <AlertDialog key={`${action.to}-${action.label}`}>
                  <AlertDialogTrigger asChild>{button}</AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>
                        {action.confirm.title}
                      </AlertDialogTitle>
                      <AlertDialogDescription>
                        {action.confirm.description}
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Keep booking</AlertDialogCancel>
                      <AlertDialogAction
                        variant={action.variant}
                        onClick={() => {
                          void runTransition(action);
                        }}
                      >
                        {action.label}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              );
            }
            return (
              <span
                key={`${action.to}-${action.label}`}
                className="inline-flex"
              >
                <Button
                  variant={action.variant}
                  disabled={busy !== null || blocked}
                  title={blocked ? approveBlockedReason : undefined}
                  onClick={() => {
                    void runTransition(action);
                  }}
                >
                  {busy === action.to ? (
                    <LoaderCircle className="animate-spin" />
                  ) : null}
                  {action.label}
                </Button>
              </span>
            );
          })}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          No status changes are available from{" "}
          <span className="font-medium text-foreground">{status}</span> right
          now.
        </p>
      )}

      {!terminal ? (
        <div className="grid gap-2 border-t border-border pt-4">
          <div className="flex flex-wrap items-end gap-2">
            <Field className="min-w-56 flex-1">
              <FieldLabel htmlFor="assign-maker">Assigned maker</FieldLabel>
              <Select
                value={assignedStaffProfileId ?? undefined}
                onValueChange={(value) => {
                  void runAssign(value as Id<"userProfile">);
                }}
                disabled={busy !== null || staffQuery.isPending}
              >
                <SelectTrigger id="assign-maker">
                  <SelectValue
                    placeholder={
                      staffQuery.isPending
                        ? "Loading staff…"
                        : "Unassigned — pick a maker"
                    }
                  />
                </SelectTrigger>
                <SelectContent>
                  {assignableStaff.map((person) => (
                    <SelectItem key={person._id} value={person._id}>
                      {person.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {assignedStaffProfileId ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy !== null}
                onClick={() => {
                  void runAssign(null);
                }}
              >
                Unassign
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {showRecordPayment || showMarkPaid ? (
        <div className="grid gap-2 border-t border-border pt-4">
          <h3 className="text-sm font-semibold">Payments</h3>
          <div className="flex flex-nowrap gap-2 overflow-x-auto pb-1">
            {showRecordPayment ? (
              <RecordPaymentDialog
                bookingId={bookingId}
                trigger={<Button variant="outline">Record payment</Button>}
              />
            ) : null}
            {showMarkPaid ? (
              markPaidBlockedByUnverified ? (
                <Button
                  variant="outline"
                  disabled
                  title="Confirm or void unverified payments first"
                >
                  Mark paid
                </Button>
              ) : (
                <MarkPaidDialog
                  bookingId={bookingId}
                  trigger={<Button variant="outline">Mark paid</Button>}
                />
              )
            ) : null}
          </div>
        </div>
      ) : null}

      {reasons.length > 0 ? (
        <ul className="grid gap-1 text-sm text-muted-foreground">
          {reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );

  if (embedded) return content;
  return (
    <Card>
      <CardHeader>
        <h2 className="text-base font-semibold tracking-tight">Actions</h2>
      </CardHeader>
      <CardContent>{content}</CardContent>
    </Card>
  );
}
