// Generic money/time primitives for the kernel: integer minor units
// (centavos for 2-decimal currencies; see currencyExponent for others),
// safe-integer guards, and time-unit conversion. No currency or
// domain assumptions beyond "amounts are integers >= 0".

export type TimeUnit = "minute" | "hour" | "day";

/** Minor-unit exponent for common currencies (digits after the decimal point). */
export function currencyExponent(currency: string): number {
  const code = currency.toUpperCase();
  if (["JPY", "KRW", "VND", "CLP", "ISK", "UGX"].includes(code)) return 0;
  if (["KWD", "BHD", "OMR", "IQD", "JOD", "LYD", "TND"].includes(code))
    return 3;
  return 2;
}

/** A valid minor-unit amount: safe integer >= 0. */
export function isCents(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function assertCents(value: number, field: string): number {
  if (!isCents(value)) {
    throw new Error(
      `${field} must be a non-negative integer amount of minor units, got ${value}`,
    );
  }
  return value;
}

export function unitToMinutes(unit: string): number {
  switch (unit) {
    case "minute":
      return 1;
    case "hour":
      return 60;
    case "day":
      return 60 * 24;
    default:
      throw new Error(`Unknown time unit: ${unit}`);
  }
}

/** Duration in whole/fractional minutes between two epoch-ms timestamps. */
export function durationMinutes(startTime: number, endTime: number): number {
  return (endTime - startTime) / 60000;
}

export function durationUnitsFromMinutes(
  minutes: number,
  unit: TimeUnit,
): number {
  return minutes / unitToMinutes(unit);
}

/** "Default"/empty variant means the base price. Unknown variants fall back to base (legacy FabLab behavior; generic by convention). */
export function resolveVariantName(
  pricingVariant?: string | null,
): string | null {
  if (!pricingVariant || pricingVariant === "Default") return null;
  return pricingVariant;
}
