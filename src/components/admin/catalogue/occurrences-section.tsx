import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery, useConvexMutation } from "@convex-dev/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { cleanErrorMessage as errorMessage } from "@/components/admin/shared/errors";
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
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { workshopAccent } from "@/lib/type-colors";
import {
  type WallTimeParts,
  wallPartsAt,
  wallTimeToEpoch,
} from "../../../../shared/zonedTime";
import { parsePositiveInt } from "./format";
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

function formatOccurrenceWhen(
  occurrence: OccurrenceRow,
  timeZone: string | undefined,
): string {
  const zoneOption = timeZone ? { timeZone } : {};
  const date = new Intl.DateTimeFormat("en-PH", {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...zoneOption,
  }).format(new Date(occurrence.startsAt));
  const time = new Intl.DateTimeFormat("en-PH", {
    hour: "numeric",
    minute: "2-digit",
    ...zoneOption,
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

  async function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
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

function CancelOccurrenceButton({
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
  const [pending, setPending] = React.useState(false);

  async function handleCancel() {
    setPending(true);
    try {
      await cancelOccurrence({
        occurrenceId: occurrence._id as Id<"occurrences">,
      });
      toast.success("Occurrence cancelled");
      void queryClient.invalidateQueries();
      onCancelled?.();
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
            onClick={() => void handleCancel()}
          >
            {pending ? "Cancelling…" : "Cancel occurrence"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function DetailItem({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid gap-0.5">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium wrap-break-word">{children}</dd>
    </div>
  );
}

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
  const [submitting, setSubmitting] = React.useState(false);
  const [startsAtValue, setStartsAtValue] = React.useState(() =>
    timeZonePending ? "" : epochToWallInput(occurrence.startsAt, timeZone),
  );
  const [endsAtValue, setEndsAtValue] = React.useState(() =>
    timeZonePending ? "" : epochToWallInput(occurrence.endsAt, timeZone),
  );
  const [capacityValue, setCapacityValue] = React.useState(
    String(occurrence.capacity),
  );
  const dirtyTimeRef = React.useRef(false);
  const syncedKeyRef = React.useRef<string>(
    timeZonePending ? "__pending__" : (timeZone ?? "__local__"),
  );

  // Re-sync wall-clock inputs once the org/service time zone resolves
  // asynchronously so submitting never shifts timestamps by browser-vs-org
  // offset delta.
  React.useEffect(() => {
    if (timeZonePending || dirtyTimeRef.current) return;
    const nextKey = timeZone ?? "__local__";
    if (syncedKeyRef.current === nextKey) return;
    syncedKeyRef.current = nextKey;
    setStartsAtValue(epochToWallInput(occurrence.startsAt, timeZone));
    setEndsAtValue(epochToWallInput(occurrence.endsAt, timeZone));
  }, [occurrence.endsAt, occurrence.startsAt, timeZone, timeZonePending]);

  async function handleSubmit(event: React.SubmitEvent<HTMLFormElement>) {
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
        occurrenceId: occurrence._id as Id<"occurrences">,
        startsAt,
        endsAt,
        capacity,
      });
      toast.success("Occurrence updated");
      void queryClient.invalidateQueries();
      onDone();
    } catch (error) {
      toast.error(errorMessage(error));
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
            onChange={(event) => {
              dirtyTimeRef.current = true;
              setStartsAtValue(event.target.value);
            }}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="edit-occurrence-end">Ends</FieldLabel>
          <Input
            id="edit-occurrence-end"
            type="datetime-local"
            value={endsAtValue}
            disabled={timeZonePending}
            onChange={(event) => {
              dirtyTimeRef.current = true;
              setEndsAtValue(event.target.value);
            }}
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

function OccurrenceSheet({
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
  const [editing, setEditing] = React.useState(false);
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
                  occurrence={occurrence}
                  timeZone={timeZone}
                  timeZonePending={timeZonePending}
                  onDone={() => setEditing(false)}
                  onCancel={() => setEditing(false)}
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
                    <DetailItem label="When">
                      {formatOccurrenceWhen(occurrence, timeZone)}
                    </DetailItem>
                    <DetailItem label="Registered">
                      {occurrence.registeredCount} / {occurrence.capacity}
                    </DetailItem>
                    <DetailItem label="Seats">
                      {occurrence.remainingCapacity <= 0 ? (
                        <Badge variant="destructive">Full</Badge>
                      ) : (
                        <Badge variant="secondary">
                          {occurrence.remainingCapacity} left
                        </Badge>
                      )}
                    </DetailItem>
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

export function OccurrencesSection() {
  const [createOpen, setCreateOpen] = React.useState(false);
  const [sideOpen, setSideOpen] = React.useState(false);
  const [selectedService, setSelectedService] =
    React.useState<EventTypeRow | null>(null);
  const [selectedOccurrenceId, setSelectedOccurrenceId] = React.useState<
    string | null
  >(null);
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
  const organizationQuery = useQuery(
    convexQuery(api.identity.organizations.getOrganization, {}),
  );
  const orgTimeZone = organizationQuery.data?.timeZone;

  const eventTypes = React.useMemo<EventTypeOption[]>(
    () => eventTypesQuery.data ?? [],
    [eventTypesQuery.data],
  );
  const timeZoneByTypeId = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const type of eventTypes) {
      if (type.timeZone) map.set(type._id, type.timeZone);
    }
    return map;
  }, [eventTypes]);
  const groupedById = React.useMemo(() => {
    const groups = new Map<string, OccurrenceRow[]>();
    for (const occurrence of occurrencesQuery.data ?? []) {
      const list = groups.get(occurrence.eventTypeId) ?? [];
      list.push(occurrence);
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
    const typed = eventTypesQuery.data ?? [];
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

  const selectedOccurrence =
    (occurrencesQuery.data ?? []).find(
      (row) => row._id === selectedOccurrenceId,
    ) ?? null;
  const selectedTimeZone = selectedOccurrence
    ? (timeZoneByTypeId.get(selectedOccurrence.eventTypeId) ?? orgTimeZone)
    : undefined;
  const selectedTimeZonePending =
    selectedOccurrence !== null &&
    !selectedTimeZone &&
    (eventTypesQuery.isPending || organizationQuery.isPending);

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
                    className="flex w-full cursor-pointer items-center gap-2 text-left hover:underline"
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
                  {occurrences.map((occurrence) => {
                    const occurrenceTimeZone =
                      timeZoneByTypeId.get(occurrence.eventTypeId) ??
                      orgTimeZone;
                    return (
                      // biome-ignore lint/a11y/useKeyWithClickEvents: Row click is a pointer enhancement; the when <button> below is the keyboard path.
                      <li
                        key={occurrence._id}
                        onClick={() => setSelectedOccurrenceId(occurrence._id)}
                        className="flex cursor-pointer flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 hover:bg-muted/50 sm:px-5"
                      >
                        <button
                          type="button"
                          aria-haspopup="dialog"
                          onClick={() =>
                            setSelectedOccurrenceId(occurrence._id)
                          }
                          className="cursor-pointer text-left text-xs text-muted-foreground tabular-nums hover:underline"
                        >
                          {formatOccurrenceWhen(occurrence, occurrenceTimeZone)}
                        </button>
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
                        {/* biome-ignore lint/a11y/noStaticElementInteractions: Click shield only; the cancel button inside is the interactive element. */}
                        {/* biome-ignore lint/a11y/useKeyWithClickEvents: Click shield only; the cancel button inside is the interactive element. */}
                        <span
                          className="ml-auto"
                          onClick={(event) => event.stopPropagation()}
                        >
                          <CancelOccurrenceButton
                            occurrence={occurrence}
                            timeZone={occurrenceTimeZone}
                          />
                        </span>
                      </li>
                    );
                  })}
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
        orgTimeZone={orgTimeZone}
      />

      <CreateOccurrenceDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        eventTypes={eventTypes}
      />

      <OccurrenceSheet
        key={selectedOccurrence?._id ?? "occurrence-none"}
        occurrence={selectedOccurrence}
        timeZone={selectedTimeZone}
        timeZonePending={selectedTimeZonePending}
        onOpenChange={(open) => {
          if (!open) setSelectedOccurrenceId(null);
        }}
        onCancelled={() => setSelectedOccurrenceId(null)}
      />
    </div>
  );
}
