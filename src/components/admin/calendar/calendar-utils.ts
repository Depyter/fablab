// Pure helpers for the admin calendar: week/month-range math, day filtering,
// navigation, display formatting, and item classification against the
// calendar.booking DTOs.
//
// Zone-aware bounds: when a `timeZone` is supplied (the organization's IANA
// zone from the calendar frame), day/week boundaries, day grouping, calendar
// stepping, and display formatting are computed in that zone via the shared
// zoned-time kernel (`zonedDayBounds`, `wallPartsAt`, `wallTimeToEpoch`), so
// DST days are 23/25 hours, items never leak across zone midnights, Next/Prev
// Day always advances exactly one calendar day, and labels never shift into
// the browser's local zone. When `timeZone` is undefined (frame not loaded
// yet) the helpers fall back to the browser's local zone exactly as before.
import {
  wallPartsAt,
  wallTimeToEpoch,
  zonedDayBounds,
  zonedDayKey,
} from "../../../../shared/zonedTime";

export interface CalendarItemLike {
  _id: string;
  startTime: number;
  endTime: number;
  projectId: string | null;
  projectAlias: string;
  projectStatus: string;
  clientName: string;
  serviceId: string | null;
  resourceId: string | null;
}

export interface FrameServiceLike {
  _id: string;
  name: string;
  slug: string;
  status: string;
  serviceCategoryType: "WORKSHOP" | "FABRICATION";
}

export interface FrameResourceLike {
  _id: string;
  name: string;
  category: string;
  description: string;
  status: string;
}

const DAY_MS = 86_400_000;

function utcPseudoDate(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

/** Epoch-ms window for the Monday-start week containing `anchor`
 * (Monday 00:00 through the following Monday) so week-crossing-month
 * queries fetch exactly the seven visible days. With `timeZone` the
 * boundaries are zone midnights (chained through `zonedDayBounds`, so a
 * DST week still ends on the next Monday 00:00 zone-local); without it the
 * browser-local date arithmetic is preserved as the fallback. */
export function weekRange(
  anchor: Date,
  timeZone?: string,
): {
  startTime: number;
  endTime: number;
} {
  if (!timeZone) {
    const mondayIndex = (anchor.getDay() + 6) % 7;
    const weekStart = new Date(
      anchor.getFullYear(),
      anchor.getMonth(),
      anchor.getDate() - mondayIndex,
    );
    return {
      startTime: weekStart.getTime(),
      endTime: weekStart.getTime() + 7 * DAY_MS,
    };
  }
  const anchorMs = anchor.getTime();
  const wall = wallPartsAt(anchorMs, timeZone);
  const wallDate = utcPseudoDate(wall.year, wall.month, wall.day);
  const mondayIndex = (wallDate.getUTCDay() + 6) % 7;
  let startTime = zonedDayBounds(timeZone, anchorMs).startMs;
  for (let step = 0; step < mondayIndex; step++) {
    startTime = zonedDayBounds(timeZone, startTime - 1).startMs;
  }
  let endTime = startTime;
  for (let step = 0; step < 7; step++) {
    endTime = zonedDayBounds(timeZone, endTime).endMs;
  }
  return { startTime, endTime };
}

/**
 * Advance `date` by wall-calendar days in `timeZone` (not fixed 24h offsets),
 * returning the target zone-day start (or local midnight when no zone is
 * supplied). Works across 23h spring-forward and 25h fall-back days, zones
 * whose midnight itself is skipped, and any host timezone.
 */
export function addCalendarDays(
  date: Date,
  days: number,
  timeZone?: string,
): Date {
  if (!Number.isSafeInteger(days)) {
    throw new Error("days must be a safe integer");
  }
  if (!timeZone) {
    const next = new Date(date.getTime());
    next.setDate(next.getDate() + days);
    return next;
  }
  const wall = wallPartsAt(date.getTime(), timeZone);
  const targetDate = utcPseudoDate(wall.year, wall.month, wall.day + days);
  const target = wallTimeToEpoch(
    {
      year: targetDate.getUTCFullYear(),
      month: targetDate.getUTCMonth() + 1,
      day: targetDate.getUTCDate(),
      hour: 0,
      minute: 0,
      second: 0,
    },
    timeZone,
    { onGap: "shift-forward", onAmbiguous: "earlier" },
  );
  return new Date(target.epochMs);
}

/** The seven Monday-start calendar days of the week containing `anchor`, as
 * zone-day start instants when `timeZone` is given (local midnight otherwise). */
export function calendarWeekDays(anchor: Date, timeZone?: string): Date[] {
  if (!timeZone) {
    const mondayIndex = (anchor.getDay() + 6) % 7;
    const weekStart = new Date(
      anchor.getFullYear(),
      anchor.getMonth(),
      anchor.getDate() - mondayIndex,
    );
    return Array.from(
      { length: 7 },
      (_, offset) =>
        new Date(
          weekStart.getFullYear(),
          weekStart.getMonth(),
          weekStart.getDate() + offset,
        ),
    );
  }
  const wall = wallPartsAt(anchor.getTime(), timeZone);
  const wallDate = utcPseudoDate(wall.year, wall.month, wall.day);
  const mondayIndex = (wallDate.getUTCDay() + 6) % 7;
  const weekStart = addCalendarDays(anchor, -mondayIndex, timeZone);
  return Array.from({ length: 7 }, (_, offset) =>
    addCalendarDays(weekStart, offset, timeZone),
  );
}

/** Calendar-day key, e.g. "2026-12-21". Zone-aware when `timeZone` is given
 * (used for day grouping); browser-local otherwise. */
export function dayKey(date: Date, timeZone?: string): string {
  if (timeZone) {
    return zonedDayKey(date.getTime(), timeZone);
  }
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function dayBounds(
  date: Date,
  timeZone?: string,
): { start: number; end: number } {
  if (timeZone) {
    const bounds = zonedDayBounds(timeZone, date.getTime());
    return { start: bounds.startMs, end: bounds.endMs };
  }
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  return { start: start.getTime(), end: start.getTime() + DAY_MS };
}

export function itemsForDay<T extends CalendarItemLike>(
  items: ReadonlyArray<T>,
  day: Date,
  timeZone?: string,
): T[] {
  const { start, end } = dayBounds(day, timeZone);
  return items
    .filter((item) => item.startTime < end && item.endTime > start)
    .sort((a, b) => a.startTime - b.startTime || a._id.localeCompare(b._id));
}

// Display formatters below default to browser-local when no zone is supplied
// (frame not loaded yet) but accept the frame's IANA zone so labels always
// render in the organization's zone once loaded.
const dayHeadingFormatters = new Map<string, Intl.DateTimeFormat>();
const timeRangeFormatters = new Map<string, Intl.DateTimeFormat>();
const endDayFormatters = new Map<string, Intl.DateTimeFormat>();

function cachedFormatter(
  cache: Map<string, Intl.DateTimeFormat>,
  timeZone: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = timeZone ?? "";
  let formatter = cache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-PH", {
      ...options,
      ...(timeZone ? { timeZone } : {}),
    });
    cache.set(key, formatter);
  }
  return formatter;
}

export function formatDayHeading(date: Date, timeZone?: string): string {
  return cachedFormatter(dayHeadingFormatters, timeZone, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(date);
}

export function formatTimeRange(
  startTime: number,
  endTime: number,
  timeZone?: string,
): string {
  const formatter = cachedFormatter(timeRangeFormatters, timeZone, {
    hour: "numeric",
    minute: "2-digit",
  });
  const start = formatter.format(new Date(startTime));
  const end = formatter.format(new Date(endTime));
  if (
    dayKey(new Date(startTime), timeZone) ===
    dayKey(new Date(endTime), timeZone)
  ) {
    return `${start} – ${end}`;
  }
  const endDay = cachedFormatter(endDayFormatters, timeZone, {
    month: "short",
    day: "numeric",
  }).format(new Date(endTime));
  return `${start} – ${end}, ${endDay}`;
}

/** Compact segment range for narrow blocks, e.g. "10a – 12p" or
 * "3:30 – 5p" (full range stays in the aria-label and day sheet). */
export function formatCompactTimeRange(
  startTime: number,
  endTime: number,
  timeZone?: string,
): string {
  const formatter = cachedFormatter(timeRangeFormatters, timeZone, {
    hour: "numeric",
    minute: "2-digit",
  });
  const formatPart = (ts: number) => {
    const formatted = formatter.format(new Date(ts)).trim();
    const meridiemMatch = /\s*([AP])\.?M\.?$/i.exec(formatted);
    const meridiemLetter = meridiemMatch?.[1];
    const meridiem = meridiemLetter ? meridiemLetter.toLowerCase() : "";
    const core = formatted
      .slice(0, meridiemMatch ? meridiemMatch.index : formatted.length)
      .replace(/:00$/, "")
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

/** Redacted resource slots carry only a synthetic id + window (see
 * convex/calendar/booking.ts loadResourceCalendarBookings). */
export function isRedactedSlot(item: CalendarItemLike): boolean {
  return (
    item._id.startsWith("reserved-slot-") ||
    item.projectAlias === "Reserved Slot"
  );
}

/** Staff-tier "N slots available" placeholders for upcoming occurrences. */
export function isAvailableSlot(item: CalendarItemLike): boolean {
  return item.projectId === null && !isRedactedSlot(item);
}

export interface PlacedTimelineItem<
  T extends CalendarItemLike = CalendarItemLike,
> {
  item: T;
  lane: number;
  laneCount: number;
  topPct: number;
  heightPct: number;
  startMinutes: number;
  endMinutes: number;
  durationMinutes: number;
  showTime: boolean;
  segmentStart: number;
  segmentEnd: number;
}

export interface TimelinePlacement<
  T extends CalendarItemLike = CalendarItemLike,
> {
  windowStartHour: number;
  windowEndHour: number;
  spanHours: number;
  hours: number[];
  placedByDay: Array<Array<PlacedTimelineItem<T>>>;
}

const MINUTES_PER_DAY = 1440;

/**
 * Wall-clock minutes since 00:00 of `day` in `timeZone`, clamped to [0, 1440].
 * Using wall-clock minutes keeps post-transition events aligned with the
 * wall-hour grid lines on both 23h spring-forward and 25h fall-back days
 * (e.g. 23:30–24:00 EST on a 25h day maps to [1410, 1440], never > 1440).
 */
export function wallMinutesInDay(
  epochMs: number,
  day: Date,
  timeZone?: string,
): number {
  if (!timeZone) {
    const bounds = dayBounds(day);
    return Math.min(
      Math.max((epochMs - bounds.start) / 60_000, 0),
      MINUTES_PER_DAY,
    );
  }
  const bounds = zonedDayBounds(timeZone, day.getTime());
  if (epochMs < bounds.startMs) return 0;
  if (epochMs >= bounds.endMs) return MINUTES_PER_DAY;
  const parts = wallPartsAt(epochMs, timeZone);
  return parts.hour * 60 + parts.minute + parts.second / 60;
}

/**
 * Compute timeline hour window, grid hours, and lane/percentage placement
 * for a set of calendar days using wall-clock minutes in `timeZone`.
 */
export function computeTimelinePlacement<T extends CalendarItemLike>(
  weekDays: ReadonlyArray<Date>,
  itemsByDay: ReadonlyArray<ReadonlyArray<T>>,
  timeZone?: string,
  options?: { defaultStartHour?: number; defaultEndHour?: number },
): TimelinePlacement<T> {
  const defaultStartHour = options?.defaultStartHour ?? 8;
  const defaultEndHour = options?.defaultEndHour ?? 18;
  let minMinutes = defaultStartHour * 60;
  let maxMinutes = defaultEndHour * 60;

  const clippedByDay = itemsByDay.map((dayItems, index) => {
    const day = weekDays[index];
    if (!day) return [];
    const bounds = dayBounds(day, timeZone);
    return dayItems.map((item) => {
      const clippedStart = Math.max(item.startTime, bounds.start);
      const clippedEnd = Math.min(item.endTime, bounds.end);
      const startMinutes = wallMinutesInDay(clippedStart, day, timeZone);
      const rawEndMinutes = wallMinutesInDay(clippedEnd, day, timeZone);
      const elapsedMinutes = Math.max((clippedEnd - clippedStart) / 60_000, 0);
      // Across a fall-back overlap (e.g. 01:45 EDT -> 01:15 EST or
      // 01:30 EDT -> 01:30 EST), wall end <= wall start despite positive
      // elapsed duration; project using elapsed minutes clamped to day end.
      const endMinutes =
        rawEndMinutes <= startMinutes && elapsedMinutes > 0
          ? Math.min(MINUTES_PER_DAY, startMinutes + elapsedMinutes)
          : Math.min(MINUTES_PER_DAY, rawEndMinutes);
      if (clippedEnd >= clippedStart) {
        minMinutes = Math.min(minMinutes, startMinutes);
        maxMinutes = Math.max(maxMinutes, endMinutes);
      }
      return {
        item,
        clippedStart,
        clippedEnd,
        startMinutes,
        endMinutes,
        elapsedMinutes,
      };
    });
  });

  const windowStartHour = Math.max(
    0,
    Math.min(defaultStartHour, Math.floor(minMinutes / 60)),
  );
  const windowEndHour = Math.min(
    24,
    Math.max(defaultEndHour, Math.ceil(maxMinutes / 60)),
  );
  const spanHours = Math.max(windowEndHour - windowStartHour, 1);
  const spanMinutes = spanHours * 60;
  const windowStartMinutes = windowStartHour * 60;

  const placedByDay: Array<Array<PlacedTimelineItem<T>>> = clippedByDay.map(
    (clipped) => {
      const laneEnds: Array<number> = [];
      const placed: Array<PlacedTimelineItem<T>> = [];
      for (const entry of clipped) {
        let lane = laneEnds.findIndex((end) => end <= entry.clippedStart);
        if (lane === -1) {
          lane = laneEnds.length;
          laneEnds.push(entry.clippedEnd);
        } else {
          laneEnds[lane] = entry.clippedEnd;
        }
        const rawTopPct =
          ((entry.startMinutes - windowStartMinutes) / spanMinutes) * 100;
        const topPct = Math.min(Math.max(rawTopPct, 0), 100);
        const visualDurationMinutes = Math.max(
          entry.endMinutes - entry.startMinutes,
          0,
        );
        placed.push({
          item: entry.item,
          lane,
          laneCount: 1,
          topPct,
          heightPct: Math.min(
            Math.max((visualDurationMinutes / spanMinutes) * 100, 4),
            Math.max(100 - topPct, 0),
          ),
          startMinutes: entry.startMinutes,
          endMinutes: entry.endMinutes,
          durationMinutes: entry.elapsedMinutes,
          showTime: entry.elapsedMinutes >= 50,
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
    },
  );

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
}
