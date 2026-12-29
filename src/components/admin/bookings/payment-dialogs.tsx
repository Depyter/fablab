// Payment dialogs for the booking detail: record a payment (staff
// recordings are verified immediately) and mark a booking paid against
// a receipt. Both call the real booking payment mutations.

import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useQueryClient } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { LoaderCircle } from "lucide-react";
import { type ReactNode, type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { parsePesosToCents } from "@/components/admin/catalogue/format";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

type RecordMode = "cash" | "gcash" | "card" | "bank" | "other";
type LegacyPaymentMode = "cash" | "gcash" | "bank transfer" | "others";

export function RecordPaymentDialog({
  bookingId,
  trigger,
}: {
  bookingId: Id<"bookings">;
  trigger: ReactNode;
}) {
  const queryClient = useQueryClient();
  const recordPayment = useMutation(api.bookings.payments.recordPayment);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState("");
  const [mode, setMode] = useState<RecordMode>("gcash");
  const [reference, setReference] = useState("");
  const [proofNote, setProofNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const amountCents = parsePesosToCents(amount);
    if (amountCents === null || amountCents <= 0) {
      setError("Enter a valid amount greater than ₱0.");
      return;
    }
    if (!reference.trim()) {
      setError("A receipt or reference number is required.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await recordPayment({
        bookingId,
        amountCents,
        mode,
        reference: reference.trim(),
        proofNote: proofNote.trim() ? proofNote.trim() : undefined,
      });
      toast.success("Payment recorded");
      setOpen(false);
      setAmount("");
      setReference("");
      setProofNote("");
      void queryClient.invalidateQueries();
    } catch (caught) {
      setError(cleanErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <form
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
          className="grid gap-4"
        >
          <DialogHeader>
            <DialogTitle>Record payment</DialogTitle>
            <DialogDescription>
              Staff-recorded payments count as confirmed right away.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="record-amount">Amount (₱)</FieldLabel>
              <Input
                id="record-amount"
                inputMode="decimal"
                placeholder="500.00"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                required
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="record-mode">Mode</FieldLabel>
              <Select
                value={mode}
                onValueChange={(value) => setMode(value as RecordMode)}
              >
                <SelectTrigger id="record-mode">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="cash">Cash</SelectItem>
                  <SelectItem value="gcash">GCash</SelectItem>
                  <SelectItem value="card">Card</SelectItem>
                  <SelectItem value="bank">Bank</SelectItem>
                  <SelectItem value="other">Other</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="record-reference">
                Receipt / reference no.
              </FieldLabel>
              <Input
                id="record-reference"
                placeholder="GCash ref or OR number"
                value={reference}
                onChange={(event) => setReference(event.target.value)}
                required
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="record-proof-note">
                Proof note (optional)
              </FieldLabel>
              <Textarea
                id="record-proof-note"
                placeholder="e.g. Screenshot sent to the group chat"
                value={proofNote}
                onChange={(event) => setProofNote(event.target.value)}
              />
            </Field>
          </FieldGroup>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? <LoaderCircle className="animate-spin" /> : null}
              Record payment
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function MarkPaidDialog({
  bookingId,
  trigger,
}: {
  bookingId: Id<"bookings">;
  trigger: ReactNode;
}) {
  const queryClient = useQueryClient();
  const markBookingPaid = useMutation(api.bookings.payments.markBookingPaid);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [receiptString, setReceiptString] = useState("");
  const [paymentMode, setPaymentMode] = useState<LegacyPaymentMode>("gcash");
  const [proof, setProof] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!receiptString.trim()) {
      setError("A receipt number is required.");
      return;
    }
    if (!proof.trim()) {
      setError("Describe the proof of payment.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await markBookingPaid({
        bookingId,
        receiptString: receiptString.trim(),
        paymentMode,
        proof: proof.trim(),
      });
      toast.success(
        result.bookingStatus === "paid"
          ? "Payment recorded — booking marked paid"
          : "Payment recorded",
      );
      setOpen(false);
      setReceiptString("");
      setProof("");
      void queryClient.invalidateQueries();
    } catch (caught) {
      setError(cleanErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <form
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
          className="grid gap-4"
        >
          <DialogHeader>
            <DialogTitle>Mark paid</DialogTitle>
            <DialogDescription>
              Records the remaining balance as paid against a receipt.
            </DialogDescription>
          </DialogHeader>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="markpaid-receipt">
                Receipt / reference no.
              </FieldLabel>
              <Input
                id="markpaid-receipt"
                placeholder="OR or transaction reference"
                value={receiptString}
                onChange={(event) => setReceiptString(event.target.value)}
                required
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="markpaid-mode">Payment mode</FieldLabel>
              <Select
                value={paymentMode}
                onValueChange={(value) =>
                  setPaymentMode(value as LegacyPaymentMode)
                }
              >
                <SelectTrigger id="markpaid-mode">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="cash">Cash</SelectItem>
                  <SelectItem value="gcash">GCash</SelectItem>
                  <SelectItem value="bank transfer">Bank transfer</SelectItem>
                  <SelectItem value="others">Other</SelectItem>
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="markpaid-proof">Proof of payment</FieldLabel>
              <Textarea
                id="markpaid-proof"
                placeholder="e.g. GCash screenshot, ref ending 4821"
                value={proof}
                onChange={(event) => setProof(event.target.value)}
                required
              />
            </Field>
          </FieldGroup>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setOpen(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? <LoaderCircle className="animate-spin" /> : null}
              Mark paid
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
