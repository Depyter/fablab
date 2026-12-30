// Shared opaque keyset cursor codecs for Convex bounded pagination helpers.
// Replaces ~20 per-service JSON.parse cursor copies with one validated encoder
// and decoder that always rejects malformed inputs with `ConvexError`.
import { ConvexError } from "convex/values";
import { isRecord } from "../../shared/primitives";
import type { Id, TableNames } from "../_generated/dataModel";
import { MAX_DATE_MS } from "./invariants";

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
  "creationTime",
  "creationTimeFraction",
  "id",
]);

function formatCursorErrorMessage(label: string): string {
  return label.startsWith("Invalid ") ? label : `Invalid ${label}`;
}

/**
 * Parse and validate a JSON object cursor string, failing closed with
 * `ConvexError` on oversized, non-JSON, non-object, or array inputs.
 */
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
 * Encode an epoch-ms row timestamp for a cursor. Convex `_creationTime` is a
 * Float64 millisecond value (sub-millisecond fractions can appear within a
 * transaction), while cursor `creationTime` is required to be a safe-integer
 * epoch-ms value. Integer timestamps encode directly; fractional timestamps
 * encode their floor as the safe-integer `creationTime` plus the exact
 * sub-millisecond remainder so keyset comparison remains bit-exact.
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

/**
 * Decode and validate cursor time fields. `creationTime` must be a
 * safe-integer epoch-ms value in `[0, MAX_DATE_MS]`; the optional exact
 * fractional remainder (from `encodeCursorTimeFields`) must be in `(0, 1)`.
 */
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
 * Decode a `(_creationTime, _id)` keyset cursor. Callers may pass
 * `scope` to reject cursors from another endpoint and `normalizeId` so forged
 * or foreign-table IDs fail immediately with `ConvexError`.
 */
export function decodeTimeIdCursor<TableName extends TableNames>(
  raw: string,
  options: {
    label?: string;
    scope?: string;
    normalizeId?: (id: string) => Id<TableName> | null;
  } = {},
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
  const creationTime = decodeCursorTimeFields(record, message);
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

/**
 * Encode a kind-tagged JSON envelope cursor. Used for multi-stage continuation
 * payloads (e.g. reconciliation queues and file-claims sweeps) while keeping
 * legacy raw page cursors distinguishable.
 */
export function encodeEnvelopeCursor(
  kind: string,
  fields: Record<string, unknown> = {},
): string {
  return JSON.stringify({ ...fields, kind });
}

/**
 * Decode a kind-tagged JSON envelope cursor. Returns `null` when `raw` is not
 * a JSON object carrying the expected `kind` (so callers can fall back to a
 * legacy raw page cursor); otherwise returns the validated record.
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
