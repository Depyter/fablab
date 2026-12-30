import type { api } from "@convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import { cachedFormatter } from "@/components/admin/shared/format";
import {
  type WallTimeParts,
  wallPartsAt,
  wallTimeToEpoch,
} from "../../../../shared/zonedTime";

export type EventTypeOption = FunctionReturnType<
  typeof api.events.eventTypes.listEventTypes
>[number];

export type OccurrenceRow = FunctionReturnType<
  typeof api.events.occurrences.listUpcomingOccurrences
>[number];

const occurrenceDateFormatters = new Map<string, Intl.DateTimeFormat>();
const occurrenceTimeFormatters = new Map<string, Intl.DateTimeFormat>();

export function formatOccurrenceWhen(
  occurrence: { startsAt: number; endsAt: number },
  timeZone: string | undefined,
): string {
  const dateFormatter = cachedFormatter(
    occurrenceDateFormatters,
    timeZone ?? "__local__",
    () =>
      new Intl.DateTimeFormat("en-PH", {
        weekday: "short",
        month: "short",
        day: "numeric",
        ...(timeZone ? { timeZone } : {}),
      }),
  );
  const timeFormatter = cachedFormatter(
    occurrenceTimeFormatters,
    timeZone ?? "__local__",
    () =>
      new Intl.DateTimeFormat("en-PH", {
        hour: "numeric",
        minute: "2-digit",
        ...(timeZone ? { timeZone } : {}),
      }),
  );
  const date = dateFormatter.format(occurrence.startsAt);
  const start = timeFormatter.format(occurrence.startsAt);
  const end = timeFormatter.format(occurrence.endsAt);
  return `${date} · ${start} – ${end}`;
}

function toLocalInputValue(epochMs: number): string {
  const date = new Date(epochMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function parseWallTimeInput(value: string): WallTimeParts | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    value.trim(),
  );
  if (!match) return null;
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] ?? "0"),
  };
}

/**
 * Interpret a datetime-local value as wall-clock time in the service's
 * time zone (not the browser's). Falls back to Date.parse (browser local)
 * only when the service carries no time zone.
 */
export function wallInputToEpoch(
  value: string,
  timeZone: string | undefined,
): number | null {
  if (!value) return null;
  if (!timeZone) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const wall = parseWallTimeInput(value);
  if (!wall) return null;
  try {
    return wallTimeToEpoch(wall, timeZone).epochMs;
  } catch {
    return null;
  }
}

export function epochToWallInput(
  epochMs: number,
  timeZone: string | undefined,
): string {
  if (!timeZone) return toLocalInputValue(epochMs);
  const w = wallPartsAt(epochMs, timeZone);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${w.year}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}`;
}

export const CANCEL_OCCURRENCE_PROPS = {
  title: "Cancel this occurrence?",
  confirmLabel: "Cancel occurrence",
  pendingLabel: "Cancelling…",
  cancelLabel: "Keep it",
  successMessage: "Occurrence cancelled",
} as const;

export function cancelOccurrenceDescription(
  occurrence: { eventTypeName: string; startsAt: number; endsAt: number },
  timeZone?: string,
): string {
  return `${occurrence.eventTypeName} on ${formatOccurrenceWhen(occurrence, timeZone)} will be cancelled and registrations released. Occurrences with paid bookings cannot be cancelled until payments are refunded or voided.`;
}
