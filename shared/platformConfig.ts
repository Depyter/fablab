// Pure platform-config primitive: slug generation.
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
