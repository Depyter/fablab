// Formatting/parsing helpers for admin catalogue money and stock.
import { formatCurrencyCents } from "@/components/admin/shared/format";

export function formatCents(cents: number, currency = "PHP"): string {
  return formatCurrencyCents(cents, currency);
}

export function formatPeso(
  cents: number | null | undefined,
  currency = "PHP",
): string {
  if (cents === null || cents === undefined) return "—";
  return formatCents(cents, currency);
}

export type PricedItemLike = {
  kind: "flat" | "time";
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: string;
};

/** Primary price row: the base item (no variant), falling back to the first. */
export function basePriceItem<T extends { variantName?: string }>(
  book: { items: ReadonlyArray<T> } | undefined,
): T | undefined {
  if (!book) return undefined;
  return book.items.find((item) => !item.variantName) ?? book.items[0];
}

/** Short price label for a price item, e.g. "₱500.00" or "₱100.00 + ₱250.00/hour". */
export function itemPriceLabel(item: PricedItemLike, currency: string): string {
  if (item.kind === "flat") return formatPeso(item.amountCents, currency);
  return `${formatPeso(item.setupFeeCents, currency)} + ${formatPeso(item.timeRateCents, currency)}/${item.unitName ?? "hour"}`;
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

const milliUnitsFormatter = new Intl.NumberFormat("en-PH", {
  maximumFractionDigits: 3,
});

/** Stock milli-units → display units, trimming trailing zeros (1500 → "1.5"). */
export function milliToUnits(milli: number): string {
  return milliUnitsFormatter.format(milli / 1000);
}

const MAX_SAFE_MILLI = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Parse a signed units input (e.g. "1,250.5", "-1.25") into integer milli.
 * Strict: after validating optional thousands separators the text must be a
 * plain signed decimal with at most 3 fraction digits — exponents, Infinity,
 * junk suffixes, and >3 decimals are rejected instead of coerced by Number().
 * Returns null for invalid/unsafe values.
 */
export function parseUnitsToMilli(value: string): number | null {
  const trimmed = value.replace(/^[\t ]+|[\t ]+$/g, "");
  if (!/^[+-]?(?:[1-9]\d{0,2}(?:,\d{3})+|\d+)(?:\.\d{1,3})?$/.test(trimmed)) {
    return null;
  }
  const match = /^([+-])?(\d+)(?:\.(\d{1,3}))?$/.exec(
    trimmed.replace(/,/g, ""),
  );
  if (!match) return null;
  const whole = BigInt(match[2] ?? "0");
  const fractionText = (match[3] ?? "").padEnd(3, "0");
  const magnitude = whole * 1000n + BigInt(fractionText);
  if (magnitude > MAX_SAFE_MILLI) return null;
  const parsed = Number(magnitude);
  if (match[1] === "-" && parsed !== 0) return -parsed;
  return parsed;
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
