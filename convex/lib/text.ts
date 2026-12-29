// UTF-16-safe text bounding helpers for persisted/logged fields.
// JavaScript string `.length` counts UTF-16 code units, while code-point
// iteration (`Array.from`) can nearly double that width for surrogate-pair
// characters (emoji) and materializes the entire input. These helpers bound by
// UTF-16 code units directly via `slice` and never split a surrogate pair.

function assertValidMaxLength(maxLength: number): void {
  if (!Number.isSafeInteger(maxLength) || maxLength < 0) {
    throw new RangeError("maxLength must be a non-negative safe integer");
  }
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

/**
 * Truncate a string to at most `maxLength` UTF-16 code units without splitting
 * a surrogate pair. Returns the original string unchanged when already within
 * budget; never iterates/materializes the full input when truncating.
 */
export function truncateUtf16Safe(value: string, maxLength: number): string {
  if (typeof value !== "string") {
    throw new Error("value must be a string");
  }
  assertValidMaxLength(maxLength);
  if (value.length <= maxLength) return value;
  let end = maxLength;
  if (
    end > 0 &&
    isHighSurrogate(value.charCodeAt(end - 1)) &&
    isLowSurrogate(value.charCodeAt(end))
  ) {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * Bound a string to at most `maxLength` UTF-16 code units including a
 * truncation suffix when the value exceeds the budget. The content prefix is
 * surrogate-pair safe and the result never exceeds `maxLength`. If the suffix
 * itself does not fit, the value is bounded without a suffix.
 */
export function truncateUtf16SafeWithSuffix(
  value: string,
  maxLength: number,
  suffix: string,
): string {
  if (typeof value !== "string") {
    throw new Error("value must be a string");
  }
  if (typeof suffix !== "string") {
    throw new Error("suffix must be a string");
  }
  assertValidMaxLength(maxLength);
  if (value.length <= maxLength) return value;
  if (suffix.length >= maxLength) {
    return truncateUtf16Safe(value, maxLength);
  }
  const budget = maxLength - suffix.length;
  return `${truncateUtf16Safe(value, budget)}${suffix}`;
}
