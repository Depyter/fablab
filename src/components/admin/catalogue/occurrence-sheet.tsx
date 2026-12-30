import { api } from "@convex/_generated/api";
import { useConvexMutation } from "@convex-dev/react-query";
import { Pencil } from "lucide-react";
import { useState } from "react";
import { ConfirmActionDialog } from "@/components/admin/shared/confirm-dialog";
import { DetailItem } from "@/components/admin/shared/detail-item";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { OccurrenceForm } from "./occurrence-dialogs";
import {
  CANCEL_OCCURRENCE_PROPS,
  cancelOccurrenceDescription,
  formatOccurrenceWhen,
  type OccurrenceRow,
} from "./occurrence-shared";
import { DetailSheet } from "./shared";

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
  const updateOccurrence = useConvexMutation(
    api.events.occurrences.updateOccurrence,
  );
  const cancelOccurrence = useConvexMutation(
    api.events.occurrences.cancelOccurrence,
  );
  const { pending, run } = useAdminAction();
  const finishEditing = () => setEditing(false);
  return (
    <DetailSheet
      open={occurrence !== null}
      onOpenChange={(next) => {
        if (!next) setEditing(false);
        onOpenChange(next);
      }}
      title={occurrence?.eventTypeName ?? "Occurrence"}
      description={
        editing ? "Update the session time and capacity." : "Session details."
      }
    >
      {occurrence ? (
        editing ? (
          <OccurrenceForm
            key={`${occurrence._id}:${timeZone ?? "local"}:${timeZonePending ? "pending" : "ready"}`}
            initial={occurrence}
            timeZone={timeZone}
            timeZonePending={timeZonePending}
            pending={pending}
            submitLabel="Save changes"
            pendingLabel="Saving…"
            onCancel={finishEditing}
            onSubmit={(values) => {
              if ("eventTypeId" in values) return;
              void run(
                () =>
                  updateOccurrence({
                    occurrenceId: occurrence._id,
                    ...values,
                  }),
                {
                  successMessage: "Occurrence updated",
                  invalidate: true,
                  onSuccess: finishEditing,
                },
              );
            }}
          />
        ) : (
          <div className="grid gap-5">
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => setEditing(true)}>
                <Pencil aria-hidden="true" />
                Edit occurrence
              </Button>
              <ConfirmActionDialog
                trigger={
                  <Button variant="destructive" size="sm">
                    Cancel
                  </Button>
                }
                {...CANCEL_OCCURRENCE_PROPS}
                description={cancelOccurrenceDescription(occurrence, timeZone)}
                invalidate
                onConfirm={() =>
                  cancelOccurrence({ occurrenceId: occurrence._id })
                }
                onSuccess={onCancelled}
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
    </DetailSheet>
  );
}
