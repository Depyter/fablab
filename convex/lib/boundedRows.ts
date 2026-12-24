import { ConvexError } from "convex/values";

/**
 * Fail-closed guard for bounded relationship-scoped queries.
 *
 * Callers query with `.take(limit + 1)` over an index; if the lookahead row is
 * present the operation aborts instead of silently truncating an aggregate,
 * cascade, or request DTO. `limit` must be a positive safe integer so callers
 * cannot accidentally disable the bound with a non-finite value.
 */
export function assertBoundedRows<T>(
  rows: T[],
  limit: number,
  label: string,
): T[] {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error("Bounded row limit must be a positive safe integer");
  }
  if (rows.length > limit) {
    throw new ConvexError(
      `${label} exceeds the maximum of ${limit} rows; narrow the request or archive old records`,
    );
  }
  return rows;
}
