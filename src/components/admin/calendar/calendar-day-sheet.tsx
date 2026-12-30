import { plural } from "@/components/admin/shared/format";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { bookingTypeColor, workshopAccent } from "@/lib/type-colors";
import type { CalendarItemLike, FrameServiceLike } from "./calendar-utils";
import {
  formatDayHeading,
  formatTimeRange,
  isAvailableSlot,
  isRedactedSlot,
} from "./calendar-utils";

export type ItemKind = "FABRICATION" | "WORKSHOP" | "RESOURCE_BOOKING" | null;

/**
 * Booking-kind resolution shared with the calendar dots: redacted slots have
 * no kind; resource-tab lines are resource bookings; service-tab bookings
 * follow their frame service category.
 */
export function resolveItemKind(
  item: CalendarItemLike,
  tab: "services" | "resources",
  serviceById: ReadonlyMap<string, FrameServiceLike>,
): ItemKind {
  if (isRedactedSlot(item)) return null;
  if (isAvailableSlot(item)) return "WORKSHOP";
  if (tab === "resources" && item.resourceId) return "RESOURCE_BOOKING";
  const service = item.serviceId ? serviceById.get(item.serviceId) : undefined;
  if (service) return service.serviceCategoryType;
  return tab === "resources" ? "RESOURCE_BOOKING" : "WORKSHOP";
}

function statusLabel(status: string): string {
  const spaced = status.replace(/_/g, " ").trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function DayItemRow({
  item,
  tab,
  serviceById,
  timeZone,
}: {
  item: CalendarItemLike;
  tab: "services" | "resources";
  serviceById: ReadonlyMap<string, FrameServiceLike>;
  timeZone?: string;
}) {
  if (isRedactedSlot(item)) {
    return (
      <li className="grid gap-1 rounded-xl border border-border bg-card px-3.5 py-3">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium">Reserved slot</span>
          <Badge variant="secondary">Reserved</Badge>
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatTimeRange(item.startTime, item.endTime, timeZone)}
        </span>
      </li>
    );
  }

  if (isAvailableSlot(item)) {
    const service = item.serviceId
      ? serviceById.get(item.serviceId)
      : undefined;
    const accent = workshopAccent(service?.slug ?? item.serviceId);
    return (
      <li className="grid gap-1 rounded-xl border border-border bg-card px-3.5 py-3">
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-2 font-medium">
            <span
              aria-hidden
              className="size-2.5 shrink-0 rounded-full border border-border"
              style={{ backgroundColor: accent.hex }}
            />
            <span className="truncate">{item.projectAlias}</span>
          </span>
          <Badge
            variant={accent.badgeVariant}
            className={accent.badgeClassName}
          >
            Workshop slot
          </Badge>
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatTimeRange(item.startTime, item.endTime, timeZone)}
        </span>
        <span className="text-sm text-muted-foreground">{item.clientName}</span>
      </li>
    );
  }

  const kind = resolveItemKind(item, tab, serviceById);
  const color = bookingTypeColor(kind ?? "WORKSHOP");
  return (
    <li className="grid gap-1 rounded-xl border border-border px-3 py-2.5">
      <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
        <span className="flex min-w-0 flex-1 items-center gap-2 font-medium">
          <span
            aria-hidden
            className="size-2.5 shrink-0 rounded-full border border-border"
            style={{ backgroundColor: color.hex }}
          />
          <span className="truncate">{item.projectAlias}</span>
        </span>
        <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          <Badge variant={color.badgeVariant} className={color.badgeClassName}>
            {color.label}
          </Badge>
          <Badge variant="secondary">{statusLabel(item.projectStatus)}</Badge>
        </span>
      </div>
      <span className="text-xs text-muted-foreground tabular-nums">
        {formatTimeRange(item.startTime, item.endTime, timeZone)}
      </span>
      {item.clientName ? (
        <span className="text-sm text-muted-foreground">
          with {item.clientName}
        </span>
      ) : null}
    </li>
  );
}

export function CalendarDaySheet({
  open,
  onOpenChange,
  day,
  items,
  tab,
  serviceById,
  timeZone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  day: Date | undefined;
  items: ReadonlyArray<CalendarItemLike>;
  tab: "services" | "resources";
  serviceById: ReadonlyMap<string, FrameServiceLike>;
  timeZone?: string;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right">
        <SheetHeader>
          <SheetTitle>
            {day ? formatDayHeading(day, timeZone) : "Day details"}
          </SheetTitle>
          <SheetDescription>
            {items.length === 0
              ? "Nothing scheduled on this day."
              : `${plural(items.length, "item")} scheduled.`}
          </SheetDescription>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="p-4">
            {items.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No bookings or sessions on this day.
              </p>
            ) : (
              <ul className="grid gap-2">
                {items.map((item) => (
                  <DayItemRow
                    key={item._id}
                    item={item}
                    tab={tab}
                    serviceById={serviceById}
                    timeZone={timeZone}
                  />
                ))}
              </ul>
            )}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
