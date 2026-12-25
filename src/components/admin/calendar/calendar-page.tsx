import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import * as React from "react";
import { BookingPeekSheet } from "@/components/admin/bookings/booking-peek-sheet";
import { ErrorState } from "@/components/admin/shared/states";
import { Button } from "@/components/ui/button";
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
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { bookingTypeColor, workshopAccent } from "@/lib/type-colors";
import { CalendarDaySheet, resolveItemKind } from "./calendar-day-sheet";
import type { CalendarItemLike, FrameServiceLike } from "./calendar-utils";
import {
  dayBounds,
  dayKey,
  errorMessage,
  formatTimeRange,
  isAvailableSlot,
  isRedactedSlot,
  itemsForDay,
  weekRange,
} from "./calendar-utils";

type CalendarTab = "services" | "resources";
type CalendarView = "week" | "day";

type PlacedItem = {
  item: CalendarItemLike;
  lane: number;
  laneCount: number;
  topPct: number;
  heightPct: number;
  durationMinutes: number;
  showTime: boolean;
  segmentStart: number;
  segmentEnd: number;
};

const DAY_MS = 86_400_000;
const hourFormatter = new Intl.DateTimeFormat("en-PH", { hour: "numeric" });
const blockTimeFormatter = new Intl.DateTimeFormat("en-PH", {
  hour: "numeric",
  minute: "2-digit",
});

/** Compact segment range for narrow blocks, e.g. "10a – 12p" or
 * "3:30 – 5p" (full range stays in the aria-label and day sheet). */
function compactTimeRange(startTime: number, endTime: number): string {
  const formatPart = (ts: number) => {
    const formatted = blockTimeFormatter.format(new Date(ts));
    const meridiem = formatted.endsWith(" AM")
      ? "a"
      : formatted.endsWith(" PM")
        ? "p"
        : "";
    const core = formatted
      .replace(/:00(?= |$)/, "")
      .replace(/ [AP]M$/, "")
      .trim();
    return { core, meridiem };
  };
  const start = formatPart(startTime);
  const end = formatPart(endTime);
  if (start.meridiem && start.meridiem === end.meridiem) {
    return `${start.core} – ${end.core}${end.meridiem}`;
  }
  return `${start.core}${start.meridiem} – ${end.core}${end.meridiem}`;
}

const DEFAULT_START_HOUR = 8;
const DEFAULT_END_HOUR = 18;

function blockPresentation(
  item: CalendarItemLike,
  tab: CalendarTab,
  serviceById: ReadonlyMap<string, FrameServiceLike>,
): {
  hex: string;
  textHex?: string;
  title: string;
  redacted: boolean;
} {
  if (isRedactedSlot(item)) {
    return {
      hex: "var(--muted-foreground)",
      title: "Reserved",
      redacted: true,
    };
  }
  if (isAvailableSlot(item)) {
    const service = item.serviceId
      ? serviceById.get(item.serviceId)
      : undefined;
    const accent = workshopAccent(service?.slug ?? item.serviceId);
    return {
      hex: accent.hex,
      textHex: accent.textHex,
      title: item.projectAlias,
      redacted: false,
    };
  }
  const color = bookingTypeColor(
    resolveItemKind(item, tab, serviceById) ?? "WORKSHOP",
  );
  return {
    hex: color.hex,
    textHex: color.textHex,
    title: item.projectAlias,
    redacted: false,
  };
}

export function AdminCalendarPage() {
  const today = React.useMemo(() => new Date(), []);
  const [anchor, setAnchor] = React.useState<Date>(today);
  const [selectedDay, setSelectedDay] = React.useState<Date | undefined>(today);
  const [sheetOpen, setSheetOpen] = React.useState(false);
  const [peekBookingId, setPeekBookingId] =
    React.useState<Id<"bookings"> | null>(null);
  const [slotItem, setSlotItem] = React.useState<CalendarItemLike | null>(null);
  const [tab, setTab] = React.useState<CalendarTab>("services");
  const [view, setView] = React.useState<CalendarView>("week");

  // The frame carries the organization's IANA zone; fetch it first so the
  // query range and all day grouping below are zone-aware. Until it loads
  // `frameTimeZone` is undefined and the utils use their browser-local
  // fallback, then the queries recompute with the org zone.
  const frameQuery = useQuery(
    convexQuery(api.calendar.booking.getCalendarFrame, {}),
  );
  const frameTimeZone = frameQuery.data?.timeZone;
  const weekdayFormatter = React.useMemo(
    () =>
      new Intl.DateTimeFormat("en-PH", {
        weekday: "short",
        timeZone: frameTimeZone,
      }),
    [frameTimeZone],
  );
  const monthDayFormatter = React.useMemo(
    () =>
      new Intl.DateTimeFormat("en-PH", {
        month: "short",
        day: "numeric",
        timeZone: frameTimeZone,
      }),
    [frameTimeZone],
  );

  const { startTime, endTime } = React.useMemo(() => {
    if (view === "day") {
      const bounds = dayBounds(anchor, frameTimeZone);
      return { startTime: bounds.start, endTime: bounds.end };
    }
    return weekRange(anchor, frameTimeZone);
  }, [anchor, frameTimeZone, view]);

  const weekDays = React.useMemo(() => {
    if (view === "day") {
      if (frameTimeZone) {
        return [new Date(dayBounds(anchor, frameTimeZone).start)];
      }
      return [
        new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate()),
      ];
    }
    if (frameTimeZone) {
      // Zone-day midnights: each entry is an instant inside its zone day so
      // `dayBounds`/`itemsForDay` grouping lands on the intended day.
      return Array.from({ length: 7 }, (_, offset) =>
        dayBounds(new Date(startTime + offset * DAY_MS), frameTimeZone),
      ).map((bounds) => new Date(bounds.start));
    }
    const weekStart = new Date(startTime);
    return Array.from({ length: 7 }, (_, offset) => {
      const day = new Date(weekStart);
      day.setDate(weekStart.getDate() + offset);
      return day;
    });
  }, [anchor, frameTimeZone, startTime, view]);

  const bookingsQuery = useQuery(
    convexQuery(api.calendar.booking.getCalendarBookings, {
      startTime,
      endTime,
      tab,
    }),
  );
  const items = React.useMemo<CalendarItemLike[]>(
    () => bookingsQuery.data ?? [],
    [bookingsQuery.data],
  );

  const serviceById = React.useMemo(() => {
    const map = new Map<string, FrameServiceLike>();
    for (const service of frameQuery.data?.services ?? []) {
      map.set(service._id, service);
    }
    return map;
  }, [frameQuery.data]);

  const itemsByDay = React.useMemo(
    () => weekDays.map((day) => itemsForDay(items, day, frameTimeZone)),
    [frameTimeZone, items, weekDays],
  );

  // Week timeline geometry: hour window derived from the week's items
  // (clipped per day), at least 08:00–18:00, ~52px per hour (shrinking
  // only for very wide windows), with greedy first-fit lanes per day.
  const timeline = React.useMemo(() => {
    let minMinutes = DEFAULT_START_HOUR * 60;
    let maxMinutes = DEFAULT_END_HOUR * 60;

    const clippedByDay = itemsByDay.map((dayItems, index) => {
      const day = weekDays[index] ?? new Date(startTime);
      const bounds = dayBounds(day, frameTimeZone);
      return dayItems.map((item) => {
        const clippedStart = Math.max(item.startTime, bounds.start);
        const clippedEnd = Math.min(item.endTime, bounds.end);
        const startMinutes = (clippedStart - bounds.start) / 60_000;
        const endMinutes = (clippedEnd - bounds.start) / 60_000;
        if (clippedEnd >= clippedStart) {
          minMinutes = Math.min(minMinutes, startMinutes);
          maxMinutes = Math.max(maxMinutes, endMinutes);
        }
        return { item, clippedStart, clippedEnd, startMinutes, endMinutes };
      });
    });

    const windowStartHour = Math.max(
      0,
      Math.min(DEFAULT_START_HOUR, Math.floor(minMinutes / 60)),
    );
    const windowEndHour = Math.min(
      24,
      Math.max(DEFAULT_END_HOUR, Math.ceil(maxMinutes / 60)),
    );
    const spanHours = Math.max(windowEndHour - windowStartHour, 1);
    const spanMinutes = spanHours * 60;
    const windowStartMinutes = windowStartHour * 60;

    const placedByDay: PlacedItem[][] = clippedByDay.map((clipped) => {
      const laneEnds: Array<number> = [];
      const placed: PlacedItem[] = [];
      for (const entry of clipped) {
        let lane = laneEnds.findIndex((end) => end <= entry.clippedStart);
        if (lane === -1) {
          lane = laneEnds.length;
          laneEnds.push(entry.clippedEnd);
        } else {
          laneEnds[lane] = entry.clippedEnd;
        }
        const topPct =
          ((entry.startMinutes - windowStartMinutes) / spanMinutes) * 100;
        const durationMinutes = entry.endMinutes - entry.startMinutes;
        placed.push({
          item: entry.item,
          lane,
          laneCount: 1,
          topPct,
          heightPct: Math.min(
            Math.max((durationMinutes / spanMinutes) * 100, 4),
            Math.max(100 - topPct, 0),
          ),
          durationMinutes,
          showTime: durationMinutes >= 50,
          segmentStart: entry.clippedStart,
          segmentEnd: entry.clippedEnd,
        });
      }
      const laneCount = Math.max(laneEnds.length, 1);
      for (const entry of placed) {
        entry.laneCount = laneCount;
        entry.showTime = entry.showTime && laneCount === 1;
      }
      return placed;
    });

    const hours = Array.from(
      { length: spanHours + 1 },
      (_, offset) => windowStartHour + offset,
    );

    return {
      windowStartHour,
      windowEndHour,
      spanHours,
      hours,
      placedByDay,
    };
  }, [frameTimeZone, itemsByDay, startTime, weekDays]);

  const weekTitle = React.useMemo(() => {
    if (view === "day") {
      return anchor.toLocaleDateString("en-PH", {
        weekday: "long",
        month: "long",
        day: "numeric",
        year: "numeric",
        timeZone: frameTimeZone,
      });
    }
    const start = weekDays[0];
    const end = weekDays[6];
    if (!start || !end) return "";
    const startLabel = monthDayFormatter.format(start);
    const endLabel = monthDayFormatter.format(end);
    const startKey = dayKey(start, frameTimeZone);
    const endKey = dayKey(end, frameTimeZone);
    if (startKey.slice(0, 4) !== endKey.slice(0, 4)) {
      return `${startLabel}, ${startKey.slice(0, 4)} – ${endLabel}, ${endKey.slice(0, 4)}`;
    }
    if (startKey.slice(5, 7) !== endKey.slice(5, 7)) {
      return `${startLabel} – ${endLabel}, ${endKey.slice(0, 4)}`;
    }
    return `${startLabel} – ${Number(endKey.slice(8))}, ${endKey.slice(0, 4)}`;
  }, [anchor, frameTimeZone, monthDayFormatter, view, weekDays]);

  const selectedItems = React.useMemo(
    () => (selectedDay ? itemsForDay(items, selectedDay, frameTimeZone) : []),
    [frameTimeZone, items, selectedDay],
  );

  const openDay = React.useCallback((day: Date) => {
    setSelectedDay(day);
    setSheetOpen(true);
  }, []);

  const shiftWeek = React.useCallback(
    (days: number) => {
      setAnchor((current) => {
        if (frameTimeZone) {
          const dayStart = dayBounds(current, frameTimeZone).start;
          return new Date(
            dayBounds(new Date(dayStart + days * DAY_MS), frameTimeZone).start,
          );
        }
        const next = new Date(current);
        next.setDate(current.getDate() + days);
        return next;
      });
    },
    [frameTimeZone],
  );

  const todayKey = dayKey(today, frameTimeZone);
  const slotPresentation = slotItem
    ? blockPresentation(slotItem, tab, serviceById)
    : null;
  const slotResourceName = slotItem?.resourceId
    ? (frameQuery.data?.resources ?? []).find(
        (resource) => resource._id === slotItem.resourceId,
      )?.name
    : undefined;
  const skeletonBlocks = [
    { day: 0, startHour: 9, durationHours: 2 },
    { day: 1, startHour: 10, durationHours: 2 },
    { day: 2, startHour: 13, durationHours: 1.5 },
    { day: 4, startHour: 16, durationHours: 1 },
  ];
  const { windowStartHour, windowEndHour, spanHours, hours, placedByDay } =
    timeline;

  return (
    <div className="flex h-[calc(100svh-3.5rem)] min-w-0 flex-col md:h-svh">
      <h1 className="sr-only">Calendar</h1>

      {bookingsQuery.isError ? (
        <div className="p-4 sm:p-5">
          <ErrorState
            title="Couldn’t load the calendar"
            message={errorMessage(bookingsQuery.error)}
            onRetry={() => void bookingsQuery.refetch()}
          />
        </div>
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
          <h2 className="text-base font-semibold tracking-tight tabular-nums">
            {weekTitle}
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <Tabs
              value={tab}
              onValueChange={(value) => setTab(value as CalendarTab)}
            >
              <TabsList>
                <TabsTrigger value="services">Services</TabsTrigger>
                <TabsTrigger value="resources">Resources</TabsTrigger>
              </TabsList>
            </Tabs>
            <Select
              value={view}
              onValueChange={(value) => setView(value as CalendarView)}
            >
              <SelectTrigger aria-label="Calendar view">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="week">Week</SelectItem>
                <SelectItem value="day">Day</SelectItem>
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label={view === "week" ? "Previous week" : "Previous day"}
              onClick={() => shiftWeek(view === "week" ? -7 : -1)}
            >
              <ChevronLeft aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAnchor(today)}
            >
              Today
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label={view === "week" ? "Next week" : "Next day"}
              onClick={() => shiftWeek(view === "week" ? 7 : 1)}
            >
              <ChevronRight aria-hidden="true" />
            </Button>
          </div>
        </div>

        <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:h-full">
          <div className="flex h-full min-h-[420px] min-w-[640px] flex-col px-3 py-3 sm:px-4 sm:py-4">
            <div
              className={
                view === "week"
                  ? "grid grid-cols-[3rem_repeat(7,minmax(0,1fr))]"
                  : "grid grid-cols-[3rem_minmax(0,1fr)]"
              }
            >
              <div aria-hidden="true" />
              {weekDays.map((day, index) => {
                const key = dayKey(day, frameTimeZone);
                const isToday = key === todayKey;
                const count = itemsByDay[index]?.length ?? 0;
                const fullLabel = day.toLocaleDateString("en-PH", {
                  dateStyle: "full",
                  timeZone: frameTimeZone,
                });
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => openDay(day)}
                    disabled={bookingsQuery.isPending}
                    aria-label={
                      bookingsQuery.isPending
                        ? fullLabel
                        : `${fullLabel} — ${count} item${count === 1 ? "" : "s"}`
                    }
                    className="flex cursor-pointer flex-col items-center gap-1 px-1 py-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <span
                      className={
                        isToday
                          ? "text-xs font-semibold tracking-wide text-primary uppercase"
                          : "text-xs font-medium tracking-wide text-muted-foreground uppercase"
                      }
                    >
                      {weekdayFormatter.format(day)}
                    </span>
                    <span
                      className={
                        isToday
                          ? "flex size-7 items-center justify-center rounded-full bg-primary text-sm font-semibold text-primary-foreground tabular-nums"
                          : "flex size-7 items-center justify-center text-sm tabular-nums"
                      }
                    >
                      {Number(key.slice(8))}
                    </span>
                  </button>
                );
              })}
            </div>

            <div
              className="relative flex-1 border-t border-border"
              style={{ minHeight: 420 }}
            >
              <div className="absolute inset-x-0 top-3 bottom-0 sm:top-4">
                {hours.map((hour) => {
                  const labelOffset =
                    hour === windowStartHour
                      ? ""
                      : hour === windowEndHour
                        ? "-translate-y-full"
                        : "-translate-y-1/2";
                  return (
                    <div
                      key={hour}
                      aria-hidden="true"
                      className="absolute inset-x-0"
                      style={{
                        top: `${((hour - windowStartHour) / spanHours) * 100}%`,
                        height: 1,
                      }}
                    >
                      <span
                        className={`absolute top-0 w-12 pr-2 text-right text-xs text-muted-foreground tabular-nums ${labelOffset}`}
                      >
                        {hourFormatter.format(new Date(2026, 0, 1, hour))}
                      </span>
                      <span className="absolute top-0 right-0 left-12 h-px bg-border" />
                    </div>
                  );
                })}

                {weekDays.map((day, index) => {
                  const isToday = dayKey(day, frameTimeZone) === todayKey;
                  const fullLabel = day.toLocaleDateString("en-PH", {
                    dateStyle: "full",
                    timeZone: frameTimeZone,
                  });
                  return (
                    <div
                      key={dayKey(day, frameTimeZone)}
                      className={
                        isToday
                          ? "absolute top-0 h-full bg-primary/5"
                          : "absolute top-0 h-full"
                      }
                      style={{
                        left: `calc(3rem + ${index} * (100% - 3rem) / ${weekDays.length})`,
                        width: `calc((100% - 3rem) / ${weekDays.length})`,
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className="absolute top-0 left-0 h-full w-px bg-border"
                      />
                      {bookingsQuery.isPending
                        ? skeletonBlocks
                            .filter((block) => block.day === index)
                            .map((block) => (
                              <Skeleton
                                key={`${block.day}-${block.startHour}`}
                                aria-hidden="true"
                                className="absolute rounded-md"
                                style={{
                                  top: `${((block.startHour - windowStartHour) / spanHours) * 100}%`,
                                  height: `${(block.durationHours / spanHours) * 100}%`,
                                  left: 2,
                                  width: "calc(100% - 4px)",
                                }}
                              />
                            ))
                        : null}
                      {(placedByDay[index] ?? []).map((placed) => {
                        const presentation = blockPresentation(
                          placed.item,
                          tab,
                          serviceById,
                        );
                        const titleClassName =
                          placed.durationMinutes >= 110
                            ? "line-clamp-3 min-w-0 flex-1 text-xs leading-4 font-medium"
                            : placed.showTime
                              ? "line-clamp-1 min-w-0 flex-1 text-xs leading-4 font-medium"
                              : "line-clamp-2 min-w-0 flex-1 text-xs leading-4 font-medium";
                        return (
                          <button
                            key={placed.item._id}
                            type="button"
                            aria-haspopup="dialog"
                            aria-label={`${presentation.title}, ${fullLabel}, ${formatTimeRange(placed.segmentStart, placed.segmentEnd)}`}
                            onClick={() =>
                              placed.item.projectId
                                ? setPeekBookingId(
                                    placed.item.projectId as Id<"bookings">,
                                  )
                                : setSlotItem(placed.item)
                            }
                            className={
                              presentation.redacted
                                ? "absolute flex cursor-pointer flex-col items-start gap-0.5 overflow-hidden rounded-md border border-dashed border-border bg-muted px-1.5 py-1 text-left text-muted-foreground hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                                : "absolute flex cursor-pointer flex-col items-start gap-0.5 overflow-hidden rounded-md border border-border px-1.5 py-1 text-left hover:brightness-95 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                            }
                            style={{
                              top: `${placed.topPct}%`,
                              height: `${placed.heightPct}%`,
                              left: `calc(${placed.lane} * 100% / ${placed.laneCount} + 2px)`,
                              width: `calc(100% / ${placed.laneCount} - 4px)`,
                              ...(presentation.redacted
                                ? {}
                                : {
                                    backgroundColor: presentation.hex,
                                    color: presentation.textHex,
                                  }),
                            }}
                          >
                            <span className="flex w-full min-w-0 items-start gap-1">
                              <span className={titleClassName}>
                                {presentation.title}
                              </span>
                            </span>
                            {placed.showTime ? (
                              <span
                                className={
                                  presentation.redacted
                                    ? "w-full truncate text-xs leading-4 text-muted-foreground tabular-nums"
                                    : "w-full truncate text-xs leading-4 opacity-70 tabular-nums"
                                }
                              >
                                {compactTimeRange(
                                  placed.segmentStart,
                                  placed.segmentEnd,
                                )}
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </ScrollArea>
      </div>

      <BookingPeekSheet
        bookingId={peekBookingId}
        onOpenChange={(open) => {
          if (!open) setPeekBookingId(null);
        }}
      />

      {slotItem && slotPresentation ? (
        <Sheet
          open
          onOpenChange={(open) => {
            if (!open) setSlotItem(null);
          }}
        >
          <SheetContent side="right" wide className="flex flex-col">
            <SheetHeader>
              <SheetTitle>{slotPresentation.title}</SheetTitle>
              <SheetDescription>
                {slotPresentation.redacted
                  ? "Reserved resource slot."
                  : "Workshop availability."}
              </SheetDescription>
            </SheetHeader>
            <ScrollArea className="min-h-0 flex-1">
              <div className="grid gap-4 px-4 pb-4 sm:px-6 sm:pb-6">
                <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
                  <div className="grid gap-0.5">
                    <dt className="text-xs font-medium text-muted-foreground">
                      Day
                    </dt>
                    <dd className="text-sm font-medium">
                      {new Date(slotItem.startTime).toLocaleDateString(
                        "en-PH",
                        {
                          dateStyle: "full",
                          timeZone: frameTimeZone,
                        },
                      )}
                    </dd>
                  </div>
                  <div className="grid gap-0.5">
                    <dt className="text-xs font-medium text-muted-foreground">
                      Time
                    </dt>
                    <dd className="text-sm font-medium tabular-nums">
                      {formatTimeRange(slotItem.startTime, slotItem.endTime)}
                    </dd>
                  </div>
                  {slotItem.serviceId ? (
                    <div className="grid gap-0.5">
                      <dt className="text-xs font-medium text-muted-foreground">
                        Service
                      </dt>
                      <dd className="text-sm font-medium">
                        {serviceById.get(slotItem.serviceId)?.name ?? "—"}
                      </dd>
                    </div>
                  ) : null}
                  {slotResourceName ? (
                    <div className="grid gap-0.5">
                      <dt className="text-xs font-medium text-muted-foreground">
                        Resource
                      </dt>
                      <dd className="text-sm font-medium">
                        {slotResourceName}
                      </dd>
                    </div>
                  ) : null}
                  {slotPresentation.redacted ? null : (
                    <div className="grid gap-0.5">
                      <dt className="text-xs font-medium text-muted-foreground">
                        Availability
                      </dt>
                      <dd className="text-sm font-medium">
                        {slotItem.clientName}
                      </dd>
                    </div>
                  )}
                </dl>
                {slotPresentation.redacted ? (
                  <p className="text-sm text-muted-foreground">
                    Booking details are hidden for reserved slots. Open the day
                    view from the timeline to see the full schedule.
                  </p>
                ) : null}
              </div>
            </ScrollArea>
          </SheetContent>
        </Sheet>
      ) : null}

      <CalendarDaySheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        day={selectedDay}
        items={selectedItems}
        tab={tab}
        serviceById={serviceById}
      />
    </div>
  );
}
