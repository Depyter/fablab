import type { Id } from "@convex/_generated/dataModel";
import * as React from "react";
import { ViewHeader, ViewHeaderLeading } from "@/components/ui/view-header";
import { useIsMobile } from "@/hooks/use-mobile";
import type { CalendarRangeEvent, CalendarViewMode } from "@/lib/calendar";
import {
  CALENDAR_WEEK_DAY_MIN_WIDTH,
  CALENDAR_WEEK_HEADER_HEIGHT,
  CALENDAR_WEEK_HOUR_ROW_MIN_HEIGHT,
  CALENDAR_WEEK_TIME_COL_WIDTH,
  CALENDAR_WEEK_TOTAL_HOURS,
  clampToCalendarDay,
  DAY_START,
  packCalendarTracks,
} from "@/lib/calendar";
import {
  formatLabDate,
  formatLabDecimalHour,
  formatLabTime,
  getCurrentTimestamp,
  getLabDayBounds,
  getLabDayKey,
  getLabDecimalHour,
  isSameLabDay,
  isSameLabMonth,
} from "@/lib/lab-time";
import { clipTimeRange, overlapsTimeRange } from "@/lib/time-range";
import { cn } from "@/lib/utils";
import type { MonthLayoutDensity } from "./month-layout";
import {
  canShowMonthOverflowLabel,
  getMonthVisibleEventLimit,
  MONTH_CELL_MIN_HEIGHT,
  MONTH_DAY_MIN_WIDTH,
} from "./month-layout";

interface CalendarRangeViewProps {
  anchorDate: Date;
  days: Array<Date>;
  events: Array<CalendarRangeEvent>;
  viewMode: Exclude<CalendarViewMode, "day">;
  isLoading?: boolean;
  onSelectDay?: (date: Date) => void;
  onOpenProjectDetails?: (projectId: Id<"bookings">) => void;
  onOpenWorkshopEvent?: (serviceId: string, startTime: number) => void;
}

interface WeekEventLayout extends CalendarRangeEvent {
  topPercent: number;
  heightPercent: number;
  trackIndex: number;
  trackCount: number;
}

const WEEK_TIME_COL_WIDTH = CALENDAR_WEEK_TIME_COL_WIDTH;
const WEEK_DAY_MIN_WIDTH = CALENDAR_WEEK_DAY_MIN_WIDTH;
const WEEK_HOUR_ROW_MIN_HEIGHT = CALENDAR_WEEK_HOUR_ROW_MIN_HEIGHT;
const WEEK_TOTAL_HOURS = CALENDAR_WEEK_TOTAL_HOURS;
const WEEK_HOURS = Array.from(
  { length: WEEK_TOTAL_HOURS + 1 },
  (_, index) => DAY_START + index,
);
const WEEK_HALF_HOUR_MARKS = Array.from(
  { length: WEEK_TOTAL_HOURS * 2 + 1 },
  (_, index) => DAY_START + index * 0.5,
);

function toDayKey(value: Date | number) {
  return getLabDayKey(value);
}

function isCurrentLabDay(value: Date | number) {
  return isSameLabDay(value, getCurrentTimestamp());
}

function formatEventTime(startTime: number, endTime: number) {
  return `${formatLabTime(startTime)}-${formatLabTime(endTime)}`;
}

function formatBookingCount(count: number) {
  return `${count} ${count === 1 ? "booking" : "bookings"}`;
}

function formatWeekAxisLabel(decimalHour: number) {
  return formatLabDecimalHour(decimalHour);
}

function getDecimalHour(time: number) {
  return getLabDecimalHour(time);
}

function buildWeekEventLayouts(
  events: Array<CalendarRangeEvent>,
  day: Date,
  minGridHeight: number,
  minEventHeight: number,
) {
  const { start: dayStartDate, endExclusive: dayEndDate } =
    getLabDayBounds(day);
  const dayStart = dayStartDate.getTime();
  const dayEnd = dayEndDate.getTime();
  const clipped = events
    .map((event) => {
      const clippedRange = clipTimeRange(
        event.startTime,
        event.endTime,
        dayStart,
        dayEnd,
      );

      if (!clippedRange) return null;

      const start = clampToCalendarDay(getDecimalHour(clippedRange.startTime));
      const end = clampToCalendarDay(getDecimalHour(clippedRange.endTime));

      return {
        ...event,
        start,
        end,
      };
    })
    .filter((event): event is NonNullable<typeof event> => event !== null)
    .filter((event) => event.end > event.start)
    .sort((left, right) => left.start - right.start || left.end - right.end);

  return packCalendarTracks(clipped, (event) => ({
    startTime: event.start,
    endTime: event.end,
  })).map(({ item, trackIndex, trackCount }) => ({
    ...item,
    trackIndex,
    trackCount,
    topPercent: ((item.start - DAY_START) / WEEK_TOTAL_HOURS) * 100,
    heightPercent: Math.max(
      ((item.end - item.start) / WEEK_TOTAL_HOURS) * 100,
      (minEventHeight / minGridHeight) * 100,
    ),
  }));
}

function buildEventsByDay(
  days: Array<Date>,
  events: Array<CalendarRangeEvent>,
) {
  const grouped = new Map<string, Array<CalendarRangeEvent>>();

  for (const day of days) {
    const { start, endExclusive } = getLabDayBounds(day);
    const dayStart = start.getTime();
    const dayEnd = endExclusive.getTime();
    const dayEvents = events.filter((event) =>
      overlapsTimeRange(event.startTime, event.endTime, dayStart, dayEnd),
    );

    dayEvents.sort((left, right) => left.startTime - right.startTime);
    grouped.set(toDayKey(day), dayEvents);
  }

  return grouped;
}

function buildWeekLayoutsByDay(
  days: Array<Date>,
  eventsByDay: Map<string, Array<CalendarRangeEvent>>,
  minGridHeight: number,
  minEventHeight: number,
) {
  const layouts = new Map<string, Array<WeekEventLayout>>();

  for (const day of days) {
    const dayKey = toDayKey(day);
    layouts.set(
      dayKey,
      buildWeekEventLayouts(
        eventsByDay.get(dayKey) ?? [],
        day,
        minGridHeight,
        minEventHeight,
      ),
    );
  }

  return layouts;
}

function EventCard({
  event,
  compact = false,
  dense = false,
  showDetails = true,
  onOpenProjectDetails,
  onOpenWorkshopEvent,
}: {
  event: CalendarRangeEvent;
  compact?: boolean;
  dense?: boolean;
  showDetails?: boolean;
  onOpenProjectDetails?: (projectId: Id<"bookings">) => void;
  onOpenWorkshopEvent?: (serviceId: string, startTime: number) => void;
}) {
  const canOpenProjectDetails =
    event.projectId !== null && onOpenProjectDetails !== undefined;
  const isWorkshopSlot =
    event.projectId === null &&
    event.serviceId !== null &&
    event.serviceCategoryType === "WORKSHOP" &&
    onOpenWorkshopEvent !== undefined;

  return (
    <button
      type="button"
      disabled={!canOpenProjectDetails && !isWorkshopSlot}
      onClick={() => {
        if (event.projectId && onOpenProjectDetails) {
          onOpenProjectDetails(event.projectId);
        } else if (isWorkshopSlot && event.serviceId && onOpenWorkshopEvent) {
          onOpenWorkshopEvent(event.serviceId, event.startTime);
        }
      }}
      title={showDetails ? undefined : event.projectAlias}
      className={cn(
        "relative w-full overflow-hidden rounded-xl border text-left shadow-sm transition-colors",
        event.slotClassName,
        event.isPendingReview && "border-2 border-dashed",
        isWorkshopSlot
          ? "cursor-pointer hover:opacity-90"
          : canOpenProjectDetails
            ? "cursor-pointer hover:opacity-90"
            : "cursor-default",
        dense
          ? "min-h-6 rounded-lg px-1.5 py-1"
          : compact
            ? "min-h-8 px-2.5 py-1.5"
            : "px-3 py-2.5",
      )}
    >
      <div className={cn(dense ? "pl-2" : compact ? "pl-2.5" : "pl-3")}>
        <div
          className={cn(
            "truncate font-semibold leading-tight text-foreground",
            dense ? "text-[10px]" : compact ? "text-[11px]" : "text-xs",
          )}
        >
          {event.projectAlias}
        </div>
        {showDetails ? (
          <div className="mt-1 flex items-center gap-2 text-[10px] text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">
              {event.secondaryLabel}
            </span>
            <span className="shrink-0">
              {formatEventTime(event.startTime, event.endTime)}
            </span>
          </div>
        ) : null}
      </div>
    </button>
  );
}

function WeekEventBlock({
  event,
  compact = false,
  onOpenProjectDetails,
  onOpenWorkshopEvent,
}: {
  event: WeekEventLayout;
  compact?: boolean;
  onOpenProjectDetails?: (projectId: Id<"bookings">) => void;
  onOpenWorkshopEvent?: (serviceId: string, startTime: number) => void;
}) {
  const canOpenProjectDetails =
    event.projectId !== null && onOpenProjectDetails !== undefined;
  const isWorkshopSlot =
    event.projectId === null &&
    event.serviceId !== null &&
    event.serviceCategoryType === "WORKSHOP" &&
    onOpenWorkshopEvent !== undefined;

  return (
    <button
      type="button"
      disabled={!canOpenProjectDetails && !isWorkshopSlot}
      onClick={() => {
        if (event.projectId && onOpenProjectDetails) {
          onOpenProjectDetails(event.projectId);
        } else if (isWorkshopSlot && event.serviceId && onOpenWorkshopEvent) {
          onOpenWorkshopEvent(event.serviceId, event.startTime);
        }
      }}
      className={cn(
        "absolute z-10 overflow-hidden rounded-lg border px-2 py-1 text-left shadow-sm transition-colors",
        event.slotClassName,
        event.isPendingReview && "border-2 border-dashed",
        isWorkshopSlot
          ? "cursor-pointer hover:opacity-90"
          : canOpenProjectDetails
            ? "cursor-pointer hover:opacity-90"
            : "cursor-default",
        compact && "rounded-md px-1 py-0.5",
      )}
      style={{
        top: `calc(${event.topPercent}% + 2px)`,
        height: `calc(${event.heightPercent}% - 4px)`,
        left: `calc(${(event.trackIndex / event.trackCount) * 100}% + 2px)`,
        width: `calc(${100 / event.trackCount}% - 4px)`,
      }}
    >
      <div className={cn(compact ? "pl-1.5" : "pl-2.5")}>
        <div
          className={cn(
            "truncate font-semibold text-foreground",
            compact ? "text-[10px] leading-tight" : "text-md",
          )}
        >
          {event.projectAlias}
        </div>
        {compact ? null : (
          <div className="mt-0.5 truncate text-[10px] text-muted-foreground">
            {event.secondaryLabel}
          </div>
        )}
      </div>
    </button>
  );
}

export function CalendarRangeView({
  anchorDate,
  days,
  events,
  viewMode,
  isLoading = false,
  onSelectDay,
  onOpenProjectDetails,
  onOpenWorkshopEvent,
}: CalendarRangeViewProps) {
  const isMobile = useIsMobile();
  const eventsByDay = buildEventsByDay(days, events);
  const weekTimeColWidth = isMobile ? 44 : WEEK_TIME_COL_WIDTH;
  const weekDayMinWidth = isMobile ? 0 : WEEK_DAY_MIN_WIDTH;
  const weekHourRowMinHeight = isMobile ? 36 : WEEK_HOUR_ROW_MIN_HEIGHT;
  const weekMinGridHeight = WEEK_TOTAL_HOURS * weekHourRowMinHeight;
  const weekMinTotalHeight = weekMinGridHeight + CALENDAR_WEEK_HEADER_HEIGHT;
  const weekMinWidth = weekTimeColWidth + days.length * WEEK_DAY_MIN_WIDTH;
  const weekMinEventHeight = isMobile ? 18 : 26;
  const weekLayoutsByDay = buildWeekLayoutsByDay(
    days,
    eventsByDay,
    weekMinGridHeight,
    weekMinEventHeight,
  );
  const monthDensity: MonthLayoutDensity = isMobile ? "compact" : "default";
  const monthDayMinWidth = isMobile ? 0 : MONTH_DAY_MIN_WIDTH;
  const monthCellMinHeight = isMobile ? 76 : MONTH_CELL_MIN_HEIGHT;
  const monthMinWidth = 7 * MONTH_DAY_MIN_WIDTH;
  const monthRowCount = Math.max(days.length / 7, 1);
  const monthWeekdays = days.slice(0, 7);
  const monthBodyRef = React.useRef<HTMLDivElement | null>(null);
  const [monthRowHeight, setMonthRowHeight] =
    React.useState(monthCellMinHeight);

  React.useEffect(() => {
    const grid = monthBodyRef.current;

    if (!grid) return;

    const updateMonthRowHeight = () => {
      const nextRowHeight =
        Math.max(grid.scrollHeight, grid.getBoundingClientRect().height) /
        monthRowCount;

      if (Number.isFinite(nextRowHeight) && nextRowHeight > 0) {
        setMonthRowHeight(nextRowHeight);
      }
    };

    updateMonthRowHeight();

    const observer = new ResizeObserver(updateMonthRowHeight);
    observer.observe(grid);

    return () => observer.disconnect();
  }, [monthRowCount]);

  if (viewMode === "week") {
    return (
      <div
        className="flex h-full min-h-0 flex-1 overflow-auto"
        aria-busy={isLoading}
      >
        <div
          className="grid h-full min-h-full min-w-0 flex-1"
          style={{
            width: isMobile ? "100%" : `max(100%, ${weekMinWidth}px)`,
            minHeight: weekMinTotalHeight,
            gridTemplateRows: `auto minmax(${weekMinGridHeight}px, 1fr)`,
          }}
        >
          <ViewHeader className="border-0 bg-[#f3f4f6] shadow-none">
            <div
              className="grid border-b border-[#9ca3af]"
              style={{
                gridTemplateColumns: `${weekTimeColWidth}px repeat(${days.length}, minmax(${weekDayMinWidth}px, 1fr))`,
              }}
            >
              <ViewHeaderLeading
                width={weekTimeColWidth}
                className={cn(
                  "border-r border-[#9ca3af] bg-[#f3f4f6] font-semibold uppercase tracking-[0.14em] text-muted-foreground",
                  isMobile
                    ? "px-1.5 py-1.5 text-[9px]"
                    : "px-3 py-2 text-[10px]",
                )}
              >
                Time
              </ViewHeaderLeading>

              {days.map((day) => {
                const dayKey = toDayKey(day);
                const dayEvents = eventsByDay.get(toDayKey(day)) ?? [];

                return (
                  <div
                    key={dayKey}
                    className={cn(
                      "border-r border-[#9ca3af] bg-[#f3f4f6] last:border-r-0",
                      isMobile ? "px-1 py-1.5" : "px-3 py-2",
                    )}
                  >
                    <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
                      {formatLabDate(day, {
                        weekday: isMobile ? "narrow" : "short",
                      })}
                    </div>
                    <div
                      className={cn(
                        "flex items-center",
                        isMobile ? "mt-0.5 justify-center" : "mt-1 gap-2",
                      )}
                    >
                      <span
                        className={cn(
                          "inline-flex items-center justify-center rounded-full font-semibold",
                          isMobile ? "size-5 text-[11px]" : "size-7 text-sm",
                          isCurrentLabDay(day)
                            ? "bg-white text-foreground ring-1 ring-[#9ca3af]"
                            : "text-foreground",
                        )}
                      >
                        {formatLabDate(day, { day: "numeric" })}
                      </span>
                      {isMobile ? null : (
                        <span className="text-[11px] text-muted-foreground">
                          {formatBookingCount(dayEvents.length)}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </ViewHeader>

          <div
            className="grid h-full min-h-0"
            style={{
              gridTemplateColumns: `${weekTimeColWidth}px repeat(${days.length}, minmax(${weekDayMinWidth}px, 1fr))`,
            }}
          >
            <div
              className="relative border-r border-[#9ca3af] bg-white"
              style={{ minHeight: weekMinGridHeight }}
            >
              {WEEK_HOURS.slice(0, -1).map((hour, index) => {
                const top = `${((hour - DAY_START) / WEEK_TOTAL_HOURS) * 100}%`;

                return (
                  <div
                    key={`week-time-${hour}`}
                    className="absolute left-0 right-0"
                    style={{ top }}
                  >
                    <span
                      className={cn(
                        "absolute left-0 bg-white font-medium uppercase tracking-[0.12em] text-muted-foreground",
                        isMobile ? "px-1.5 text-[9px]" : "px-3 text-[10px]",
                      )}
                      style={{
                        transform:
                          index === 0 ? "translateY(0)" : "translateY(-50%)",
                      }}
                    >
                      {formatWeekAxisLabel(hour)}
                    </span>
                  </div>
                );
              })}
            </div>

            {days.map((day) => {
              const dayKey = toDayKey(day);
              const layouts = weekLayoutsByDay.get(dayKey) ?? [];

              return (
                <div
                  key={`week-column-${dayKey}`}
                  className="relative border-r border-[#9ca3af] bg-white last:border-r-0"
                  style={{ minHeight: weekMinGridHeight }}
                >
                  {WEEK_HALF_HOUR_MARKS.map((mark, index) => (
                    <div
                      key={`week-line-${dayKey}-${mark}`}
                      className={cn(
                        "absolute left-0 right-0",
                        index % 2 === 0
                          ? "border-t border-[#9ca3af]"
                          : "border-t border-dashed border-[#9ca3af]",
                      )}
                      style={{
                        top: `${((mark - DAY_START) / WEEK_TOTAL_HOURS) * 100}%`,
                      }}
                    />
                  ))}

                  {layouts.map((event) => (
                    <WeekEventBlock
                      key={event.id}
                      event={event}
                      compact={isMobile}
                      onOpenProjectDetails={onOpenProjectDetails}
                      onOpenWorkshopEvent={onOpenWorkshopEvent}
                    />
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex h-full min-h-0 flex-1 overflow-auto"
      aria-busy={isLoading}
    >
      <div
        className="grid h-full min-h-0 min-w-0 flex-1"
        style={{
          width: isMobile ? "100%" : `max(100%, ${monthMinWidth}px)`,
          gridTemplateRows: "auto minmax(0, 1fr)",
        }}
      >
        <ViewHeader className="border-0 bg-[#f3f4f6] shadow-none">
          <div
            className="grid border-b border-[#9ca3af]"
            style={{
              gridTemplateColumns: `repeat(7, minmax(${monthDayMinWidth}px, 1fr))`,
            }}
          >
            {monthWeekdays.map((day, index) => (
              <div
                key={`month-weekday-${toDayKey(day)}`}
                className={cn(
                  "truncate whitespace-nowrap bg-[#f3f4f6] font-semibold uppercase tracking-[0.14em] text-muted-foreground",
                  isMobile
                    ? "px-1 py-1.5 text-[9px] text-center"
                    : "px-3 py-2 text-[10px]",
                  index === 0 ? "" : "border-l border-[#9ca3af]",
                )}
              >
                {formatLabDate(day, { weekday: isMobile ? "narrow" : "long" })}
              </div>
            ))}
          </div>
        </ViewHeader>

        <div
          ref={monthBodyRef}
          className="grid min-h-0 border-b border-r border-[#9ca3af] bg-white"
          style={{
            gridTemplateColumns: `repeat(7, minmax(${monthDayMinWidth}px, 1fr))`,
            gridTemplateRows: `repeat(${monthRowCount}, minmax(${monthCellMinHeight}px, 1fr))`,
          }}
        >
          {days.map((day) => {
            const dayEvents = eventsByDay.get(toDayKey(day)) ?? [];
            const isCurrentMonth = isSameLabMonth(day, anchorDate);
            const visibleEventLimit = getMonthVisibleEventLimit(
              monthRowHeight,
              dayEvents.length,
              monthDensity,
            );
            const visibleDayEvents = dayEvents.slice(0, visibleEventLimit);
            const hiddenEventCount = Math.max(
              dayEvents.length - visibleDayEvents.length,
              0,
            );
            const showOverflowLabel =
              hiddenEventCount > 0 &&
              canShowMonthOverflowLabel(
                monthRowHeight,
                visibleDayEvents.length,
                monthDensity,
              );

            return (
              <div
                key={toDayKey(day)}
                className={cn(
                  "flex min-h-0 flex-col border-l border-t border-[#9ca3af]",
                  isCurrentMonth ? "bg-white" : "bg-white",
                )}
              >
                <button
                  type="button"
                  disabled={onSelectDay === undefined}
                  title={`Open ${formatLabDate(day, { month: "long", day: "numeric" })} in day view`}
                  className={cn(
                    "flex items-center justify-between gap-2 border-b border-[#9ca3af] bg-[#f3f4f6] text-left",
                    isMobile ? "px-1.5 py-1" : "px-3 py-2",
                    onSelectDay === undefined
                      ? "cursor-default"
                      : "transition-colors hover:bg-[#e5e7eb]",
                  )}
                  onClick={() => onSelectDay?.(day)}
                >
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center justify-center rounded-full font-semibold",
                      isMobile ? "size-5 text-[11px]" : "size-7 text-sm",
                      isCurrentMonth
                        ? "text-foreground"
                        : "text-muted-foreground",
                      isCurrentLabDay(day) && "bg-white ring-1 ring-[#9ca3af]",
                    )}
                  >
                    {formatLabDate(day, { day: "numeric" })}
                  </span>
                  {dayEvents.length > 0 && !isMobile ? (
                    <span className="truncate text-[10px] font-medium text-muted-foreground">
                      {formatBookingCount(dayEvents.length)}
                    </span>
                  ) : null}
                </button>

                <div
                  className={cn(
                    "flex min-h-0 flex-1 flex-col overflow-hidden",
                    isMobile ? "gap-1 p-1" : "gap-1.5 p-2",
                  )}
                >
                  {visibleDayEvents.map((event) => (
                    <EventCard
                      key={event.id}
                      compact
                      dense={isMobile}
                      event={event}
                      showDetails={false}
                      onOpenProjectDetails={onOpenProjectDetails}
                      onOpenWorkshopEvent={onOpenWorkshopEvent}
                    />
                  ))}
                  {showOverflowLabel ? (
                    <div
                      className={cn(
                        "font-medium text-muted-foreground",
                        isMobile ? "px-1 text-[9px]" : "px-2 text-[10px]",
                      )}
                    >
                      +{hiddenEventCount} more
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
