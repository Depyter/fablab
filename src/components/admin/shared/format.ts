// Display helpers for admin pages: currency, cached date-times, and honest
// relative-time labels.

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
    () => new Intl.NumberFormat("en-PH", { style: "currency", currency }),
  );
  return formatter.format(cents / 100);
}

/** Format integer centavos as Philippine pesos. */
export function formatPHP(cents: number): string {
  return formatCurrencyCents(cents, "PHP");
}

const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function dateTimeFormatter(
  timeZone: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${timeZone ?? "local"}:${JSON.stringify(options)}`;
  return cachedFormatter(
    dateTimeFormatters,
    key,
    () =>
      new Intl.DateTimeFormat(undefined, {
        ...options,
        ...(timeZone ? { timeZone } : {}),
      }),
  );
}

/** Compact date + time ("Dec 30, 2:05 PM") with a cached formatter per zone. */
export function formatShortDateTime(
  value: number | null | undefined,
  timeZone?: string,
): string {
  if (value === null || value === undefined) return "—";
  return dateTimeFormatter(timeZone, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(value);
}

/** Date + time including weekday ("Tue, Dec 30, 2:05 PM"). */
export function formatDateTime(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return dateTimeFormatter(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(value);
}

/** Render a count with its singular/plural noun, e.g. "1 item". */
export function plural(
  count: number,
  singular: string,
  pluralForm = `${singular}s`,
): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** Compact "waiting" label for an inbox decision row. */
export function waitingLabel(since: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - since) / 60_000);
  if (minutes < 1) return "Waiting just now";
  if (minutes < 60) return `Waiting ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24
    ? `Waiting ${hours}h`
    : `Waiting ${Math.floor(hours / 24)}d`;
}

/** Label for an expiring payment hold. */
export function expiresLabel(expiresAt: number, now: number): string {
  const diffMs = expiresAt - now;
  const minutes = Math.floor(Math.abs(diffMs) / 60_000);
  if (diffMs <= 0) {
    if (minutes < 1) return "Expired just now";
    return minutes < 60
      ? `Expired ${minutes}m ago`
      : `Expired ${Math.floor(minutes / 60)}h ago`;
  }
  if (minutes < 1) return "Expires in under a minute";
  return minutes < 60
    ? `Expires in ${minutes}m`
    : `Expires in ${Math.floor(minutes / 60)}h`;
}

/** Short relative label ("3h ago", "2d ago") for muted meta text. */
export function relativeLabel(value: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - value) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

/** Initials avatar text from a display name, e.g. "Juan Dela Cruz" -> "JD". */
export function initialsOf(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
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
