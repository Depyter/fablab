// UTF-16-safe text bounding helpers (never split surrogate pairs).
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

/** Truncate to at most `maxLength` UTF-16 code units without splitting pairs. */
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

/** Truncate to `maxLength` including suffix; drops suffix if it won't fit. */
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
  return `${truncateUtf16Safe(value, maxLength - suffix.length)}${suffix}`;
}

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
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  // Truncate by Unicode code points so surrogate pairs are never split.
  return Array.from(slug).slice(0, maxLength).join("").replace(/-+$/g, "");
}
