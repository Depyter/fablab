// Pure generic scheduling: timezone-offset day math, recurrence expansion,
// opening hours, blackout dates, buffers, and a combined availability check.
// Default offset is Asia/Manila (+08:00); organizations may carry their own
// fixed offset. All functions are deterministic arithmetic on epoch-ms.

import {
  canFitQuantity,
  isValidWindow,
  overlaps,
  type QuantifiedWindow,
  type TimeWindow,
} from "./availability";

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

function assertBufferMinutes(bufferMinutes: number): number {
  if (!Number.isInteger(bufferMinutes) || bufferMinutes < 0) {
    throw new Error(
      `bufferMinutes must be a non-negative integer, got ${bufferMinutes}`,
    );
  }
  return bufferMinutes;
}

function assertFiniteNonNegative(value: number, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${field} must be a non-negative finite number`);
  }
  return value;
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

function isKernelWindow(window: TimeWindow): boolean {
  return (
    Number.isSafeInteger(window.startTime) &&
    Number.isSafeInteger(window.endTime) &&
    Math.abs(window.startTime) <= MAX_DATE_MS &&
    Math.abs(window.endTime) <= MAX_DATE_MS &&
    window.endTime > window.startTime
  );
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
  if (typeof rule !== "object" || rule === null) {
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

function ordinalWeekdayMatches(
  dayStart: number,
  offsetMinutes: number,
  ordinals: Array<{ weekday: number; ordinal: number }> | undefined,
): boolean {
  if (!ordinals || ordinals.length === 0) return false;
  const shifted = new Date(dayStart + offsetMinutes * 60_000);
  const weekday = shifted.getUTCDay();
  const day = shifted.getUTCDate();
  const daysInMonth = new Date(
    Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 0),
  ).getUTCDate();
  return ordinals.some((o) => {
    if (o.weekday !== weekday) return false;
    return o.ordinal > 0
      ? Math.ceil(day / 7) === o.ordinal
      : Math.floor((daysInMonth - day) / 7) + 1 === -o.ordinal;
  });
}

function monthlyDayMatches(
  dayStart: number,
  offsetMinutes: number,
  byMonthDay: number[],
): boolean {
  const shifted = new Date(dayStart + offsetMinutes * 60_000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return byMonthDay.some((d) =>
    d > 0 ? day === d : day === daysInMonth + d + 1,
  );
}

export function expandRecurrence(args: {
  rule: RecurrenceRule;
  firstStartTime: number;
  firstEndTime: number;
  offsetMinutes?: number;
  rangeStart?: number;
  rangeEndExclusive?: number;
  maxOccurrences?: number;
}): TimeWindow[] {
  const { rule, firstStartTime, firstEndTime } = args;
  const offset = args.offsetMinutes ?? DEFAULT_OFFSET_MINUTES;
  assertOffset(offset);
  assertTimestamp(firstStartTime, "firstStartTime");
  assertTimestamp(firstEndTime, "firstEndTime");
  validateRecurrenceRule(rule);
  if (!isValidWindow({ startTime: firstStartTime, endTime: firstEndTime })) {
    throw new Error("first window must satisfy start < end");
  }
  if (args.rangeStart !== undefined) {
    assertTimestamp(args.rangeStart, "rangeStart");
  }
  if (args.rangeEndExclusive !== undefined) {
    assertTimestamp(args.rangeEndExclusive, "rangeEndExclusive");
  }
  if (
    args.rangeStart !== undefined &&
    args.rangeEndExclusive !== undefined &&
    args.rangeStart >= args.rangeEndExclusive
  ) {
    throw new Error("rangeStart must be before rangeEndExclusive");
  }
  const maxOccurrences = args.maxOccurrences ?? 1000;
  assertPositiveInt(maxOccurrences, "maxOccurrences");

  const duration = firstEndTime - firstStartTime;
  const firstDayStart = startOfDayWithOffset(firstStartTime, offset);
  const timeOfDay = firstStartTime - firstDayStart;
  const firstWeekStart =
    firstDayStart - weekdayWithOffset(firstDayStart, offset) * MS_PER_DAY;
  const firstShifted = new Date(firstDayStart + offset * 60_000);
  const firstMonthIndex =
    firstShifted.getUTCFullYear() * 12 + firstShifted.getUTCMonth();
  const firstYear = firstShifted.getUTCFullYear();
  const firstMonth = firstShifted.getUTCMonth() + 1;
  const exdates = new Set(rule.exdates ?? []);

  const results: TimeWindow[] = [];
  let generated = 0;
  let terminated = false;

  for (let dayIndex = 0; dayIndex <= 20_000; dayIndex++) {
    const dayStart = firstDayStart + dayIndex * MS_PER_DAY;
    const occStart = dayStart + timeOfDay;

    if (rule.until !== undefined && occStart > rule.until) {
      terminated = true;
      break;
    }
    if (rule.count !== undefined && generated >= rule.count) {
      terminated = true;
      break;
    }
    if (
      args.rangeEndExclusive !== undefined &&
      dayStart >= args.rangeEndExclusive
    ) {
      terminated = true;
      break;
    }

    let matches = false;
    if (rule.freq === "daily") {
      matches = dayIndex % rule.interval === 0;
    } else if (rule.freq === "weekly") {
      const weekday = weekdayWithOffset(dayStart, offset);
      const weekStart = dayStart - weekday * MS_PER_DAY;
      const weekIndex = Math.round(
        (weekStart - firstWeekStart) / (7 * MS_PER_DAY),
      );
      matches =
        rule.byWeekday.includes(weekday) && weekIndex % rule.interval === 0;
    } else if (rule.freq === "monthly") {
      const shifted = new Date(dayStart + offset * 60_000);
      const monthIndex = shifted.getUTCFullYear() * 12 + shifted.getUTCMonth();
      const monthDiff = monthIndex - firstMonthIndex;
      matches =
        monthDiff % rule.interval === 0 &&
        (monthlyDayMatches(dayStart, offset, rule.byMonthDay) ||
          ordinalWeekdayMatches(dayStart, offset, rule.byWeekdayOrdinal));
    } else {
      const shifted = new Date(dayStart + offset * 60_000);
      const yearDiff = shifted.getUTCFullYear() - firstYear;
      const months = rule.byMonth ?? [firstMonth];
      matches =
        yearDiff % rule.interval === 0 &&
        months.includes(shifted.getUTCMonth() + 1) &&
        (monthlyDayMatches(dayStart, offset, rule.byMonthDay) ||
          ordinalWeekdayMatches(dayStart, offset, rule.byWeekdayOrdinal));
    }
    if (!matches) continue;
    // Recurrences never produce occurrences before the first start (e.g. weekly
    // byWeekday earlier in the first week).
    if (occStart < firstStartTime) continue;

    generated++;
    if (exdates.has(occStart)) continue;

    const occ = { startTime: occStart, endTime: occStart + duration };
    if (args.rangeStart !== undefined && occ.endTime <= args.rangeStart)
      continue;
    if (
      args.rangeEndExclusive !== undefined &&
      occ.startTime >= args.rangeEndExclusive
    )
      continue;
    results.push(occ);
    if (results.length > maxOccurrences)
      throw new Error(`Recurrence exceeds maxOccurrences (${maxOccurrences})`);
  }
  if (!terminated) {
    throw new Error(
      "Recurrence horizon exceeded (20,000 days) — supply count, until, or rangeEndExclusive",
    );
  }
  return results;
}

// ---------------------------------------------------------------------------
// Opening hours, blackouts, buffers
// ---------------------------------------------------------------------------

export interface OpeningWindow {
  openMinute: number; // minutes after local midnight, 0..1439
  /**
   * Minutes after local midnight, 0..1440. If closeMinute <= openMinute the
   * window crosses midnight and ends at closeMinute on the next day
   * (e.g. open 22:00, close 02:00; close 0 means midnight at end of day).
   */
  closeMinute: number;
}

/** Per-weekday opening windows: null/undefined = closed; an array allows split shifts. */
export type OpeningHours = Partial<
  Record<number, OpeningWindow | OpeningWindow[] | null>
>;

function assertOpeningWindow(w: OpeningWindow): void {
  if (
    !w ||
    typeof w !== "object" ||
    !Number.isInteger(w.openMinute) ||
    !Number.isInteger(w.closeMinute) ||
    w.openMinute < 0 ||
    w.openMinute > 1439 ||
    w.closeMinute < 0 ||
    w.closeMinute > 1440
  ) {
    throw new Error(`Invalid opening window for weekday: ${JSON.stringify(w)}`);
  }
}

export function validateOpeningHours(hours: OpeningHours): void {
  if (typeof hours !== "object" || hours === null || Array.isArray(hours)) {
    throw new Error("openingHours must be an object keyed by weekday 0..6");
  }
  for (const key of Object.keys(hours)) {
    if (!/^[0-6]$/.test(key)) {
      throw new Error(
        `Invalid opening-hours weekday key: ${key} (expected 0..6)`,
      );
    }
    const entry = hours[Number(key) as keyof OpeningHours];
    if (entry === undefined || entry === null) continue;
    const entries = Array.isArray(entry) ? entry : [entry];
    for (const w of entries) assertOpeningWindow(w);
  }
}

function openingIntervalsForDay(
  dayStart: number,
  hours: OpeningHours,
  offsetMinutes: number,
): Array<{ start: number; end: number }> {
  const entry = hours[weekdayWithOffset(dayStart, offsetMinutes)];
  if (!entry) return [];
  const entries = Array.isArray(entry) ? entry : [entry];
  const intervals: Array<{ start: number; end: number }> = [];
  for (const w of entries) {
    assertOpeningWindow(w);
    const effectiveClose =
      w.closeMinute <= w.openMinute ? w.closeMinute + 1440 : w.closeMinute;
    intervals.push({
      start: dayStart + w.openMinute * 60_000,
      end: dayStart + effectiveClose * 60_000,
    });
  }
  return intervals.sort((a, b) => a.start - b.start || a.end - b.end);
}

function mergedOpeningIntervals(
  hours: OpeningHours,
  offsetMinutes: number,
  firstDayStart: number,
  dayCount: number,
): Array<{ start: number; end: number }> {
  const intervals: Array<{ start: number; end: number }> = [];
  for (let day = 0; day < dayCount; day++) {
    intervals.push(
      ...openingIntervalsForDay(
        firstDayStart + day * MS_PER_DAY,
        hours,
        offsetMinutes,
      ),
    );
  }
  intervals.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const iv of intervals) {
    const last = merged[merged.length - 1];
    if (last && iv.start <= last.end) {
      last.end = Math.max(last.end, iv.end);
    } else {
      merged.push({ start: iv.start, end: iv.end });
    }
  }
  return merged;
}

export function windowWithinOpeningHours(
  window: TimeWindow,
  hours: OpeningHours,
  offsetMinutes = DEFAULT_OFFSET_MINUTES,
): boolean {
  if (!isKernelWindow(window)) return false;
  const offset = assertOffset(offsetMinutes);
  validateOpeningHours(hours);
  const dayStart = startOfDayWithOffset(window.startTime, offset);
  const endDay = startOfDayWithOffset(window.endTime, offset);
  const spanDays = Math.ceil((endDay - dayStart) / MS_PER_DAY);
  if (spanDays > 20_000) return false;
  // Include the previous day for cross-midnight spillover, and every day the
  // candidate touches; merge contiguous per-day intervals so multi-day / 24-7
  // opening schedules contain windows spanning multiple days.
  const merged = mergedOpeningIntervals(
    hours,
    offset,
    dayStart - MS_PER_DAY,
    spanDays + 3,
  );
  return merged.some(
    (iv) => window.startTime >= iv.start && window.endTime <= iv.end,
  );
}

export function hasBlackoutOverlap(
  window: TimeWindow,
  blackoutDayKeys: ReadonlyArray<string>,
  offsetMinutes = DEFAULT_OFFSET_MINUTES,
): boolean {
  if (!isValidWindow(window)) return false;
  const offset = assertOffset(offsetMinutes);
  const blockedDayStarts: number[] = [];
  for (const key of blackoutDayKeys) {
    if (typeof key !== "string") {
      throw new Error("blackoutDayKeys must be date strings");
    }
    blockedDayStarts.push(parseDayKeyWithOffset(key, offset));
  }
  if (blockedDayStarts.length === 0) return false;
  // Preserve the legacy start-timestamp validation failures (fractional /
  // out-of-range shifted starts) that the old day-by-day loop raised via
  // dayKeyWithOffset before any overlap could be reported.
  dayKeyWithOffset(window.startTime, offset);
  // Span-independent half-open overlap: each blackout day is the interval
  // [dayStart, dayStart + MS_PER_DAY) at the given offset, so a key blocks
  // iff that interval intersects [startTime, endTime) — regardless of how
  // many days the window spans.
  return blockedDayStarts.some(
    (dayStart) =>
      window.startTime < dayStart + MS_PER_DAY && dayStart < window.endTime,
  );
}

export function bufferedWindow(
  window: TimeWindow,
  bufferMinutes: number,
): TimeWindow {
  const minutes = assertBufferMinutes(bufferMinutes);
  if (!isKernelWindow(window)) {
    throw new Error("window must be a valid half-open interval");
  }
  const ms = minutes * 60_000;
  const startTime = window.startTime - ms;
  const endTime = window.endTime + ms;
  assertTimestamp(startTime, "buffered startTime");
  assertTimestamp(endTime, "buffered endTime");
  return { startTime, endTime };
}

// ---------------------------------------------------------------------------
// Combined availability check
// ---------------------------------------------------------------------------

export type AvailabilityReason =
  | "invalid-window"
  | "overlap"
  | "blackout"
  | "outside-opening-hours"
  | "weekday-not-allowed";

export function checkWindowAvailability(args: {
  candidate: TimeWindow;
  existing: ReadonlyArray<TimeWindow>;
  bufferMinutes?: number;
  blackoutDayKeys?: ReadonlyArray<string>;
  openingHours?: OpeningHours;
  availableDays?: ReadonlyArray<number>;
  offsetMinutes?: number;
}): { available: boolean; reasons: AvailabilityReason[] } {
  const offset = assertOffset(args.offsetMinutes ?? DEFAULT_OFFSET_MINUTES);
  const reasons: AvailabilityReason[] = [];
  if (args.bufferMinutes !== undefined) {
    assertBufferMinutes(args.bufferMinutes);
  }
  if (args.availableDays !== undefined) {
    for (const day of args.availableDays) {
      if (!Number.isInteger(day) || day < 0 || day > 6) {
        throw new Error(`availableDays values must be 0..6, got ${day}`);
      }
    }
  }
  if (args.openingHours !== undefined) {
    validateOpeningHours(args.openingHours);
  }
  for (const window of args.existing) {
    if (!isKernelWindow(window)) {
      throw new Error(
        "existing windows must satisfy start < end with safe integer timestamps",
      );
    }
  }
  if (!isKernelWindow(args.candidate))
    return { available: false, reasons: ["invalid-window"] };

  if (
    args.availableDays &&
    args.availableDays.length > 0 &&
    !args.availableDays.includes(
      weekdayWithOffset(args.candidate.startTime, offset),
    )
  ) {
    reasons.push("weekday-not-allowed");
  }
  if (
    args.blackoutDayKeys &&
    hasBlackoutOverlap(args.candidate, args.blackoutDayKeys, offset)
  ) {
    reasons.push("blackout");
  }
  if (
    args.openingHours &&
    !windowWithinOpeningHours(args.candidate, args.openingHours, offset)
  ) {
    reasons.push("outside-opening-hours");
  }
  const probe =
    args.bufferMinutes !== undefined && args.bufferMinutes > 0
      ? bufferedWindow(args.candidate, args.bufferMinutes)
      : args.candidate;
  if (args.existing.some((w) => overlaps(probe, w))) reasons.push("overlap");

  return { available: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Series overrides: cancel or move individual occurrences of a generated
// series without mutating the rule. Unmatched originals are ignored.
// ---------------------------------------------------------------------------

export interface OccurrenceOverride {
  originalStartTime: number;
  replacement: TimeWindow | null; // null = cancelled occurrence
}

export function applyOccurrenceOverrides(
  windows: ReadonlyArray<TimeWindow>,
  overrides: ReadonlyArray<OccurrenceOverride>,
): TimeWindow[] {
  for (const window of windows) {
    if (!isKernelWindow(window)) {
      throw new Error(
        "windows must satisfy start < end with safe integer timestamps",
      );
    }
  }
  const byOriginal = new Map<number, OccurrenceOverride>();
  for (const o of overrides) {
    assertTimestamp(o.originalStartTime, "originalStartTime");
    if (byOriginal.has(o.originalStartTime)) {
      throw new Error(
        `duplicate override for occurrence at ${o.originalStartTime}`,
      );
    }
    if (o.replacement !== null && !isKernelWindow(o.replacement)) {
      throw new Error(
        `override replacement at ${o.originalStartTime} must satisfy start < end`,
      );
    }
    byOriginal.set(o.originalStartTime, o);
  }
  const out: TimeWindow[] = [];
  for (const w of windows) {
    const override = byOriginal.get(w.startTime);
    if (!override) out.push(w);
    else if (override.replacement) out.push(override.replacement);
    // replacement === null: occurrence cancelled, drop it
  }
  out.sort((a, b) => a.startTime - b.startTime);
  for (let i = 1; i < out.length; i++) {
    if (out[i]?.startTime === out[i - 1]?.startTime) {
      throw new Error(
        `duplicate occurrence start after overrides: ${out[i]?.startTime}`,
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Booking-window rules (registration opens/closes, advance notice, duration)
// ---------------------------------------------------------------------------

export type BookingWindowReason =
  | "invalid-window"
  | "registration-not-open"
  | "registration-closed"
  | "too-soon"
  | "too-far-ahead"
  | "too-short"
  | "too-long";

export function evaluateBookingWindow(args: {
  candidate: TimeWindow;
  now: number;
  registrationOpensAt?: number;
  registrationClosesAt?: number;
  minAdvanceMinutes?: number;
  maxAdvanceMinutes?: number;
  minDurationMinutes?: number;
  maxDurationMinutes?: number;
}): { allowed: boolean; reasons: BookingWindowReason[] } {
  const reasons: BookingWindowReason[] = [];
  assertTimestamp(args.now, "now");
  if (args.registrationOpensAt !== undefined) {
    assertTimestamp(args.registrationOpensAt, "registrationOpensAt");
  }
  if (args.registrationClosesAt !== undefined) {
    assertTimestamp(args.registrationClosesAt, "registrationClosesAt");
  }
  if (args.minAdvanceMinutes !== undefined) {
    assertFiniteNonNegative(args.minAdvanceMinutes, "minAdvanceMinutes");
  }
  if (args.maxAdvanceMinutes !== undefined) {
    assertFiniteNonNegative(args.maxAdvanceMinutes, "maxAdvanceMinutes");
  }
  if (args.minDurationMinutes !== undefined) {
    assertFiniteNonNegative(args.minDurationMinutes, "minDurationMinutes");
  }
  if (args.maxDurationMinutes !== undefined) {
    assertFiniteNonNegative(args.maxDurationMinutes, "maxDurationMinutes");
  }
  if (!isKernelWindow(args.candidate))
    return { allowed: false, reasons: ["invalid-window"] };
  if (
    args.registrationOpensAt !== undefined &&
    args.now < args.registrationOpensAt
  ) {
    reasons.push("registration-not-open");
  }
  if (
    args.registrationClosesAt !== undefined &&
    args.now > args.registrationClosesAt
  ) {
    reasons.push("registration-closed");
  }
  const advanceMinutes = (args.candidate.startTime - args.now) / 60_000;
  if (
    args.minAdvanceMinutes !== undefined &&
    advanceMinutes < args.minAdvanceMinutes
  ) {
    reasons.push("too-soon");
  }
  if (
    args.maxAdvanceMinutes !== undefined &&
    advanceMinutes > args.maxAdvanceMinutes
  ) {
    reasons.push("too-far-ahead");
  }
  const durationMinutes =
    (args.candidate.endTime - args.candidate.startTime) / 60_000;
  if (
    args.minDurationMinutes !== undefined &&
    durationMinutes < args.minDurationMinutes
  ) {
    reasons.push("too-short");
  }
  if (
    args.maxDurationMinutes !== undefined &&
    durationMinutes > args.maxDurationMinutes
  ) {
    reasons.push("too-long");
  }
  return { allowed: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Earliest-slot finder: first window of `durationMs` satisfying hours /
// blackouts / weekdays / buffer / capacity constraints.
// ---------------------------------------------------------------------------

function nextOpeningInstant(
  cursor: number,
  hours: OpeningHours,
  offsetMinutes: number,
): number | null {
  const firstDay = startOfDayWithOffset(cursor, offsetMinutes) - MS_PER_DAY;
  for (let d = 0; d < 9; d++) {
    const intervals = openingIntervalsForDay(
      firstDay + d * MS_PER_DAY,
      hours,
      offsetMinutes,
    );
    for (const iv of intervals) {
      if (cursor < iv.start) return iv.start;
      if (cursor < iv.end) return cursor;
    }
  }
  return null;
}

export function findEarliestSlot(args: {
  earliestStart: number;
  latestEnd: number;
  durationMs: number;
  existing: ReadonlyArray<TimeWindow>;
  quantifiedExisting?: ReadonlyArray<QuantifiedWindow>;
  capacityQuantity?: number;
  bufferMinutes?: number;
  blackoutDayKeys?: ReadonlyArray<string>;
  openingHours?: OpeningHours;
  availableDays?: ReadonlyArray<number>;
  offsetMinutes?: number;
}): TimeWindow | null {
  if (!Number.isSafeInteger(args.durationMs) || args.durationMs <= 0) {
    throw new Error("durationMs must be a positive safe integer");
  }
  const offset = assertOffset(args.offsetMinutes ?? DEFAULT_OFFSET_MINUTES);
  assertTimestamp(args.earliestStart, "earliestStart");
  assertTimestamp(args.latestEnd, "latestEnd");
  const bufferMinutes =
    args.bufferMinutes === undefined
      ? 0
      : assertBufferMinutes(args.bufferMinutes);
  const capacity = args.capacityQuantity ?? 1;
  if (!Number.isSafeInteger(capacity) || capacity < 0) {
    throw new Error("capacityQuantity must be a non-negative safe integer");
  }
  const quantified: ReadonlyArray<QuantifiedWindow> =
    args.quantifiedExisting ??
    args.existing.map((w) => ({ ...w, quantity: 1 }));
  for (const w of quantified) {
    if (!isKernelWindow(w)) {
      throw new Error(
        "quantified windows must satisfy start < end with safe integer timestamps",
      );
    }
    if (!Number.isSafeInteger(w.quantity) || w.quantity < 0) {
      throw new Error(
        "quantified window quantity must be a non-negative safe integer",
      );
    }
  }
  if (args.availableDays !== undefined) {
    for (const day of args.availableDays) {
      if (!Number.isInteger(day) || day < 0 || day > 6) {
        throw new Error(`availableDays values must be 0..6, got ${day}`);
      }
    }
  }
  if (args.blackoutDayKeys !== undefined) {
    for (const key of args.blackoutDayKeys) {
      if (typeof key !== "string") {
        throw new Error("blackoutDayKeys must be date strings");
      }
      parseDayKeyParts(key);
    }
  }
  if (args.openingHours !== undefined) {
    validateOpeningHours(args.openingHours);
    const firstDay = startOfDayWithOffset(args.earliestStart, offset);
    const scanDays = Math.min(
      20_000,
      Math.ceil(args.durationMs / MS_PER_DAY) + 10,
    );
    const merged = mergedOpeningIntervals(
      args.openingHours,
      offset,
      firstDay - MS_PER_DAY,
      scanDays + 2,
    );
    if (merged.length === 0) return null;
    const maxCoverage = Math.max(...merged.map((iv) => iv.end - iv.start));
    if (maxCoverage < args.durationMs) return null;
  }
  if (args.latestEnd <= args.earliestStart) return null;

  let cursor = args.earliestStart;
  for (let iter = 0; iter < 10_000; iter++) {
    const candidate: TimeWindow = {
      startTime: cursor,
      endTime: cursor + args.durationMs,
    };
    if (candidate.endTime > args.latestEnd) return null;

    const base = checkWindowAvailability({
      candidate,
      existing: [],
      blackoutDayKeys: args.blackoutDayKeys,
      openingHours: args.openingHours,
      availableDays: args.availableDays,
      offsetMinutes: offset,
    });
    const probe =
      bufferMinutes > 0 ? bufferedWindow(candidate, bufferMinutes) : candidate;
    const capacityOk = canFitQuantity(quantified, probe, 1, capacity);
    const reasons = [
      ...base.reasons,
      ...(capacityOk ? [] : (["overlap"] as const)),
    ];
    if (reasons.length === 0) return candidate;

    const jumps: number[] = [];
    if (reasons.includes("outside-opening-hours") && args.openingHours) {
      const n = nextOpeningInstant(
        candidate.startTime,
        args.openingHours,
        offset,
      );
      if (n === null) return null;
      if (n > cursor) jumps.push(n);
    }
    if (
      reasons.includes("weekday-not-allowed") ||
      reasons.includes("blackout")
    ) {
      jumps.push(
        startOfDayWithOffset(candidate.startTime, offset) + MS_PER_DAY,
      );
      if (reasons.includes("outside-opening-hours") && args.openingHours) {
        const n = nextOpeningInstant(
          candidate.startTime + MS_PER_DAY,
          args.openingHours,
          offset,
        );
        if (n !== null) jumps.push(n);
      }
    }
    if (!capacityOk) {
      for (const w of quantified) {
        if (overlaps(probe, w)) jumps.push(w.endTime + bufferMinutes * 60_000);
      }
    }
    const validJumps = jumps.filter((j) => j > cursor);
    cursor =
      validJumps.length > 0
        ? Math.min(...validJumps)
        : candidate.startTime + 60_000;
  }
  throw new Error(
    "findEarliestSlot exceeded its search guard (10,000 jumps) — narrow the range or simplify constraints",
  );
}
