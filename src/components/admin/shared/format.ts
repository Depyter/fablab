// Shared display helpers for admin pages: currency formatting (integer
// centavos in, formatted currency out), cached date-time formatting, and
// honest relative-time labels.

const MAX_CACHED_FORMATTERS = 32;

/** Look up or create a formatter in a bounded per-key cache. */
export function cachedFormatter<T>(
  cache: Map<string, T>,
  key: string,
  create: () => T,
  maxSize = MAX_CACHED_FORMATTERS,
): T {
  const existing = cache.get(key);
  if (existing !== undefined) return existing;
  const formatter = create();
  if (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, formatter);
  return formatter;
}

const currencyFormatters = new Map<string, Intl.NumberFormat>();

/** Format integer centavos in the given currency, e.g. 50000 -> "₱500.00". */
export function formatCurrencyCents(cents: number, currency = "PHP"): string {
  const formatter = cachedFormatter(
    currencyFormatters,
    currency,
    () =>
      new Intl.NumberFormat("en-PH", {
        style: "currency",
        currency,
      }),
  );
  return formatter.format(cents / 100);
}

/** Format integer centavos as Philippine pesos, e.g. 50000 -> "₱500.00". */
export function formatPHP(cents: number): string {
  return formatCurrencyCents(cents, "PHP");
}

const shortDateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

/** Compact date + time ("Dec 30, 2:05 PM") with a cached formatter per zone. */
export function formatShortDateTime(
  value: number | null | undefined,
  timeZone?: string,
): string {
  if (value === null || value === undefined) return "—";
  const key = timeZone ?? "__local__";
  const formatter = cachedFormatter(
    shortDateTimeFormatters,
    key,
    () =>
      new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        ...(timeZone ? { timeZone } : {}),
      }),
  );
  return formatter.format(value);
}

/** Date + time including weekday ("Tue, Dec 30, 2:05 PM"). */
export function formatDateTime(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const formatter = cachedFormatter(
    dateTimeFormatters,
    "__local__",
    () =>
      new Intl.DateTimeFormat(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
  );
  return formatter.format(value);
}

/** Render a count with its singular/plural noun, e.g. plural(1, "item") -> "1 item". */
export function plural(
  count: number,
  singular: string,
  pluralForm = `${singular}s`,
): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** Compact "waiting" label for an inbox decision row. */
export function waitingLabel(since: number, now: number): string {
  const diffMs = Math.max(0, now - since);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "Waiting just now";
  if (minutes < 60) return `Waiting ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Waiting ${hours}h`;
  return `Waiting ${Math.floor(hours / 24)}d`;
}

/** Label for an expiring payment hold. */
export function expiresLabel(expiresAt: number, now: number): string {
  const diffMs = expiresAt - now;
  if (diffMs <= 0) {
    const minutes = Math.floor(-diffMs / 60_000);
    if (minutes < 1) return "Expired just now";
    if (minutes < 60) return `Expired ${minutes}m ago`;
    return `Expired ${Math.floor(minutes / 60)}h ago`;
  }
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "Expires in under a minute";
  if (minutes < 60) return `Expires in ${minutes}m`;
  return `Expires in ${Math.floor(minutes / 60)}h`;
}

/** Short relative label ("3h ago", "2d ago") for muted meta text. */
export function relativeLabel(value: number, now: number): string {
  const diffMs = Math.max(0, now - value);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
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

export function isSameLocalDay(a: number, b: number | Date): boolean {
  const date = new Date(a);
  const other = typeof b === "number" ? new Date(b) : b;
  return (
    date.getFullYear() === other.getFullYear() &&
    date.getMonth() === other.getMonth() &&
    date.getDate() === other.getDate()
  );
}
