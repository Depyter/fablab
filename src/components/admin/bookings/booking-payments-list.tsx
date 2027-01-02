// Payments on a booking, with Confirm on each unverified payment.
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { LoaderCircle } from "lucide-react";
import { useState } from "react";
import { FileAttachmentGallery } from "@/components/admin/shared/attachments";
import { PaymentStatusPill } from "@/components/admin/shared/badges";
import { formatDateTime, formatPHP } from "@/components/admin/shared/format";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";

export type BookingPaymentView = FunctionReturnType<
  typeof api.bookings.queries.getBookingDetails
>["payments"][number];
const MODE_LABELS: Record<string, string> = {
  cash: "Cash",
  gcash: "GCash",
  card: "Card",
  bank: "Bank",
  other: "Other",
};
export function BookingPaymentsList({
  payments,
  canConfirm,
  bookingStatus,
}: {
  payments: Array<BookingPaymentView>;
  canConfirm: boolean;
  bookingStatus?: string;
}) {
  const confirmPayment = useMutation(api.bookings.mutations.confirmPayment);
  const { run } = useAdminAction();
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  function markPaymentBusy(paymentId: string, busy: boolean) {
    setBusyIds((current) => {
      const next = new Set(current);
      if (busy) {
        next.add(paymentId);
      } else {
        next.delete(paymentId);
      }
      return next;
    });
  }
  function handleConfirm(paymentId: Id<"payments">) {
    const pending = run(() => confirmPayment({ paymentId }), {
      actionKey: paymentId,
      successMessage: "Payment confirmed",
      invalidate: true,
    });
    if (!pending) return;
    markPaymentBusy(paymentId, true);
    const clearBusy = () => markPaymentBusy(paymentId, false);
    void pending.then(clearBusy, clearBusy);
  }
  return (
    <Card>
      <CardHeader>
        <h2 className="text-base font-semibold tracking-tight">Payments</h2>
      </CardHeader>
      <CardContent>
        {payments.length === 0 ? (
          <p className="px-5 py-6 text-sm text-muted-foreground">
            No payments recorded yet.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {payments.map((payment) => {
              const isUnverifiedPayment =
                payment.status === "unverified" && payment.kind === "payment";
              return (
                <li
                  key={payment._id}
                  className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 py-3.5"
                >
                  <div className="min-w-0 flex-1">
                    <p className="font-medium tabular-nums">
                      {payment.kind === "refund" ? "−" : ""}
                      {formatPHP(payment.amountCents)}
                      {payment.kind === "refund" ? (
                        <span className="ml-2 text-sm font-normal text-muted-foreground">
                          Refund
                        </span>
                      ) : null}
                    </p>
                    <p className="text-sm wrap-break-word text-muted-foreground">
                      {MODE_LABELS[payment.mode] ?? payment.mode} · ref{" "}
                      <span className="font-mono text-xs break-all">
                        {payment.reference}
                      </span>{" "}
                      · {payment.recordedByName} ·{" "}
                      {formatDateTime(payment.createdAt)}
                    </p>
                    {payment.proofNote ? (
                      <p className="text-sm wrap-break-word text-muted-foreground">
                        {payment.proofNote}
                      </p>
                    ) : null}
                    {payment.proofFiles.length > 0 ? (
                      <div className="mt-2 max-w-xl">
                        <FileAttachmentGallery
                          files={payment.proofFiles}
                          compact
                        />
                      </div>
                    ) : null}
                  </div>
                  <PaymentStatusPill status={payment.status} />
                  {canConfirm && isUnverifiedPayment ? (
                    <Button
                      disabled={busyIds.has(payment._id)}
                      onClick={() => handleConfirm(payment._id)}
                    >
                      {busyIds.has(payment._id) ? (
                        <LoaderCircle className="animate-spin" />
                      ) : null}
                      Confirm {formatPHP(payment.amountCents)}
                    </Button>
                  ) : bookingStatus === "claimed" && isUnverifiedPayment ? (
                    <span className="text-sm text-muted-foreground">
                      Claimed — confirm after unclaiming
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
