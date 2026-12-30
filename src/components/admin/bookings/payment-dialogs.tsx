// Record-payment and mark-paid dialogs for the booking detail.
import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { useMutation } from "convex/react";
import { type ReactNode, useState } from "react";
import { parsePesosToCents } from "@/components/admin/catalogue/format";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import {
  EnumSelect,
  FormActions,
  parseSelectValue,
} from "@/components/admin/shared/form-controls";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

const RECORD_MODES = [
  { value: "cash", label: "Cash" },
  { value: "gcash", label: "GCash" },
  { value: "card", label: "Card" },
  { value: "bank", label: "Bank" },
  { value: "other", label: "Other" },
] as const;
const RECORD_MODE_VALUES = RECORD_MODES.map((option) => option.value);
const LEGACY_PAYMENT_MODES = [
  { value: "cash", label: "Cash" },
  { value: "gcash", label: "GCash" },
  { value: "bank transfer", label: "Bank transfer" },
  { value: "others", label: "Other" },
] as const;
const LEGACY_MODE_VALUES = LEGACY_PAYMENT_MODES.map((option) => option.value);
const INITIAL_FORM = { amount: "", mode: "gcash", reference: "", note: "" };
type PaymentDialogProps = { bookingId: Id<"bookings">; trigger: ReactNode };
function PaymentDialog({
  kind,
  bookingId,
  trigger,
}: PaymentDialogProps & { kind: "record" | "mark-paid" }) {
  const recordPayment = useMutation(api.bookings.payments.recordPayment);
  const markBookingPaid = useMutation(api.bookings.payments.markBookingPaid);
  const { pending, run } = useAdminAction();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(INITIAL_FORM);
  const [error, setError] = useState<string | null>(null);
  const isRecord = kind === "record";
  const description = isRecord
    ? "Staff-recorded payments count as confirmed right away."
    : "Records the remaining balance as paid against a receipt.";
  const submitLabel = isRecord ? "Record payment" : "Mark paid";
  const pendingLabel = isRecord ? "Recording…" : "Marking paid…";
  const modeLabel = isRecord ? "Mode" : "Payment mode";
  const modeId = isRecord ? "record-mode" : "markpaid-mode";
  const referenceId = isRecord ? "record-reference" : "markpaid-receipt";
  const referencePlaceholder = isRecord
    ? "GCash ref or OR number"
    : "OR or transaction reference";
  const noteLabel = isRecord ? "Proof note (optional)" : "Proof of payment";
  const noteId = isRecord ? "record-proof-note" : "markpaid-proof";
  const notePlaceholder = isRecord
    ? "e.g. Screenshot sent to the group chat"
    : "e.g. GCash screenshot, ref ending 4821";
  function updateField(field: keyof typeof INITIAL_FORM, value: string) {
    setForm((current) => ({ ...current, [field]: value }));
  }
  function handleOpenChange(next: boolean) {
    if (!next) {
      setForm(INITIAL_FORM);
      setError(null);
    }
    setOpen(next);
  }
  async function handleSubmit() {
    const reference = form.reference.trim();
    const note = form.note.trim();
    const options = {
      onSuccess: () => handleOpenChange(false),
      onError: (caught: unknown) => setError(cleanErrorMessage(caught)),
      invalidate: true,
    };
    if (isRecord) {
      const amountCents = parsePesosToCents(form.amount);
      if (amountCents === null || amountCents <= 0) {
        setError("Enter a valid amount greater than ₱0.");
        return;
      }
      if (!reference) {
        setError("A receipt or reference number is required.");
        return;
      }
      setError(null);
      await run(
        () =>
          recordPayment({
            bookingId,
            amountCents,
            mode: parseSelectValue(form.mode, RECORD_MODE_VALUES, "gcash"),
            reference,
            proofNote: note || undefined,
          }),
        { ...options, successMessage: "Payment recorded" },
      );
      return;
    }
    if (!reference) {
      setError("A receipt number is required.");
      return;
    }
    if (!note) {
      setError("Describe the proof of payment.");
      return;
    }
    setError(null);
    await run(
      () =>
        markBookingPaid({
          bookingId,
          receiptString: reference,
          paymentMode: parseSelectValue(form.mode, LEGACY_MODE_VALUES, "gcash"),
          proof: note,
        }),
      {
        ...options,
        successMessage: (result) =>
          result.bookingStatus === "paid"
            ? "Payment recorded — booking marked paid"
            : "Payment recorded",
      },
    );
  }
  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
          className="grid gap-4"
        >
          <DialogHeader>
            <DialogTitle>{submitLabel}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            {isRecord ? (
              <Field>
                <FieldLabel htmlFor="record-amount">Amount (₱)</FieldLabel>
                <Input
                  id="record-amount"
                  inputMode="decimal"
                  placeholder="500.00"
                  value={form.amount}
                  onChange={(e) => updateField("amount", e.target.value)}
                  required
                />
              </Field>
            ) : null}
            <Field>
              <FieldLabel htmlFor={modeId}>{modeLabel}</FieldLabel>
              <EnumSelect
                id={modeId}
                value={form.mode}
                onValueChange={(mode) => updateField("mode", mode)}
                options={isRecord ? RECORD_MODES : LEGACY_PAYMENT_MODES}
                fallback="gcash"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={referenceId}>
                Receipt / reference no.
              </FieldLabel>
              <Input
                id={referenceId}
                placeholder={referencePlaceholder}
                value={form.reference}
                onChange={(e) => updateField("reference", e.target.value)}
                required
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={noteId}>{noteLabel}</FieldLabel>
              <Textarea
                id={noteId}
                placeholder={notePlaceholder}
                value={form.note}
                onChange={(e) => updateField("note", e.target.value)}
                required={!isRecord}
              />
            </Field>
          </FieldGroup>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <FormActions
            pending={pending}
            submitLabel={submitLabel}
            pendingLabel={pendingLabel}
            onCancel={() => handleOpenChange(false)}
          />
        </form>
      </DialogContent>
    </Dialog>
  );
}
export function RecordPaymentDialog(props: PaymentDialogProps) {
  return <PaymentDialog {...props} kind="record" />;
}
export function MarkPaidDialog(props: PaymentDialogProps) {
  return <PaymentDialog {...props} kind="mark-paid" />;
}
