// Pure admin-calendar helpers: zone-aware day/week math, formatting, and
// timeline lane placement. Without a `timeZone` they fall back to browser-local.
import { cachedFormatter } from "@/components/admin/shared/format";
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
const MINUTES_PER_DAY = 1440;
const pad2 = (value: number) => String(value).padStart(2, "0");

function utcPseudoDate(year: number, month: number, day: number): Date {
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  return date;
}

function localWeekStart(anchor: Date): Date {
  const mondayIndex = (anchor.getDay() + 6) % 7;
  return new Date(
    anchor.getFullYear(),
    anchor.getMonth(),
    anchor.getDate() - mondayIndex,
  );
}

function zonedMondayIndex(anchor: Date, timeZone: string): number {
  const wall = wallPartsAt(anchor.getTime(), timeZone);
  const wallDate = utcPseudoDate(wall.year, wall.month, wall.day);
  return (wallDate.getUTCDay() + 6) % 7;
}

/** Monday-start epoch window containing `anchor` (zone midnights when zoned). */
export function weekRange(
  anchor: Date,
  timeZone?: string,
): { startTime: number; endTime: number } {
  if (!timeZone) {
    const start = localWeekStart(anchor).getTime();
    return { startTime: start, endTime: start + 7 * DAY_MS };
  }
  const start = addCalendarDays(
    anchor,
    -zonedMondayIndex(anchor, timeZone),
    timeZone,
  );
  return {
    startTime: start.getTime(),
    endTime: addCalendarDays(start, 7, timeZone).getTime(),
  };
}

/** Advance by wall-calendar days in `timeZone`, landing on the target day start. */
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

/** The seven Monday-start days of the week containing `anchor`. */
export function calendarWeekDays(anchor: Date, timeZone?: string): Date[] {
  if (!timeZone) {
    const start = localWeekStart(anchor);
    return Array.from(
      { length: 7 },
      (_, offset) =>
        new Date(
          start.getFullYear(),
          start.getMonth(),
          start.getDate() + offset,
        ),
    );
  }
  const start = addCalendarDays(
    anchor,
    -zonedMondayIndex(anchor, timeZone),
    timeZone,
  );
  return Array.from({ length: 7 }, (_, offset) =>
    addCalendarDays(start, offset, timeZone),
  );
}

/** Calendar-day key, e.g. "2026-12-21" (zone-aware when `timeZone` is given). */
export function dayKey(date: Date, timeZone?: string): string {
  if (timeZone) return zonedDayKey(date.getTime(), timeZone);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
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

const dayHeadingFormatters = new Map<string, Intl.DateTimeFormat>();
const timeRangeFormatters = new Map<string, Intl.DateTimeFormat>();
const endDayFormatters = new Map<string, Intl.DateTimeFormat>();

export function zonedFormatter(
  cache: Map<string, Intl.DateTimeFormat>,
  timeZone: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  return cachedFormatter(
    cache,
    timeZone ?? "",
    () =>
      new Intl.DateTimeFormat("en-PH", {
        ...options,
        ...(timeZone ? { timeZone } : {}),
      }),
  );
}

export function formatDayHeading(date: Date, timeZone?: string): string {
  return zonedFormatter(dayHeadingFormatters, timeZone, {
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
  const formatter = zonedFormatter(timeRangeFormatters, timeZone, {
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
  const endDay = zonedFormatter(endDayFormatters, timeZone, {
    month: "short",
    day: "numeric",
  }).format(new Date(endTime));
  return `${start} – ${end}, ${endDay}`;
}

/** Compact range for narrow blocks, e.g. "10a – 12p" or "3:30 – 5p". */
export function formatCompactTimeRange(
  startTime: number,
  endTime: number,
  timeZone?: string,
): string {
  const formatter = zonedFormatter(timeRangeFormatters, timeZone, {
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

/** Staff-tier "N slots available" placeholders are open workshop slots. */
export function isAvailableSlot(item: CalendarItemLike): boolean {
  return item.projectId === null && !isRedactedSlot(item);
}

/** Redacted resource slots carry only a synthetic id + window. */
export function isRedactedSlot(item: CalendarItemLike): boolean {
  return (
    item._id.startsWith("reserved-slot-") ||
    item.projectAlias === "Reserved Slot"
  );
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

/** Wall-clock minutes since 00:00 of `day` in `timeZone`, clamped to a day. */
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

/** Hour window + first-fit lane/percentage placement for a set of days. */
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
      // Fall-back overlaps can make wall end <= wall start; project by elapsed.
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
        const topPct = Math.min(
          Math.max(
            ((entry.startMinutes - windowStartMinutes) / spanMinutes) * 100,
            0,
          ),
          100,
        );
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
