import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery, useConvexMutation } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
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
import { Badge } from "@/components/ui/badge";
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
import { workshopAccent } from "@/lib/type-colors";
import {
  type WallTimeParts,
  wallPartsAt,
  wallTimeToEpoch,
} from "../../../../shared/zonedTime";
import { errorMessage, parsePositiveInt } from "./format";
import {
  type EventTypeRow,
  type PriceBookLike,
  ServiceSidePage,
} from "./service-side-page";
import { EmptyState, ErrorState, LoadingRows } from "./shared";

type EventTypeOption = {
  _id: string;
  name: string;
  slug: string;
  durationMinutes: number;
  capacity: number;
  timeZone?: string;
  recurrenceFreq?: string;
};

type OccurrenceRow = {
  _id: string;
  eventTypeId: string;
  eventTypeName: string;
  startsAt: number;
  endsAt: number;
  capacity: number;
  registeredCount: number;
  remainingCapacity: number;
  status: string;
};

function formatOccurrenceWhen(occurrence: OccurrenceRow): string {
  const date = new Intl.DateTimeFormat("en-PH", {
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(new Date(occurrence.startsAt));
  const time = new Intl.DateTimeFormat("en-PH", {
    hour: "numeric",
    minute: "2-digit",
  });
  return `${date} · ${time.format(new Date(occurrence.startsAt))} – ${time.format(new Date(occurrence.endsAt))}`;
}

function toLocalInputValue(epochMs: number): string {
  const date = new Date(epochMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseWallTimeInput(value: string): WallTimeParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    value.trim(),
  );
  if (!match) return null;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] ?? "0"),
  };
}

/**
 * Interpret a datetime-local value as wall-clock time in the service's
 * time zone (not the browser's). Falls back to Date.parse (browser local)
 * only when the service carries no time zone.
 */
function wallInputToEpoch(
  value: string,
  timeZone: string | undefined,
): number | null {
  if (!value) return null;
  if (!timeZone) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const wall = parseWallTimeInput(value);
  if (!wall) return null;
  try {
    return wallTimeToEpoch(wall, timeZone).epochMs;
  } catch {
    return null;
  }
}

function epochToWallInput(
  epochMs: number,
  timeZone: string | undefined,
): string {
  if (!timeZone) return toLocalInputValue(epochMs);
  const w = wallPartsAt(epochMs, timeZone);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${w.year}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}`;
}

function CreateOccurrenceDialog({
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
  const [submitting, setSubmitting] = React.useState(false);
  const [eventTypeId, setEventTypeId] = React.useState("");
  const [startsAtValue, setStartsAtValue] = React.useState("");
  const [endsAtValue, setEndsAtValue] = React.useState("");
  const [capacityValue, setCapacityValue] = React.useState("");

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

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!eventTypeId) {
      toast.error("Pick a service");
      return;
    }
    const startsAt = wallInputToEpoch(startsAtValue, selectedType?.timeZone);
    if (startsAt === null) {
      toast.error(
        "Enter a valid start date and time in the service's time zone",
      );
      return;
    }
    let endsAt = endsAtValue
      ? wallInputToEpoch(endsAtValue, selectedType?.timeZone)
      : null;
    if (endsAt === null) {
      if (endsAtValue.trim()) {
        toast.error(
          "Enter a valid end date and time in the service's time zone",
        );
        return;
      }
      if (selectedType) {
        endsAt = startsAt + selectedType.durationMinutes * 60_000;
      } else {
        toast.error("Enter a valid end date and time");
        return;
      }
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
        eventTypeId: eventTypeId as Id<"eventTypes">,
        startsAt,
        endsAt,
        capacity,
      });
      toast.success("Occurrence created");
      void queryClient.invalidateQueries();
      setStartsAtValue("");
      setEndsAtValue("");
      setCapacityValue("");
      onOpenChange(false);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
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
        <form onSubmit={handleSubmit} className="grid gap-4">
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
              onClick={() => onOpenChange(false)}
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

function CancelOccurrenceButton({ occurrence }: { occurrence: OccurrenceRow }) {
  const queryClient = useQueryClient();
  const cancelOccurrence = useConvexMutation(
    api.events.occurrences.cancelOccurrence,
  );
  const [pending, setPending] = React.useState(false);

  async function handleCancel() {
    setPending(true);
    try {
      await cancelOccurrence({
        occurrenceId: occurrence._id as Id<"occurrences">,
      });
      toast.success("Occurrence cancelled");
      void queryClient.invalidateQueries();
    } catch (error) {
      toast.error(errorMessage(error));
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
            {occurrence.eventTypeName} on {formatOccurrenceWhen(occurrence)}{" "}
            will be cancelled and registrations released. Occurrences with paid
            bookings cannot be cancelled until payments are refunded or voided.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep it</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            onClick={() => void handleCancel()}
          >
            {pending ? "Cancelling…" : "Cancel occurrence"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function OccurrencesSection() {
  const [createOpen, setCreateOpen] = React.useState(false);
  const [sideOpen, setSideOpen] = React.useState(false);
  const [selectedService, setSelectedService] =
    React.useState<EventTypeRow | null>(null);
  const occurrencesQuery = useQuery(
    convexQuery(api.events.occurrences.listUpcomingOccurrences, {
      limit: 100,
    }),
  );
  const eventTypesQuery = useQuery(
    convexQuery(api.events.eventTypes.listEventTypes, {}),
  );
  const priceBooksQuery = useQuery(
    convexQuery(api.catalog.priceBooks.listPriceBooks, {}),
  );

  const eventTypes = React.useMemo<EventTypeOption[]>(
    () => eventTypesQuery.data ?? [],
    [eventTypesQuery.data],
  );
  const groupedById = React.useMemo(() => {
    const groups = new Map<string, OccurrenceRow[]>();
    for (const occurrence of occurrencesQuery.data ?? []) {
      const list = groups.get(occurrence.eventTypeId) ?? [];
      list.push(occurrence as OccurrenceRow);
      groups.set(occurrence.eventTypeId, list);
    }
    return groups;
  }, [occurrencesQuery.data]);

  const bookById = React.useMemo(() => {
    const map = new Map<string, PriceBookLike>();
    for (const book of priceBooksQuery.data ?? []) map.set(book._id, book);
    return map;
  }, [priceBooksQuery.data]);

  // Workshops container = flat-priced services, one card per workshop
  // service (even with no upcoming sessions, so it stays editable).
  const workshopServices = React.useMemo(() => {
    const typed = (eventTypesQuery.data ?? []) as unknown as EventTypeRow[];
    return typed.filter((service) => {
      const book = service.priceBookId
        ? bookById.get(service.priceBookId)
        : undefined;
      const base =
        book?.items.find((item) => !item.variantName) ?? book?.items[0];
      return base?.kind === "flat";
    });
  }, [eventTypesQuery.data, bookById]);

  const openService = (service: EventTypeRow) => {
    setSelectedService(service);
    setSideOpen(true);
  };

  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {occurrencesQuery.data
            ? `${occurrencesQuery.data.length} upcoming session${occurrencesQuery.data.length === 1 ? "" : "s"}`
            : "Scheduled workshop sessions."}
        </p>
        <Button onClick={() => setCreateOpen(true)}>
          <Plus /> New occurrence
        </Button>
      </div>

      {occurrencesQuery.isPending ? (
        <LoadingRows rows={4} />
      ) : occurrencesQuery.error ? (
        <ErrorState
          message={errorMessage(occurrencesQuery.error)}
          onRetry={() => void occurrencesQuery.refetch()}
        />
      ) : workshopServices.length === 0 ? (
        <EmptyState
          title="No workshops yet"
          description="Create a workshop service (flat pricing) to schedule sessions."
        />
      ) : (
        workshopServices.map((service) => {
          const occurrences = groupedById.get(service._id) ?? [];
          const accent = workshopAccent(service.slug);
          return (
            <div
              key={service._id}
              className="overflow-hidden rounded-[1.25rem] border border-border bg-card"
            >
              <div className="border-b border-border px-4 pt-4 pb-3.5 sm:px-5">
                <h2 className="text-base font-semibold tracking-tight">
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    onClick={() => openService(service)}
                    className="flex w-full items-center gap-2 text-left hover:underline"
                  >
                    <span
                      aria-hidden
                      className="size-2.5 shrink-0 rounded-full border border-border"
                      style={{ backgroundColor: accent.hex }}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {service.name}
                    </span>
                    <Pencil
                      aria-hidden="true"
                      className="size-4 shrink-0 text-muted-foreground"
                    />
                  </button>
                </h2>
              </div>
              {occurrences.length === 0 ? (
                <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
                  No upcoming sessions.
                </p>
              ) : (
                <ul className="divide-y divide-border">
                  {occurrences.map((occurrence) => (
                    <li
                      key={occurrence._id}
                      className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 sm:px-5"
                    >
                      <span className="text-xs text-muted-foreground tabular-nums">
                        {formatOccurrenceWhen(occurrence)}
                      </span>
                      <span className="text-sm tabular-nums">
                        {occurrence.registeredCount} / {occurrence.capacity}{" "}
                        registered
                      </span>
                      {occurrence.remainingCapacity <= 0 ? (
                        <Badge variant="destructive">Full</Badge>
                      ) : (
                        <Badge variant="secondary">
                          {occurrence.remainingCapacity} left
                        </Badge>
                      )}
                      <span className="ml-auto">
                        <CancelOccurrenceButton occurrence={occurrence} />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })
      )}

      <ServiceSidePage
        key={selectedService?._id ?? "none"}
        open={sideOpen}
        onOpenChange={(open) => {
          setSideOpen(open);
          if (!open) setSelectedService(null);
        }}
        service={selectedService}
        book={
          selectedService?.priceBookId
            ? bookById.get(selectedService.priceBookId)
            : undefined
        }
      />

      <CreateOccurrenceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        eventTypes={eventTypes}
      />
    </div>
  );
}
