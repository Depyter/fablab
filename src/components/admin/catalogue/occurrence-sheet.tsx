import { api } from "@convex/_generated/api";
import { useConvexMutation } from "@convex-dev/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { Pencil } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { toast } from "sonner";
import { DetailItem } from "@/components/admin/shared/detail-item";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { parsePositiveInt } from "./format";
import { CancelOccurrenceButton } from "./occurrence-dialogs";
import {
  epochToWallInput,
  formatOccurrenceWhen,
  type OccurrenceRow,
  wallInputToEpoch,
} from "./occurrence-shared";

function OccurrenceEditForm({
  occurrence,
  timeZone,
  timeZonePending = false,
  onDone,
  onCancel,
}: {
  occurrence: OccurrenceRow;
  timeZone: string | undefined;
  timeZonePending?: boolean;
  onDone: () => void;
  onCancel: () => void;
}) {
  const queryClient = useQueryClient();
  const updateOccurrence = useConvexMutation(
    api.events.occurrences.updateOccurrence,
  );
  const [submitting, setSubmitting] = useState(false);
  const [startsAtValue, setStartsAtValue] = useState(() =>
    epochToWallInput(occurrence.startsAt, timeZone),
  );
  const [endsAtValue, setEndsAtValue] = useState(() =>
    epochToWallInput(occurrence.endsAt, timeZone),
  );
  const [capacityValue, setCapacityValue] = useState(
    String(occurrence.capacity),
  );

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (timeZonePending) {
      toast.error("Still loading time zone — please wait a moment");
      return;
    }
    const startsAt = wallInputToEpoch(startsAtValue, timeZone);
    if (startsAt === null) {
      toast.error(
        "Enter a valid start date and time in the service's time zone",
      );
      return;
    }
    const endsAt = wallInputToEpoch(endsAtValue, timeZone);
    if (endsAt === null) {
      toast.error("Enter a valid end date and time in the service's time zone");
      return;
    }
    if (endsAt <= startsAt) {
      toast.error("End must be after start");
      return;
    }
    const capacity = parsePositiveInt(capacityValue);
    if (capacity === null) {
      toast.error("Capacity must be a positive whole number");
      return;
    }

    setSubmitting(true);
    try {
      await updateOccurrence({
        occurrenceId: occurrence._id,
        startsAt,
        endsAt,
        capacity,
      });
      toast.success("Occurrence updated");
      void queryClient.invalidateQueries();
      onDone();
    } catch (error) {
      toast.error(cleanErrorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      onSubmit={(event) => {
        void handleSubmit(event);
      }}
      className="grid gap-4"
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="edit-occurrence-start">Starts</FieldLabel>
          <Input
            id="edit-occurrence-start"
            type="datetime-local"
            value={startsAtValue}
            disabled={timeZonePending}
            onChange={(event) => setStartsAtValue(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="edit-occurrence-end">Ends</FieldLabel>
          <Input
            id="edit-occurrence-end"
            type="datetime-local"
            value={endsAtValue}
            disabled={timeZonePending}
            onChange={(event) => setEndsAtValue(event.target.value)}
          />
        </Field>
        {timeZonePending ? (
          <p className="text-xs text-muted-foreground">Loading time zone…</p>
        ) : null}
        <Field>
          <FieldLabel htmlFor="edit-occurrence-capacity">Capacity</FieldLabel>
          <Input
            id="edit-occurrence-capacity"
            inputMode="numeric"
            value={capacityValue}
            onChange={(event) => setCapacityValue(event.target.value)}
          />
        </Field>
      </FieldGroup>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={submitting}
        >
          Cancel
        </Button>
        <Button type="submit" disabled={submitting || timeZonePending}>
          {submitting ? "Saving…" : "Save changes"}
        </Button>
      </div>
    </form>
  );
}

export function OccurrenceSheet({
  occurrence,
  timeZone,
  timeZonePending = false,
  onOpenChange,
  onCancelled,
}: {
  occurrence: OccurrenceRow | null;
  timeZone: string | undefined;
  timeZonePending?: boolean;
  onOpenChange: (open: boolean) => void;
  onCancelled: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const finishEditing = () => setEditing(false);
  return (
    <Sheet
      open={occurrence !== null}
      onOpenChange={(next) => {
        if (!next) setEditing(false);
        onOpenChange(next);
      }}
    >
      <SheetContent side="right" wide className="flex flex-col">
        <SheetHeader>
          <SheetTitle>{occurrence?.eventTypeName ?? "Occurrence"}</SheetTitle>
          <SheetDescription>
            {editing
              ? "Update the session time and capacity."
              : "Session details."}
          </SheetDescription>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="px-4 pb-4 sm:px-6 sm:pb-6">
            {occurrence ? (
              editing ? (
                <OccurrenceEditForm
                  key={`${occurrence._id}:${timeZone ?? "local"}:${timeZonePending ? "pending" : "ready"}`}
                  occurrence={occurrence}
                  timeZone={timeZone}
                  timeZonePending={timeZonePending}
                  onDone={finishEditing}
                  onCancel={finishEditing}
                />
              ) : (
                <div className="grid gap-5">
                  <div className="flex flex-wrap items-center gap-2">
                    <Button onClick={() => setEditing(true)}>
                      <Pencil aria-hidden="true" />
                      Edit occurrence
                    </Button>
                    <CancelOccurrenceButton
                      occurrence={occurrence}
                      timeZone={timeZone}
                      onCancelled={onCancelled}
                    />
                  </div>
                  <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
                    <DetailItem
                      label="When"
                      value={formatOccurrenceWhen(occurrence, timeZone)}
                    />
                    <DetailItem
                      label="Registered"
                      value={`${occurrence.registeredCount} / ${occurrence.capacity}`}
                    />
                    <DetailItem
                      label="Seats"
                      value={
                        occurrence.remainingCapacity <= 0 ? (
                          <Badge variant="destructive">Full</Badge>
                        ) : (
                          <Badge variant="secondary">
                            {occurrence.remainingCapacity} left
                          </Badge>
                        )
                      }
                    />
                  </dl>
                </div>
              )
            ) : null}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
