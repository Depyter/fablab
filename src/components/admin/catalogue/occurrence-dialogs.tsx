import { api } from "@convex/_generated/api";
import { useConvexMutation } from "@convex-dev/react-query";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { FormActions } from "@/components/admin/shared/form-controls";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { FieldGroup } from "@/components/ui/field";
import { parsePositiveInt } from "./format";
import {
  type EventTypeOption,
  epochToWallInput,
  type OccurrenceRow,
  wallInputToEpoch,
} from "./occurrence-shared";
import { SelectField, TextField } from "./shared";

export type OccurrenceFormValues =
  | {
      eventTypeId: EventTypeOption["_id"];
      startsAt: number;
      endsAt: number;
      capacity: number | undefined;
    }
  | { startsAt: number; endsAt: number; capacity: number };

export function OccurrenceForm({
  initial,
  eventTypes = [],
  timeZone,
  timeZonePending = false,
  pending = false,
  submitLabel,
  pendingLabel,
  onCancel,
  onSubmit,
}: {
  initial?: OccurrenceRow;
  eventTypes?: EventTypeOption[];
  timeZone?: string;
  timeZonePending?: boolean;
  pending?: boolean;
  submitLabel: string;
  pendingLabel?: string;
  onCancel: () => void;
  onSubmit: (values: OccurrenceFormValues) => void | Promise<void>;
}) {
  const prefix = initial ? "edit-occurrence" : "occurrence";
  const [eventTypeId, setEventTypeId] = useState("");
  const [startsAtValue, setStartsAtValue] = useState(() =>
    initial ? epochToWallInput(initial.startsAt, timeZone) : "",
  );
  const [endsAtValue, setEndsAtValue] = useState(() =>
    initial ? epochToWallInput(initial.endsAt, timeZone) : "",
  );
  const [capacityValue, setCapacityValue] = useState(
    initial ? String(initial.capacity) : "",
  );
  const selectedType = eventTypes.find((type) => type._id === eventTypeId);

  function syncEndFromStart(
    startValue: string,
    zone: string | undefined,
    durationMinutes: number,
  ) {
    const startEpoch = wallInputToEpoch(startValue, zone);
    if (startEpoch !== null) {
      setEndsAtValue(
        epochToWallInput(startEpoch + durationMinutes * 60_000, zone),
      );
    }
  }

  function handleStartChange(value: string) {
    setStartsAtValue(value);
    if (initial || !selectedType) return;
    syncEndFromStart(
      value,
      selectedType.timeZone,
      selectedType.durationMinutes,
    );
  }

  function handleEventTypeChange(value: string) {
    setEventTypeId(value);
    if (initial) return;
    const type = eventTypes.find((candidate) => candidate._id === value);
    if (type) {
      syncEndFromStart(startsAtValue, type.timeZone, type.durationMinutes);
    }
  }

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (timeZonePending) {
      toast.error("Still loading time zone — please wait a moment");
      return;
    }
    let type: EventTypeOption | undefined;
    let zone = timeZone;
    if (!initial) {
      type = eventTypes.find((candidate) => candidate._id === eventTypeId);
      if (!type) {
        toast.error("Pick a service");
        return;
      }
      zone = type.timeZone;
    }
    const startsAt = wallInputToEpoch(startsAtValue, zone);
    if (startsAt === null) {
      toast.error(
        "Enter a valid start date and time in the service's time zone",
      );
      return;
    }
    const endsAt =
      !initial && !endsAtValue.trim()
        ? startsAt + (type?.durationMinutes ?? 0) * 60_000
        : wallInputToEpoch(endsAtValue, zone);
    if (endsAt === null) {
      toast.error("Enter a valid end date and time in the service's time zone");
      return;
    }
    if (endsAt <= startsAt) {
      toast.error("End must be after start");
      return;
    }
    if (initial) {
      const capacity = parsePositiveInt(capacityValue);
      if (capacity === null) {
        toast.error("Capacity must be a positive whole number");
        return;
      }
      void onSubmit({ startsAt, endsAt, capacity });
      return;
    }
    if (!type) return;
    let capacity: number | undefined;
    if (capacityValue.trim()) {
      const parsed = parsePositiveInt(capacityValue);
      if (parsed === null) {
        toast.error("Capacity must be a positive whole number");
        return;
      }
      capacity = parsed;
    }
    void onSubmit({ eventTypeId: type._id, startsAt, endsAt, capacity });
  }

  return (
    <form onSubmit={handleSubmit} className="grid gap-4">
      <FieldGroup>
        {initial ? null : (
          <SelectField
            id="occurrence-type"
            label="Service"
            value={eventTypeId}
            onValueChange={handleEventTypeChange}
            options={eventTypes.map((type) => ({
              value: type._id,
              label: `${type.name}${type.recurrenceFreq ? " (recurring)" : ""}`,
            }))}
            placeholder="Pick a service"
          />
        )}
        <TextField
          id={`${prefix}-start`}
          label="Starts"
          type="datetime-local"
          value={startsAtValue}
          disabled={timeZonePending}
          onChange={handleStartChange}
        />
        <TextField
          id={`${prefix}-end`}
          label="Ends"
          type="datetime-local"
          value={endsAtValue}
          disabled={timeZonePending}
          onChange={setEndsAtValue}
        />
        {timeZonePending ? (
          <p className="text-xs text-muted-foreground">Loading time zone…</p>
        ) : null}
        <TextField
          id={`${prefix}-capacity`}
          label={initial ? "Capacity" : "Capacity (optional)"}
          inputMode="numeric"
          value={capacityValue}
          onChange={setCapacityValue}
          placeholder={
            initial
              ? undefined
              : selectedType
                ? `Defaults to ${selectedType.capacity}`
                : "Defaults to the service capacity"
          }
        />
      </FieldGroup>
      <FormActions
        pending={pending}
        submitLabel={submitLabel}
        pendingLabel={pendingLabel}
        onCancel={onCancel}
        disabled={timeZonePending}
      />
    </form>
  );
}

export function CreateOccurrenceDialog({
  open,
  onOpenChange,
  eventTypes,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  eventTypes: EventTypeOption[];
}) {
  const createOccurrence = useConvexMutation(
    api.events.occurrences.createOccurrence,
  );
  const { pending, run } = useAdminAction();

  function handleSubmit(values: OccurrenceFormValues) {
    if (!("eventTypeId" in values)) return;
    void run(() => createOccurrence(values), {
      successMessage: "Occurrence created",
      invalidate: true,
      onSuccess: () => onOpenChange(false),
    });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New occurrence</DialogTitle>
          <DialogDescription>
            A single scheduled session. Recurring services use series instead —
            the server will say so if you pick one.
          </DialogDescription>
        </DialogHeader>
        <OccurrenceForm
          eventTypes={eventTypes}
          pending={pending}
          submitLabel="Create occurrence"
          pendingLabel="Creating…"
          onCancel={() => onOpenChange(false)}
          onSubmit={handleSubmit}
        />
      </DialogContent>
    </Dialog>
  );
}
