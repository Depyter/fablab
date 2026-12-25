// Formatting/parsing helpers for admin catalogue money, stock, and errors.

export function formatCents(cents: number, currency = "PHP"): string {
  return new Intl.NumberFormat("en-PH", {
    style: "currency",
    currency,
  }).format(cents / 100);
}

export function formatPeso(
  cents: number | null | undefined,
  currency = "PHP",
): string {
  if (cents === null || cents === undefined) return "—";
  return formatCents(cents, currency);
}

/**
 * Parse a peso input ("1,250.50") into integer cents; null when invalid.
 * Strict: after stripping commas the text must be digits with an optional
 * 1–2 digit fraction — junk, exponents, and signs are rejected instead of
 * being silently coerced by Number().
 */
export function parsePesosToCents(value: string): number | null {
  const trimmed = value.trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  const [whole, fraction = ""] = trimmed.split(".");
  const cents =
    Number.parseInt(whole ?? "0", 10) * 100 +
    Number.parseInt(`${fraction}00`.slice(0, 2), 10);
  return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
}

/** Stock milli-units → display units, trimming trailing zeros (1500 → "1.5"). */
export function milliToUnits(milli: number): string {
  return new Intl.NumberFormat("en-PH", {
    maximumFractionDigits: 3,
  }).format(milli / 1000);
}

/** Parse a (possibly fractional, possibly signed) units input into milli. */
export function parseUnitsToMilli(value: string): number | null {
  const trimmed = value.trim().replace(/,/g, "");
  if (!trimmed) return null;
  const units = Number(trimmed);
  if (!Number.isFinite(units)) return null;
  return Math.round(units * 1000);
}

export function parsePositiveInt(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

export function formatMinutes(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    return `${minutes / 60} h`;
  }
  return `${minutes} min`;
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
