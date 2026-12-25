import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import * as React from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { BOOKING_TYPE_COLORS, workshopAccent } from "@/lib/type-colors";
import { errorMessage } from "./format";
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
        className="flex w-full cursor-pointer items-start gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50 sm:px-5"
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
          </div>
          {book ? (
            <p className="text-sm text-muted-foreground tabular-nums">
              {priceSummary(book)}
            </p>
          ) : null}
          <p className="line-clamp-1 text-sm text-muted-foreground">
            {service.description}
          </p>
        </div>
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
  const organizationQuery = useQuery(
    convexQuery(api.identity.organizations.getOrganization, {}),
  );
  const orgTimeZone = organizationQuery.data?.timeZone;

  // Services container = time-based (fabrication) services. Flat-priced
  // services are workshops and live in the Workshops container below.
  const visibleServices = React.useMemo(() => {
    const books = new Map<string, PriceBookLike>();
    for (const book of priceBooksQuery.data ?? []) books.set(book._id, book);
    return ((servicesQuery.data ?? []) as unknown as EventTypeRow[]).filter(
      (service) => {
        const book = service.priceBookId
          ? books.get(service.priceBookId)
          : undefined;
        const base =
          book?.items.find((item) => !item.variantName) ?? book?.items[0];
        return !book || !base || base.kind === "time";
      },
    );
  }, [servicesQuery.data, priceBooksQuery.data]);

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
            ? `${visibleServices.length} service${visibleServices.length === 1 ? "" : "s"}`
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
          {visibleServices.length === 0 ? (
            <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
              No fabrication services yet. Services with time-based pricing will
              appear here.
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {visibleServices.map((typed) => (
                <ServiceRow
                  key={typed._id}
                  service={typed}
                  book={
                    typed.priceBookId
                      ? bookById.get(typed.priceBookId)
                      : undefined
                  }
                  onOpen={() => openService(typed)}
                />
              ))}
            </ul>
          )}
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
        orgTimeZone={orgTimeZone}
      />
    </div>
  );
}
