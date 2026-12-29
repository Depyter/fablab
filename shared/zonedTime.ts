// IANA timezone arithmetic via Intl (environment-provided tzdata).
// Fixed-offset math lives in schedule.ts/labTime.ts; this module handles
// real zones with DST. Verified inside real Convex isolates 2026-12-20:
// full tzdata present (NY -300/-240 across DST, gap/overlap correct).
//
// Supported range / offset precision:
// - Wall years are astronomical years (year 0 = 1 BC, year -43 = 44 BC);
//   Intl BC era years are converted accordingly in wallPartsAt.
// - Minute-aligned UTC offsets are assumed (getTimezoneOffsetMinutes
//   rounds to whole minutes). Historical zones with sub-minute offsets
//   — pre-1972 local mean time such as Europe/London in 1840
//   (-00:01:15) or Africa/Monrovia in 1970 (-00:44:30) — may therefore
//   throw or misresolve instead of resolving exactly. That is an
//   accepted, documented limitation; minute-aligned (modern) dates are
//   unaffected.

import { isValidWindow, type TimeWindow } from "./availability";
import { type RecurrenceRule, validateRecurrenceRule } from "./schedule";

const MAX_DATE_MS = 8_640_000_000_000_000;

function assertZonedTimestamp(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_DATE_MS) {
    throw new Error(
      `${field} must be a finite safe-integer epoch-ms timestamp within Date range`,
    );
  }
  return value;
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonthFor(year: number, month: number): number {
  const days = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  const value = days[month - 1];
  if (value === undefined) throw new Error(`Invalid month: ${month}`);
  return value;
}

function utcDateAt(year: number, month: number, day: number): Date {
  const d = new Date(0);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCFullYear(year, month - 1, day);
  return d;
}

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
  const daysInMonth = [
    31,
    isLeapYear(wall.year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  const maxDay = daysInMonth[wall.month - 1] as number;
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

export interface WallTimeParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
}

const partsFormatters = new Map<string, Intl.DateTimeFormat>();
const MAX_PARTS_FORMATTERS = 256;

/** Test/observability hook: current formatter-cache entry count. */
export function zoneFormatterCacheSize(): number {
  return partsFormatters.size;
}

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = partsFormatters.get(timeZone);
  if (!f) {
    // Constructing the formatter throws for invalid zones, before
    // anything is cached, so invalid zones are never retained (and
    // re-throw on every call).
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
    // Bound the cache: evict oldest entries (Map insertion order) first.
    while (partsFormatters.size > MAX_PARTS_FORMATTERS) {
      const oldest = partsFormatters.keys().next().value;
      if (oldest === undefined) break;
      partsFormatters.delete(oldest);
    }
  }
  return f;
}

export function wallPartsAt(epochMs: number, timeZone: string): WallTimeParts {
  assertZonedTimestamp(epochMs, "epochMs");
  const parts = formatter(timeZone).formatToParts(new Date(epochMs));
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  const era = parts.find((p) => p.type === "era")?.value;
  // Intl reports BC years in BC/AD calendar numbering (1 BC is followed
  // by AD 1; there is no year 0). Convert BC year N to the astronomical
  // year 1 - N (1 BC -> 0, 44 BC -> -43) so year 0 / negative years
  // round-trip through the setUTCFullYear-based math below. AD stays.
  const year = era === "BC" || era === "BCE" ? 1 - get("year") : get("year");
  return {
    year,
    month: get("month"),
    day: get("day"),
    // Intl can emit hour "24" at midnight in some environments; normalize.
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/** UTC offset of `timeZone` at `epochMs`, in minutes (east positive). */
export function getTimezoneOffsetMinutes(
  epochMs: number,
  timeZone: string,
): number {
  assertZonedTimestamp(epochMs, "epochMs");
  const w = wallPartsAt(epochMs, timeZone);
  const wallAsUtc = wallAsUtcMs(w);
  const offset = Math.round(
    (wallAsUtc - Math.floor(epochMs / 1000) * 1000) / 60_000,
  );
  if (!Number.isFinite(offset)) {
    throw new Error(`Timezone offset is not finite for ${timeZone}`);
  }
  return offset;
}

function wallAsUtcMs(w: WallTimeParts): number {
  assertWallParts(w);
  // Explicit full-year set avoids Date.UTC's two-digit-year quirk.
  const dt = new Date(0);
  dt.setUTCHours(0, 0, 0, 0);
  dt.setUTCFullYear(w.year, w.month - 1, w.day);
  dt.setUTCHours(w.hour, w.minute, w.second, 0);
  return dt.getTime();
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

export interface WallTimeResult {
  epochMs: number;
  resolution: LocalTimeResolution;
}

/**
 * Convert a wall-clock time in `timeZone` to epoch ms.
 * - DST gap (nonexistent local time): with onGap:"reject" (default) throws;
 *   with "shift-forward" shifts forward by the gap duration, preserving the
 *   minutes past the gap start (e.g. 02:30 in a 02:00-03:00 gap -> 03:30),
 *   rather than returning the first valid instant after the gap.
 * - DST overlap (ambiguous): onAmbiguous "earlier" (default) picks the first
 *   occurrence, "later" the second, "reject" throws.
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
  assertZonedTimestamp(base, "wall time");

  // Collect every offset the zone has near this wall time, then keep the
  // candidate instants whose wall parts round-trip exactly. Offsets are
  // gathered by fixed-point iteration from several starting guesses
  // (offset-at-guess -> candidate = base - offset -> resample until stable),
  // plus offsets sampled 1h either side of every collected candidate. The
  // old fixed [-12h, +12h] sampling window missed the pre-transition offset
  // for +12/+13 zones, whose true candidate lies base-13h..base-14h away.
  const offsets = new Set<number>();
  const HOUR_MS = 3600_000;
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

  if (candidates.length === 1)
    return { epochMs: candidates[0] as number, resolution: "exact" };
  if (candidates.length > 1) {
    if (onAmbiguous === "reject") {
      throw new Error(
        `Ambiguous local time ${JSON.stringify(wall)} in ${timeZone} (DST overlap)`,
      );
    }
    return onAmbiguous === "later"
      ? {
          epochMs: candidates[candidates.length - 1] as number,
          resolution: "ambiguous-later",
        }
      : { epochMs: candidates[0] as number, resolution: "ambiguous-earlier" };
  }

  // No exact candidate: the wall time falls in a DST gap.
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
  const first = shifted[0];
  if (first === undefined)
    throw new Error(
      `Cannot resolve local time ${JSON.stringify(wall)} in ${timeZone}`,
    );
  return { epochMs: first, resolution: "gap-shifted" };
}

/**
 * Epoch ms of local midnight containing `epochMs` in `timeZone`
 * (gap-shifted if midnight is skipped).
 *
 * On days where DST springs forward at midnight (e.g. America/Santiago
 * or Pacific/Havana), local midnight does not exist: the day starts at
 * 01:00 local instead (a 23-hour day), via gap-shift-forward.
 * Containment still holds, but consumers must not assume the start
 * wall hour is 0 on such days.
 */
export function zonedDayStart(epochMs: number, timeZone: string): number {
  const w = wallPartsAt(epochMs, timeZone);
  return wallTimeToEpoch({ ...w, hour: 0, minute: 0, second: 0 }, timeZone, {
    onGap: "shift-forward",
    onAmbiguous: "earlier",
  }).epochMs;
}

/**
 * Calendar-day bounds [startMs, endMs) in `timeZone` for the day containing
 * `timestamp`. DST-aware: days can be 23/25 hours; a skipped midnight shifts
 * forward and consecutive days share the same boundary instant.
 */
export function zonedDayBounds(
  timeZone: string,
  timestamp: number,
): { startMs: number; endMs: number } {
  if (!Number.isSafeInteger(timestamp) || Math.abs(timestamp) > MAX_DATE_MS) {
    throw new Error(
      "timestamp must be a finite safe-integer epoch-ms timestamp within Date range",
    );
  }
  const w = wallPartsAt(timestamp, timeZone);
  const startMs = wallTimeToEpoch(
    { ...w, hour: 0, minute: 0, second: 0 },
    timeZone,
    { onGap: "shift-forward", onAmbiguous: "earlier" },
  ).epochMs;
  const nextDate = new Date(0);
  nextDate.setUTCHours(0, 0, 0, 0);
  nextDate.setUTCFullYear(w.year, w.month - 1, w.day + 1);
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

/**
 * Quiet-hours for an IANA zone: if `ts` is inside the local quiet window,
 * returns the instant the window ends (wall-clock anchored, DST-correct);
 * otherwise returns `ts`. Overnight windows wrap past midnight.
 */
export function applyQuietHoursZoned(
  ts: number,
  quiet: { startMinuteOfDay: number; endMinuteOfDay: number; timeZone: string },
): number {
  assertZonedTimestamp(ts, "ts");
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
  if (s === e) {
    throw new Error("quiet hours start and end minutes must differ");
  }
  const w = wallPartsAt(ts, quiet.timeZone);
  const minuteOfDay = w.hour * 60 + w.minute;
  const inQuiet =
    e > s
      ? minuteOfDay >= s && minuteOfDay < e
      : minuteOfDay >= s || minuteOfDay < e;
  if (!inQuiet) return ts;
  // utcDateAt (setUTCFullYear) avoids Date.UTC's 0-99 -> 1900s trap.
  const endDate = utcDateAt(w.year, w.month, w.day);
  if (!(e > s) && minuteOfDay >= s)
    endDate.setUTCDate(endDate.getUTCDate() + 1);

  // Resolve the quiet-hours end wall-clock time. During a DST fall-back
  // overlap the end wall time occurs twice; "earlier" may already be in the
  // past when `ts` lies in the second occurrence. Always pick the smallest
  // valid instant strictly after `ts` (and never return a past timestamp).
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
    const future = candidates.filter((c) => c > ts).sort((a, b) => a - b);
    if (future.length > 0) return future[0] as number;
  }
  // Defensive fallback for pathological tzdata: never go backwards.
  return ts + 1;
}

/**
 * Recurrence expansion anchored to wall-clock time in an IANA zone:
 * a 09:00 weekly event stays at 09:00 local across DST transitions.
 * Occurrences in a DST gap shift forward by the gap duration, preserving
 * the minutes past the gap start (see wallTimeToEpoch); ambiguous times
 * use the earlier instant, except that the first occurrence preserves
 * `firstStartTime` exactly when its generated wall equals the anchor wall
 * (so a later-fold anchor is kept, not reduced to the earlier fold).
 * Duration is anchored as elapsed time (`firstEndTime - firstStartTime`):
 * each occurrence ends `start + duration` in absolute ms, so an event
 * spanning a transition can end at a different wall time than its first
 * occurrence (e.g. daily 01:00-03:00 in America/New_York ends at 04:00
 * wall on the spring-forward day). `exdates` are epoch-ms occurrence
 * starts (post-conversion); an exdate equal to an occurrence start or to
 * that start minus the anchor's millisecond remainder also excludes it.
 * Semantics mirror expandRecurrence in schedule.ts (count before exdates).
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
  assertZonedTimestamp(firstStartTime, "firstStartTime");
  assertZonedTimestamp(firstEndTime, "firstEndTime");
  if (!isValidWindow({ startTime: firstStartTime, endTime: firstEndTime })) {
    throw new Error("first window must satisfy start < end");
  }
  // Share the exact rule validation with expandRecurrence (freq enum,
  // duplicates, non-empty byMonth/byMonthDay, finite until, positive
  // maxOccurrences) so both recurrence kernels fail closed identically.
  validateRecurrenceRule(rule);
  if (args.rangeStart !== undefined) {
    assertZonedTimestamp(args.rangeStart, "rangeStart");
  }
  if (args.rangeEndExclusive !== undefined) {
    assertZonedTimestamp(args.rangeEndExclusive, "rangeEndExclusive");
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
  const DAY = 86_400_000;
  const firstWall = wallPartsAt(firstStartTime, timeZone);
  const msRemainder = ((firstStartTime % 1000) + 1000) % 1000;
  const firstDayPseudo = utcDateAt(
    firstWall.year,
    firstWall.month,
    firstWall.day,
  ).getTime();
  const firstWeekStart =
    firstDayPseudo - new Date(firstDayPseudo).getUTCDay() * DAY;
  const firstMonthIndex = firstWall.year * 12 + (firstWall.month - 1);
  const exdates = new Set(rule.exdates ?? []);
  const seenStarts = new Set<number>();

  const matchesMonthDay = (pseudo: number, byMonthDay: number[]): boolean => {
    const d = new Date(pseudo);
    const day = d.getUTCDate();
    const daysInMonth = daysInMonthFor(d.getUTCFullYear(), d.getUTCMonth() + 1);
    return byMonthDay.some((x) =>
      x > 0 ? day === x : day === daysInMonth + x + 1,
    );
  };
  const matchesOrdinal = (
    pseudo: number,
    ordinals: Array<{ weekday: number; ordinal: number }> | undefined,
  ): boolean => {
    if (!ordinals?.length) return false;
    const d = new Date(pseudo);
    const weekday = d.getUTCDay();
    const day = d.getUTCDate();
    const daysInMonth = daysInMonthFor(d.getUTCFullYear(), d.getUTCMonth() + 1);
    return ordinals.some((o) =>
      o.weekday !== weekday
        ? false
        : o.ordinal > 0
          ? Math.ceil(day / 7) === o.ordinal
          : Math.floor((daysInMonth - day) / 7) + 1 === -o.ordinal,
    );
  };

  const results: TimeWindow[] = [];
  let generated = 0;
  let terminated = false;
  for (let dayIndex = 0; dayIndex <= 20_000; dayIndex++) {
    const pseudo = firstDayPseudo + dayIndex * DAY;
    if (rule.count !== undefined && generated >= rule.count) {
      terminated = true;
      break;
    }
    if (rule.until !== undefined && pseudo > rule.until + 2 * DAY) {
      terminated = true;
      break;
    }
    if (
      args.rangeEndExclusive !== undefined &&
      pseudo >= args.rangeEndExclusive + 2 * DAY
    ) {
      terminated = true;
      break;
    }
    const d = new Date(pseudo);
    let matches = false;
    if (rule.freq === "daily") {
      matches = dayIndex % rule.interval === 0;
    } else if (rule.freq === "weekly") {
      const weekday = d.getUTCDay();
      const weekIndex = Math.round(
        (pseudo - weekday * DAY - firstWeekStart) / (7 * DAY),
      );
      matches =
        rule.byWeekday.includes(weekday) && weekIndex % rule.interval === 0;
    } else if (rule.freq === "monthly") {
      const monthDiff =
        d.getUTCFullYear() * 12 + d.getUTCMonth() - firstMonthIndex;
      matches =
        monthDiff % rule.interval === 0 &&
        (matchesMonthDay(pseudo, rule.byMonthDay) ||
          matchesOrdinal(pseudo, rule.byWeekdayOrdinal));
    } else {
      const months = rule.byMonth ?? [firstWall.month];
      matches =
        (d.getUTCFullYear() - firstWall.year) % rule.interval === 0 &&
        months.includes(d.getUTCMonth() + 1) &&
        (matchesMonthDay(pseudo, rule.byMonthDay) ||
          matchesOrdinal(pseudo, rule.byWeekdayOrdinal));
    }
    if (!matches) continue;

    const generatedWall = {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: firstWall.hour,
      minute: firstWall.minute,
      second: firstWall.second,
    };
    // Fold-aware anchor: on the first day the generated wall is the anchor
    // wall itself, so preserve firstStartTime exactly. Recomputing it via
    // the earlier fold would silently drop a later-fold anchor (its epoch
    // is < firstStartTime) on the first occurrence.
    const epoch = sameWall(generatedWall, firstWall)
      ? firstStartTime
      : wallTimeToEpoch(generatedWall, timeZone, {
          onGap: "shift-forward",
          onAmbiguous: "earlier",
        }).epochMs + msRemainder;
    if (epoch < firstStartTime) continue;
    if (rule.until !== undefined && epoch > rule.until) {
      terminated = true;
      break;
    }
    // IANA zones can skip a wall date (e.g. Pacific/Apia 2011-12-30); the
    // gap-shifted epoch collides with the next day's slot. Dedupe by instant
    // so a collision never yields duplicate starts or consumes a count slot.
    if (seenStarts.has(epoch)) continue;
    seenStarts.add(epoch);
    generated++;
    // Tolerate millisecond trap: occurrences carry msRemainder, but an
    // exdate built from wallTimeToEpoch is second-precision (.000).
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
  results.sort((a, b) => a.startTime - b.startTime);
  return results;
}

export function zonedDayKey(epochMs: number, timeZone: string): string {
  const w = wallPartsAt(epochMs, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}
