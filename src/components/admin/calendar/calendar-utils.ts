// Pure helpers for the admin calendar: week/month-range math, day filtering,
// and item classification against the calendar.booking DTOs.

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
 * (Monday 00:00 local through the following Monday), using local-date
 * arithmetic so week-crossing-month queries
 * fetch exactly the seven visible days. */
export function weekRange(anchor: Date): {
  startTime: number;
  endTime: number;
} {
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

/** Local calendar-day key, e.g. "2026-12-21". */
export function dayKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function dayBounds(date: Date): { start: number; end: number } {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  return { start: start.getTime(), end: start.getTime() + DAY_MS };
}

export function itemsForDay<T extends CalendarItemLike>(
  items: ReadonlyArray<T>,
  day: Date,
): T[] {
  const { start, end } = dayBounds(day);
  return items
    .filter((item) => item.startTime < end && item.endTime > start)
    .sort((a, b) => a.startTime - b.startTime || a._id.localeCompare(b._id));
}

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
