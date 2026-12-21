// Payments on a booking, with a Confirm action on each unverified
// participant-submitted payment (the one next legal action for that row).
import { api } from "@convex/_generated/api";
import { useQueryClient } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { LoaderCircle } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { PaymentStatusPill } from "@/components/admin/shared/badges";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { formatDateTime, formatPHP } from "@/components/admin/shared/format";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";

export type BookingPaymentView = {
  _id: string;
  kind: string;
  amountCents: number;
  mode: string;
  reference: string;
  status: string;
  proofNote: string;
  recordedByName: string;
  createdAt: number;
  proofFiles: Array<{
    fileId: string;
    url: string | null;
    originalName: string;
    mimeType: string;
  }>;
};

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
  const queryClient = useQueryClient();
  const confirmPayment = useMutation(api.bookings.payments.confirmPayment);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function handleConfirm(paymentId: string) {
    setBusyId(paymentId);
    try {
      // paymentId comes from the detail DTO (Id<"payments">).
      await confirmPayment({
        paymentId: paymentId as Parameters<
          typeof confirmPayment
        >[0]["paymentId"],
      });
      toast.success("Payment confirmed");
      void queryClient.invalidateQueries();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <h2 className="text-base font-semibold tracking-tight">Payments</h2>
      </CardHeader>
      <CardContent className="p-0">
        {payments.length === 0 ? (
          <p className="px-5 py-6 text-sm text-muted-foreground">
            No payments recorded yet.
          </p>
        ) : (
          <ul className="divide-y divide-border">
            {payments.map((payment) => (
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
                  <p className="text-sm break-words text-muted-foreground">
                    {MODE_LABELS[payment.mode] ?? payment.mode} · ref{" "}
                    <span className="font-mono text-xs break-all">
                      {payment.reference}
                    </span>{" "}
                    · {payment.recordedByName} ·{" "}
                    {formatDateTime(payment.createdAt)}
                  </p>
                  {payment.proofNote ? (
                    <p className="text-sm break-words text-muted-foreground">
                      {payment.proofNote}
                    </p>
                  ) : null}
                  {payment.proofFiles.length > 0 ? (
                    <p className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-sm">
                      {payment.proofFiles.map((file) =>
                        file.url ? (
                          <a
                            key={file.fileId}
                            href={file.url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex min-h-11 items-center font-medium break-all text-primary underline-offset-4 hover:underline sm:min-h-6"
                          >
                            {file.originalName}
                          </a>
                        ) : (
                          <span
                            key={file.fileId}
                            className="text-muted-foreground"
                          >
                            {file.originalName}
                          </span>
                        ),
                      )}
                    </p>
                  ) : null}
                </div>
                <PaymentStatusPill status={payment.status} />
                {canConfirm &&
                payment.status === "unverified" &&
                payment.kind === "payment" ? (
                  <Button
                    disabled={busyId === payment._id}
                    className="w-full sm:w-auto"
                    onClick={() => {
                      void handleConfirm(payment._id);
                    }}
                  >
                    {busyId === payment._id ? (
                      <LoaderCircle className="animate-spin" />
                    ) : null}
                    Confirm {formatPHP(payment.amountCents)}
                  </Button>
                ) : bookingStatus === "claimed" &&
                  payment.status === "unverified" &&
                  payment.kind === "payment" ? (
                  <span className="text-sm text-muted-foreground">
                    Claimed — confirm after unclaiming
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
