// Payment dialogs for the booking detail: record a payment (staff
// recordings are verified immediately) and mark a booking paid against
// a receipt. Both call the real booking payment mutations.

import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useQueryClient } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { LoaderCircle } from "lucide-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { parsePesosToCents } from "@/components/admin/catalogue/format";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { parseSelectValue } from "@/components/admin/shared/select-utils";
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

const RECORD_MODES = ["cash", "gcash", "card", "bank", "other"] as const;
type RecordMode = (typeof RECORD_MODES)[number];

const LEGACY_PAYMENT_MODES = [
  "cash",
  "gcash",
  "bank transfer",
  "others",
] as const;
type LegacyPaymentMode = (typeof LEGACY_PAYMENT_MODES)[number];

function PaymentDialogShell({
  open,
  onOpenChange,
  trigger,
  title,
  description,
  submitLabel,
  busy,
  error,
  onSubmit,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactNode;
  title: string;
  description: string;
  submitLabel: string;
  busy: boolean;
  error: string | null;
  onSubmit: () => void;
  children: ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
          className="grid gap-4"
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <FieldGroup>{children}</FieldGroup>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? <LoaderCircle className="animate-spin" /> : null}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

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

  function resetForm() {
    setAmount("");
    setMode("gcash");
    setReference("");
    setProofNote("");
    setError(null);
  }

  function handleOpenChange(next: boolean) {
    if (!next) resetForm();
    setOpen(next);
  }

  async function handleSubmit() {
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
        proofNote: proofNote.trim() || undefined,
      });
      toast.success("Payment recorded");
      handleOpenChange(false);
      void queryClient.invalidateQueries();
    } catch (caught) {
      setError(cleanErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PaymentDialogShell
      open={open}
      onOpenChange={handleOpenChange}
      trigger={trigger}
      title="Record payment"
      description="Staff-recorded payments count as confirmed right away."
      submitLabel="Record payment"
      busy={busy}
      error={error}
      onSubmit={() => {
        void handleSubmit();
      }}
    >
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
          onValueChange={(value) =>
            setMode(parseSelectValue(value, RECORD_MODES, "gcash"))
          }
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
    </PaymentDialogShell>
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

  function resetForm() {
    setReceiptString("");
    setPaymentMode("gcash");
    setProof("");
    setError(null);
  }

  function handleOpenChange(next: boolean) {
    if (!next) resetForm();
    setOpen(next);
  }

  async function handleSubmit() {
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
      handleOpenChange(false);
      void queryClient.invalidateQueries();
    } catch (caught) {
      setError(cleanErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PaymentDialogShell
      open={open}
      onOpenChange={handleOpenChange}
      trigger={trigger}
      title="Mark paid"
      description="Records the remaining balance as paid against a receipt."
      submitLabel="Mark paid"
      busy={busy}
      error={error}
      onSubmit={() => {
        void handleSubmit();
      }}
    >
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
            setPaymentMode(
              parseSelectValue(value, LEGACY_PAYMENT_MODES, "gcash"),
            )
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
    </PaymentDialogShell>
  );
}
