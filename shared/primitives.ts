// Shared pure kernel primitives: deterministic guards, calendar-date math,
// and hashing helpers. No clocks, randomness, or ambient runtime globals.

export const MS_PER_DAY = 86_400_000;
export const MAX_WINDOW_DURATION_MS = 31 * MS_PER_DAY;
export const MAX_DATE_MS = 8_640_000_000_000_000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function assertNonNegativeSafeInt(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `${field} must be a non-negative safe integer, got ${value}`,
    );
  }
  return value;
}

export function assertEpochMs(
  value: number,
  field = "timestamp",
  message = `${field} must be a finite safe-integer epoch-ms timestamp within Date range`,
): number {
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_DATE_MS) {
    throw new Error(message);
  }
  return value;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

export function daysInMonthFor(year: number, month: number): number {
  const days = MONTH_LENGTHS[month - 1];
  if (month < 1 || month > 12 || days === undefined) {
    throw new Error(`Invalid month: ${month}`);
  }
  return month === 2 && isLeapYear(year) ? 29 : days;
}

export function utcDateAt(year: number, month: number, day: number): Date {
  const d = new Date(0);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCFullYear(year, month - 1, day);
  return d;
}

interface CalendarDateParts {
  year: number;
  month: number;
  day: number;
  utcMs: number;
}

export function parseCalendarDateParts(
  input: string,
): CalendarDateParts | null {
  const match = DATE_RE.exec(input);
  if (!match) return null;
  const year = Number(match[1] ?? "");
  const month = Number(match[2] ?? "");
  const day = Number(match[3] ?? "");
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = utcDateAt(year, month, day);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day, utcMs: dt.getTime() };
}

/** One FNV-1a-style 32-bit mix step over the low 16 bits of `value`. */
export function mixFnv1a32(
  hash: number,
  multiplier: number,
  value: number,
): number {
  return Math.imul(hash ^ (value & 0xffff), multiplier) >>> 0;
}
