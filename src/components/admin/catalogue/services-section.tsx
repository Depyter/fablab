import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import * as React from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { BOOKING_TYPE_COLORS, workshopAccent } from "@/lib/type-colors";
import { CreateServiceDialog } from "./create-service-dialog";
import { errorMessage, formatMinutes, formatPeso } from "./format";
import { EmptyState, ErrorState, LoadingRows } from "./shared";

type PriceItemLike = {
  itemId: string;
  variantName?: string;
  kind: "flat" | "time";
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: "minute" | "hour" | "day";
};

type PriceBookLike = {
  _id: string;
  name: string;
  currency: string;
  status: string;
  items: PriceItemLike[];
};

type EventTypeRow = {
  _id: string;
  name: string;
  slug: string;
  description: string;
  durationMinutes: number;
  capacity: number;
  visibility: string;
  availability?: string;
  status: string;
  recurrenceFreq?: string;
  priceBookId?: string;
};

function priceSummary(book: PriceBookLike | undefined): string {
  if (!book) return "No price book";
  const base = book.items.find((item) => !item.variantName) ?? book.items[0];
  if (!base) return "No price items";
  if (base.kind === "flat") {
    return `${formatPeso(base.amountCents, book.currency)} flat`;
  }
  const unit = base.unitName ?? "hour";
  return `${formatPeso(base.setupFeeCents, book.currency)} + ${formatPeso(base.timeRateCents, book.currency)}/${unit}`;
}

function ServiceRow({
  service,
  book,
}: {
  service: EventTypeRow;
  book: PriceBookLike | undefined;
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
    <li className="flex items-start gap-3 px-4 py-3.5 sm:px-5">
      <span
        aria-hidden
        className="mt-1.5 size-2.5 shrink-0 rounded-full border border-border"
        style={{ backgroundColor: dotHex }}
      />
      <div className="grid min-w-0 flex-1 gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{service.name}</span>
          {book ? (
            <Badge
              variant={typeColor.badgeVariant}
              className={typeColor.badgeClassName}
            >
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
    </li>
  );
}

export function ServicesSection() {
  const [createOpen, setCreateOpen] = React.useState(false);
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

  return (
    <div className="grid gap-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {servicesQuery.data
            ? `${servicesQuery.data.length} service${servicesQuery.data.length === 1 ? "" : "s"}`
            : "Bookable services and workshop templates."}
        </p>
        <Button onClick={() => setCreateOpen(true)}>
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
        <Card>
          <CardHeader className="pb-2">
            <h2 className="text-base font-semibold tracking-tight">Services</h2>
          </CardHeader>
          <CardContent className="p-0">
            <ul className="divide-y divide-border">
              {(servicesQuery.data ?? []).map((service) => (
                <ServiceRow
                  key={service._id}
                  service={service as EventTypeRow}
                  book={
                    service.priceBookId
                      ? bookById.get(service.priceBookId)
                      : undefined
                  }
                />
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <CreateServiceDialog open={createOpen} onOpenChange={setCreateOpen} />
    </div>
  );
}
