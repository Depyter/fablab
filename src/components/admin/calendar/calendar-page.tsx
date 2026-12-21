import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import * as React from "react";
import { PageHeader } from "@/components/admin/shared/page-header";
import { ErrorState } from "@/components/admin/shared/states";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { bookingTypeColor, workshopAccent } from "@/lib/type-colors";
import { CalendarDaySheet, resolveItemKind } from "./calendar-day-sheet";
import { CalendarLegend } from "./calendar-legend";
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

type PlacedItem = {
  item: CalendarItemLike;
  lane: number;
  laneCount: number;
  top: number;
  height: number;
  showTime: boolean;
  segmentStart: number;
  segmentEnd: number;
};

const weekdayFormatter = new Intl.DateTimeFormat("en-PH", {
  weekday: "short",
});
const monthDayFormatter = new Intl.DateTimeFormat("en-PH", {
  month: "short",
  day: "numeric",
});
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
const PX_PER_HOUR = 52;
const MIN_BLOCK_PX = 28;

function blockPresentation(
  item: CalendarItemLike,
  tab: CalendarTab,
  serviceById: ReadonlyMap<string, FrameServiceLike>,
): { hex: string; title: string; redacted: boolean } {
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
    return {
      hex: workshopAccent(service?.slug ?? item.serviceId).hex,
      title: item.projectAlias,
      redacted: false,
    };
  }
  return {
    hex: bookingTypeColor(resolveItemKind(item, tab, serviceById) ?? "WORKSHOP")
      .hex,
    title: item.projectAlias,
    redacted: false,
  };
}

export function AdminCalendarPage() {
  const today = React.useMemo(() => new Date(), []);
  const [anchor, setAnchor] = React.useState<Date>(today);
  const [selectedDay, setSelectedDay] = React.useState<Date | undefined>(today);
  const [sheetOpen, setSheetOpen] = React.useState(false);
  const [tab, setTab] = React.useState<CalendarTab>("services");

  const { startTime, endTime } = React.useMemo(
    () => weekRange(anchor),
    [anchor],
  );

  const weekDays = React.useMemo(() => {
    const weekStart = new Date(startTime);
    return Array.from({ length: 7 }, (_, offset) => {
      const day = new Date(weekStart);
      day.setDate(weekStart.getDate() + offset);
      return day;
    });
  }, [startTime]);

  const bookingsQuery = useQuery(
    convexQuery(api.calendar.booking.getCalendarBookings, {
      startTime,
      endTime,
      tab,
    }),
  );
  const frameQuery = useQuery(
    convexQuery(api.calendar.booking.getCalendarFrame, {}),
  );
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const viewerOrgRole = profileQuery.data?.orgRole ?? null;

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
    () => weekDays.map((day) => itemsForDay(items, day)),
    [items, weekDays],
  );

  // Week timeline geometry: hour window derived from the week's items
  // (clipped per day), at least 08:00–18:00, ~52px per hour (shrinking
  // only for very wide windows), with greedy first-fit lanes per day.
  const timeline = React.useMemo(() => {
    let minMinutes = DEFAULT_START_HOUR * 60;
    let maxMinutes = DEFAULT_END_HOUR * 60;

    const clippedByDay = itemsByDay.map((dayItems, index) => {
      const day = weekDays[index] ?? new Date(startTime);
      const bounds = dayBounds(day);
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
    const pxPerHour =
      spanHours <= 14 ? PX_PER_HOUR : Math.max(36, Math.floor(728 / spanHours));
    const paneHeight = spanHours * pxPerHour;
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
        const top =
          ((entry.startMinutes - windowStartMinutes) / 60) * pxPerHour;
        const rawHeight =
          ((entry.endMinutes - entry.startMinutes) / 60) * pxPerHour;
        placed.push({
          item: entry.item,
          lane,
          laneCount: 1,
          top,
          height: Math.min(
            Math.max(rawHeight, MIN_BLOCK_PX),
            Math.max(paneHeight - top, 0),
          ),
          showTime: rawHeight >= 44,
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
      pxPerHour,
      paneHeight,
      hours,
      placedByDay,
    };
  }, [itemsByDay, startTime, weekDays]);

  const weekTitle = React.useMemo(() => {
    const start = weekDays[0];
    const end = weekDays[6];
    if (!start || !end) return "";
    const startLabel = monthDayFormatter.format(start);
    const endLabel = monthDayFormatter.format(end);
    if (start.getFullYear() !== end.getFullYear()) {
      return `${startLabel}, ${start.getFullYear()} – ${endLabel}, ${end.getFullYear()}`;
    }
    if (start.getMonth() !== end.getMonth()) {
      return `${startLabel} – ${endLabel}, ${end.getFullYear()}`;
    }
    return `${startLabel} – ${end.getDate()}, ${end.getFullYear()}`;
  }, [weekDays]);

  const selectedItems = React.useMemo(
    () => (selectedDay ? itemsForDay(items, selectedDay) : []),
    [items, selectedDay],
  );

  const openDay = React.useCallback((day: Date) => {
    setSelectedDay(day);
    setSheetOpen(true);
  }, []);

  const shiftWeek = React.useCallback((days: number) => {
    setAnchor((current) => {
      const next = new Date(current);
      next.setDate(current.getDate() + days);
      return next;
    });
  }, []);

  const roleNote =
    tab === "services" && viewerOrgRole === "staff"
      ? "Showing bookings assigned to you"
      : tab === "services" &&
          (viewerOrgRole === "owner" || viewerOrgRole === "admin")
        ? "Showing all bookings"
        : null;

  const meta = bookingsQuery.isPending
    ? "Loading the week…"
    : `${items.length} item${items.length === 1 ? "" : "s"} in view${roleNote ? ` · ${roleNote}` : ""}`;

  const todayKey = dayKey(today);
  const {
    windowStartHour,
    windowEndHour,
    pxPerHour,
    paneHeight,
    hours,
    placedByDay,
  } = timeline;

  return (
    <div className="mx-auto w-full max-w-6xl py-2 sm:py-4">
      <PageHeader
        title="Calendar"
        description="Bookings and sessions across the week. Select a day to see its schedule."
        meta={meta}
        actions={
          <Tabs
            value={tab}
            onValueChange={(value) => setTab(value as CalendarTab)}
          >
            <TabsList>
              <TabsTrigger value="services">Services</TabsTrigger>
              <TabsTrigger value="resources">Resources</TabsTrigger>
            </TabsList>
          </Tabs>
        }
      />

      {bookingsQuery.isError ? (
        <ErrorState
          title="Couldn’t load the calendar"
          message={errorMessage(bookingsQuery.error)}
          onRetry={() => void bookingsQuery.refetch()}
          className="mb-4"
        />
      ) : null}

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0">
          <Card>
            <CardContent>
              <div className="flex flex-wrap items-center justify-between gap-3 pb-3">
                <h2 className="text-base font-semibold tracking-tight tabular-nums">
                  {weekTitle}
                </h2>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    aria-label="Previous week"
                    onClick={() => shiftWeek(-7)}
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
                    aria-label="Next week"
                    onClick={() => shiftWeek(7)}
                  >
                    <ChevronRight aria-hidden="true" />
                  </Button>
                </div>
              </div>

              {bookingsQuery.isPending ? (
                <div className="grid gap-3">
                  <div className="grid grid-cols-7 gap-2">
                    {Array.from({ length: 7 }, (_, index) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton placeholder
                      <Skeleton key={index} className="h-11 w-full" />
                    ))}
                  </div>
                  <Skeleton className="h-[520px] w-full rounded-xl" />
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <div className="min-w-[640px]">
                    <div className="grid grid-cols-[3rem_repeat(7,minmax(0,1fr))]">
                      <div aria-hidden="true" />
                      {weekDays.map((day, index) => {
                        const isToday = dayKey(day) === todayKey;
                        const count = itemsByDay[index]?.length ?? 0;
                        const fullLabel = day.toLocaleDateString("en-PH", {
                          dateStyle: "full",
                        });
                        return (
                          <button
                            key={dayKey(day)}
                            type="button"
                            onClick={() => openDay(day)}
                            aria-label={`${fullLabel} — ${count} item${count === 1 ? "" : "s"}`}
                            className="flex flex-col items-center gap-1 px-1 py-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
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
                              {day.getDate()}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    <div
                      className="relative border-t border-border"
                      style={{ height: paneHeight }}
                    >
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
                              top: (hour - windowStartHour) * pxPerHour,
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
                        const isToday = dayKey(day) === todayKey;
                        const fullLabel = day.toLocaleDateString("en-PH", {
                          dateStyle: "full",
                        });
                        return (
                          <div
                            key={dayKey(day)}
                            className={
                              isToday
                                ? "absolute top-0 h-full bg-primary/5"
                                : "absolute top-0 h-full"
                            }
                            style={{
                              left: `calc(3rem + ${index} * (100% - 3rem) / 7)`,
                              width: "calc((100% - 3rem) / 7)",
                            }}
                          >
                            <span
                              aria-hidden="true"
                              className="absolute top-0 left-0 h-full w-px bg-border"
                            />
                            {(placedByDay[index] ?? []).map((placed) => {
                              const presentation = blockPresentation(
                                placed.item,
                                tab,
                                serviceById,
                              );
                              const titleClassName =
                                placed.height >= 72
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
                                  onClick={() => openDay(day)}
                                  className={
                                    presentation.redacted
                                      ? "absolute flex flex-col items-start gap-0.5 overflow-hidden rounded-md border border-dashed border-border bg-muted px-1.5 py-1 text-left text-muted-foreground hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                                      : "absolute flex flex-col items-start gap-0.5 overflow-hidden rounded-md border border-border bg-background px-1.5 py-1 text-left hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                                  }
                                  style={{
                                    top: placed.top,
                                    height: placed.height,
                                    left: `calc(${placed.lane} * 100% / ${placed.laneCount} + 2px)`,
                                    width: `calc(100% / ${placed.laneCount} - 4px)`,
                                    borderLeftWidth: 3,
                                    borderLeftColor: presentation.hex,
                                  }}
                                >
                                  <span className="flex w-full min-w-0 items-start gap-1">
                                    <span
                                      aria-hidden="true"
                                      className="mt-1 size-2 shrink-0 rounded-full"
                                      style={{
                                        backgroundColor: presentation.hex,
                                      }}
                                    />
                                    <span className={titleClassName}>
                                      {presentation.title}
                                    </span>
                                  </span>
                                  {placed.showTime ? (
                                    <span className="w-full truncate text-xs leading-4 text-muted-foreground tabular-nums">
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
              )}
            </CardContent>
          </Card>
        </div>

        <div className="min-w-0">
          <CalendarLegend
            services={frameQuery.data?.services}
            resources={frameQuery.data?.resources}
            isPending={frameQuery.isPending}
            error={frameQuery.error}
          />
        </div>
      </div>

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
