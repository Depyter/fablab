// Shared Convex boundary invariant helpers: epoch-ms bounds, bounded scan
// limits, sort directions, deterministic creation-time comparators, and
// control-character checks. Centralizes helpers previously duplicated across
// every domain service.
import { ConvexError } from "convex/values";
import { compareStrings, MAX_DATE_MS } from "../../shared/primitives";

export { compareStrings, MAX_DATE_MS };

/**
 * Validate a finite epoch-ms timestamp within JavaScript Date bounds.
 * Throws a client-safe `ConvexError` on non-integers or out-of-range values.
 */
export function assertEpochMs(value: number, field = "now"): number {
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_DATE_MS) {
    throw new ConvexError(
      `${field} must be a safe-integer epoch-ms timestamp within Date range`,
    );
  }
  return value;
}

/**
 * Validate and resolve an optional bounded scan limit in `[min, max]`.
 */
export function resolveScanLimit(
  limit: number | undefined,
  max: number,
  options: { min?: number; defaultLimit?: number; field?: string } = {},
): number {
  const min = options.min ?? 1;
  const field = options.field ?? "limit";
  const resolved = limit ?? options.defaultLimit ?? max;
  if (!Number.isSafeInteger(resolved) || resolved < min || resolved > max) {
    throw new ConvexError(`${field} must be an integer in [${min}, ${max}]`);
  }
  return resolved;
}

function assertSortOrder(value: string): "asc" | "desc" {
  if (value !== "asc" && value !== "desc") {
    throw new ConvexError("order must be asc or desc");
  }
  return value;
}

/** Validate an optional sort order (`"asc" | "desc"`). */
export function resolveSortOrder(
  order: "asc" | "desc" | undefined,
  fallback: "asc" | "desc" = "asc",
): "asc" | "desc" {
  const resolved: string = order ?? fallback;
  return assertSortOrder(resolved);
}

/** Trim an optional description, enforce a max length, and blank -> undefined. */
export function normalizeOptionalDescription(
  raw: string | undefined,
  options: { maxLength: number; field?: string },
): string | undefined {
  if (raw === undefined) return undefined;
  const field = options.field ?? "description";
  const trimmed = raw.trim();
  if (trimmed.length > options.maxLength) {
    throw new ConvexError(
      `${field} must be at most ${options.maxLength} characters`,
    );
  }
  return trimmed === "" ? undefined : trimmed;
}

/** Deterministic ascending `(_creationTime, _id)` tie-break comparator. */
export function compareByCreationAsc(
  a: { _creationTime: number; _id: string },
  b: { _creationTime: number; _id: string },
): number {
  return a._creationTime !== b._creationTime
    ? a._creationTime - b._creationTime
    : compareStrings(a._id, b._id);
}

/** Deterministic descending `(_creationTime, _id)` tie-break comparator. */
export function compareByCreationDesc(
  a: { _creationTime: number; _id: string },
  b: { _creationTime: number; _id: string },
): number {
  return a._creationTime !== b._creationTime
    ? b._creationTime - a._creationTime
    : compareStrings(b._id, a._id);
}

/**
 * Replace C0/C1 control characters with spaces. With `collapseWhitespace`,
 * runs of whitespace collapse to a single space and leading/trailing
 * whitespace is trimmed.
 */
export function stripControlCharacters(
  value: string,
  options: { collapseWhitespace?: boolean } = {},
): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    out += isControl ? " " : char;
  }
  return options.collapseWhitespace === true
    ? out.replace(/\s+/g, " ").trim()
    : out;
}

/**
 * Reject C0/C1 control characters in user-supplied text. Optionally allows
 * `\t` (0x09) and `\n` (0x0a) for multiline bodies (e.g. announcements, notes).
 */
export function assertNoControlChars(
  value: string,
  field: string,
  options: { allowNewlinesAndTabs?: boolean } = {},
): void {
  const allowMultiline = options.allowNewlinesAndTabs === true;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (allowMultiline && (code === 0x09 || code === 0x0a)) continue;
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      throw new ConvexError(`${field} must not contain control characters`);
    }
  }
}

/** Slice a `+1` look-ahead query result into `{ rows, truncated }`. */
export function sliceLookaheadPage<T>(
  raw: ReadonlyArray<T>,
  limit: number,
): { rows: T[]; truncated: boolean } {
  const truncated = raw.length > limit;
  return {
    rows: truncated ? raw.slice(0, limit) : [...raw],
    truncated,
  };
}
