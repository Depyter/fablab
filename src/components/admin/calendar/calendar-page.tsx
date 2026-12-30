import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import type { FunctionReturnType } from "convex/server";
import { AlertTriangle, ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import { BookingPeekSheet } from "@/components/admin/bookings/booking-peek-sheet";
import { DetailItem } from "@/components/admin/shared/detail-item";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import { cachedFormatter, plural } from "@/components/admin/shared/format";
import { parseSelectValue } from "@/components/admin/shared/select-utils";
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
import { cn } from "@/lib/utils";
import { CalendarDaySheet, resolveItemKind } from "./calendar-day-sheet";
import type {
  CalendarItemLike,
  FrameServiceLike,
  PlacedTimelineItem,
  TimelinePlacement,
} from "./calendar-utils";
import {
  addCalendarDays,
  calendarWeekDays,
  computeTimelinePlacement,
  dayBounds,
  dayKey,
  formatCompactTimeRange,
  formatDayHeading,
  formatTimeRange,
  isAvailableSlot,
  isRedactedSlot,
  itemsForDay,
  weekRange,
} from "./calendar-utils";

const CALENDAR_TABS = ["services", "resources"] as const;
type CalendarTab = (typeof CALENDAR_TABS)[number];

const CALENDAR_VIEWS = ["week", "day"] as const;
type CalendarView = (typeof CALENDAR_VIEWS)[number];

type CalendarItem = FunctionReturnType<
  typeof api.calendar.booking.getCalendarBookings
>["items"][number];

const DEFAULT_START_HOUR = 8;
const DEFAULT_END_HOUR = 18;
const HOUR_LABEL_ANCHOR_YEAR = 2000;

const SKELETON_BLOCKS = [
  { day: 0, startHour: 9, durationHours: 2 },
  { day: 1, startHour: 10, durationHours: 2 },
  { day: 2, startHour: 13, durationHours: 1.5 },
  { day: 4, startHour: 16, durationHours: 1 },
] as const;

const weekdayFormatters = new Map<string, Intl.DateTimeFormat>();
const monthDayFormatters = new Map<string, Intl.DateTimeFormat>();

function weekdayFormatter(timeZone: string | undefined): Intl.DateTimeFormat {
  return cachedFormatter(weekdayFormatters, timeZone ?? "__local__", () => {
    const options: Intl.DateTimeFormatOptions = { weekday: "short" };
    if (timeZone) options.timeZone = timeZone;
    return new Intl.DateTimeFormat("en-PH", options);
  });
}

function monthDayFormatter(timeZone: string | undefined): Intl.DateTimeFormat {
  return cachedFormatter(monthDayFormatters, timeZone ?? "__local__", () => {
    const options: Intl.DateTimeFormatOptions = {
      month: "short",
      day: "numeric",
    };
    if (timeZone) options.timeZone = timeZone;
    return new Intl.DateTimeFormat("en-PH", options);
  });
}

// Wall-clock hour labels in the timeline (independent of browser/org zone;
// each label represents the displayed wall hour itself).
const hourFormatter = new Intl.DateTimeFormat("en-PH", {
  hour: "numeric",
  timeZone: "UTC",
});

type BlockPresentation = {
  hex: string;
  textHex?: string;
  title: string;
  redacted: boolean;
};

function blockPresentation(
  item: CalendarItemLike,
  tab: CalendarTab,
  serviceById: ReadonlyMap<string, FrameServiceLike>,
): BlockPresentation {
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

function viewRange(
  anchor: Date,
  view: CalendarView,
  timeZone: string | undefined,
): { startTime: number; endTime: number } {
  if (view === "day") {
    const bounds = dayBounds(anchor, timeZone);
    return { startTime: bounds.start, endTime: bounds.end };
  }
  return weekRange(anchor, timeZone);
}

function visibleWeekDays(
  anchor: Date,
  view: CalendarView,
  timeZone: string | undefined,
): Date[] {
  if (view === "day") {
    if (timeZone) return [addCalendarDays(anchor, 0, timeZone)];
    return [
      new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate()),
    ];
  }
  return calendarWeekDays(anchor, timeZone);
}

function calendarTitle(
  view: CalendarView,
  anchor: Date,
  weekDays: Date[],
  timeZone: string | undefined,
): string {
  if (view === "day") return formatDayHeading(anchor, timeZone);
  const start = weekDays[0];
  const end = weekDays[6];
  if (!start || !end) return "";
  const startLabel = monthDayFormatter(timeZone).format(start);
  const endLabel = monthDayFormatter(timeZone).format(end);
  const startKey = dayKey(start, timeZone);
  const endKey = dayKey(end, timeZone);
  if (startKey.slice(0, 4) !== endKey.slice(0, 4)) {
    return `${startLabel}, ${startKey.slice(0, 4)} – ${endLabel}, ${endKey.slice(0, 4)}`;
  }
  if (startKey.slice(5, 7) !== endKey.slice(5, 7)) {
    return `${startLabel} – ${endLabel}, ${endKey.slice(0, 4)}`;
  }
  return `${startLabel} – ${Number(endKey.slice(8))}, ${endKey.slice(0, 4)}`;
}

function truncationMessage(
  bookingsTruncated: boolean,
  frameTruncated: boolean,
): string {
  if (bookingsTruncated && frameTruncated) {
    return "Some services, resources, and scheduled items in this range were omitted due to display limits. Switch to Day view to narrow the range.";
  }
  if (bookingsTruncated) {
    return "Showing a partial set of scheduled items for this range due to display limits. Switch to Day view to narrow the range.";
  }
  return "Some services or resources were omitted from the calendar metadata due to display limits.";
}

function hourLabelOffsetClass(
  hour: number,
  windowStartHour: number,
  windowEndHour: number,
): string {
  if (hour === windowStartHour) return "";
  if (hour === windowEndHour) return "-translate-y-full";
  return "-translate-y-1/2";
}

function blockTitleClassName(
  durationMinutes: number,
  showTime: boolean,
): string {
  if (durationMinutes >= 110) {
    return "line-clamp-3 min-w-0 flex-1 text-xs leading-4 font-medium";
  }
  return showTime
    ? "line-clamp-1 min-w-0 flex-1 text-xs leading-4 font-medium"
    : "line-clamp-2 min-w-0 flex-1 text-xs leading-4 font-medium";
}

function slotDescription(redacted: boolean): string {
  return redacted ? "Reserved resource slot." : "Workshop availability.";
}

function CalendarHeader({
  title,
  tab,
  view,
  onTabChange,
  onViewChange,
  onShift,
  onToday,
}: {
  title: string;
  tab: CalendarTab;
  view: CalendarView;
  onTabChange: (value: string) => void;
  onViewChange: (value: string) => void;
  onShift: (days: number) => void;
  onToday: () => void;
}) {
  const step = view === "week" ? 7 : 1;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
      <h2 className="text-base font-semibold tracking-tight tabular-nums">
        {title}
      </h2>
      <div className="flex flex-wrap items-center gap-2">
        <Tabs value={tab} onValueChange={onTabChange}>
          <TabsList>
            <TabsTrigger value="services">Services</TabsTrigger>
            <TabsTrigger value="resources">Resources</TabsTrigger>
          </TabsList>
        </Tabs>
        <Select value={view} onValueChange={onViewChange}>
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
          onClick={() => onShift(-step)}
        >
          <ChevronLeft aria-hidden="true" />
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onToday}>
          Today
        </Button>
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={view === "week" ? "Next week" : "Next day"}
          onClick={() => onShift(step)}
        >
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

function CalendarTruncationNotice({
  bookingsTruncated,
  frameTruncated,
}: {
  bookingsTruncated: boolean;
  frameTruncated: boolean;
}) {
  return (
    <div
      role="status"
      className="flex items-start gap-2 border-b border-border bg-muted/50 px-4 py-2 text-xs text-muted-foreground sm:px-5"
    >
      <AlertTriangle
        aria-hidden="true"
        className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-500"
      />
      <p className="min-w-0">
        {truncationMessage(bookingsTruncated, frameTruncated)}
      </p>
    </div>
  );
}

function CalendarDayHeaders({
  days,
  timeZone,
  todayKey,
  counts,
  isPending,
  onOpenDay,
}: {
  days: Date[];
  timeZone: string | undefined;
  todayKey: string;
  counts: number[];
  isPending: boolean;
  onOpenDay: (day: Date) => void;
}) {
  const weekday = weekdayFormatter(timeZone);
  return (
    <>
      <div aria-hidden="true" />
      {days.map((day, index) => {
        const key = dayKey(day, timeZone);
        const isToday = key === todayKey;
        const count = counts[index] ?? 0;
        const fullLabel = formatDayHeading(day, timeZone);
        return (
          <button
            key={key}
            type="button"
            onClick={() => onOpenDay(day)}
            disabled={isPending}
            aria-label={
              isPending ? fullLabel : `${fullLabel} — ${plural(count, "item")}`
            }
            className="flex cursor-pointer flex-col items-center gap-1 px-1 py-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <span
              className={cn(
                "text-xs tracking-wide uppercase",
                isToday
                  ? "font-semibold text-primary"
                  : "font-medium text-muted-foreground",
              )}
            >
              {weekday.format(day)}
            </span>
            <span
              className={cn(
                "flex size-7 items-center justify-center text-sm tabular-nums",
                isToday &&
                  "rounded-full bg-primary font-semibold text-primary-foreground",
              )}
            >
              {Number(key.slice(8))}
            </span>
          </button>
        );
      })}
    </>
  );
}

function TimelineHourLines({
  hours,
  windowStartHour,
  windowEndHour,
  spanHours,
}: {
  hours: number[];
  windowStartHour: number;
  windowEndHour: number;
  spanHours: number;
}) {
  return hours.map((hour) => (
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
        className={cn(
          "absolute top-0 w-12 pr-2 text-right text-xs text-muted-foreground tabular-nums",
          hourLabelOffsetClass(hour, windowStartHour, windowEndHour),
        )}
      >
        {hourFormatter.format(
          new Date(Date.UTC(HOUR_LABEL_ANCHOR_YEAR, 0, 1, hour)),
        )}
      </span>
      <span className="absolute top-0 right-0 left-12 h-px bg-border" />
    </div>
  ));
}

function TimelineBlock({
  placed,
  tab,
  serviceById,
  timeZone,
  fullDayLabel,
  onPeekBooking,
  onSelectSlot,
}: {
  placed: PlacedTimelineItem<CalendarItem>;
  tab: CalendarTab;
  serviceById: ReadonlyMap<string, FrameServiceLike>;
  timeZone: string | undefined;
  fullDayLabel: string;
  onPeekBooking: (bookingId: Id<"bookings">) => void;
  onSelectSlot: (item: CalendarItem) => void;
}) {
  const presentation = blockPresentation(placed.item, tab, serviceById);
  const titleClassName = blockTitleClassName(
    placed.durationMinutes,
    placed.showTime,
  );
  function handleOpen() {
    if (placed.item.projectId !== null) {
      onPeekBooking(placed.item.projectId);
      return;
    }
    onSelectSlot(placed.item);
  }

  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={`${presentation.title}, ${fullDayLabel}, ${formatTimeRange(placed.segmentStart, placed.segmentEnd, timeZone)}`}
      onClick={handleOpen}
      className={cn(
        "absolute flex cursor-pointer flex-col items-start gap-0.5 overflow-hidden rounded-md border px-1.5 py-1 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        presentation.redacted
          ? "border-dashed border-border bg-muted text-muted-foreground hover:bg-muted/70"
          : "border-border hover:brightness-95",
      )}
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
        <span className={titleClassName}>{presentation.title}</span>
      </span>
      {placed.showTime ? (
        <span
          className={cn(
            "w-full truncate text-xs leading-4 tabular-nums",
            presentation.redacted ? "text-muted-foreground" : "opacity-70",
          )}
        >
          {formatCompactTimeRange(
            placed.segmentStart,
            placed.segmentEnd,
            timeZone,
          )}
        </span>
      ) : null}
    </button>
  );
}

function TimelineDayColumn({
  day,
  index,
  dayCount,
  timeZone,
  todayKey,
  tab,
  serviceById,
  placedItems,
  isPending,
  windowStartHour,
  spanHours,
  onPeekBooking,
  onSelectSlot,
}: {
  day: Date;
  index: number;
  dayCount: number;
  timeZone: string | undefined;
  todayKey: string;
  tab: CalendarTab;
  serviceById: ReadonlyMap<string, FrameServiceLike>;
  placedItems: PlacedTimelineItem<CalendarItem>[];
  isPending: boolean;
  windowStartHour: number;
  spanHours: number;
  onPeekBooking: (bookingId: Id<"bookings">) => void;
  onSelectSlot: (item: CalendarItem) => void;
}) {
  const key = dayKey(day, timeZone);
  const isToday = key === todayKey;
  const fullDayLabel = formatDayHeading(day, timeZone);
  const skeletonBlocks = SKELETON_BLOCKS.filter((block) => block.day === index);
  return (
    <div
      className={cn("absolute top-0 h-full", isToday && "bg-primary/5")}
      style={{
        left: `calc(3rem + ${index} * (100% - 3rem) / ${dayCount})`,
        width: `calc((100% - 3rem) / ${dayCount})`,
      }}
    >
      <span
        aria-hidden="true"
        className="absolute top-0 left-0 h-full w-px bg-border"
      />
      {isPending
        ? skeletonBlocks.map((block) => (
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
      {placedItems.map((placed) => (
        <TimelineBlock
          key={placed.item._id}
          placed={placed}
          tab={tab}
          serviceById={serviceById}
          timeZone={timeZone}
          fullDayLabel={fullDayLabel}
          onPeekBooking={onPeekBooking}
          onSelectSlot={onSelectSlot}
        />
      ))}
    </div>
  );
}

function CalendarWeekGrid({
  view,
  weekDays,
  timeZone,
  todayKey,
  tab,
  serviceById,
  timeline,
  itemsByDay,
  isPending,
  onOpenDay,
  onPeekBooking,
  onSelectSlot,
}: {
  view: CalendarView;
  weekDays: Date[];
  timeZone: string | undefined;
  todayKey: string;
  tab: CalendarTab;
  serviceById: ReadonlyMap<string, FrameServiceLike>;
  timeline: TimelinePlacement<CalendarItem>;
  itemsByDay: CalendarItem[][];
  isPending: boolean;
  onOpenDay: (day: Date) => void;
  onPeekBooking: (bookingId: Id<"bookings">) => void;
  onSelectSlot: (item: CalendarItem) => void;
}) {
  const { windowStartHour, windowEndHour, spanHours, hours, placedByDay } =
    timeline;
  const counts = itemsByDay.map((dayItems) => dayItems.length);
  return (
    <div className="flex h-full min-h-[420px] min-w-[640px] flex-col px-3 py-3 sm:px-4 sm:py-4">
      <div
        className={cn(
          "grid",
          view === "week"
            ? "grid-cols-[3rem_repeat(7,minmax(0,1fr))]"
            : "grid-cols-[3rem_minmax(0,1fr)]",
        )}
      >
        <CalendarDayHeaders
          days={weekDays}
          timeZone={timeZone}
          todayKey={todayKey}
          counts={counts}
          isPending={isPending}
          onOpenDay={onOpenDay}
        />
      </div>

      <div
        className="relative flex-1 border-t border-border"
        style={{ minHeight: 420 }}
      >
        <div className="absolute inset-x-0 top-3 bottom-0 sm:top-4">
          <TimelineHourLines
            hours={hours}
            windowStartHour={windowStartHour}
            windowEndHour={windowEndHour}
            spanHours={spanHours}
          />
          {weekDays.map((day, index) => (
            <TimelineDayColumn
              key={dayKey(day, timeZone)}
              day={day}
              index={index}
              dayCount={weekDays.length}
              timeZone={timeZone}
              todayKey={todayKey}
              tab={tab}
              serviceById={serviceById}
              placedItems={placedByDay[index] ?? []}
              isPending={isPending}
              windowStartHour={windowStartHour}
              spanHours={spanHours}
              onPeekBooking={onPeekBooking}
              onSelectSlot={onSelectSlot}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function CalendarSlotSheet({
  item,
  presentation,
  serviceName,
  resourceName,
  timeZone,
  onClose,
}: {
  item: CalendarItem;
  presentation: BlockPresentation;
  serviceName: string | undefined;
  resourceName: string | undefined;
  timeZone: string | undefined;
  onClose: () => void;
}) {
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent side="right" wide className="flex flex-col">
        <SheetHeader>
          <SheetTitle>{presentation.title}</SheetTitle>
          <SheetDescription>
            {slotDescription(presentation.redacted)}
          </SheetDescription>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          <div className="grid gap-4 px-4 pb-4 sm:px-6 sm:pb-6">
            <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
              <DetailItem
                label="Day"
                value={formatDayHeading(new Date(item.startTime), timeZone)}
              />
              <DetailItem
                label="Time"
                value={
                  <span className="tabular-nums">
                    {formatTimeRange(item.startTime, item.endTime, timeZone)}
                  </span>
                }
              />
              {item.serviceId ? (
                <DetailItem label="Service" value={serviceName ?? "—"} />
              ) : null}
              {resourceName ? (
                <DetailItem label="Resource" value={resourceName} />
              ) : null}
              {presentation.redacted ? null : (
                <DetailItem label="Availability" value={item.clientName} />
              )}
            </dl>
            {presentation.redacted ? (
              <p className="text-sm text-muted-foreground">
                Booking details are hidden for reserved slots. Open the day view
                from the timeline to see the full schedule.
              </p>
            ) : null}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}

export function AdminCalendarPage() {
  const [today] = useState(() => new Date());
  const [anchor, setAnchor] = useState<Date>(today);
  const [selectedDay, setSelectedDay] = useState<Date | undefined>(today);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [peekBookingId, setPeekBookingId] = useState<Id<"bookings"> | null>(
    null,
  );
  const [slotItem, setSlotItem] = useState<CalendarItem | null>(null);
  const [tab, setTab] = useState<CalendarTab>("services");
  const [view, setView] = useState<CalendarView>("week");

  // The frame carries the organization's IANA zone; fetch it first so the
  // query range and all day grouping below are zone-aware. Until it loads
  // `frameTimeZone` is undefined and the utils use their browser-local
  // fallback, then the queries recompute with the org zone.
  const frameQuery = useQuery(
    convexQuery(api.calendar.booking.getCalendarFrame, {}),
  );
  const frameTimeZone = frameQuery.data?.timeZone;

  const { startTime, endTime } = viewRange(anchor, view, frameTimeZone);
  const weekDays = visibleWeekDays(anchor, view, frameTimeZone);

  const bookingsQuery = useQuery(
    convexQuery(api.calendar.booking.getCalendarBookings, {
      startTime,
      endTime,
      tab,
    }),
  );
  const items = bookingsQuery.data?.items ?? [];
  const frameTruncated = frameQuery.data?.truncated === true;
  const bookingsTruncated = bookingsQuery.data?.truncated === true;
  const isTruncated = frameTruncated || bookingsTruncated;

  const serviceById = new Map<string, FrameServiceLike>();
  for (const service of frameQuery.data?.services ?? []) {
    serviceById.set(service._id, service);
  }

  const itemsByDay = weekDays.map((day) =>
    itemsForDay(items, day, frameTimeZone),
  );

  // Week timeline geometry: wall-clock hour window derived from the week's
  // items (clipped per day), at least 08:00–18:00, with greedy first-fit
  // lanes per day. Wall-clock minutes keep DST days (23h/25h) aligned.
  const timeline = computeTimelinePlacement(
    weekDays,
    itemsByDay,
    frameTimeZone,
    {
      defaultStartHour: DEFAULT_START_HOUR,
      defaultEndHour: DEFAULT_END_HOUR,
    },
  );

  const weekTitle = calendarTitle(view, anchor, weekDays, frameTimeZone);
  const selectedItems = selectedDay
    ? itemsForDay(items, selectedDay, frameTimeZone)
    : [];
  const todayKey = dayKey(today, frameTimeZone);
  const slotPresentation = slotItem
    ? blockPresentation(slotItem, tab, serviceById)
    : null;
  const slotResourceName = slotItem?.resourceId
    ? frameQuery.data?.resources.find(
        (resource) => resource._id === slotItem.resourceId,
      )?.name
    : undefined;
  const slotServiceName = slotItem?.serviceId
    ? serviceById.get(slotItem.serviceId)?.name
    : undefined;

  function openDay(day: Date) {
    setSelectedDay(day);
    setSheetOpen(true);
  }

  function shiftDays(days: number) {
    setAnchor((current) => addCalendarDays(current, days, frameTimeZone));
  }

  return (
    <div className="flex h-[calc(100svh-3.5rem)] min-w-0 flex-col md:h-svh">
      <h1 className="sr-only">Calendar</h1>

      {bookingsQuery.isError ? (
        <div className="p-4 sm:p-5">
          <ErrorState
            title="Couldn’t load the calendar"
            message={cleanErrorMessage(bookingsQuery.error)}
            onRetry={() => void bookingsQuery.refetch()}
          />
        </div>
      ) : null}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card">
        <CalendarHeader
          title={weekTitle}
          tab={tab}
          view={view}
          onTabChange={(value) =>
            setTab(parseSelectValue(value, CALENDAR_TABS, "services"))
          }
          onViewChange={(value) =>
            setView(parseSelectValue(value, CALENDAR_VIEWS, "week"))
          }
          onShift={shiftDays}
          onToday={() => setAnchor(today)}
        />

        {isTruncated ? (
          <CalendarTruncationNotice
            bookingsTruncated={bookingsTruncated}
            frameTruncated={frameTruncated}
          />
        ) : null}

        <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:h-full">
          <CalendarWeekGrid
            view={view}
            weekDays={weekDays}
            timeZone={frameTimeZone}
            todayKey={todayKey}
            tab={tab}
            serviceById={serviceById}
            timeline={timeline}
            itemsByDay={itemsByDay}
            isPending={bookingsQuery.isPending}
            onOpenDay={openDay}
            onPeekBooking={setPeekBookingId}
            onSelectSlot={setSlotItem}
          />
        </ScrollArea>
      </div>

      <BookingPeekSheet
        bookingId={peekBookingId}
        onOpenChange={(open) => {
          if (!open) setPeekBookingId(null);
        }}
      />

      {slotItem && slotPresentation ? (
        <CalendarSlotSheet
          item={slotItem}
          presentation={slotPresentation}
          serviceName={slotServiceName}
          resourceName={slotResourceName}
          timeZone={frameTimeZone}
          onClose={() => setSlotItem(null)}
        />
      ) : null}

      <CalendarDaySheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        day={selectedDay}
        items={selectedItems}
        tab={tab}
        serviceById={serviceById}
        timeZone={frameTimeZone}
      />
    </div>
  );
}
