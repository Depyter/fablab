// Pure helpers for the admin calendar: week/month-range math, day filtering,
// and item classification against the calendar.booking DTOs.
//
// Zone-aware bounds: when a `timeZone` is supplied (the organization's IANA
// zone from the calendar frame), day/week boundaries and day grouping are
// computed in that zone via the shared zoned-time kernel (`zonedDayBounds`),
// so DST days are 23/25 hours and items never leak across zone midnights.
// When `timeZone` is undefined (frame not loaded yet) the helpers fall back
// to the browser's local zone exactly as before.
import {
  wallPartsAt,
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
  const wallDate = new Date(0);
  wallDate.setUTCHours(0, 0, 0, 0);
  wallDate.setUTCFullYear(wall.year, wall.month - 1, wall.day);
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

// Display-only formatters below intentionally stay browser-local: they
// render absolute instants for humans and never drive day grouping, item
// filtering, or query bounds (those are zone-aware when a zone is given).
export function formatDayHeading(date: Date): string {
  return new Intl.DateTimeFormat("en-PH", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(date);
}

const timeFormatter = new Intl.DateTimeFormat("en-PH", {
  hour: "numeric",
  minute: "2-digit",
});

export function formatTimeRange(startTime: number, endTime: number): string {
  const start = timeFormatter.format(new Date(startTime));
  const end = timeFormatter.format(new Date(endTime));
  if (dayKey(new Date(startTime)) === dayKey(new Date(endTime))) {
    return `${start} – ${end}`;
  }
  const endDay = new Intl.DateTimeFormat("en-PH", {
    month: "short",
    day: "numeric",
  }).format(new Date(endTime));
  return `${start} – ${end}, ${endDay}`;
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

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return "Something went wrong. Please try again.";
}
