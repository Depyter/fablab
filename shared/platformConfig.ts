// Pure platform-config primitives: layered config resolution, deterministic
// feature-flag rollout bucketing, quota checks, slug generation, and a
// 5-field cron next-run calculator (fixed-offset local time).

// ---------------------------------------------------------------------------
// Layered config: later layers win; plain objects merge recursively,
// arrays and scalars replace, null deletes the key, undefined is ignored.
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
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
  if (typeof input !== "string") {
    throw new Error("slugifyGeneric input must be a string");
  }
  if (
    typeof maxLength !== "number" ||
    !Number.isSafeInteger(maxLength) ||
    maxLength < 1
  ) {
    throw new Error("slugifyGeneric maxLength must be a positive safe integer");
  }
  const slug = input
    .trim()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "") // combining marks (accents) — keeps non-Latin letters intact
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  // Truncate by Unicode code points so surrogate pairs are never split into
  // lone surrogates; trim any trailing separator exposed by truncation.
  return Array.from(slug).slice(0, maxLength).join("").replace(/-+$/g, "");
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
  if (field === "") throw new Error(`cron ${name}: empty field`);
  const out = new Set<number>();
  for (const part of field.split(",")) {
    if (part === "") {
      throw new Error(`cron ${name}: empty list entry in '${field}'`);
    }
    const slashParts = part.split("/");
    if (slashParts.length > 2) {
      throw new Error(`cron ${name}: invalid step '${part}'`);
    }
    const rangePart = slashParts[0] ?? "";
    const stepPart = slashParts.length === 2 ? slashParts[1] : undefined;
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) {
        throw new Error(`cron ${name}: invalid step '${stepPart}'`);
      }
      step = Number(stepPart);
      if (!Number.isSafeInteger(step) || step < 1) {
        throw new Error(`cron ${name}: invalid step '${stepPart}'`);
      }
    }
    if (rangePart === "") {
      throw new Error(`cron ${name}: invalid range '${part}'`);
    }
    let lo: number;
    let hi: number;
    if (rangePart === "*") {
      lo = min;
      hi = max;
    } else {
      const dashCount = rangePart.split("-").length - 1;
      if (dashCount > 1) {
        throw new Error(`cron ${name}: invalid range '${part}'`);
      }
      if (dashCount === 1) {
        const [a, b] = rangePart.split("-");
        if (
          a === undefined ||
          b === undefined ||
          !/^\d+$/.test(a) ||
          !/^\d+$/.test(b)
        ) {
          throw new Error(`cron ${name}: invalid range '${part}'`);
        }
        lo = Number(a);
        hi = Number(b);
      } else {
        if (!/^\d+$/.test(rangePart)) {
          throw new Error(`cron ${name}: invalid range '${part}'`);
        }
        lo = Number(rangePart);
        hi = stepPart === undefined ? lo : max;
      }
      if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) {
        throw new Error(`cron ${name}: invalid range '${part}'`);
      }
    }
    if (lo < min || hi > max || lo > hi) {
      throw new Error(`cron ${name}: invalid range '${part}'`);
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

const CRON_SEARCH_DAYS = 366 * 10;

export function nextCronRun(
  expression: string,
  afterEpochMs: number,
  offsetMinutes = 480,
): number {
  if (typeof expression !== "string") {
    throw new Error("cron expression must be a string");
  }
  if (!Number.isSafeInteger(afterEpochMs)) {
    throw new Error("afterEpochMs must be a safe integer epoch-ms timestamp");
  }
  if (!Number.isInteger(offsetMinutes) || !Number.isFinite(offsetMinutes)) {
    throw new Error("offsetMinutes must be a finite integer");
  }
  const trimmed = expression.trim();
  if (trimmed === "") {
    throw new Error(`cron expression must have 5 fields: ${expression}`);
  }
  const fields = trimmed.split(/\s+/);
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
  // Standard cron accepts both 0 and 7 for Sunday; normalize 7 -> 0.
  const rawDows = parseCronField(dowF, 0, 7, "day-of-week");
  const dows = new Set<number>();
  for (const dow of rawDows) dows.add(dow === 7 ? 0 : dow);
  const domRestricted = domF !== "*";
  const dowRestricted = dowF !== "*";

  const off = offsetMinutes * 60_000;
  const sortedMinutes = [...minutes].sort((a, b) => a - b);
  const sortedHours = [...hours].sort((a, b) => a - b);
  const DAY_MS = 86_400_000;
  const firstDayStart =
    Math.floor((afterEpochMs + off) / DAY_MS) * DAY_MS - off;
  // Day-based search: 10 years covers the longest possible leap-day gap
  // (2096-02-29 -> 2104-02-29 across non-leap 2100). Each day is checked in
  // O(1) plus the day's candidate hour/minute combinations.
  for (let d = 0; d <= CRON_SEARCH_DAYS; d++) {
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
  throw new Error(`cron '${expression}' has no run within 10 years`);
}
