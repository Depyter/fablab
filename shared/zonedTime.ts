// Timezone-aware wall-clock helpers built on @date-fns/tz + date-fns.
import { TZDate, tzOffset } from "@date-fns/tz";
import { addDays } from "date-fns/addDays";
import { format } from "date-fns/format";
import { isValidWindow, type TimeWindow } from "./availability";
import {
  assertEpochMs,
  daysInMonthFor,
  MS_PER_DAY,
  utcDateAt,
} from "./primitives";

export type WallTimeParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

function assertWallParts(w: WallTimeParts): void {
  const fields: Array<[number, string]> = [
    [w.year, "year"],
    [w.month, "month"],
    [w.day, "day"],
    [w.hour, "hour"],
    [w.minute, "minute"],
    [w.second, "second"],
  ];
  for (const [value, name] of fields) {
    if (!Number.isInteger(value)) {
      throw new Error(`wall ${name} must be an integer, got ${value}`);
    }
  }
  if (w.month < 1 || w.month > 12) {
    throw new Error(`wall month must be 1..12, got ${w.month}`);
  }
  const maxDay = daysInMonthFor(w.year, w.month);
  if (w.day < 1 || w.day > maxDay) {
    throw new Error(
      `wall day must be 1..${maxDay} for month ${w.month}, got ${w.day}`,
    );
  }
  if (w.hour < 0 || w.hour > 23) {
    throw new Error(`wall hour must be 0..23, got ${w.hour}`);
  }
  if (w.minute < 0 || w.minute > 59) {
    throw new Error(`wall minute must be 0..59, got ${w.minute}`);
  }
  if (w.second < 0 || w.second > 59) {
    throw new Error(`wall second must be 0..59, got ${w.second}`);
  }
}

function zonedWallDate(wall: WallTimeParts, timeZone: string): TZDate {
  const date = new TZDate(0, timeZone);
  date.setFullYear(wall.year, wall.month - 1, wall.day);
  date.setHours(wall.hour, wall.minute, wall.second, 0);
  return date;
}

export function wallPartsAt(epochMs: number, timeZone: string): WallTimeParts {
  assertEpochMs(epochMs, "epochMs");
  const date = new TZDate(epochMs, timeZone);
  const parts: WallTimeParts = {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
  };
  if (
    !Number.isFinite(date.getTime()) ||
    Object.values(parts).some((value) => !Number.isFinite(value))
  ) {
    throw new RangeError(`Invalid time zone: ${timeZone}`);
  }
  return parts;
}

export function getTimezoneOffsetMinutes(
  epochMs: number,
  timeZone: string,
): number {
  assertEpochMs(epochMs, "epochMs");
  const offset = tzOffset(timeZone, new Date(epochMs));
  if (!Number.isFinite(offset)) {
    throw new RangeError(`Invalid time zone: ${timeZone}`);
  }
  return offset;
}

function sameWall(a: WallTimeParts, b: WallTimeParts): boolean {
  return (
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.second === b.second
  );
}

export type LocalTimeResolution =
  "exact" | "ambiguous-earlier" | "ambiguous-later" | "gap-shifted";
export type WallTimeResult = {
  epochMs: number;
  resolution: LocalTimeResolution;
};

/**
 * Convert a wall-clock time to epoch ms. Gaps reject by default or shift
 * forward; overlaps pick earlier/later or reject.
 */
export function wallTimeToEpoch(
  wall: WallTimeParts,
  timeZone: string,
  options?: {
    onGap?: "reject" | "shift-forward";
    onAmbiguous?: "earlier" | "later" | "reject";
  },
): WallTimeResult {
  const onGap: unknown = options?.onGap ?? "reject";
  if (onGap !== "reject" && onGap !== "shift-forward") {
    throw new Error(`Invalid onGap option: ${String(onGap)}`);
  }
  const onAmbiguous: unknown = options?.onAmbiguous ?? "earlier";
  if (
    onAmbiguous !== "earlier" &&
    onAmbiguous !== "later" &&
    onAmbiguous !== "reject"
  ) {
    throw new Error(`Invalid onAmbiguous option: ${String(onAmbiguous)}`);
  }
  assertWallParts(wall);
  if (!Number.isFinite(tzOffset(timeZone, new Date(0)))) {
    throw new RangeError(`Invalid time zone: ${timeZone}`);
  }
  let base = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second,
    0,
  );
  if (wall.year >= 0 && wall.year <= 99) {
    const d = new Date(0);
    d.setUTCFullYear(wall.year, wall.month - 1, wall.day);
    d.setUTCHours(wall.hour, wall.minute, wall.second, 0);
    base = d.getTime();
    assertEpochMs(base, "wall time");
  }
  const candidates: number[] = [];
  for (const delta of [-2, -1, 0, 1, 2]) {
    const offset = tzOffset(timeZone, new Date(base + delta * MS_PER_DAY));
    const candidate = base - offset * 60_000;
    if (
      sameWall(wallPartsAt(candidate, timeZone), wall) &&
      !candidates.includes(candidate)
    ) {
      candidates.push(candidate);
    }
  }
  candidates.sort((a, b) => a - b);
  if (candidates.length === 1) {
    return { epochMs: candidates[0] as number, resolution: "exact" };
  }
  if (candidates.length > 1) {
    if (onAmbiguous === "reject") {
      throw new Error(
        `Ambiguous local time ${JSON.stringify(wall)} in ${timeZone} (DST overlap)`,
      );
    }
    return {
      epochMs:
        onAmbiguous === "later"
          ? (candidates[candidates.length - 1] as number)
          : (candidates[0] as number),
      resolution:
        onAmbiguous === "later" ? "ambiguous-later" : "ambiguous-earlier",
    };
  }
  if (onGap === "reject") {
    throw new Error(
      `Nonexistent local time ${JSON.stringify(wall)} in ${timeZone} (DST gap)`,
    );
  }
  const epochMs = zonedWallDate(wall, timeZone).getTime();
  if (!Number.isFinite(epochMs)) {
    throw new Error(
      `Cannot resolve local time ${JSON.stringify(wall)} in ${timeZone}`,
    );
  }
  return { epochMs, resolution: "gap-shifted" };
}

/** Local midnight containing `epochMs` (gap-shifted if midnight is skipped). */
export function zonedDayStart(epochMs: number, timeZone: string): number {
  const w = wallPartsAt(epochMs, timeZone);
  return wallTimeToEpoch({ ...w, hour: 0, minute: 0, second: 0 }, timeZone, {
    onGap: "shift-forward",
    onAmbiguous: "earlier",
  }).epochMs;
}

/** Calendar-day bounds [startMs, endMs) in `timeZone` (23/25-hour days possible). */
export function zonedDayBounds(
  timeZone: string,
  timestamp: number,
): { startMs: number; endMs: number } {
  assertEpochMs(timestamp, "timestamp");
  const startMs = zonedDayStart(timestamp, timeZone);
  const next = addDays(new TZDate(timestamp, timeZone), 1);
  const endMs = wallTimeToEpoch(
    {
      year: next.getFullYear(),
      month: next.getMonth() + 1,
      day: next.getDate(),
      hour: 0,
      minute: 0,
      second: 0,
    },
    timeZone,
    { onGap: "shift-forward", onAmbiguous: "earlier" },
  ).epochMs;
  return { startMs, endMs };
}

export function zonedDayKey(epochMs: number, timeZone: string): string {
  assertEpochMs(epochMs, "epochMs");
  return format(new TZDate(epochMs, timeZone), "yyyy-MM-dd");
}

/** If `ts` is inside local quiet hours, return the window end; else return `ts`. */
export function applyQuietHoursZoned(
  ts: number,
  quiet: { startMinuteOfDay: number; endMinuteOfDay: number; timeZone: string },
): number {
  assertEpochMs(ts, "ts");
  if (
    !Number.isInteger(quiet.startMinuteOfDay) ||
    quiet.startMinuteOfDay < 0 ||
    quiet.startMinuteOfDay > 1439 ||
    !Number.isInteger(quiet.endMinuteOfDay) ||
    quiet.endMinuteOfDay < 0 ||
    quiet.endMinuteOfDay > 1439
  ) {
    throw new Error("quiet hours minutes must be integers in [0, 1439]");
  }
  const s = quiet.startMinuteOfDay;
  const e = quiet.endMinuteOfDay;
  if (s === e) throw new Error("quiet hours start and end minutes must differ");
  const w = wallPartsAt(ts, quiet.timeZone);
  const minuteOfDay = w.hour * 60 + w.minute;
  const inQuiet =
    e > s
      ? minuteOfDay >= s && minuteOfDay < e
      : minuteOfDay >= s || minuteOfDay < e;
  if (!inQuiet) return ts;
  const endDate = utcDateAt(w.year, w.month, w.day);
  if (!(e > s) && minuteOfDay >= s)
    endDate.setUTCDate(endDate.getUTCDate() + 1);
  for (let dayOffset = 0; dayOffset <= 3; dayOffset++) {
    const date = new Date(endDate);
    date.setUTCDate(date.getUTCDate() + dayOffset);
    const wall = {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: Math.floor(e / 60),
      minute: e % 60,
      second: 0,
    };
    const candidates: number[] = [];
    for (const onAmbiguous of ["earlier", "later"] as const) {
      const next = wallTimeToEpoch(wall, quiet.timeZone, {
        onGap: "shift-forward",
        onAmbiguous,
      }).epochMs;
      if (next > ts && !candidates.includes(next)) candidates.push(next);
    }
    candidates.sort((a, b) => a - b);
    if (candidates[0] !== undefined) return candidates[0];
  }
  return ts + 1;
}

// ---------------------------------------------------------------------------
// Recurrence rules and expansion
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
      byWeekdayOrdinal?: Array<{ weekday: number; ordinal: number }>;
      count?: number;
      until?: number;
      exdates?: number[];
    }
  | {
      freq: "yearly";
      interval: number;
      byMonth?: number[];
      byMonthDay: number[];
      byWeekdayOrdinal?: Array<{ weekday: number; ordinal: number }>;
      count?: number;
      until?: number;
      exdates?: number[];
    };

function assertPositiveInt(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive integer`);
  }
  return value;
}
function assertUniqueInRange(
  values: ReadonlyArray<number>,
  field: string,
  rangeDescription: string,
  inRange: (value: number) => boolean,
): void {
  for (const value of values) {
    if (!Number.isInteger(value) || !inRange(value)) {
      throw new Error(
        `${field} values must be ${rangeDescription}, got ${value}`,
      );
    }
  }
  if (new Set(values).size !== values.length)
    throw new Error(`${field} has duplicates`);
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
    assertEpochMs(
      rule.until,
      "until",
      "until must be a finite safe-integer timestamp within Date range",
    );
  }
  if (rule.exdates !== undefined) {
    if (!Array.isArray(rule.exdates))
      throw new Error("exdates must be an array of timestamps");
    for (const exdate of rule.exdates) {
      assertEpochMs(
        exdate,
        "exdates",
        "exdates must contain safe-integer timestamps",
      );
    }
  }
  if (rule.freq === "weekly") {
    if (!Array.isArray(rule.byWeekday) || rule.byWeekday.length === 0)
      throw new Error("byWeekday must not be empty");
    assertUniqueInRange(
      rule.byWeekday,
      "byWeekday",
      "0..6",
      (v) => v >= 0 && v <= 6,
    );
  }
  if (rule.freq === "monthly" || rule.freq === "yearly") {
    if (!Array.isArray(rule.byMonthDay))
      throw new Error("byMonthDay must be an array");
    if (rule.byMonthDay.length === 0 && !rule.byWeekdayOrdinal?.length) {
      throw new Error(
        "byMonthDay must not be empty (unless byWeekdayOrdinal is used)",
      );
    }
    assertUniqueInRange(
      rule.byMonthDay,
      "byMonthDay",
      "in [-31..-1] or [1..31]",
      (v) => (v >= -31 && v <= -1) || (v >= 1 && v <= 31),
    );
    if (
      rule.byWeekdayOrdinal !== undefined &&
      !Array.isArray(rule.byWeekdayOrdinal)
    ) {
      throw new Error("byWeekdayOrdinal must be an array");
    }
    const seen = new Set<string>();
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
      if (seen.has(key)) throw new Error("byWeekdayOrdinal has duplicates");
      seen.add(key);
    }
  }
  if (rule.freq === "yearly" && rule.byMonth) {
    if (!Array.isArray(rule.byMonth) || rule.byMonth.length === 0)
      throw new Error("byMonth must not be empty");
    assertUniqueInRange(
      rule.byMonth,
      "byMonth",
      "1..12",
      (v) => v >= 1 && v <= 12,
    );
  }
}

type RecurrenceGrid = {
  firstWeekStart: number;
  firstMonthIndex: number;
  firstWall: WallTimeParts;
};
function matchesMonthDay(
  pseudo: number,
  byMonthDay: ReadonlyArray<number>,
): boolean {
  const d = new Date(pseudo);
  const day = d.getUTCDate();
  const daysInMonth = daysInMonthFor(d.getUTCFullYear(), d.getUTCMonth() + 1);
  return byMonthDay.some((x) =>
    x > 0 ? day === x : day === daysInMonth + x + 1,
  );
}
function matchesOrdinal(
  pseudo: number,
  ordinals: ReadonlyArray<{ weekday: number; ordinal: number }> | undefined,
): boolean {
  if (!ordinals?.length) return false;
  const d = new Date(pseudo);
  const weekday = d.getUTCDay();
  const day = d.getUTCDate();
  const daysInMonth = daysInMonthFor(d.getUTCFullYear(), d.getUTCMonth() + 1);
  return ordinals.some(
    (o) =>
      o.weekday === weekday &&
      (o.ordinal > 0
        ? Math.ceil(day / 7) === o.ordinal
        : Math.floor((daysInMonth - day) / 7) + 1 === -o.ordinal),
  );
}
function matchesRecurrenceDay(
  rule: RecurrenceRule,
  pseudo: number,
  dayIndex: number,
  grid: RecurrenceGrid,
): boolean {
  if (rule.freq === "daily") return dayIndex % rule.interval === 0;
  const d = new Date(pseudo);
  if (rule.freq === "weekly") {
    const weekday = d.getUTCDay();
    const weekIndex = Math.round(
      (pseudo - weekday * MS_PER_DAY - grid.firstWeekStart) / (7 * MS_PER_DAY),
    );
    return rule.byWeekday.includes(weekday) && weekIndex % rule.interval === 0;
  }
  const matchesDay =
    matchesMonthDay(pseudo, rule.byMonthDay) ||
    matchesOrdinal(pseudo, rule.byWeekdayOrdinal);
  if (rule.freq === "monthly") {
    const monthDiff =
      d.getUTCFullYear() * 12 + d.getUTCMonth() - grid.firstMonthIndex;
    return monthDiff % rule.interval === 0 && matchesDay;
  }
  const months = rule.byMonth ?? [grid.firstWall.month];
  return (
    (d.getUTCFullYear() - grid.firstWall.year) % rule.interval === 0 &&
    months.includes(d.getUTCMonth() + 1) &&
    matchesDay
  );
}
function resolveOccurrenceStart(
  dateParts: { year: number; month: number; day: number },
  firstWall: WallTimeParts,
  firstStartTime: number,
  msRemainder: number,
  timeZone: string,
): number {
  const generatedWall = {
    ...dateParts,
    hour: firstWall.hour,
    minute: firstWall.minute,
    second: firstWall.second,
  };
  return sameWall(generatedWall, firstWall)
    ? firstStartTime
    : wallTimeToEpoch(generatedWall, timeZone, {
        onGap: "shift-forward",
        onAmbiguous: "earlier",
      }).epochMs + msRemainder;
}
export function expandRecurrenceZoned(args: {
  rule: RecurrenceRule;
  firstStartTime: number;
  firstEndTime: number;
  timeZone: string;
  rangeStart?: number;
  rangeEndExclusive?: number;
  maxOccurrences?: number;
}): TimeWindow[] {
  const { rule, firstStartTime, firstEndTime, timeZone } = args;
  assertEpochMs(firstStartTime, "firstStartTime");
  assertEpochMs(firstEndTime, "firstEndTime");
  if (!isValidWindow({ startTime: firstStartTime, endTime: firstEndTime })) {
    throw new Error("first window must satisfy start < end");
  }
  validateRecurrenceRule(rule);
  if (args.rangeStart !== undefined)
    assertEpochMs(args.rangeStart, "rangeStart");
  if (args.rangeEndExclusive !== undefined)
    assertEpochMs(args.rangeEndExclusive, "rangeEndExclusive");
  if (
    args.rangeStart !== undefined &&
    args.rangeEndExclusive !== undefined &&
    args.rangeStart >= args.rangeEndExclusive
  ) {
    throw new Error("rangeStart must be before rangeEndExclusive");
  }
  const maxOccurrences = args.maxOccurrences ?? 1000;
  if (!Number.isSafeInteger(maxOccurrences) || maxOccurrences < 1) {
    throw new Error("maxOccurrences must be a positive integer");
  }
  const duration = firstEndTime - firstStartTime;
  const firstWall = wallPartsAt(firstStartTime, timeZone);
  const msRemainder = ((firstStartTime % 1000) + 1000) % 1000;
  const firstDate = utcDateAt(firstWall.year, firstWall.month, firstWall.day);
  const firstDayPseudo = firstDate.getTime();
  const grid: RecurrenceGrid = {
    firstWeekStart: firstDayPseudo - firstDate.getUTCDay() * MS_PER_DAY,
    firstMonthIndex: firstWall.year * 12 + (firstWall.month - 1),
    firstWall,
  };
  const exdates = new Set(rule.exdates ?? []);
  const seenStarts = new Set<number>();
  const results: TimeWindow[] = [];
  let generated = 0;
  let terminated = false;
  for (let dayIndex = 0; dayIndex <= 20_000; dayIndex++) {
    const pseudo = firstDayPseudo + dayIndex * MS_PER_DAY;
    if (rule.count !== undefined && generated >= rule.count) {
      terminated = true;
      break;
    }
    if (rule.until !== undefined && pseudo > rule.until + 2 * MS_PER_DAY) {
      terminated = true;
      break;
    }
    if (
      args.rangeEndExclusive !== undefined &&
      pseudo >= args.rangeEndExclusive + 2 * MS_PER_DAY
    ) {
      terminated = true;
      break;
    }
    if (!matchesRecurrenceDay(rule, pseudo, dayIndex, grid)) continue;
    const d = new Date(pseudo);
    const epoch = resolveOccurrenceStart(
      {
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
      },
      firstWall,
      firstStartTime,
      msRemainder,
      timeZone,
    );
    if (epoch < firstStartTime) continue;
    if (rule.until !== undefined && epoch > rule.until) {
      terminated = true;
      break;
    }
    if (seenStarts.has(epoch)) continue;
    seenStarts.add(epoch);
    generated++;
    if (exdates.has(epoch) || exdates.has(epoch - msRemainder)) continue;
    const occ = { startTime: epoch, endTime: epoch + duration };
    if (args.rangeStart !== undefined && occ.endTime <= args.rangeStart)
      continue;
    if (
      args.rangeEndExclusive !== undefined &&
      occ.startTime >= args.rangeEndExclusive
    )
      continue;
    results.push(occ);
    if (results.length > maxOccurrences) {
      throw new Error(`Recurrence exceeds maxOccurrences (${maxOccurrences})`);
    }
  }
  if (!terminated) {
    throw new Error(
      "Recurrence horizon exceeded (20,000 days) — supply count, until, or rangeEndExclusive",
    );
  }
  return results.sort((a, b) => a.startTime - b.startTime);
}
