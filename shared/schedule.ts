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

export function startOfDayWithOffset(
  ts: number,
  offsetMinutes = DEFAULT_OFFSET_MINUTES,
): number {
  const off = assertOffset(offsetMinutes) * 60_000;
  return Math.floor((ts + off) / MS_PER_DAY) * MS_PER_DAY - off;
}

export function dayKeyWithOffset(
  ts: number,
  offsetMinutes = DEFAULT_OFFSET_MINUTES,
): string {
  const off = assertOffset(offsetMinutes) * 60_000;
  return new Date(ts + off).toISOString().slice(0, 10);
}

export function weekdayWithOffset(
  ts: number,
  offsetMinutes = DEFAULT_OFFSET_MINUTES,
): number {
  const off = assertOffset(offsetMinutes) * 60_000;
  return new Date(ts + off).getUTCDay();
}

export function parseDayKeyWithOffset(
  key: string,
  offsetMinutes = DEFAULT_OFFSET_MINUTES,
): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) throw new Error(`Invalid day key: ${key}`);
  return (
    Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) -
    assertOffset(offsetMinutes) * 60_000
  );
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
  if (!Number.isInteger(value) || value < 1)
    throw new Error(`${field} must be a positive integer`);
  return value;
}

function validateRule(rule: RecurrenceRule): void {
  assertPositiveInt(rule.interval, "interval");
  if (rule.count !== undefined) assertPositiveInt(rule.count, "count");
  if (rule.freq === "weekly") {
    if (rule.byWeekday.length === 0)
      throw new Error("byWeekday must not be empty");
    for (const d of rule.byWeekday) {
      if (!Number.isInteger(d) || d < 0 || d > 6)
        throw new Error(`byWeekday values must be 0..6, got ${d}`);
    }
    if (new Set(rule.byWeekday).size !== rule.byWeekday.length)
      throw new Error("byWeekday has duplicates");
  }
  if (rule.freq === "monthly" || rule.freq === "yearly") {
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
    }
  }
  if (rule.freq === "yearly" && rule.byMonth) {
    if (rule.byMonth.length === 0) throw new Error("byMonth must not be empty");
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
  validateRule(rule);
  if (!isValidWindow({ startTime: firstStartTime, endTime: firstEndTime })) {
    throw new Error("first window must satisfy start < end");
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
    if (
      !Number.isInteger(w.openMinute) ||
      !Number.isInteger(w.closeMinute) ||
      w.openMinute < 0 ||
      w.openMinute > 1439 ||
      w.closeMinute < 0 ||
      w.closeMinute > 1440
    ) {
      throw new Error(
        `Invalid opening window for weekday: ${JSON.stringify(w)}`,
      );
    }
    const effectiveClose =
      w.closeMinute <= w.openMinute ? w.closeMinute + 1440 : w.closeMinute;
    intervals.push({
      start: dayStart + w.openMinute * 60_000,
      end: dayStart + effectiveClose * 60_000,
    });
  }
  return intervals.sort((a, b) => a.start - b.start);
}

export function windowWithinOpeningHours(
  window: TimeWindow,
  hours: OpeningHours,
  offsetMinutes = DEFAULT_OFFSET_MINUTES,
): boolean {
  if (!isValidWindow(window)) return false;
  const dayStart = startOfDayWithOffset(window.startTime, offsetMinutes);
  // Check today's windows and yesterday's (for cross-midnight spillover).
  const intervals = [
    ...openingIntervalsForDay(dayStart - MS_PER_DAY, hours, offsetMinutes),
    ...openingIntervalsForDay(dayStart, hours, offsetMinutes),
  ];
  return intervals.some(
    (iv) => window.startTime >= iv.start && window.endTime <= iv.end,
  );
}

export function hasBlackoutOverlap(
  window: TimeWindow,
  blackoutDayKeys: ReadonlyArray<string>,
  offsetMinutes = DEFAULT_OFFSET_MINUTES,
): boolean {
  if (!isValidWindow(window)) return false;
  const blocked = new Set(blackoutDayKeys);
  if (blocked.size === 0) return false;
  let dayStart = startOfDayWithOffset(window.startTime, offsetMinutes);
  for (let i = 0; i < 3660 && dayStart < window.endTime; i++) {
    if (blocked.has(dayKeyWithOffset(dayStart + 1, offsetMinutes))) return true;
    dayStart += MS_PER_DAY;
  }
  return false;
}

export function bufferedWindow(
  window: TimeWindow,
  bufferMinutes: number,
): TimeWindow {
  if (!Number.isInteger(bufferMinutes) || bufferMinutes < 0) {
    throw new Error(
      `bufferMinutes must be a non-negative integer, got ${bufferMinutes}`,
    );
  }
  const ms = bufferMinutes * 60_000;
  return { startTime: window.startTime - ms, endTime: window.endTime + ms };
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
  const offset = args.offsetMinutes ?? DEFAULT_OFFSET_MINUTES;
  const reasons: AvailabilityReason[] = [];
  if (!isValidWindow(args.candidate))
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
  const probe = args.bufferMinutes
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
  const byOriginal = new Map<number, OccurrenceOverride>();
  for (const o of overrides) {
    if (byOriginal.has(o.originalStartTime)) {
      throw new Error(
        `duplicate override for occurrence at ${o.originalStartTime}`,
      );
    }
    if (o.replacement !== null && !isValidWindow(o.replacement)) {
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
  if (!isValidWindow(args.candidate))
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
  if (!Number.isFinite(args.durationMs) || args.durationMs <= 0) {
    throw new Error("durationMs must be positive");
  }
  const offset = args.offsetMinutes ?? DEFAULT_OFFSET_MINUTES;
  const capacity = args.capacityQuantity ?? 1;
  const quantified: ReadonlyArray<QuantifiedWindow> =
    args.quantifiedExisting ??
    args.existing.map((w) => ({ ...w, quantity: 1 }));
  const bufferMs = (args.bufferMinutes ?? 0) * 60_000;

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
      bufferMs > 0
        ? {
            startTime: candidate.startTime - bufferMs,
            endTime: candidate.endTime + bufferMs,
          }
        : candidate;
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
      if (n !== null && n > cursor) jumps.push(n);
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
        if (overlaps(probe, w)) jumps.push(w.endTime + bufferMs);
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
