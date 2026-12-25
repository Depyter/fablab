// Shared display helpers for admin pages: peso formatting (integer
// centavos in, formatted currency out) and honest relative-time labels.

const phpFormatter = new Intl.NumberFormat("en-PH", {
  style: "currency",
  currency: "PHP",
});

/** Format integer centavos as Philippine pesos, e.g. 50000 -> "₱500.00". */
export function formatPHP(cents: number): string {
  return phpFormatter.format(cents / 100);
}

export function formatDateTime(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return new Date(value).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatDayLine(date: Date): string {
  return date
    .toLocaleDateString(undefined, {
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric",
    })
    .toUpperCase();
}

function pluralize(value: number, unit: string): string {
  return `${value}${unit}`;
}

/** Compact "waiting" label for an inbox decision row. */
export function waitingLabel(since: number, now: number = Date.now()): string {
  const diffMs = Math.max(0, now - since);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "Waiting just now";
  if (minutes < 60) return `Waiting ${pluralize(minutes, "m")}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Waiting ${pluralize(hours, "h")}`;
  return `Waiting ${pluralize(Math.floor(hours / 24), "d")}`;
}

/** Label for an expiring payment hold. */
export function expiresLabel(
  expiresAt: number,
  now: number = Date.now(),
): string {
  const diffMs = expiresAt - now;
  if (diffMs <= 0) {
    const minutes = Math.floor(-diffMs / 60_000);
    if (minutes < 1) return "Expired just now";
    if (minutes < 60) return `Expired ${pluralize(minutes, "m")} ago`;
    return `Expired ${pluralize(Math.floor(minutes / 60), "h")} ago`;
  }
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "Expires in under a minute";
  if (minutes < 60) return `Expires in ${pluralize(minutes, "m")}`;
  return `Expires in ${pluralize(Math.floor(minutes / 60), "h")}`;
}

/** Short relative label ("3h ago", "2d ago") for muted meta text. */
export function relativeLabel(value: number, now: number = Date.now()): string {
  const diffMs = Math.max(0, now - value);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${pluralize(minutes, "m")} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${pluralize(hours, "h")} ago`;
  return `${pluralize(Math.floor(hours / 24), "d")} ago`;
}

/** Initials avatar text from a display name, e.g. "Juan Dela Cruz" -> "JD". */
export function initialsOf(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0];
  if (!first) return "?";
  if (parts.length === 1) return first.slice(0, 2).toUpperCase();
  const last = parts[parts.length - 1] ?? first;
  return (first.charAt(0) + last.charAt(0)).toUpperCase();
}

export function isSameLocalDay(a: number, b: Date): boolean {
  const date = new Date(a);
  return (
    date.getFullYear() === b.getFullYear() &&
    date.getMonth() === b.getMonth() &&
    date.getDate() === b.getDate()
  );
}
