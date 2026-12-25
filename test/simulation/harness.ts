// Shared deterministic simulation harness: seeded PRNG, virtual/fake
// clocks, canonical serialization, and trace hashing/recording for
// stateful simulation tests. Import from "vitest" is intentional:
// `withFakeClock` is a test-only helper.
//
// Conventions (all deterministic, no `Math.random`, no wall-clock reads
// outside `withFakeClock`):
// - RNG helpers consume exactly one `rng()` draw per call, including
//   `chance(rng, 0)` / `chance(rng, 1)`, so seeded sequences stay aligned
//   regardless of the probability/outcome.
// - Validation happens before any draw is consumed: a rejected call does
//   not advance the caller's RNG.
// - A finite out-of-range stub-RNG draw (e.g. exactly `1`) is clamped into
//   the documented result range by `randInt`/`pick`/`chance`; a non-finite
//   draw throws `RangeError`.
import { vi } from "vitest";

function assertRng(rng: () => number): void {
  if (typeof rng !== "function") {
    throw new TypeError("rng must be a function returning a number");
  }
}

function assertSafeInteger(value: number, name: string): void {
  if (typeof value !== "number") {
    throw new TypeError(`${name} must be a number`);
  }
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${name} must be a safe integer; received ${value}`);
  }
}

function nextDraw(rng: () => number): number {
  const value: unknown = rng();
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(
      `rng must return a finite number in [0, 1); received ${String(value)}`,
    );
  }
  return value;
}

/**
 * mulberry32 PRNG. `seed` is coerced with `>>> 0` (ToUint32), so seeds
 * differing by a multiple of 2^32 (and e.g. `-1` vs `0xffffffff`) produce
 * identical sequences. Returns floats in [0, 1).
 */
export function createSeededRng(seed: number): () => number {
  if (typeof seed !== "number") {
    throw new TypeError("seed must be a number");
  }
  if (!Number.isFinite(seed)) {
    throw new RangeError(`seed must be finite; received ${seed}`);
  }
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Integer in [minInclusive, maxInclusive], both bounds inclusive. */
export function randInt(
  rng: () => number,
  minInclusive: number,
  maxInclusive: number,
): number {
  assertRng(rng);
  assertSafeInteger(minInclusive, "minInclusive");
  assertSafeInteger(maxInclusive, "maxInclusive");
  if (minInclusive > maxInclusive) {
    throw new RangeError(
      `minInclusive (${minInclusive}) must be <= maxInclusive (${maxInclusive})`,
    );
  }
  const value = nextDraw(rng);
  const result =
    minInclusive + Math.floor(value * (maxInclusive - minInclusive + 1));
  return Math.min(maxInclusive, Math.max(minInclusive, result));
}

/** Element at a seeded-random index. Throws on an empty array. */
export function pick<T>(rng: () => number, arr: readonly T[]): T {
  if (!Array.isArray(arr)) {
    throw new TypeError("arr must be an array");
  }
  if (arr.length === 0) {
    throw new RangeError("pick: cannot pick from an empty array");
  }
  const index = randInt(rng, 0, arr.length - 1);
  // `randInt` clamps into [0, arr.length - 1], so the index is in bounds.
  return arr[index] as T;
}

/**
 * `true` with probability `p` (`rng() < p`); `p = 0` is always `false`
 * and `p = 1` always `true`. Boundary is strict: a draw of exactly `p`
 * is `false`.
 */
export function chance(rng: () => number, p: number): boolean {
  assertRng(rng);
  if (typeof p !== "number") {
    throw new TypeError("p must be a number");
  }
  if (!Number.isFinite(p) || p < 0 || p > 1) {
    throw new RangeError(`p must be a finite number in [0, 1]; received ${p}`);
  }
  const value = Math.min(1, Math.max(0, nextDraw(rng)));
  return p === 1 || value < p;
}

/**
 * Manual monotonic-by-construction clock: `advance` only moves forward
 * (non-negative safe integers, overflow rejected without mutating),
 * `set` may move to any safe integer (including backwards).
 */
export function createVirtualClock(startMs: number): {
  now(): number;
  advance(ms: number): void;
  set(ms: number): void;
} {
  assertSafeInteger(startMs, "startMs");
  let current = startMs;
  return {
    now: () => current,
    advance(ms: number) {
      assertSafeInteger(ms, "ms");
      if (ms < 0) {
        throw new RangeError(`advance ms must be non-negative; received ${ms}`);
      }
      const next = current + ms;
      if (!Number.isSafeInteger(next)) {
        throw new RangeError(
          `advance would overflow safe integer range from ${current} by ${ms}`,
        );
      }
      current = next;
    },
    set(ms: number) {
      assertSafeInteger(ms, "ms");
      current = ms;
    },
  };
}

/**
 * Runs `fn` with `Date.now()` pinned to `startMs` (via Vitest fake
 * timers), restoring real timers in a `finally` block even when `fn`
 * throws. Input validation runs before timers are touched.
 *
 * Composition note: timers are faked for `Date` only, leaving the real
 * `setTimeout` in place. A bare `vi.useFakeTimers()` also fakes
 * `setTimeout`, which hangs the convex-test flushing pattern used in
 * this repo (`flushScheduledFunctions` in test/helper.ts awaits a real
 * `setTimeout(0)` tick, and convex-test schedules jobs through the
 * global `setTimeout`). With `Date` faked, `Date.now()` inside Convex
 * handlers is pinned while that flushing pattern still resolves.
 * `vi.setSystemTime` / `vi.advanceTimersByTime` may be called inside
 * `fn` to move the fake date. Not re-entrant: nested calls are not
 * supported, as the inner `finally` restores real timers.
 */
export async function withFakeClock<T>(
  startMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  assertSafeInteger(startMs, "startMs");
  if (typeof fn !== "function") {
    throw new TypeError("fn must be a function returning a promise");
  }
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(startMs);
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

// Returns `undefined` for JSON-dropped values (undefined / function /
// symbol) so object fields can be omitted and array/top-level positions
// can substitute `null`; otherwise returns the encoded string.
function encodeCanonical(
  value: unknown,
  seen: Set<object>,
): string | undefined {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "string":
    case "boolean":
    case "number":
      // JSON encoding: NaN/Infinity become "null", -0 becomes "0".
      return JSON.stringify(value);
    case "bigint":
      throw new TypeError("canonicalize: bigint values are not JSON values");
    case "undefined":
    case "function":
    case "symbol":
      return undefined;
    case "object":
      break;
    default:
      return undefined;
  }
  if (seen.has(value)) {
    throw new TypeError("canonicalize: circular structure detected");
  }
  seen.add(value);
  try {
    const toJSON: unknown = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      const converted: unknown = (toJSON as () => unknown).call(value);
      return encodeCanonical(converted, seen);
    }
    if (Array.isArray(value)) {
      const items = value.map((item) => encodeCanonical(item, seen) ?? "null");
      return `[${items.join(",")}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const parts: string[] = [];
    for (const key of keys) {
      const encoded = encodeCanonical(record[key], seen);
      if (encoded !== undefined) {
        parts.push(`${JSON.stringify(key)}:${encoded}`);
      }
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Stable JSON encoding: object keys sorted recursively, arrays keep
 * their order, numbers/strings/booleans encoded via `JSON.stringify`.
 *
 * Semantics follow `JSON.stringify` for JSON-shaped data:
 * - object fields whose value is `undefined` (or a function/symbol) are
 *   dropped — `{ a: undefined }` encodes as `{}`, distinct from
 *   `{ a: null }` (`{"a":null}`);
 * - `undefined`/function/symbol array elements (and a top-level such
 *   value) encode as `null`, so that distinction is lost there;
 * - non-finite numbers encode as `null`;
 * - objects with a `toJSON()` method (e.g. `Date`) encode via it;
 * - `bigint` values and circular structures throw `TypeError`.
 * Non-circular shared references are encoded at each occurrence.
 */
export function canonicalize(value: unknown): string {
  return encodeCanonical(value, new Set<object>()) ?? "null";
}

/**
 * FNV-1a 32-bit hash over the UTF-8 bytes of `events` joined with
 * `"\n"`. Returns `${hex}:${events.length}` where `hex` is the
 * zero-padded 8-character lowercase hash — e.g. the empty trace is
 * `"811c9dc5:0"`. The length suffix is the event count, so traces that
 * join to the same string under different segmentation still differ.
 */
export function traceHash(events: readonly string[]): string {
  if (!Array.isArray(events)) {
    throw new TypeError("events must be an array of strings");
  }
  for (let i = 0; i < events.length; i++) {
    if (typeof events[i] !== "string") {
      throw new TypeError(`events[${i}] must be a string`);
    }
  }
  const bytes = new TextEncoder().encode(events.join("\n"));
  let hash = 0x811c9dc5;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193);
  }
  const hex = (hash >>> 0).toString(16).padStart(8, "0");
  return `${hex}:${events.length}`;
}

/**
 * Ordered trace of canonical event lines. Each `record` appends
 * `` `${label}:${canonicalize(data ?? null)}` ``, so omitting `data`
 * records `null` (identical to passing `null` or `undefined`).
 * `events` is a live read-only view of the recorded lines — callers must
 * not mutate it. `toString()` joins lines with `"\n"` (the form hashed
 * by `hash()` / `traceHash(events)`).
 */
export class TraceRecorder {
  #events: string[] = [];

  get events(): readonly string[] {
    return this.#events;
  }

  record(label: string, data?: unknown): void {
    if (typeof label !== "string") {
      throw new TypeError("label must be a string");
    }
    this.#events.push(`${label}:${canonicalize(data ?? null)}`);
  }

  hash(): string {
    return traceHash(this.#events);
  }

  toString(): string {
    return this.#events.join("\n");
  }
}
