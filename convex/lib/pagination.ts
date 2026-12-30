// Shared opaque keyset cursor codecs and bounded pagination helpers.
import type { Expression, ExpressionOrValue } from "convex/server";
import type { GenericId, Value } from "convex/values";
import { ConvexError } from "convex/values";
import { isRecord } from "../../shared/primitives";
import type { Id, TableNames } from "../_generated/dataModel";
import { MAX_DATE_MS, sliceLookaheadPage } from "./invariants";

export interface TimeIdCursor<TId extends string = string> {
  creationTime: number;
  id: TId;
}

const MAX_CURSOR_LENGTH = 2_048;
const MAX_ENVELOPE_CURSOR_LENGTH = 65_536;
const ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "creationTime",
  "creationTimeFraction",
  "id",
]);
const ALLOWED_SCOPED_KEYS: ReadonlySet<string> = new Set([
  "scope",
  ...ALLOWED_KEYS,
]);

function formatCursorErrorMessage(label: string): string {
  return label.startsWith("Invalid ") ? label : `Invalid ${label}`;
}

/** Parse a JSON object cursor, failing closed with `ConvexError`. */
export function decodeJsonCursorObject(
  raw: string,
  label = "cursor",
): Record<string, unknown> {
  const message = formatCursorErrorMessage(label);
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_CURSOR_LENGTH
  ) {
    throw new ConvexError(message);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConvexError(message);
  }
  if (!isRecord(parsed)) {
    throw new ConvexError(message);
  }
  return parsed;
}

/**
 * Encode epoch-ms `_creationTime` for a cursor. Fractional (sub-ms) values
 * encode their floor plus exact remainder so keyset comparisons stay bit-exact.
 */
export function encodeCursorTimeFields(creationTime: number): {
  creationTime: number;
  creationTimeFraction?: number;
} {
  if (Number.isSafeInteger(creationTime)) {
    return { creationTime };
  }
  const base = Math.floor(creationTime);
  const fraction = creationTime - base;
  if (
    !Number.isSafeInteger(base) ||
    !Number.isFinite(fraction) ||
    fraction <= 0 ||
    fraction >= 1
  ) {
    return { creationTime };
  }
  return { creationTime: base, creationTimeFraction: fraction };
}

/** Decode cursor time fields: safe-integer epoch-ms plus optional fraction. */
export function decodeCursorTimeFields(
  record: Record<string, unknown>,
  message: string,
): number {
  const creationTime = record.creationTime;
  if (
    typeof creationTime !== "number" ||
    !Number.isSafeInteger(creationTime) ||
    creationTime < 0 ||
    creationTime > MAX_DATE_MS
  ) {
    throw new ConvexError(message);
  }
  if (!Object.hasOwn(record, "creationTimeFraction")) {
    return creationTime;
  }
  const fraction = record.creationTimeFraction;
  if (
    typeof fraction !== "number" ||
    !Number.isFinite(fraction) ||
    fraction <= 0 ||
    fraction >= 1
  ) {
    throw new ConvexError(message);
  }
  const total = creationTime + fraction;
  if (!Number.isFinite(total) || total < 0 || total > MAX_DATE_MS) {
    throw new ConvexError(message);
  }
  return total;
}

/**
 * Decode a cursor time that may use the pre-split legacy wire shape: a raw
 * finite epoch-ms float in `[0, MAX_DATE_MS]` without `creationTimeFraction`.
 * Modern split cursors (fraction key present) still take the strict path.
 */
export function decodeLegacyCursorTimeFields(
  record: Record<string, unknown>,
  message: string,
): number {
  if (Object.hasOwn(record, "creationTimeFraction")) {
    return decodeCursorTimeFields(record, message);
  }
  const creationTime = record.creationTime;
  if (
    typeof creationTime !== "number" ||
    !Number.isFinite(creationTime) ||
    creationTime < 0 ||
    creationTime > MAX_DATE_MS
  ) {
    throw new ConvexError(message);
  }
  return creationTime;
}

/** Fail-closed cursor ID normalization: missing normalizer is invalid. */
export function normalizeCursorId<TId extends string>(
  rawId: string,
  message: string,
  normalizeId?: (id: string) => TId | null,
): TId {
  if (normalizeId === undefined) {
    throw new ConvexError(message);
  }
  const normalized = normalizeId(rawId);
  if (normalized === null) {
    throw new ConvexError(message);
  }
  return normalized;
}

/**
 * Normalize a cursor ID, failing closed when no normalizer is available.
 * Minimal fake dbs used by unit tests may omit `normalizeId`; when such a db
 * also exposes `get`, existence of the cursor row is required so arbitrary
 * forged IDs cannot slip through.
 */
export async function normalizeCursorIdWithFakeFallback<TId extends string>(
  rawId: string,
  message: string,
  options: {
    normalizeId?: (id: string) => TId | null;
    lookup?: (id: TId) => Promise<unknown>;
  },
): Promise<TId> {
  if (typeof options.normalizeId === "function") {
    return normalizeCursorId(rawId, message, options.normalizeId);
  }
  if (typeof options.lookup === "function") {
    const id = rawId as TId;
    const row = await options.lookup(id);
    if (row === null || row === undefined) {
      throw new ConvexError(message);
    }
    return id;
  }
  throw new ConvexError(message);
}

/** Encode a `(_creationTime, _id)` keyset cursor (optionally scoped). */
export function encodeTimeIdCursor(
  row:
    | { _creationTime: number; _id: string }
    | { creationTime: number; id: string },
  scope?: string,
): string {
  const creationTime =
    "_creationTime" in row ? row._creationTime : row.creationTime;
  const id = "_id" in row ? row._id : row.id;
  return JSON.stringify({
    ...(scope !== undefined ? { scope } : {}),
    ...encodeCursorTimeFields(creationTime),
    id,
  });
}

/**
 * Decode a `(_creationTime, _id)` cursor. `scope` rejects cross-endpoint
 * reuse and `normalizeId` fails forged/foreign-table IDs.
 */
export interface TimeIdCursorDecodeOptions<TableName extends TableNames> {
  scope?: string;
  normalizeId?: (id: string) => Id<TableName> | null;
  /** Accept legacy raw-float `creationTime` when no fraction key is present. */
  allowLegacyRawTime?: boolean;
}

export function decodeTimeIdCursor<TableName extends TableNames>(
  raw: string,
  options: {
    label?: string;
  } & TimeIdCursorDecodeOptions<TableName> = {},
): TimeIdCursor<Id<TableName>> {
  const message = formatCursorErrorMessage(options.label ?? "cursor");
  const record = decodeJsonCursorObject(raw, message);
  const baseKeys = options.scope !== undefined ? 3 : 2;
  const keys = Object.keys(record);
  const allowedKeys =
    options.scope !== undefined ? ALLOWED_SCOPED_KEYS : ALLOWED_KEYS;
  if (
    keys.length < baseKeys ||
    keys.length > baseKeys + 1 ||
    keys.some((key) => !allowedKeys.has(key)) ||
    (options.scope !== undefined && record.scope !== options.scope)
  ) {
    throw new ConvexError(message);
  }
  const creationTime =
    options.allowLegacyRawTime === true
      ? decodeLegacyCursorTimeFields(record, message)
      : decodeCursorTimeFields(record, message);
  const id = record.id;
  if (typeof id !== "string" || id.length === 0) {
    throw new ConvexError(message);
  }
  if (options.normalizeId) {
    const normalized = options.normalizeId(id);
    if (normalized === null) {
      throw new ConvexError(message);
    }
    return { creationTime, id: normalized };
  }
  return { creationTime, id: id as Id<TableName> };
}

/** Reusable codec bundling one cursor label's encode/decode paths. */
export interface TimeIdCursorCodec<TableName extends TableNames> {
  encode(
    row:
      | { _creationTime: number; _id: string }
      | { creationTime: number; id: string },
    scope?: string,
  ): string;
  decode(
    raw: string,
    options?: TimeIdCursorDecodeOptions<TableName>,
  ): TimeIdCursor<Id<TableName>>;
  decodeScoped(
    raw: string,
    scope: string,
    options?: Omit<TimeIdCursorDecodeOptions<TableName>, "scope">,
  ): TimeIdCursor<Id<TableName>>;
}

/** Build a reusable codec for one cursor label (optional scope per call). */
export function createScopedTimeIdCursorCodec<TableName extends TableNames>(
  label: string,
): TimeIdCursorCodec<TableName> {
  const decodeWith = (
    raw: string,
    extra: TimeIdCursorDecodeOptions<TableName>,
  ): TimeIdCursor<Id<TableName>> =>
    decodeTimeIdCursor<TableName>(raw, { label, ...extra });
  return {
    encode: encodeTimeIdCursor,
    decode: (raw, options = {}) => decodeWith(raw, options),
    decodeScoped: (raw, scope, options = {}) =>
      decodeWith(raw, { ...options, scope }),
  };
}

/**
 * Structural subset of Convex `FilterBuilder` needed by the time/id tie-break
 * filter (zero casts required at call sites).
 */
interface TimeIdFilterBuilder {
  field(fieldPath: "_creationTime"): Expression<number>;
  field(fieldPath: "_id"): Expression<GenericId<string>>;
  eq<T extends Value | undefined>(
    l: ExpressionOrValue<T>,
    r: ExpressionOrValue<T>,
  ): Expression<boolean>;
  gt<T extends Value>(
    l: ExpressionOrValue<T>,
    r: ExpressionOrValue<T>,
  ): Expression<boolean>;
  lt<T extends Value>(
    l: ExpressionOrValue<T>,
    r: ExpressionOrValue<T>,
  ): Expression<boolean>;
  and(...exprs: Array<ExpressionOrValue<boolean>>): Expression<boolean>;
  or(...exprs: Array<ExpressionOrValue<boolean>>): Expression<boolean>;
}

/**
 * Keyset tie-break predicate for `(_creationTime, _id)` order: asc selects rows
 * strictly after the cursor, desc selects rows strictly before it.
 */
export function timeIdTieBreakFilter(
  q: TimeIdFilterBuilder,
  cursor: TimeIdCursor,
  direction: "asc" | "desc" = "asc",
): ExpressionOrValue<boolean> {
  const creationTime = q.field("_creationTime");
  const idField = q.field("_id");
  const afterTime =
    direction === "asc"
      ? q.gt(creationTime, cursor.creationTime)
      : q.lt(creationTime, cursor.creationTime);
  const tie =
    direction === "asc" ? q.gt(idField, cursor.id) : q.lt(idField, cursor.id);
  return q.or(afterTime, q.and(q.eq(creationTime, cursor.creationTime), tie));
}

export interface LookaheadRowsPage<T> {
  rows: T[];
  truncated: boolean;
  nextCursor?: string;
}

export interface LookaheadItemsPage<T> {
  items: T[];
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}

function sliceLookaheadWithCursor<T>(
  raw: ReadonlyArray<T>,
  limit: number,
  encodeCursor?: (row: T) => string,
): { rows: T[]; truncated: boolean; nextCursor?: string } {
  const { rows, truncated } = sliceLookaheadPage(raw, limit);
  const last = rows[rows.length - 1];
  return {
    rows,
    truncated,
    ...(truncated && last !== undefined && encodeCursor !== undefined
      ? { nextCursor: encodeCursor(last) }
      : {}),
  };
}

/** Slice a `+1` look-ahead result into the canonical rows-page envelope. */
export function toLookaheadRowsPage<T>(
  raw: ReadonlyArray<T>,
  limit: number,
  encodeCursor?: (row: T) => string,
): LookaheadRowsPage<T> {
  return sliceLookaheadWithCursor(raw, limit, encodeCursor);
}

/** Slice a `+1` look-ahead result into the canonical items-page envelope. */
export function toLookaheadItemsPage<T>(
  raw: ReadonlyArray<T>,
  limit: number,
  encodeCursor?: (item: T) => string,
): LookaheadItemsPage<T> {
  const { rows, truncated, nextCursor } = sliceLookaheadWithCursor(
    raw,
    limit,
    encodeCursor,
  );
  return {
    items: rows,
    truncated,
    hasMore: truncated,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  };
}

export interface FilteredKeysetPage<TItem> {
  items: TItem[];
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}

export interface CollectFilteredKeysetPageArgs<
  TRow,
  TCursor extends TimeIdCursor = TimeIdCursor,
  TItem = TRow,
> {
  initialCursor?: TCursor | null;
  limit: number;
  /** Raw-row read cap per page call (inclusive of skipped/probed rows). */
  maxScan: number;
  /** Minimum batch size after the first batch. */
  batchSize: number;
  probeLimit: number;
  fetchBatch: (
    cursor: TCursor | null,
    take: number,
  ) => Promise<ReadonlyArray<TRow>>;
  predicate: (row: TRow) => boolean | Promise<boolean>;
  /** Projects accepted rows into items (identity when no projection is needed). */
  map: (row: TRow) => TItem | Promise<TItem>;
  /** Advances the scan cursor; defaults to `_creationTime`/`_id`. */
  toCursor?: (row: TRow) => TCursor;
  encodeCursor?: (lastConsumedRow: TRow) => string;
}

/**
 * Bounded multi-batch filtered keyset pagination. Advances past skipped rows
 * so they are never rescanned, and probes trailing non-matching rows at the
 * scan-budget edge so `hasMore` reflects real matches rather than row count.
 */
export async function collectFilteredKeysetPage<
  TRow,
  TItem = TRow,
  TCursor extends TimeIdCursor = TimeIdCursor,
>(
  args: CollectFilteredKeysetPageArgs<TRow, TCursor, TItem>,
): Promise<FilteredKeysetPage<TItem>> {
  const { limit, maxScan, batchSize, probeLimit } = args;
  for (const [name, value] of [
    ["limit", limit],
    ["maxScan", maxScan],
    ["batchSize", batchSize],
    ["probeLimit", probeLimit],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`${name} must be a positive safe integer`);
    }
  }
  if (limit > maxScan) {
    throw new Error("limit must be at most maxScan");
  }

  const toCursor =
    args.toCursor ??
    ((row: TRow): TCursor => {
      if (!isRecord(row)) {
        throw new Error(
          "collectFilteredKeysetPage requires toCursor for non-object rows",
        );
      }
      const creationTime = row._creationTime;
      const id = row._id;
      if (typeof creationTime !== "number" || typeof id !== "string") {
        throw new Error(
          "collectFilteredKeysetPage requires toCursor for rows without _creationTime/_id",
        );
      }
      return { creationTime, id } as TCursor;
    });

  // Reserve a tail probe inside the inclusive maxScan read budget whenever the
  // limit leaves room. When `limit === maxScan` there is no budget left for a
  // probe without either dropping below `limit` items or reading past
  // `maxScan`; in that exact-boundary case a full batch is conservatively
  // reported as truncated (the caller may observe one trailing empty page at
  // EOF). A `maxScan` of 1 has the same degenerate zero-probe edge.
  const mainScanLimit = Math.max(limit, maxScan - probeLimit);
  let scanCursor: TCursor | null = args.initialCursor ?? null;
  const items: TItem[] = [];
  let scanned = 0;
  let truncated = false;
  let lastConsumed: TRow | undefined;

  while (scanned < mainScanLimit) {
    const remainingBudget = mainScanLimit - scanned;
    const desired =
      scanned === 0
        ? Math.min(limit + 1, mainScanLimit)
        : Math.max(limit - items.length + 1, batchSize);
    const take = Math.min(Math.max(desired, 1), remainingBudget);
    const batch = await args.fetchBatch(scanCursor, take);
    if (batch.length === 0) break;

    for (const row of batch) {
      scanned += 1;
      if (!(await args.predicate(row))) {
        lastConsumed = row;
        continue;
      }
      if (items.length >= limit) {
        truncated = true;
        break;
      }
      items.push(await args.map(row));
      lastConsumed = row;
    }

    if (truncated) break;
    const batchLast = batch[batch.length - 1];
    if (batchLast === undefined || batch.length < take) break;
    scanCursor = toCursor(batchLast);
    if (scanned >= mainScanLimit) {
      const probeBudget = maxScan - scanned;
      if (probeBudget <= 0) {
        truncated = true;
        break;
      }
      const probeTake = Math.min(probeLimit, probeBudget);
      const probe = await args.fetchBatch(scanCursor, probeTake);
      let foundMatch = false;
      for (const row of probe) {
        if (!(await args.predicate(row))) {
          lastConsumed = row;
          continue;
        }
        foundMatch = true;
        break;
      }
      if (foundMatch || probe.length >= probeTake) {
        truncated = true;
      }
      break;
    }
  }

  return {
    items,
    truncated,
    hasMore: truncated,
    ...(truncated &&
    lastConsumed !== undefined &&
    args.encodeCursor !== undefined
      ? { nextCursor: args.encodeCursor(lastConsumed) }
      : {}),
  };
}

/** Encode a kind-tagged JSON envelope cursor for multi-stage continuations. */
export function encodeEnvelopeCursor(
  kind: string,
  fields: Record<string, unknown> = {},
): string {
  return JSON.stringify({ ...fields, kind });
}

/**
 * Decode a kind-tagged envelope cursor; returns `null` when not an object with
 * the expected `kind` so callers can fall back to legacy raw page cursors.
 */
export function decodeEnvelopeCursor(
  raw: string,
  kind: string,
): Record<string, unknown> | null {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_ENVELOPE_CURSOR_LENGTH
  ) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  return parsed.kind === kind ? parsed : null;
}
