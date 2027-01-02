/** Narrow a string from a Select callback to a known allowed literal set. */
function isOneOf<T extends string>(
  value: string,
  allowed: readonly T[],
): value is T {
  return allowed.some((candidate) => candidate === value);
}

/** Parse a Select value into a literal union, falling back when unknown. */
export function parseSelectValue<T extends string>(
  value: string,
  allowed: readonly T[],
  fallback: T,
): T {
  return isOneOf(value, allowed) ? value : fallback;
}
