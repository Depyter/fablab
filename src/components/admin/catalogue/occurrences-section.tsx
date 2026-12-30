import { api } from "@convex/_generated/api";
import { convexQuery, useConvexMutation } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { ConfirmActionDialog } from "@/components/admin/shared/confirm-dialog";
import { plural } from "@/components/admin/shared/format";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { workshopAccent } from "@/lib/type-colors";
import { basePriceItem } from "./format";
import { CreateOccurrenceDialog } from "./occurrence-dialogs";
import {
  CANCEL_OCCURRENCE_PROPS,
  cancelOccurrenceDescription,
  formatOccurrenceWhen,
  type OccurrenceRow,
} from "./occurrence-shared";
import { OccurrenceSheet } from "./occurrence-sheet";
import {
  type EventTypeRow,
  type PriceBookRow,
  ServiceSidePage,
} from "./service-side-page";
import { ListCard, ListState, ListToolbar } from "./shared";

function WorkshopCard({
  service,
  occurrences,
  timeZoneByTypeId,
  orgTimeZone,
  onOpenService,
  onSelectOccurrence,
}: {
  service: EventTypeRow;
  occurrences: OccurrenceRow[];
  timeZoneByTypeId: ReadonlyMap<string, string>;
  orgTimeZone: string | undefined;
  onOpenService: (service: EventTypeRow) => void;
  onSelectOccurrence: (occurrenceId: string) => void;
}) {
  const accent = workshopAccent(service.slug);
  const cancelOccurrence = useConvexMutation(
    api.events.occurrences.cancelOccurrence,
  );
  return (
    <ListCard
      title={
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => onOpenService(service)}
          className="flex w-full cursor-pointer items-center gap-2 rounded-sm text-left hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <span
            aria-hidden
            className="size-2.5 shrink-0 rounded-full border border-border"
            style={{ backgroundColor: accent.hex }}
          />
          <span className="min-w-0 flex-1 truncate">{service.name}</span>
          <Pencil
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground"
          />
        </button>
      }
    >
      {occurrences.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
          No upcoming sessions.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {occurrences.map((occurrence) => {
            const occurrenceTimeZone =
              timeZoneByTypeId.get(occurrence.eventTypeId) ?? orgTimeZone;
            return (
              <li
                key={occurrence._id}
                className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 hover:bg-muted/50 sm:px-5"
              >
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => onSelectOccurrence(occurrence._id)}
                  className="flex w-full min-w-0 cursor-pointer flex-wrap items-center gap-x-3 gap-y-2 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:w-auto sm:flex-1"
                >
                  <span className="text-xs text-muted-foreground tabular-nums hover:underline">
                    {formatOccurrenceWhen(occurrence, occurrenceTimeZone)}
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
                </button>
                <ConfirmActionDialog
                  trigger={
                    <Button variant="destructive" size="sm">
                      Cancel
                    </Button>
                  }
                  {...CANCEL_OCCURRENCE_PROPS}
                  description={cancelOccurrenceDescription(
                    occurrence,
                    occurrenceTimeZone,
                  )}
                  invalidate
                  onConfirm={() =>
                    cancelOccurrence({ occurrenceId: occurrence._id })
                  }
                />
              </li>
            );
          })}
        </ul>
      )}
    </ListCard>
  );
}

export function OccurrencesSection() {
  const [createOpen, setCreateOpen] = useState(false);
  const [sideOpen, setSideOpen] = useState(false);
  const [selectedService, setSelectedService] = useState<EventTypeRow | null>(
    null,
  );
  const [selectedOccurrenceId, setSelectedOccurrenceId] = useState<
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

  const eventTypes = eventTypesQuery.data ?? [];
  const timeZoneByTypeId = new Map<string, string>();
  for (const type of eventTypes) {
    if (type.timeZone) timeZoneByTypeId.set(type._id, type.timeZone);
  }
  const groupedById = new Map<string, OccurrenceRow[]>();
  for (const occurrence of occurrencesQuery.data ?? []) {
    const list = groupedById.get(occurrence.eventTypeId) ?? [];
    list.push(occurrence);
    groupedById.set(occurrence.eventTypeId, list);
  }
  const bookById = new Map<string, PriceBookRow>();
  for (const book of priceBooksQuery.data ?? []) {
    bookById.set(book._id, book);
  }

  const workshopServices = eventTypes.filter((service) => {
    const book = service.priceBookId
      ? bookById.get(service.priceBookId)
      : undefined;
    return basePriceItem(book)?.kind === "flat";
  });

  function openService(service: EventTypeRow) {
    setSelectedService(service);
    setSideOpen(true);
  }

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
      <ListToolbar
        summary={
          occurrencesQuery.data
            ? plural(occurrencesQuery.data.length, "upcoming session")
            : "Scheduled workshop sessions."
        }
        action={
          <Button onClick={() => setCreateOpen(true)}>
            <Plus aria-hidden="true" /> New occurrence
          </Button>
        }
      />

      <ListState
        isPending={occurrencesQuery.isPending}
        error={occurrencesQuery.error}
        onRetry={() => void occurrencesQuery.refetch()}
        isEmpty={workshopServices.length === 0}
        empty={{
          title: "No workshops yet",
          description:
            "Create a workshop service (flat pricing) to schedule sessions.",
        }}
      >
        {workshopServices.map((service) => (
          <WorkshopCard
            key={service._id}
            service={service}
            occurrences={groupedById.get(service._id) ?? []}
            timeZoneByTypeId={timeZoneByTypeId}
            orgTimeZone={orgTimeZone}
            onOpenService={openService}
            onSelectOccurrence={setSelectedOccurrenceId}
          />
        ))}
      </ListState>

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
