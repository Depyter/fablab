// Pure generic scheduling: timezone-offset day math and recurrence rule
// types/validation. Default offset is Asia/Manila (+08:00); organizations may
// carry their own fixed offset. All functions are deterministic arithmetic on
// epoch-ms.

const MS_PER_DAY = 86_400_000; // also exported by labTime.ts; keep a private copy here
export const DEFAULT_OFFSET_MINUTES = 480; // Asia/Manila
const MAX_DATE_MS = 8_640_000_000_000_000;

function assertTimestamp(value: number, field = "timestamp"): number {
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_DATE_MS) {
    throw new Error(
      `${field} must be a safe-integer epoch-ms timestamp within Date range`,
    );
  }
  return value;
}

function assertOffset(offsetMinutes: number): number {
  if (
    !Number.isInteger(offsetMinutes) ||
    offsetMinutes < -840 ||
    offsetMinutes > 840
  ) {
    throw new Error(
      `offsetMinutes must be an integer in [-840, 840], got ${offsetMinutes}`,
    );
  }
  return offsetMinutes;
}

interface DayKeyParts {
  year: number;
  month: number;
  day: number;
  utcMs: number;
}

function parseDayKeyParts(key: string): DayKeyParts {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) throw new Error(`Invalid day key: ${key}`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw new Error(`Invalid day key: ${key}`);
  }
  const dt = new Date(0);
  dt.setUTCHours(0, 0, 0, 0);
  dt.setUTCFullYear(year, month - 1, day);
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    throw new Error(`Invalid day key: ${key}`);
  }
  return { year, month, day, utcMs: dt.getTime() };
}

export function startOfDayWithOffset(
  ts: number,
  offsetMinutes = DEFAULT_OFFSET_MINUTES,
): number {
  assertTimestamp(ts, "ts");
  const off = assertOffset(offsetMinutes) * 60_000;
  return Math.floor((ts + off) / MS_PER_DAY) * MS_PER_DAY - off;
}

export function dayKeyWithOffset(
  ts: number,
  offsetMinutes = DEFAULT_OFFSET_MINUTES,
): string {
  assertTimestamp(ts, "ts");
  const off = assertOffset(offsetMinutes) * 60_000;
  const shifted = ts + off;
  if (Math.abs(shifted) > MAX_DATE_MS) {
    throw new Error("timestamp is outside the supported Date range");
  }
  return new Date(shifted).toISOString().slice(0, 10);
}

export function weekdayWithOffset(
  ts: number,
  offsetMinutes = DEFAULT_OFFSET_MINUTES,
): number {
  assertTimestamp(ts, "ts");
  const off = assertOffset(offsetMinutes) * 60_000;
  const shifted = ts + off;
  if (Math.abs(shifted) > MAX_DATE_MS) {
    throw new Error("timestamp is outside the supported Date range");
  }
  return new Date(shifted).getUTCDay();
}

export function parseDayKeyWithOffset(
  key: string,
  offsetMinutes = DEFAULT_OFFSET_MINUTES,
): number {
  const { utcMs } = parseDayKeyParts(key);
  const result = utcMs - assertOffset(offsetMinutes) * 60_000;
  return assertTimestamp(result, "parsed day key");
}

// ---------------------------------------------------------------------------
// Recurrence (RRULE-lite): daily / weekly / monthly, anchored at first occurrence
// ---------------------------------------------------------------------------

export type RecurrenceRule =
  | {
      freq: "daily";
      interval: number;
      count?: number;
      until?: number;
      exdates?: number[];
    }
  | {
      freq: "weekly";
      interval: number;
      byWeekday: number[];
      count?: number;
      until?: number;
      exdates?: number[];
    }
  | {
      freq: "monthly";
      interval: number;
      byMonthDay: number[];
      /** e.g. [{weekday:2, ordinal:2}] = 2nd Tuesday; ordinal -1 = last such weekday. */
      byWeekdayOrdinal?: Array<{ weekday: number; ordinal: number }>;
      count?: number;
      until?: number;
      exdates?: number[];
    }
  | {
      freq: "yearly";
      interval: number;
      byMonth?: number[]; // 1-12; defaults to the first occurrence's month
      byMonthDay: number[];
      byWeekdayOrdinal?: Array<{ weekday: number; ordinal: number }>;
      count?: number;
      until?: number;
      exdates?: number[];
    };

function assertPositiveInt(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(`${field} must be a positive integer`);
  return value;
}

export function validateRecurrenceRule(rule: RecurrenceRule): void {
  const rawRule: unknown = rule;
  if (typeof rawRule !== "object" || rawRule === null) {
    throw new Error("recurrence rule must be an object");
  }
  const freq = (rule as { freq?: unknown }).freq;
  if (
    freq !== "daily" &&
    freq !== "weekly" &&
    freq !== "monthly" &&
    freq !== "yearly"
  ) {
    throw new Error(`Unknown recurrence freq: ${String(freq)}`);
  }
  assertPositiveInt(rule.interval, "interval");
  if (rule.count !== undefined) assertPositiveInt(rule.count, "count");
  if (rule.until !== undefined) {
    if (
      !Number.isSafeInteger(rule.until) ||
      Math.abs(rule.until) > MAX_DATE_MS
    ) {
      throw new Error(
        "until must be a finite safe-integer timestamp within Date range",
      );
    }
  }
  if (rule.exdates !== undefined) {
    if (!Array.isArray(rule.exdates)) {
      throw new Error("exdates must be an array of timestamps");
    }
    for (const exdate of rule.exdates) {
      if (!Number.isSafeInteger(exdate) || Math.abs(exdate) > MAX_DATE_MS) {
        throw new Error("exdates must contain safe-integer timestamps");
      }
    }
  }
  if (rule.freq === "weekly") {
    if (!Array.isArray(rule.byWeekday) || rule.byWeekday.length === 0)
      throw new Error("byWeekday must not be empty");
    for (const d of rule.byWeekday) {
      if (!Number.isInteger(d) || d < 0 || d > 6)
        throw new Error(`byWeekday values must be 0..6, got ${d}`);
    }
    if (new Set(rule.byWeekday).size !== rule.byWeekday.length)
      throw new Error("byWeekday has duplicates");
  }
  if (rule.freq === "monthly" || rule.freq === "yearly") {
    if (!Array.isArray(rule.byMonthDay)) {
      throw new Error("byMonthDay must be an array");
    }
    if (rule.byMonthDay.length === 0 && !rule.byWeekdayOrdinal?.length)
      throw new Error(
        "byMonthDay must not be empty (unless byWeekdayOrdinal is used)",
      );
    for (const d of rule.byMonthDay) {
      if (!Number.isInteger(d) || d === 0 || d < -31 || d > 31) {
        throw new Error(
          `byMonthDay values must be in [-31..-1] or [1..31], got ${d}`,
        );
      }
    }
    if (new Set(rule.byMonthDay).size !== rule.byMonthDay.length)
      throw new Error("byMonthDay has duplicates");
  }
  if (rule.freq === "monthly" || rule.freq === "yearly") {
    if (rule.byWeekdayOrdinal !== undefined) {
      if (!Array.isArray(rule.byWeekdayOrdinal)) {
        throw new Error("byWeekdayOrdinal must be an array");
      }
    }
    const seenOrdinals = new Set<string>();
    for (const o of rule.byWeekdayOrdinal ?? []) {
      if (!Number.isInteger(o.weekday) || o.weekday < 0 || o.weekday > 6) {
        throw new Error(
          `byWeekdayOrdinal weekday must be 0..6, got ${o.weekday}`,
        );
      }
      if (
        !Number.isInteger(o.ordinal) ||
        o.ordinal === 0 ||
        o.ordinal < -5 ||
        o.ordinal > 5
      ) {
        throw new Error(
          `byWeekdayOrdinal ordinal must be in [-5..-1] or [1..5], got ${o.ordinal}`,
        );
      }
      const key = `${o.weekday}:${o.ordinal}`;
      if (seenOrdinals.has(key)) {
        throw new Error("byWeekdayOrdinal has duplicates");
      }
      seenOrdinals.add(key);
    }
  }
  if (rule.freq === "yearly" && rule.byMonth) {
    if (!Array.isArray(rule.byMonth) || rule.byMonth.length === 0)
      throw new Error("byMonth must not be empty");
    for (const m of rule.byMonth) {
      if (!Number.isInteger(m) || m < 1 || m > 12)
        throw new Error(`byMonth values must be 1..12, got ${m}`);
    }
    if (new Set(rule.byMonth).size !== rule.byMonth.length)
      throw new Error("byMonth has duplicates");
  }
}
