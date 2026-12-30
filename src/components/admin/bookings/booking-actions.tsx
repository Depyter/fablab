// Legal next actions for the booking's kind, status, and viewer role.
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { LoaderCircle } from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  MarkPaidDialog,
  RecordPaymentDialog,
} from "@/components/admin/bookings/payment-dialogs";
import {
  canStaffAct,
  viewerIsOrgAdmin,
} from "@/components/admin/bookings/ui-helpers";
import { ConfirmActionDialog } from "@/components/admin/shared/confirm-dialog";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { EnumSelect } from "@/components/admin/shared/form-controls";
import { ErrorState } from "@/components/admin/shared/states";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Field, FieldLabel } from "@/components/ui/field";
import { Skeleton } from "@/components/ui/skeleton";

type ActionVariant = "default" | "outline" | "destructive";
const RELEASE_CONFIRM_DESCRIPTION =
  "The participant will be notified and any held seat or materials are released. You can reactivate it later from this page.";
const ACTION_DEFS = {
  approve: ["approved", "Approve", "default", "Booking approved"],
  reject: ["rejected", "Reject", "destructive", "Booking rejected"],
  cancel: ["cancelled", "Cancel booking", "destructive", "Booking cancelled"],
  complete: ["completed", "Mark completed", "default", "Marked completed"],
  toPending: ["pending", "Back to pending", "outline", "Moved back to pending"],
  reactivate: ["pending", "Reactivate", "default", "Booking reactivated"],
  toApproved: [
    "approved",
    "Back to approved",
    "outline",
    "Moved back to approved",
  ],
  claimed: ["claimed", "Mark claimed", "default", "Marked claimed"],
  toCompleted: [
    "completed",
    "Back to completed",
    "outline",
    "Moved back to completed",
  ],
  toPaid: ["paid", "Back to paid", "outline", "Moved back to paid"],
} as const satisfies Record<
  string,
  readonly [string, string, ActionVariant, string]
>;
type StatusAction = {
  to: (typeof ACTION_DEFS)[keyof typeof ACTION_DEFS][0];
  label: string;
  variant: ActionVariant;
  confirm?: { title: string; description: string };
  toast: string;
};
function toAction(key: keyof typeof ACTION_DEFS): StatusAction {
  const [to, label, variant, toast] = ACTION_DEFS[key];
  if (variant !== "destructive") return { to, label, variant, toast };
  const title =
    to === "rejected" ? "Reject this booking?" : "Cancel this booking?";
  return {
    to,
    label,
    variant,
    toast,
    confirm: { title, description: RELEASE_CONFIRM_DESCRIPTION },
  };
}
function statusActions(kind: string, status: string): Array<StatusAction> {
  const pick = (keys: ReadonlyArray<keyof typeof ACTION_DEFS>) =>
    keys.map(toAction);
  switch (status) {
    case "pending":
      return pick(["approve", "reject", "cancel"]);
    case "approved":
      return kind === "resource_booking"
        ? pick(["complete", "cancel"])
        : pick(["complete", "toPending", "cancel"]);
    case "completed":
      return kind === "resource_booking" ? [] : pick(["toApproved"]);
    case "paid":
      return kind === "service_job"
        ? pick(["claimed", "toCompleted"])
        : pick(["toCompleted"]);
    case "claimed":
      return kind === "service_job" ? pick(["toPaid"]) : [];
    case "rejected":
    case "cancelled":
      return pick(["reactivate"]);
    default:
      return [];
  }
}
type BookingActionsProps = {
  bookingId: Id<"bookings">;
  kind: string;
  status: string;
  participantProfileId: string;
  assignedStaffProfileId: string | null;
  dueCents: number;
  unverifiedCents: number;
  /** Render bare action sections (no Card) for embedding in the money card. */
  embedded?: boolean;
};
export function BookingActions({
  bookingId,
  kind,
  status,
  participantProfileId,
  assignedStaffProfileId,
  dueCents,
  unverifiedCents,
  embedded = false,
}: BookingActionsProps) {
  const profileQuery = useQuery({
    ...convexQuery(api.identity.profiles.getMyProfile, {}),
    retry: false,
  });
  const updateBookingStatus = useMutation(
    api.bookings.bookings.updateBookingStatus,
  );
  const { run } = useAdminAction();
  const [busy, setBusy] = useState<string | null>(null);
  const profile = profileQuery.data;
  const viewerId = profile?._id;
  const viewerCanAct = canStaffAct(profile, participantProfileId);
  const staffQuery = useQuery({
    ...convexQuery(api.identity.memberships.listAssignableStaff, {}),
    enabled: viewerCanAct,
    retry: false,
  });
  const wrap = (body: ReactNode) =>
    embedded ? (
      body
    ) : (
      <Card>
        <CardContent>{body}</CardContent>
      </Card>
    );
  if (profileQuery.isPending) {
    return wrap(
      <div className="grid gap-2">
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-9 w-64 max-w-full rounded-full" />
      </div>,
    );
  }
  if (profileQuery.isError) {
    return wrap(
      <ErrorState
        title="Couldn’t load your account permissions"
        message={cleanErrorMessage(profileQuery.error)}
        onRetry={() => void profileQuery.refetch()}
      />,
    );
  }
  if (!viewerCanAct) {
    return wrap(
      <p className="text-sm text-muted-foreground">
        {viewerId === participantProfileId
          ? "This is your booking — FabLab staff handle approvals and payments here. We'll notify you when anything changes."
          : "Staff actions aren't available on your account. This page is read-only for you."}
      </p>,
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
  const markPaidBlockedByUnverified =
    showMarkPaid && dueCents - unverifiedCents <= 0;
  const reasons = [
    markPaidBlockedByUnverified && "Confirm or void unverified payments first",
    approveBlockedReason,
    terminal && `Payments can't be recorded on a ${status} booking.`,
    !terminal &&
      status !== "paid" &&
      dueCents <= 0 &&
      "Nothing is due, so there's no payment to record.",
    status === "paid" && "This booking is paid in full.",
    kind === "resource_booking" &&
      status === "completed" &&
      "This booking moves to Paid automatically once recorded payments cover the total.",
  ].filter((reason): reason is string => Boolean(reason));
  async function performTransition(action: StatusAction) {
    setBusy(action.to);
    try {
      await updateBookingStatus({ bookingId, status: action.to });
    } finally {
      setBusy(null);
    }
  }
  const assignableStaff = staffQuery.data ?? [];
  async function runAssign(makerId: Id<"userProfile"> | null) {
    setBusy("assign");
    try {
      await run(() => updateBookingStatus({ bookingId, makerId }), {
        successMessage: makerId ? "Maker assigned" : "Maker unassigned",
        invalidate: true,
      });
    } finally {
      setBusy(null);
    }
  }
  const content = (
    <div className="grid gap-5">
      {actions.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {actions.map((action) => {
            const blocked =
              action.to === "approved" ? approveBlockedReason : null;
            const trigger = (
              <Button
                variant={action.variant}
                disabled={busy !== null || blocked !== null}
                title={blocked ?? undefined}
                onClick={
                  action.confirm
                    ? undefined
                    : () => {
                        void run(() => performTransition(action), {
                          successMessage: action.toast,
                          invalidate: true,
                        });
                      }
                }
              >
                {busy === action.to ? (
                  <LoaderCircle className="animate-spin" />
                ) : null}
                {action.label}
              </Button>
            );
            const key = `${action.to}-${action.label}`;
            if (!action.confirm) {
              return (
                <span key={key} className="inline-flex">
                  {trigger}
                </span>
              );
            }
            return (
              <ConfirmActionDialog
                key={key}
                trigger={trigger}
                title={action.confirm.title}
                description={action.confirm.description}
                confirmLabel={action.label}
                cancelLabel="Keep booking"
                variant={
                  action.variant === "destructive" ? "destructive" : "default"
                }
                successMessage={action.toast}
                invalidate
                onConfirm={() => performTransition(action)}
              />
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
      {terminal ? null : (
        <div className="grid gap-2 border-t border-border pt-4">
          <div className="flex flex-wrap items-end gap-2">
            <Field className="min-w-56 flex-1">
              <FieldLabel htmlFor="assign-maker">Assigned maker</FieldLabel>
              <EnumSelect
                id="assign-maker"
                value={assignedStaffProfileId ?? ""}
                fallback=""
                options={assignableStaff.map((person) => ({
                  value: person._id,
                  label: person.name,
                }))}
                placeholder={
                  staffQuery.isPending
                    ? "Loading staff…"
                    : "Unassigned — pick a maker"
                }
                disabled={busy !== null || staffQuery.isPending}
                onValueChange={(value) => {
                  const matched = assignableStaff.find(
                    (person) => person._id === value,
                  );
                  if (matched) void runAssign(matched._id);
                }}
              />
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
      )}
      {showRecordPayment || showMarkPaid ? (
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
