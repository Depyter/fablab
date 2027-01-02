// Timezone-aware wall-clock helpers built on @date-fns/tz + date-fns.
import { TZDate, tzOffset } from "@date-fns/tz";
import { addDays } from "date-fns/addDays";
import { startOfDay } from "date-fns/startOfDay";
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

function assertValidTimeZone(timeZone: string): void {
  if (!Number.isFinite(tzOffset(timeZone, new Date(0)))) {
    throw new RangeError(`Invalid time zone: ${timeZone}`);
  }
}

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

export function wallPartsAt(epochMs: number, timeZone: string): WallTimeParts {
  assertEpochMs(epochMs, "epochMs");
  const date = new TZDate(epochMs, timeZone);
  if (!Number.isFinite(date.getTime())) {
    throw new RangeError(`Invalid time zone: ${timeZone}`);
  }
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
  };
}

/** Convert a wall-clock time to epoch ms. Gaps reject by default or shift forward. */
export function wallTimeToEpoch(
  wall: WallTimeParts,
  timeZone: string,
  options?: { onGap?: "reject" | "shift-forward" },
): number {
  const onGap: unknown = options?.onGap ?? "reject";
  if (onGap !== "reject" && onGap !== "shift-forward") {
    throw new Error(`Invalid onGap option: ${String(onGap)}`);
  }
  assertWallParts(wall);
  assertValidTimeZone(timeZone);
  const date = zonedWallDate(wall, timeZone);
  let epochMs = date.getTime();
  if (wall.year >= 0 && wall.year <= 99) {
    // Date/TZDate constructors map years 0..99 to 1900..1999; resolve the
    // early-year wall time against its UTC base and fractional-minute offset.
    const base = new Date(0);
    base.setUTCFullYear(wall.year, wall.month - 1, wall.day);
    base.setUTCHours(wall.hour, wall.minute, wall.second, 0);
    const baseMs = base.getTime();
    const first = baseMs - tzOffset(timeZone, new Date(baseMs)) * 60_000;
    epochMs = baseMs - tzOffset(timeZone, new Date(first)) * 60_000;
  }
  if (!Number.isFinite(epochMs)) {
    throw new Error(
      `Cannot resolve local time ${JSON.stringify(wall)} in ${timeZone}`,
    );
  }
  if (onGap === "reject" && !sameWall(wallPartsAt(epochMs, timeZone), wall)) {
    throw new Error(
      `Nonexistent local time ${JSON.stringify(wall)} in ${timeZone} (DST gap)`,
    );
  }
  return epochMs;
}

/** Calendar-day bounds [startMs, endMs) in `timeZone` (23/25-hour days possible). */
export function zonedDayBounds(
  timeZone: string,
  timestamp: number,
): { startMs: number; endMs: number } {
  assertEpochMs(timestamp, "timestamp");
  assertValidTimeZone(timeZone);
  const date = new TZDate(timestamp, timeZone);
  return {
    startMs: startOfDay(date).getTime(),
    endMs: startOfDay(addDays(date, 1)).getTime(),
  };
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
  const { startMinuteOfDay: s, endMinuteOfDay: e, timeZone } = quiet;
  if (s === e) throw new Error("quiet hours start and end minutes must differ");
  assertValidTimeZone(timeZone);
  const cur = new TZDate(ts, timeZone);
  const minuteOfDay = cur.getHours() * 60 + cur.getMinutes();
  const inQuiet =
    e > s
      ? minuteOfDay >= s && minuteOfDay < e
      : minuteOfDay >= s || minuteOfDay < e;
  if (!inQuiet) return ts;
  const targetDay = !(e > s) && minuteOfDay >= s ? addDays(cur, 1) : cur;
  const endHour = Math.floor(e / 60);
  const endMin = e % 60;
  let out = new TZDate(
    targetDay.getFullYear(),
    targetDay.getMonth(),
    targetDay.getDate(),
    endHour,
    endMin,
    0,
    timeZone,
  ).getTime();
  if (out <= ts) {
    // Fall-back overlap: earlier fold already passed; advance by the DST offset drop.
    const diffMs =
      (tzOffset(timeZone, new Date(out)) - tzOffset(timeZone, new Date(ts))) *
      60_000;
    if (diffMs > 0 && out + diffMs > ts) {
      out += diffMs;
    } else {
      const next = addDays(targetDay, 1);
      out = new TZDate(
        next.getFullYear(),
        next.getMonth(),
        next.getDate(),
        endHour,
        endMin,
        0,
        timeZone,
      ).getTime();
    }
  }
  return out > ts ? out : ts + 1;
}

// ---------------------------------------------------------------------------
// Recurrence rules and expansion
// ---------------------------------------------------------------------------
export type RecurrenceRule =
  | { freq: "daily"; interval: number; count?: number; until?: number }
  | {
      freq: "weekly";
      interval: number;
      byWeekday: number[];
      count?: number;
      until?: number;
    }
  | {
      freq: "monthly" | "yearly";
      interval: number;
      byMonthDay: number[];
      count?: number;
      until?: number;
    };

function assertPositiveInt(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive integer`);
  }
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
  if (new Set(values).size !== values.length) {
    throw new Error(`${field} has duplicates`);
  }
}

function validateRecurrenceRule(rule: RecurrenceRule): void {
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
  if (rule.freq === "weekly") {
    if (!Array.isArray(rule.byWeekday) || rule.byWeekday.length === 0) {
      throw new Error("byWeekday must not be empty");
    }
    assertUniqueInRange(
      rule.byWeekday,
      "byWeekday",
      "0..6",
      (v) => v >= 0 && v <= 6,
    );
  }
  if (rule.freq === "monthly" || rule.freq === "yearly") {
    if (!Array.isArray(rule.byMonthDay) || rule.byMonthDay.length === 0) {
      throw new Error("byMonthDay must not be empty");
    }
    assertUniqueInRange(
      rule.byMonthDay,
      "byMonthDay",
      "in [-31..-1] or [1..31]",
      (v) => (v >= -31 && v <= -1) || (v >= 1 && v <= 31),
    );
  }
}

function matchesMonthDay(d: Date, byMonthDay: ReadonlyArray<number>): boolean {
  const day = d.getUTCDate();
  const daysInMonth = daysInMonthFor(d.getUTCFullYear(), d.getUTCMonth() + 1);
  return byMonthDay.some((x) =>
    x > 0 ? day === x : day === daysInMonth + x + 1,
  );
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
  if (args.rangeEndExclusive !== undefined) {
    assertEpochMs(args.rangeEndExclusive, "rangeEndExclusive");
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
  const firstWall = wallPartsAt(firstStartTime, timeZone);
  const msRemainder = ((firstStartTime % 1000) + 1000) % 1000;
  const firstDate = utcDateAt(firstWall.year, firstWall.month, firstWall.day);
  const firstDayPseudo = firstDate.getTime();
  const firstWeekStart = firstDayPseudo - firstDate.getUTCDay() * MS_PER_DAY;
  const firstMonthIndex = firstWall.year * 12 + (firstWall.month - 1);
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
    const d = new Date(pseudo);
    const matches =
      rule.freq === "daily"
        ? dayIndex % rule.interval === 0
        : rule.freq === "weekly"
          ? rule.byWeekday.includes(d.getUTCDay()) &&
            Math.round(
              (pseudo - d.getUTCDay() * MS_PER_DAY - firstWeekStart) /
                (7 * MS_PER_DAY),
            ) %
              rule.interval ===
              0
          : rule.freq === "monthly"
            ? (d.getUTCFullYear() * 12 + d.getUTCMonth() - firstMonthIndex) %
                rule.interval ===
                0 && matchesMonthDay(d, rule.byMonthDay)
            : (d.getUTCFullYear() - firstWall.year) % rule.interval === 0 &&
              d.getUTCMonth() + 1 === firstWall.month &&
              matchesMonthDay(d, rule.byMonthDay);
    if (!matches) continue;
    const generatedWall: WallTimeParts = {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: firstWall.hour,
      minute: firstWall.minute,
      second: firstWall.second,
    };
    const epoch = sameWall(generatedWall, firstWall)
      ? firstStartTime
      : wallTimeToEpoch(generatedWall, timeZone, { onGap: "shift-forward" }) +
        msRemainder;
    if (epoch < firstStartTime) continue;
    if (rule.until !== undefined && epoch > rule.until) {
      terminated = true;
      break;
    }
    if (seenStarts.has(epoch)) continue;
    seenStarts.add(epoch);
    generated++;
    const occ = { startTime: epoch, endTime: epoch + duration };
    if (args.rangeStart !== undefined && occ.endTime <= args.rangeStart)
      continue;
    if (
      args.rangeEndExclusive !== undefined &&
      occ.startTime >= args.rangeEndExclusive
    ) {
      continue;
    }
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
