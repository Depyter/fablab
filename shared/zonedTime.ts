// IANA timezone arithmetic via Intl (environment-provided tzdata).
// Fixed-offset math lives in schedule.ts/labTime.ts; this module handles
// real zones with DST. Verified inside real Convex isolates 2026-12-20:
// full tzdata present (NY -300/-240 across DST, gap/overlap correct).

import { isValidWindow, type TimeWindow } from "./availability";
import type { RecurrenceRule } from "./schedule";

export interface WallTimeParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
}

const partsFormatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = partsFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    partsFormatters.set(timeZone, f);
  }
  return f;
}

export function wallPartsAt(epochMs: number, timeZone: string): WallTimeParts {
  const parts = formatter(timeZone).formatToParts(new Date(epochMs));
  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  return {
    year: get("year"),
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
  const w = wallPartsAt(epochMs, timeZone);
  const wallAsUtc = Date.UTC(
    w.year,
    w.month - 1,
    w.day,
    w.hour,
    w.minute,
    w.second,
  );
  return Math.round((wallAsUtc - Math.floor(epochMs / 1000) * 1000) / 60_000);
}

function wallAsUtcMs(w: WallTimeParts): number {
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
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
 *   with "shift-forward" returns the first valid instant after the gap.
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
  const onGap = options?.onGap ?? "reject";
  const onAmbiguous = options?.onAmbiguous ?? "earlier";
  const base = wallAsUtcMs(wall);

  // Collect every offset the zone has near this wall time, then keep the
  // candidate instants whose wall parts round-trip exactly.
  const offsets = new Set<number>();
  for (const deltaHours of [-12, -3, 0, 3, 12]) {
    offsets.add(
      getTimezoneOffsetMinutes(base + deltaHours * 3600_000, timeZone),
    );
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

/** Epoch ms of local midnight containing `epochMs` in `timeZone` (gap-shifted if midnight is skipped). */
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
  if (!Number.isFinite(timestamp)) {
    throw new Error("timestamp must be a finite epoch-ms number");
  }
  const w = wallPartsAt(timestamp, timeZone);
  const startMs = wallTimeToEpoch(
    { ...w, hour: 0, minute: 0, second: 0 },
    timeZone,
    { onGap: "shift-forward", onAmbiguous: "earlier" },
  ).epochMs;
  const nextDate = new Date(Date.UTC(w.year, w.month - 1, w.day + 1));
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
  const w = wallPartsAt(ts, quiet.timeZone);
  const minuteOfDay = w.hour * 60 + w.minute;
  const s = quiet.startMinuteOfDay;
  const e = quiet.endMinuteOfDay;
  const inQuiet =
    e > s
      ? minuteOfDay >= s && minuteOfDay < e
      : minuteOfDay >= s || minuteOfDay < e;
  if (!inQuiet) return ts;
  const endDate = new Date(Date.UTC(w.year, w.month - 1, w.day));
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
 * Occurrences in a DST gap shift forward; ambiguous times use the earlier
 * instant. `exdates` are epoch-ms occurrence starts (post-conversion).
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
  if (!isValidWindow({ startTime: firstStartTime, endTime: firstEndTime })) {
    throw new Error("first window must satisfy start < end");
  }
  if (!Number.isInteger(rule.interval) || rule.interval < 1) {
    throw new Error("interval must be a positive integer");
  }
  // Mirror schedule.ts validateRule (expandRecurrenceZoned is the public
  // zoned entry point, so it must reject malformed rules itself).
  if (
    rule.count !== undefined &&
    (!Number.isInteger(rule.count) || rule.count < 1)
  ) {
    throw new Error("count must be a positive integer");
  }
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
    if (rule.byMonthDay.length === 0 && !rule.byWeekdayOrdinal?.length) {
      throw new Error(
        "byMonthDay must not be empty (unless byWeekdayOrdinal is used)",
      );
    }
    for (const d of rule.byMonthDay) {
      if (!Number.isInteger(d) || d === 0 || d < -31 || d > 31) {
        throw new Error(
          `byMonthDay values must be in [-31..-1] or [1..31], got ${d}`,
        );
      }
    }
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
    for (const m of rule.byMonth) {
      if (!Number.isInteger(m) || m < 1 || m > 12)
        throw new Error(`byMonth values must be 1..12, got ${m}`);
    }
  }
  const maxOccurrences = args.maxOccurrences ?? 1000;
  const duration = firstEndTime - firstStartTime;
  const DAY = 86_400_000;
  const firstWall = wallPartsAt(firstStartTime, timeZone);
  const msRemainder = ((firstStartTime % 1000) + 1000) % 1000;
  const firstDayPseudo = Date.UTC(
    firstWall.year,
    firstWall.month - 1,
    firstWall.day,
  );
  const firstWeekStart =
    firstDayPseudo - new Date(firstDayPseudo).getUTCDay() * DAY;
  const firstMonthIndex = firstWall.year * 12 + (firstWall.month - 1);
  const exdates = new Set(rule.exdates ?? []);

  const matchesMonthDay = (pseudo: number, byMonthDay: number[]): boolean => {
    const d = new Date(pseudo);
    const day = d.getUTCDate();
    const daysInMonth = new Date(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
    ).getUTCDate();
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
    const daysInMonth = new Date(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
    ).getUTCDate();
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

    const epoch =
      wallTimeToEpoch(
        {
          year: d.getUTCFullYear(),
          month: d.getUTCMonth() + 1,
          day: d.getUTCDate(),
          hour: firstWall.hour,
          minute: firstWall.minute,
          second: firstWall.second,
        },
        timeZone,
        { onGap: "shift-forward", onAmbiguous: "earlier" },
      ).epochMs + msRemainder;
    if (epoch < firstStartTime) continue;
    if (rule.until !== undefined && epoch > rule.until) {
      terminated = true;
      break;
    }
    generated++;
    if (exdates.has(epoch)) continue;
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
  return results;
}

export function zonedDayKey(epochMs: number, timeZone: string): string {
  const w = wallPartsAt(epochMs, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}
