// IANA timezone arithmetic via Intl (environment-provided tzdata).
// Fixed-offset math lives in schedule.ts/labTime.ts; this module handles
// DST. Offsets are minute-aligned; wall years are astronomical years.
import { isValidWindow, type TimeWindow } from "./availability";
import {
  assertEpochMs,
  daysInMonthFor,
  MS_PER_DAY,
  utcDateAt,
} from "./primitives";
import { type RecurrenceRule, validateRecurrenceRule } from "./schedule";
export type WallTimeParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};
function assertWallParts(wall: WallTimeParts): void {
  const fields: Array<[number, string]> = [
    [wall.year, "year"],
    [wall.month, "month"],
    [wall.day, "day"],
    [wall.hour, "hour"],
    [wall.minute, "minute"],
    [wall.second, "second"],
  ];
  for (const [value, name] of fields) {
    if (!Number.isInteger(value)) {
      throw new Error(`wall ${name} must be an integer, got ${value}`);
    }
  }
  if (Math.abs(wall.year) > 275_760) {
    throw new Error(`wall year out of range: ${wall.year}`);
  }
  if (wall.month < 1 || wall.month > 12) {
    throw new Error(`wall month must be 1..12, got ${wall.month}`);
  }
  const maxDay = daysInMonthFor(wall.year, wall.month);
  if (wall.day < 1 || wall.day > maxDay) {
    throw new Error(
      `wall day must be 1..${maxDay} for month ${wall.month}, got ${wall.day}`,
    );
  }
  if (wall.hour < 0 || wall.hour > 23) {
    throw new Error(`wall hour must be 0..23, got ${wall.hour}`);
  }
  if (wall.minute < 0 || wall.minute > 59) {
    throw new Error(`wall minute must be 0..59, got ${wall.minute}`);
  }
  if (wall.second < 0 || wall.second > 59) {
    throw new Error(`wall second must be 0..59, got ${wall.second}`);
  }
}
const partsFormatters = new Map<string, Intl.DateTimeFormat>();
const MAX_PARTS_FORMATTERS = 256;
export function zoneFormatterCacheSize(): number {
  return partsFormatters.size;
}
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = partsFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      era: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    partsFormatters.set(timeZone, f);
    while (partsFormatters.size > MAX_PARTS_FORMATTERS) {
      const oldest = partsFormatters.keys().next().value;
      if (oldest === undefined) break;
      partsFormatters.delete(oldest);
    }
  }
  return f;
}
export function wallPartsAt(epochMs: number, timeZone: string): WallTimeParts {
  assertEpochMs(epochMs, "epochMs");
  const parts = formatter(timeZone).formatToParts(new Date(epochMs));
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  const era = parts.find((p) => p.type === "era")?.value;
  // BC year N -> astronomical year 1 - N (1 BC -> 0).
  const year = era === "BC" || era === "BCE" ? 1 - get("year") : get("year");
  return {
    year,
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}
function wallAsUtcMs(w: WallTimeParts): number {
  assertWallParts(w);
  const dt = utcDateAt(w.year, w.month, w.day);
  dt.setUTCHours(w.hour, w.minute, w.second, 0);
  return dt.getTime();
}
export function getTimezoneOffsetMinutes(
  epochMs: number,
  timeZone: string,
): number {
  assertEpochMs(epochMs, "epochMs");
  const w = wallPartsAt(epochMs, timeZone);
  const offset = Math.round(
    (wallAsUtcMs(w) - Math.floor(epochMs / 1000) * 1000) / 60_000,
  );
  if (!Number.isFinite(offset)) {
    throw new Error(`Timezone offset is not finite for ${timeZone}`);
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
 * forward by the gap duration; overlaps pick earlier/later or reject.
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
  const base = wallAsUtcMs(wall);
  assertEpochMs(base, "wall time");
  const HOUR_MS = 3_600_000;
  const offsets = new Set<number>();
  for (const seed of [base - 14 * HOUR_MS, base, base + 12 * HOUR_MS]) {
    let guess = seed;
    const seenGuesses = new Set<number>();
    for (let iter = 0; iter < 6 && !seenGuesses.has(guess); iter++) {
      seenGuesses.add(guess);
      const off = getTimezoneOffsetMinutes(guess, timeZone);
      offsets.add(off);
      const candidate = base - off * 60_000;
      if (candidate === guess) break;
      guess = candidate;
    }
  }
  for (let pass = 0; pass < 3; pass++) {
    const sizeBefore = offsets.size;
    for (const off of [...offsets]) {
      const candidate = base - off * 60_000;
      offsets.add(getTimezoneOffsetMinutes(candidate - HOUR_MS, timeZone));
      offsets.add(getTimezoneOffsetMinutes(candidate + HOUR_MS, timeZone));
    }
    if (offsets.size === sizeBefore) break;
  }
  const candidates = [...offsets]
    .map((off) => base - off * 60_000)
    .filter((candidate) => sameWall(wallPartsAt(candidate, timeZone), wall))
    .sort((a, b) => a - b);
  const first = candidates[0];
  if (first !== undefined) {
    if (candidates.length === 1) return { epochMs: first, resolution: "exact" };
    if (onAmbiguous === "reject") {
      throw new Error(
        `Ambiguous local time ${JSON.stringify(wall)} in ${timeZone} (DST overlap)`,
      );
    }
    return onAmbiguous === "later"
      ? {
          epochMs: candidates[candidates.length - 1] ?? first,
          resolution: "ambiguous-later",
        }
      : { epochMs: first, resolution: "ambiguous-earlier" };
  }
  if (onGap === "reject") {
    throw new Error(
      `Nonexistent local time ${JSON.stringify(wall)} in ${timeZone} (DST gap)`,
    );
  }
  const shifted = [...offsets]
    .map((off) => base - off * 60_000)
    .filter(
      (candidate) => wallAsUtcMs(wallPartsAt(candidate, timeZone)) >= base,
    )
    .sort((a, b) => a - b);
  const firstShifted = shifted[0];
  if (firstShifted === undefined) {
    throw new Error(
      `Cannot resolve local time ${JSON.stringify(wall)} in ${timeZone}`,
    );
  }
  return { epochMs: firstShifted, resolution: "gap-shifted" };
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
  const w = wallPartsAt(timestamp, timeZone);
  const nextDate = utcDateAt(w.year, w.month, w.day + 1);
  const endMs = wallTimeToEpoch(
    {
      year: nextDate.getUTCFullYear(),
      month: nextDate.getUTCMonth() + 1,
      day: nextDate.getUTCDate(),
      hour: 0,
      minute: 0,
      second: 0,
    },
    timeZone,
    { onGap: "shift-forward", onAmbiguous: "earlier" },
  ).epochMs;
  return { startMs, endMs };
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
  // During fall-back overlaps, pick the smallest valid end strictly after `ts`.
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
      try {
        candidates.push(
          wallTimeToEpoch(wall, quiet.timeZone, {
            onGap: "shift-forward",
            onAmbiguous,
          }).epochMs,
        );
      } catch {
        // Ignore unresolvable candidate; the other resolution may work.
      }
    }
    const next = candidates.filter((c) => c > ts).sort((a, b) => a - b)[0];
    if (next !== undefined) return next;
  }
  return ts + 1;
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
    year: dateParts.year,
    month: dateParts.month,
    day: dateParts.day,
    hour: firstWall.hour,
    minute: firstWall.minute,
    second: firstWall.second,
  };
  // Preserve firstStartTime exactly on the anchor day (keeps later-fold anchors).
  return sameWall(generatedWall, firstWall)
    ? firstStartTime
    : wallTimeToEpoch(generatedWall, timeZone, {
        onGap: "shift-forward",
        onAmbiguous: "earlier",
      }).epochMs + msRemainder;
}
/**
 * Expand a recurrence anchored to wall-clock time in an IANA zone. Gaps shift
 * forward; ambiguous times use the earlier instant except the exact anchor.
 * Durations are elapsed time; exdates match occurrence starts (or start minus
 * the anchor millisecond remainder). Count applies before exdates.
 */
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
    // Zones can skip a wall date (Pacific/Apia 2011-12-30); dedupe collisions.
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
export function zonedDayKey(epochMs: number, timeZone: string): string {
  const w = wallPartsAt(epochMs, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}
