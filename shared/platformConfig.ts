// Pure platform-config primitives: layered config resolution, deterministic
// feature-flag rollout bucketing, quota checks, slug generation, and a
// 5-field cron next-run calculator (fixed-offset local time).

// ---------------------------------------------------------------------------
// Layered config: later layers win; plain objects merge recursively,
// arrays and scalars replace, null deletes the key, undefined is ignored.
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Deep-clone plain data (arrays/objects) so resolved config never aliases caller objects. */
function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype")
        continue;
      out[k] = cloneValue(v);
    }
    return out;
  }
  return value;
}

export function resolveConfig<T extends Record<string, unknown>>(
  ...layers: Array<unknown>
): T {
  const out: Record<string, unknown> = {};
  const apply = (target: Record<string, unknown>, layer: unknown) => {
    if (!isPlainObject(layer)) return;
    for (const [key, value] of Object.entries(layer)) {
      // Block prototype-pollution vectors from untrusted config layers.
      if (key === "__proto__" || key === "constructor" || key === "prototype")
        continue;
      if (value === undefined) continue;
      if (value === null) {
        delete target[key];
      } else if (isPlainObject(value) && isPlainObject(target[key])) {
        apply(target[key] as Record<string, unknown>, value);
      } else if (isPlainObject(value)) {
        target[key] = {};
        apply(target[key] as Record<string, unknown>, value);
      } else {
        target[key] = cloneValue(value);
      }
    }
  };
  for (const layer of layers) apply(out, layer);
  return out as T;
}

// ---------------------------------------------------------------------------
// Feature flags with deterministic percentage rollout
// ---------------------------------------------------------------------------

export interface FeatureFlag {
  enabled: boolean;
  /** 0..10000 basis points of subjects get the flag on. */
  rolloutBp?: number;
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** Stable bucket in [0, 10000) for a subject key — same subject, same bucket, every call. */
export function rolloutBucket(subjectKey: string): number {
  return fnv1a(subjectKey) % 10_000;
}

export function isFeatureEnabled(
  flags: Record<string, FeatureFlag>,
  flagName: string,
  subjectKey: string,
): boolean {
  const flag = flags[flagName];
  if (!flag?.enabled) return false;
  const bp = flag.rolloutBp ?? 10_000;
  if (!Number.isInteger(bp) || bp < 0 || bp > 10_000)
    throw new Error(`rolloutBp must be in [0,10000]`);
  if (bp <= 0) return false;
  if (bp >= 10_000) return true;
  return rolloutBucket(`${flagName}:${subjectKey}`) < bp;
}

// ---------------------------------------------------------------------------
// Quotas
// ---------------------------------------------------------------------------

export function checkQuota(args: {
  limit: number;
  used: number;
  additional?: number;
}): { allowed: boolean; remaining: number; reason?: "quota-exceeded" } {
  const additional = args.additional ?? 1;
  for (const [name, v] of [
    ["limit", args.limit],
    ["used", args.used],
    ["additional", additional],
  ] as const) {
    if (!Number.isSafeInteger(v) || v < 0)
      throw new Error(`${name} must be a non-negative safe integer`);
  }
  const remaining = Math.max(0, args.limit - args.used);
  const allowed = args.used + additional <= args.limit;
  return allowed
    ? { allowed, remaining }
    : { allowed, remaining, reason: "quota-exceeded" };
}

// ---------------------------------------------------------------------------
// Slug: NFKD-normalize, strip accents, lowercase, collapse separators
// ---------------------------------------------------------------------------

export function slugifyGeneric(input: string, maxLength = 80): string {
  const slug = input
    .normalize("NFKD")
    .replace(/\p{M}/gu, "") // combining marks (accents) — keeps non-Latin letters intact
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");
  return slug;
}

// ---------------------------------------------------------------------------
// Cron: "minute hour dayOfMonth month dayOfWeek" at a fixed UTC offset.
// Supports *, lists, ranges, and steps. Day-of-month/day-of-week use
// standard cron OR semantics when both are restricted.
// ---------------------------------------------------------------------------

function parseCronField(
  field: string,
  min: number,
  max: number,
  name: string,
): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1)
      throw new Error(`cron ${name}: invalid step '${stepPart}'`);
    let lo: number;
    let hi: number;
    if (rangePart === "*") {
      lo = min;
      hi = max;
    } else if (rangePart?.includes("-")) {
      const [a, b] = rangePart.split("-");
      lo = Number(a);
      hi = Number(b);
    } else {
      lo = Number(rangePart);
      hi = stepPart === undefined ? lo : max;
    }
    if (
      !Number.isInteger(lo) ||
      !Number.isInteger(hi) ||
      lo < min ||
      hi > max ||
      lo > hi
    ) {
      throw new Error(`cron ${name}: invalid range '${part}'`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function nextCronRun(
  expression: string,
  afterEpochMs: number,
  offsetMinutes = 480,
): number {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5)
    throw new Error(`cron expression must have 5 fields: ${expression}`);
  const [minuteF, hourF, domF, monthF, dowF] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const minutes = parseCronField(minuteF, 0, 59, "minute");
  const hours = parseCronField(hourF, 0, 23, "hour");
  const doms = parseCronField(domF, 1, 31, "day-of-month");
  const months = parseCronField(monthF, 1, 12, "month");
  const dows = parseCronField(dowF, 0, 6, "day-of-week");
  const domRestricted = domF !== "*";
  const dowRestricted = dowF !== "*";

  const off = offsetMinutes * 60_000;
  const sortedMinutes = [...minutes].sort((a, b) => a - b);
  const sortedHours = [...hours].sort((a, b) => a - b);
  const DAY_MS = 86_400_000;
  const firstDayStart =
    Math.floor((afterEpochMs + off) / DAY_MS) * DAY_MS - off;
  // Day-based search: at most ~5 years of days, each checked in O(1) plus
  // the day's candidate hour/minute combinations. Handles Feb 29 etc.
  for (let d = 0; d <= 366 * 5 + 366; d++) {
    const dayStart = firstDayStart + d * DAY_MS;
    const local = new Date(dayStart + off);
    const dom = local.getUTCDate();
    const month = local.getUTCMonth() + 1;
    const dow = local.getUTCDay();
    const dayMatches =
      domRestricted && dowRestricted
        ? doms.has(dom) || dows.has(dow)
        : doms.has(dom) && dows.has(dow);
    if (!months.has(month) || !dayMatches) continue;
    for (const hour of sortedHours) {
      for (const minute of sortedMinutes) {
        const candidate = dayStart + hour * 3600_000 + minute * 60_000;
        if (candidate > afterEpochMs) return candidate;
      }
    }
  }
  throw new Error(`cron '${expression}' has no run within 5 years`);
}
