import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Plus } from "lucide-react";
import * as React from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { BOOKING_TYPE_COLORS, workshopAccent } from "@/lib/type-colors";
import { errorMessage, formatMinutes } from "./format";
import {
  type EventTypeRow,
  type PriceBookLike,
  priceSummary,
  ServiceSidePage,
} from "./service-side-page";
import { EmptyState, ErrorState, LoadingRows } from "./shared";

function ServiceRow({
  service,
  book,
  onOpen,
}: {
  service: EventTypeRow;
  book: PriceBookLike | undefined;
  onOpen: () => void;
}) {
  const base = book?.items.find((item) => !item.variantName) ?? book?.items[0];
  const isFabrication = base?.kind === "time";
  const typeColor = isFabrication
    ? BOOKING_TYPE_COLORS.fabrication
    : BOOKING_TYPE_COLORS.workshop;
  const dotHex = isFabrication
    ? typeColor.hex
    : workshopAccent(service.slug).hex;

  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-haspopup="dialog"
        className="flex w-full items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50 sm:px-5"
      >
        <span
          aria-hidden
          className="mt-1.5 size-2.5 shrink-0 rounded-full border border-border"
          style={{ backgroundColor: dotHex }}
        />
        <div className="grid min-w-0 flex-1 gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{service.name}</span>
            {book ? (
              <Badge variant={typeColor.badgeVariant}>
                {typeColor.label}
                {base ? ` · ${base.kind}` : ""}
              </Badge>
            ) : (
              <Badge variant="secondary">No pricing</Badge>
            )}
            <Badge variant="secondary">
              {service.visibility.charAt(0).toUpperCase() +
                service.visibility.slice(1)}
            </Badge>
            {service.availability === "unavailable" ? (
              <Badge variant="secondary">Unavailable</Badge>
            ) : null}
          </div>
          <p className="text-xs break-words text-muted-foreground tabular-nums">
            {service.slug} · capacity {service.capacity} ·{" "}
            {formatMinutes(service.durationMinutes)}
            {service.recurrenceFreq ? ` · ${service.recurrenceFreq}` : ""} ·{" "}
            {priceSummary(book)}
          </p>
          <p className="line-clamp-2 text-sm text-muted-foreground">
            {service.description}
          </p>
        </div>
        <ChevronRight
          aria-hidden="true"
          className="mt-1 shrink-0 text-muted-foreground"
        />
      </button>
    </li>
  );
}

export function ServicesSection() {
  const [sideOpen, setSideOpen] = React.useState(false);
  const [selected, setSelected] = React.useState<{
    service: EventTypeRow;
    book: PriceBookLike | undefined;
  } | null>(null);
  const servicesQuery = useQuery(
    convexQuery(api.events.eventTypes.listEventTypes, {}),
  );
  const priceBooksQuery = useQuery(
    convexQuery(api.catalog.priceBooks.listPriceBooks, {}),
  );

  const bookById = React.useMemo(() => {
    const map = new Map<string, PriceBookLike>();
    for (const book of priceBooksQuery.data ?? []) {
      map.set(book._id, book);
    }
    return map;
  }, [priceBooksQuery.data]);

  const openService = (service: EventTypeRow) => {
    setSelected({
      service,
      book: service.priceBookId ? bookById.get(service.priceBookId) : undefined,
    });
    setSideOpen(true);
  };

  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {servicesQuery.data
            ? `${servicesQuery.data.length} service${servicesQuery.data.length === 1 ? "" : "s"}`
            : "Bookable services and workshop templates."}
        </p>
        <Button
          onClick={() => {
            setSelected(null);
            setSideOpen(true);
          }}
        >
          <Plus /> New service
        </Button>
      </div>

      {servicesQuery.isPending ? (
        <LoadingRows rows={4} />
      ) : servicesQuery.error ? (
        <ErrorState
          message={errorMessage(servicesQuery.error)}
          onRetry={() => void servicesQuery.refetch()}
        />
      ) : (servicesQuery.data?.length ?? 0) === 0 ? (
        <EmptyState
          title="No services yet"
          description="Create the first service to start offering bookings and workshops."
        />
      ) : (
        <div className="overflow-hidden rounded-[1.25rem] border border-border bg-card">
          <div className="border-b border-border px-4 pt-4 pb-3.5 sm:px-5">
            <h2 className="text-base font-semibold tracking-tight">Services</h2>
          </div>
          <ul className="divide-y divide-border">
            {(servicesQuery.data ?? []).map((service) => {
              const typed = service as EventTypeRow;
              return (
                <ServiceRow
                  key={service._id}
                  service={typed}
                  book={
                    typed.priceBookId
                      ? bookById.get(typed.priceBookId)
                      : undefined
                  }
                  onOpen={() => openService(typed)}
                />
              );
            })}
          </ul>
        </div>
      )}

      <ServiceSidePage
        key={selected?.service._id ?? "new"}
        open={sideOpen}
        onOpenChange={(open) => {
          setSideOpen(open);
          if (!open) setSelected(null);
        }}
        service={selected?.service ?? null}
        book={selected?.book}
      />
    </div>
  );
}
