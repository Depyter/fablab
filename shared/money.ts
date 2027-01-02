// Generic money/time primitives for the kernel: integer minor units,
// safe-integer guards, exact BigInt rounding, and time-unit conversion.
export type TimeUnit = "minute" | "hour" | "day";
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const ZERO_DECIMAL = ["JPY", "KRW", "VND", "CLP", "ISK", "UGX"];
const THREE_DECIMAL = ["KWD", "BHD", "OMR", "IQD", "JOD", "LYD", "TND"];
/** Minor-unit exponent for common currencies (digits after the decimal point). */
export function currencyExponent(currency: string): number {
  const code = currency.toUpperCase();
  if (ZERO_DECIMAL.includes(code)) return 0;
  if (THREE_DECIMAL.includes(code)) return 3;
  return 2;
}
/** A valid minor-unit amount: safe integer >= 0. */
export function isCents(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
function assertMoney(value: number, message: string): number {
  if (!isCents(value)) throw new Error(message);
  return value;
}
export function assertSafeMoney(value: number, label = "money amount"): number {
  return assertMoney(
    value,
    `${label} must be a non-negative integer amount of minor units within the safe integer range, got ${value}`,
  );
}
export function assertCents(value: number, field: string): number {
  return assertMoney(
    value,
    `${field} must be a non-negative integer amount of minor units, got ${value}`,
  );
}
/** Exact round-half-up(a * b / c) over non-negative integers using BigInt. */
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
  const rounded =
    numerator / denominator +
    ((numerator % denominator) * 2n >= denominator ? 1n : 0n);
  if (rounded > MAX_SAFE_BIGINT) {
    throw new Error(
      `rounded result exceeds safe integer range: ${rounded.toString()}`,
    );
  }
  return Number(rounded);
}
function checkedMoney(
  a: number,
  b: number,
  label: string,
  left: string,
  right: string,
  combine: (x: bigint, y: bigint) => bigint,
): number {
  assertSafeMoney(a, `${label} (${left})`);
  assertSafeMoney(b, `${label} (${right})`);
  const result = combine(BigInt(a), BigInt(b));
  if (result > MAX_SAFE_BIGINT) {
    throw new Error(`${label} exceeds safe integer range`);
  }
  return Number(result);
}
/** Checked sum of two non-negative safe-integer money amounts. */
export function safeAddMoney(
  a: number,
  b: number,
  label = "money sum",
): number {
  return checkedMoney(
    a,
    b,
    label,
    "left operand",
    "right operand",
    (x, y) => x + y,
  );
}
/** Checked product of two non-negative safe-integer money factors. */
export function safeMulMoney(
  a: number,
  b: number,
  label = "money product",
): number {
  return checkedMoney(
    a,
    b,
    label,
    "left factor",
    "right factor",
    (x, y) => x * y,
  );
}
export function unitToMinutes(unit: string): number {
  switch (unit) {
    case "minute":
      return 1;
    case "hour":
      return 60;
    case "day":
      return 1440;
    default:
      throw new Error(`Unknown time unit: ${unit}`);
  }
}
export function durationMinutes(startTime: number, endTime: number): number {
  return (endTime - startTime) / 60000;
}
export function durationUnitsFromMinutes(
  minutes: number,
  unit: TimeUnit,
): number {
  return minutes / unitToMinutes(unit);
}
/** Exact time cost for a rate per `unitName` and exact millisecond duration. */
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
  return mulDivRoundHalfUp(rate, durationMs, unitToMinutes(unitName) * 60_000);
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
  // Float64 round-trip of `ms / 60_000` can land on a half-integer at large
  // magnitudes; recover the integer-ms neighbor whose division is exact.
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
/** Exact time cost; duration must resolve to whole milliseconds. */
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
/** "Default"/empty means base price; unknown variants fall back to base. */
export function resolveVariantName(
  pricingVariant?: string | null,
): string | null {
  return !pricingVariant || pricingVariant === "Default"
    ? null
    : pricingVariant;
}
