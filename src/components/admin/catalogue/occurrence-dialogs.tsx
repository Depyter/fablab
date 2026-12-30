import { api } from "@convex/_generated/api";
import { useConvexMutation } from "@convex-dev/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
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
import { parsePositiveInt } from "./format";
import {
  type EventTypeOption,
  epochToWallInput,
  formatOccurrenceWhen,
  type OccurrenceRow,
  wallInputToEpoch,
} from "./occurrence-shared";

export function CreateOccurrenceDialog({
  open,
  onOpenChange,
  eventTypes,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  eventTypes: EventTypeOption[];
}) {
  const queryClient = useQueryClient();
  const createOccurrence = useConvexMutation(
    api.events.occurrences.createOccurrence,
  );
  const [submitting, setSubmitting] = useState(false);
  const [eventTypeId, setEventTypeId] = useState("");
  const [startsAtValue, setStartsAtValue] = useState("");
  const [endsAtValue, setEndsAtValue] = useState("");
  const [capacityValue, setCapacityValue] = useState("");

  function resetForm() {
    setEventTypeId("");
    setStartsAtValue("");
    setEndsAtValue("");
    setCapacityValue("");
  }

  function handleOpenChange(next: boolean) {
    if (!next) resetForm();
    onOpenChange(next);
  }

  const selectedType = eventTypes.find((type) => type._id === eventTypeId);

  function handleStartChange(value: string) {
    setStartsAtValue(value);
    if (!selectedType) return;
    const startEpoch = wallInputToEpoch(value, selectedType.timeZone);
    if (startEpoch !== null) {
      setEndsAtValue(
        epochToWallInput(
          startEpoch + selectedType.durationMinutes * 60_000,
          selectedType.timeZone,
        ),
      );
    }
  }

  function handleEventTypeChange(value: string) {
    setEventTypeId(value);
    const type = eventTypes.find((candidate) => candidate._id === value);
    if (!type) return;
    const startEpoch = wallInputToEpoch(startsAtValue, type.timeZone);
    if (startEpoch !== null) {
      setEndsAtValue(
        epochToWallInput(
          startEpoch + type.durationMinutes * 60_000,
          type.timeZone,
        ),
      );
    }
  }

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const type = eventTypes.find((candidate) => candidate._id === eventTypeId);
    if (!type) {
      toast.error("Pick a service");
      return;
    }
    const startsAt = wallInputToEpoch(startsAtValue, type.timeZone);
    if (startsAt === null) {
      toast.error(
        "Enter a valid start date and time in the service's time zone",
      );
      return;
    }
    let endsAt = endsAtValue
      ? wallInputToEpoch(endsAtValue, type.timeZone)
      : null;
    if (endsAt === null) {
      if (endsAtValue.trim()) {
        toast.error(
          "Enter a valid end date and time in the service's time zone",
        );
        return;
      }
      endsAt = startsAt + type.durationMinutes * 60_000;
    }
    if (endsAt <= startsAt) {
      toast.error("End must be after start");
      return;
    }
    let capacity: number | undefined;
    if (capacityValue.trim()) {
      const parsed = parsePositiveInt(capacityValue);
      if (parsed === null) {
        toast.error("Capacity must be a positive whole number");
        return;
      }
      capacity = parsed;
    }

    setSubmitting(true);
    try {
      await createOccurrence({
        eventTypeId: type._id,
        startsAt,
        endsAt,
        capacity,
      });
      toast.success("Occurrence created");
      void queryClient.invalidateQueries();
      handleOpenChange(false);
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New occurrence</DialogTitle>
          <DialogDescription>
            A single scheduled session. Recurring services use series instead —
            the server will say so if you pick one.
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
          className="grid gap-4"
        >
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="occurrence-type">Service</FieldLabel>
              <Select value={eventTypeId} onValueChange={handleEventTypeChange}>
                <SelectTrigger id="occurrence-type">
                  <SelectValue placeholder="Pick a service" />
                </SelectTrigger>
                <SelectContent>
                  {eventTypes.map((type) => (
                    <SelectItem key={type._id} value={type._id}>
                      {type.name}
                      {type.recurrenceFreq ? " (recurring)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel htmlFor="occurrence-start">Starts</FieldLabel>
              <Input
                id="occurrence-start"
                type="datetime-local"
                value={startsAtValue}
                onChange={(event) => handleStartChange(event.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="occurrence-end">Ends</FieldLabel>
              <Input
                id="occurrence-end"
                type="datetime-local"
                value={endsAtValue}
                onChange={(event) => setEndsAtValue(event.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="occurrence-capacity">
                Capacity (optional)
              </FieldLabel>
              <Input
                id="occurrence-capacity"
                inputMode="numeric"
                value={capacityValue}
                onChange={(event) => setCapacityValue(event.target.value)}
                placeholder={
                  selectedType
                    ? `Defaults to ${selectedType.capacity}`
                    : "Defaults to the service capacity"
                }
              />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleOpenChange(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? "Creating…" : "Create occurrence"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function CancelOccurrenceButton({
  occurrence,
  timeZone,
  onCancelled,
}: {
  occurrence: OccurrenceRow;
  timeZone?: string;
  onCancelled?: () => void;
}) {
  const queryClient = useQueryClient();
  const cancelOccurrence = useConvexMutation(
    api.events.occurrences.cancelOccurrence,
  );
  const [pending, setPending] = useState(false);

  async function handleCancel() {
    setPending(true);
    try {
      await cancelOccurrence({
        occurrenceId: occurrence._id,
      });
      toast.success("Occurrence cancelled");
      void queryClient.invalidateQueries();
      onCancelled?.();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="destructive" size="sm">
          Cancel
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Cancel this occurrence?</AlertDialogTitle>
          <AlertDialogDescription>
            {occurrence.eventTypeName} on{" "}
            {formatOccurrenceWhen(occurrence, timeZone)} will be cancelled and
            registrations released. Occurrences with paid bookings cannot be
            cancelled until payments are refunded or voided.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            onClick={() => {
              void handleCancel();
            }}
          >
            {pending ? "Cancelling…" : "Cancel occurrence"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
