import { ConvexError } from "convex/values";

/**
 * Fail-closed guard for bounded relationship-scoped queries using `.take(limit+1)`.
 * Throws instead of silently truncating an aggregate, cascade, or DTO.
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
