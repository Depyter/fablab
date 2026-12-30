// Generic money/time primitives for the kernel: integer minor units
// (centavos for 2-decimal currencies; see currencyExponent for others),
// safe-integer guards, and time-unit conversion. No currency or
// domain assumptions beyond "amounts are integers >= 0".

export type TimeUnit = "minute" | "hour" | "day";

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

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

function assertMoneyAmount(value: number, message: string): number {
  if (!isCents(value)) {
    throw new Error(message);
  }
  return value;
}

export function assertSafeMoney(value: number, label = "money amount"): number {
  return assertMoneyAmount(
    value,
    `${label} must be a non-negative integer amount of minor units within the safe integer range, got ${value}`,
  );
}

export function assertCents(value: number, field: string): number {
  return assertMoneyAmount(
    value,
    `${field} must be a non-negative integer amount of minor units, got ${value}`,
  );
}

/**
 * Exact round-half-up(a * b / c) over non-negative integers using BigInt.
 * Never uses float division for rounding. Throws on invalid operands or when
 * the rounded result does not fit in a safe integer.
 */
export function mulDivRoundHalfUp(a: number, b: number, c: number): number {
  if (!Number.isSafeInteger(a) || a < 0) {
    throw new Error(`a must be a non-negative safe integer, got ${a}`);
  }
  if (!Number.isSafeInteger(b) || b < 0) {
    throw new Error(`b must be a non-negative safe integer, got ${b}`);
  }
  if (!Number.isSafeInteger(c) || c <= 0) {
    throw new Error(`c must be a positive safe integer, got ${c}`);
  }
  const numerator = BigInt(a) * BigInt(b);
  const denominator = BigInt(c);
  const q = numerator / denominator;
  const r = numerator % denominator;
  const rounded = q + (r * 2n >= denominator ? 1n : 0n);
  if (rounded > MAX_SAFE_BIGINT) {
    throw new Error(
      `rounded result exceeds safe integer range: ${rounded.toString()}`,
    );
  }
  return Number(rounded);
}

/** Checked sum of two non-negative safe-integer money amounts. */
export function safeAddMoney(
  a: number,
  b: number,
  label = "money sum",
): number {
  assertSafeMoney(a, `${label} (left operand)`);
  assertSafeMoney(b, `${label} (right operand)`);
  const sum = BigInt(a) + BigInt(b);
  if (sum > MAX_SAFE_BIGINT) {
    throw new Error(`${label} exceeds safe integer range`);
  }
  return Number(sum);
}

/** Checked product of two non-negative safe-integer money factors. */
export function safeMulMoney(
  a: number,
  b: number,
  label = "money product",
): number {
  assertSafeMoney(a, `${label} (left factor)`);
  assertSafeMoney(b, `${label} (right factor)`);
  const product = BigInt(a) * BigInt(b);
  if (product > MAX_SAFE_BIGINT) {
    throw new Error(`${label} exceeds safe integer range`);
  }
  return Number(product);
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

/**
 * Exact time cost in minor units for a rate per `unitName` and an exact
 * integer millisecond duration. Rounding is round-half-up via
 * mulDivRoundHalfUp.
 */
export function timeRateCostCentsForMs(
  rateCents: number,
  durationMs: number,
  unitName: string,
): number {
  const rate = assertSafeMoney(rateCents, "rateCents");
  if (
    typeof durationMs !== "number" ||
    !Number.isSafeInteger(durationMs) ||
    durationMs < 0
  ) {
    throw new Error(
      `durationMs must be a non-negative safe integer, got ${durationMs}`,
    );
  }
  const minutesPerUnit = unitToMinutes(unitName);
  return mulDivRoundHalfUp(rate, durationMs, minutesPerUnit * 60_000);
}

function recoverExactDurationMs(
  durationMinutes: number,
  rawDurationMs: number,
): number {
  if (
    Number.isInteger(rawDurationMs) &&
    rawDurationMs / 60_000 === durationMinutes
  ) {
    return rawDurationMs;
  }
  // `durationMinutes` is often derived as `ms / 60_000`; at large
  // magnitudes the float64 round-trip can land on a half-integer (e.g.
  // 4349036275025675.5 for 4349036275025675 ms), so Math.round can pick
  // the wrong integer neighbor. Recover the candidate whole-millisecond
  // value whose division reproduces the input duration exactly.
  const floorMs = Math.floor(rawDurationMs);
  let recovered: number | null = null;
  for (let delta = -2; delta <= 3; delta += 1) {
    const candidate = floorMs + delta;
    if (
      Number.isSafeInteger(candidate) &&
      candidate >= 0 &&
      candidate / 60_000 === durationMinutes &&
      (recovered === null ||
        Math.abs(candidate - rawDurationMs) <
          Math.abs(recovered - rawDurationMs))
    ) {
      recovered = candidate;
    }
  }
  if (recovered !== null) return recovered;
  if (Number.isInteger(rawDurationMs)) return rawDurationMs;
  throw new Error("durationMinutes must resolve to whole milliseconds");
}

/**
 * Exact time cost in minor units for a rate per `unitName`.
 * Requires durationMinutes to resolve to whole milliseconds (e.g. 0.5 min,
 * 2.05 min, `(endsAt - startsAt) / 60_000`); finer fractions are rejected
 * rather than rounded in floating point. Rounding is round-half-up via
 * mulDivRoundHalfUp.
 */
export function timeRateCostCents(
  rateCents: number,
  durationMinutes: number,
  unitName: string,
): number {
  assertSafeMoney(rateCents, "rateCents");
  if (
    typeof durationMinutes !== "number" ||
    !Number.isFinite(durationMinutes) ||
    durationMinutes < 0
  ) {
    throw new Error(
      `durationMinutes must be a finite number >= 0, got ${durationMinutes}`,
    );
  }
  const rawDurationMs = durationMinutes * 60_000;
  if (
    !Number.isFinite(rawDurationMs) ||
    rawDurationMs > Number.MAX_SAFE_INTEGER
  ) {
    throw new Error("duration cost exceeds safe integer range");
  }
  const exactMs = recoverExactDurationMs(durationMinutes, rawDurationMs);
  return timeRateCostCentsForMs(rateCents, exactMs, unitName);
}

/** "Default"/empty variant means the base price. Unknown variants fall back to base (legacy FabLab behavior; generic by convention). */
export function resolveVariantName(
  pricingVariant?: string | null,
): string | null {
  if (!pricingVariant || pricingVariant === "Default") return null;
  return pricingVariant;
}
