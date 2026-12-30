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
  canStaffAct,
  viewerIsOrgAdmin,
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

const RELEASE_CONFIRM_DESCRIPTION =
  "The participant will be notified and any held seat or materials are released. You can reactivate it later from this page.";

const APPROVE: StatusAction = {
  to: "approved",
  label: "Approve",
  variant: "default",
  toast: "Booking approved",
};
const REJECT: StatusAction = {
  to: "rejected",
  label: "Reject",
  variant: "destructive",
  confirm: {
    title: "Reject this booking?",
    description: RELEASE_CONFIRM_DESCRIPTION,
  },
  toast: "Booking rejected",
};
const CANCEL: StatusAction = {
  to: "cancelled",
  label: "Cancel booking",
  variant: "destructive",
  confirm: {
    title: "Cancel this booking?",
    description: RELEASE_CONFIRM_DESCRIPTION,
  },
  toast: "Booking cancelled",
};
const COMPLETE: StatusAction = {
  to: "completed",
  label: "Mark completed",
  variant: "default",
  toast: "Marked completed",
};
const BACK_TO_PENDING: StatusAction = {
  to: "pending",
  label: "Back to pending",
  variant: "outline",
  toast: "Moved back to pending",
};
const REACTIVATE: StatusAction = {
  to: "pending",
  label: "Reactivate",
  variant: "default",
  toast: "Booking reactivated",
};
const BACK_TO_APPROVED: StatusAction = {
  to: "approved",
  label: "Back to approved",
  variant: "outline",
  toast: "Moved back to approved",
};
const MARK_CLAIMED: StatusAction = {
  to: "claimed",
  label: "Mark claimed",
  variant: "default",
  toast: "Marked claimed",
};
const BACK_TO_COMPLETED: StatusAction = {
  to: "completed",
  label: "Back to completed",
  variant: "outline",
  toast: "Moved back to completed",
};
const BACK_TO_PAID: StatusAction = {
  to: "paid",
  label: "Back to paid",
  variant: "outline",
  toast: "Moved back to paid",
};

function statusActions(kind: string, status: string): Array<StatusAction> {
  switch (status) {
    case "pending":
      return [APPROVE, REJECT, CANCEL];
    case "approved":
      return kind === "resource_booking"
        ? [COMPLETE, CANCEL]
        : [COMPLETE, BACK_TO_PENDING, CANCEL];
    case "completed":
      return kind === "resource_booking" ? [] : [BACK_TO_APPROVED];
    case "paid":
      return kind === "service_job"
        ? [MARK_CLAIMED, BACK_TO_COMPLETED]
        : [BACK_TO_COMPLETED];
    case "claimed":
      return kind === "service_job" ? [BACK_TO_PAID] : [];
    case "rejected":
    case "cancelled":
      return [REACTIVATE];
    default:
      return [];
  }
}

function StatusActionButton({
  action,
  busy,
  blockedReason,
  onTransition,
}: {
  action: StatusAction;
  busy: string | null;
  blockedReason: string | null;
  onTransition: (action: StatusAction) => void;
}) {
  const button = (
    <Button
      variant={action.variant}
      disabled={busy !== null || blockedReason !== null}
      title={blockedReason ?? undefined}
    >
      {busy === action.to ? <LoaderCircle className="animate-spin" /> : null}
      {action.label}
    </Button>
  );

  if (action.confirm) {
    return (
      <AlertDialog>
        <AlertDialogTrigger asChild>{button}</AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{action.confirm.title}</AlertDialogTitle>
            <AlertDialogDescription>
              {action.confirm.description}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep booking</AlertDialogCancel>
            <AlertDialogAction
              variant={action.variant}
              onClick={() => {
                onTransition(action);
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
    <span className="inline-flex">
      <Button
        variant={action.variant}
        disabled={busy !== null || blockedReason !== null}
        title={blockedReason ?? undefined}
        onClick={() => {
          onTransition(action);
        }}
      >
        {busy === action.to ? <LoaderCircle className="animate-spin" /> : null}
        {action.label}
      </Button>
    </span>
  );
}

function AssignStaffControl({
  assignedStaffProfileId,
  assignableStaff,
  loading,
  busy,
  onAssign,
}: {
  assignedStaffProfileId: string | null;
  assignableStaff: Array<{ _id: Id<"userProfile">; name: string }>;
  loading: boolean;
  busy: boolean;
  onAssign: (makerId: Id<"userProfile"> | null) => Promise<void>;
}) {
  return (
    <div className="grid gap-2 border-t border-border pt-4">
      <div className="flex flex-wrap items-end gap-2">
        <Field className="min-w-56 flex-1">
          <FieldLabel htmlFor="assign-maker">Assigned maker</FieldLabel>
          <Select
            value={assignedStaffProfileId ?? undefined}
            onValueChange={(value) => {
              const matched = assignableStaff.find(
                (person) => person._id === value,
              );
              if (matched) void onAssign(matched._id);
            }}
            disabled={busy || loading}
          >
            <SelectTrigger id="assign-maker">
              <SelectValue
                placeholder={
                  loading ? "Loading staff…" : "Unassigned — pick a maker"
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
            disabled={busy}
            onClick={() => {
              void onAssign(null);
            }}
          >
            Unassign
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function PaymentActions({
  bookingId,
  showRecordPayment,
  showMarkPaid,
  markPaidBlockedByUnverified,
}: {
  bookingId: Id<"bookings">;
  showRecordPayment: boolean;
  showMarkPaid: boolean;
  markPaidBlockedByUnverified: boolean;
}) {
  if (!showRecordPayment && !showMarkPaid) return null;
  return (
    <div className="grid gap-2 border-t border-border pt-4">
      <h3 className="text-sm font-semibold">Payments</h3>
      <div className="flex flex-wrap gap-2">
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
  );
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
  const viewerCanAct = canStaffAct(profile, participantProfileId);

  const staffQuery = useQuery({
    ...convexQuery(api.identity.memberships.listAssignableStaff, {}),
    enabled: viewerCanAct,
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

  if (!viewerCanAct) {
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
  const viewerIsAdmin = viewerIsOrgAdmin(profile);
  const viewerIsAssignee = viewerId === assignedStaffProfileId;
  const makerAssigned = assignedStaffProfileId !== null;

  const approveBlockedReason =
    kind === "service_job" && status === "pending"
      ? !makerAssigned
        ? "Assign a maker before approving — fabrication jobs need one."
        : !(viewerIsAssignee || viewerIsAdmin)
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

  const content = (
    <div className="grid gap-5">
      {actions.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {actions.map((action) => (
            <StatusActionButton
              key={`${action.to}-${action.label}`}
              action={action}
              busy={busy}
              blockedReason={
                action.to === "approved" ? approveBlockedReason : null
              }
              onTransition={(nextAction) => {
                void runTransition(nextAction);
              }}
            />
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          No status changes are available from{" "}
          <span className="font-medium text-foreground">{status}</span> right
          now.
        </p>
      )}

      {!terminal ? (
        <AssignStaffControl
          assignedStaffProfileId={assignedStaffProfileId}
          assignableStaff={staffQuery.data ?? []}
          loading={staffQuery.isPending}
          busy={busy !== null}
          onAssign={runAssign}
        />
      ) : null}

      <PaymentActions
        bookingId={bookingId}
        showRecordPayment={showRecordPayment}
        showMarkPaid={showMarkPaid}
        markPaidBlockedByUnverified={markPaidBlockedByUnverified}
      />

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
