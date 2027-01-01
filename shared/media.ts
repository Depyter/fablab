// Pure media helpers: magic-byte MIME sniffing (never trust client claims)
// and moderation-result aggregation policy.
import { isRecord } from "./primitives";
export const MEDIA_SNIFF_WINDOW_BYTES = 64 * 1024;
function startsWith(bytes: Uint8Array, sig: number[], offset = 0): boolean {
  return sig.every((b, i) => bytes[offset + i] === b);
}
function asciiAt(bytes: Uint8Array, text: string, offset: number): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}
function isPrintableText(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 && code !== 0x0a && code !== 0x0d && code !== 0x09) {
      return false;
    }
  }
  return true;
}
/** Drop only an incomplete multi-byte UTF-8 sequence clipped by the window end. */
function clippedUtf8Length(bytes: Uint8Array): number {
  if (bytes.length <= MEDIA_SNIFF_WINDOW_BYTES) return bytes.length;
  const window = bytes.subarray(0, MEDIA_SNIFF_WINDOW_BYTES);
  let index = window.length - 1;
  let continuation = 0;
  while (index >= 0 && continuation < 3) {
    if (((window[index] ?? 0) & 0xc0) !== 0x80) break;
    index -= 1;
    continuation += 1;
  }
  if (index < 0) return window.length;
  const lead = window[index] ?? 0;
  const expected =
    lead >= 0xc2 && lead <= 0xdf
      ? 2
      : lead >= 0xe0 && lead <= 0xef
        ? 3
        : lead >= 0xf0 && lead <= 0xf4
          ? 4
          : 0;
  return expected > 0 && window.length - index < expected
    ? index
    : window.length;
}
/** Index past a leading DOCTYPE's closing `>`, respecting quotes/subset/PI/comments. */
function skipDoctype(text: string): number {
  let i = "<!DOCTYPE".length;
  let bracketDepth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const close = text.indexOf(ch, i + 1);
      if (close === -1) return -1;
      i = close + 1;
      continue;
    }
    if (bracketDepth > 0 && text.startsWith("<!--", i)) {
      const close = text.indexOf("-->", i + 4);
      if (close === -1) return -1;
      i = close + 3;
      continue;
    }
    if (bracketDepth > 0 && text.startsWith("<?", i)) {
      const close = text.indexOf("?>", i + 2);
      if (close === -1) return -1;
      i = close + 2;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ">" && bracketDepth === 0) return i + 1;
    i += 1;
  }
  return -1;
}
/** Skip BOM, whitespace, XML declarations, PIs, comments, and DOCTYPE prolog. */
function stripSvgProlog(text: string): string {
  let rest = text.replace(/^\uFEFF/, "").trimStart();
  for (;;) {
    if (rest.startsWith("<?")) {
      const end = rest.indexOf("?>");
      if (end === -1) return rest;
      rest = rest.slice(end + 2).trimStart();
    } else if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      if (end === -1) return rest;
      rest = rest.slice(end + 3).trimStart();
    } else if (/^<!DOCTYPE/i.test(rest)) {
      const end = skipDoctype(rest);
      if (end === -1) return rest;
      rest = rest.slice(end).trimStart();
    } else {
      return rest;
    }
  }
}
const readUint16LE = (bytes: Uint8Array, o: number) =>
  (bytes[o] ?? 0) | ((bytes[o + 1] ?? 0) << 8);
const readUint32LE = (bytes: Uint8Array, o: number) =>
  ((bytes[o] ?? 0) |
    ((bytes[o + 1] ?? 0) << 8) |
    ((bytes[o + 2] ?? 0) << 16) |
    ((bytes[o + 3] ?? 0) << 24)) >>>
  0;
function findNextLocalHeader(
  bytes: Uint8Array,
  from: number,
  limit: number,
): number {
  for (let i = from; i + 30 <= limit; i += 1) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x03 &&
      bytes[i + 3] === 0x04
    ) {
      return i;
    }
  }
  return -1;
}
/** Parse sequential ZIP local headers within the sample window. */
function zipEntryNames(bytes: Uint8Array): Set<string> {
  const names = new Set<string>();
  const limit = Math.min(bytes.length, MEDIA_SNIFF_WINDOW_BYTES);
  let pos = 0;
  while (pos + 30 <= limit) {
    if (!startsWith(bytes.subarray(pos, pos + 4), [0x50, 0x4b, 0x03, 0x04])) {
      break;
    }
    const flags = readUint16LE(bytes, pos + 6);
    const compressedSize = readUint32LE(bytes, pos + 18);
    const nameLength = readUint16LE(bytes, pos + 26);
    const extraLength = readUint16LE(bytes, pos + 28);
    if (nameLength === 0) break;
    const nameStart = pos + 30;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > limit) break;
    let name = "";
    let printable = true;
    for (let index = nameStart; index < nameEnd; index += 1) {
      const byte = bytes[index] ?? 0;
      if (byte < 0x20 || byte > 0x7e) {
        printable = false;
        break;
      }
      name += String.fromCharCode(byte);
    }
    if (printable) names.add(name);
    const dataStart = nameEnd + extraLength;
    if ((flags & 0x08) !== 0 && compressedSize === 0) {
      const next = findNextLocalHeader(
        bytes,
        Math.max(dataStart, pos + 1),
        limit,
      );
      if (next === -1 || next <= pos) break;
      pos = next;
    } else {
      const next = dataStart + compressedSize;
      if (next <= pos) break;
      pos = next;
    }
  }
  return names;
}
function looksLikeJsonStart(trimmed: string): boolean {
  if (trimmed.startsWith("{")) {
    const next = trimmed.slice(1).trimStart();
    return next.startsWith('"') || next.startsWith("}");
  }
  if (!trimmed.startsWith("[")) return false;
  const next = trimmed.slice(1).trimStart();
  return (
    next.startsWith("]") ||
    next.startsWith("{") ||
    next.startsWith("[") ||
    next.startsWith('"') ||
    /^-?\d/.test(next) ||
    /^(?:true|false|null)\b/.test(next)
  );
}
const ISO_BMFF_BRANDS: Readonly<Record<string, string>> = {
  avif: "image/avif",
  avis: "image/avif",
  "qt  ": "video/quicktime",
  heic: "image/heic",
  heix: "image/heic",
  hevc: "image/heic",
  hevx: "image/heic",
  mif1: "image/heif",
  msf1: "image/heif",
  heif: "image/heif",
  isom: "video/mp4",
  iso2: "video/mp4",
  iso3: "video/mp4",
  iso4: "video/mp4",
  iso5: "video/mp4",
  iso6: "video/mp4",
  mp41: "video/mp4",
  mp42: "video/mp4",
  mp71: "video/mp4",
  avc1: "video/mp4",
  dash: "video/mp4",
  "M4V ": "video/mp4",
  MSNV: "video/mp4",
};
const ZIP_MARKERS: ReadonlyArray<readonly [string, string]> = [
  [
    "word/document.xml",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ],
  [
    "xl/workbook.xml",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ],
  [
    "ppt/presentation.xml",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ],
  ["3D/3dmodel.model", "application/vnd.ms-3mfdocument"],
];
function detectZipMime(bytes: Uint8Array): string {
  const names = zipEntryNames(bytes);
  for (const [entry, mime] of ZIP_MARKERS) {
    if (names.has(entry)) return mime;
  }
  return "application/zip";
}
function detectTextMime(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, clippedUtf8Length(bytes)),
    );
  } catch {
    return null;
  }
  if (!isPrintableText(text)) return null;
  if (/^<svg(?=[\s/>:])/i.test(stripSvgProlog(text))) return "image/svg+xml";
  const trimmed = text.replace(/^\uFEFF/, "").trimStart();
  if (looksLikeJsonStart(trimmed)) return "application/json";
  if (trimmed.startsWith("ISO-10303-21")) {
    const next = trimmed.charAt("ISO-10303-21".length);
    if (
      next === "" ||
      next === ";" ||
      next === " " ||
      next === "\t" ||
      next === "\n" ||
      next === "\r"
    ) {
      return "application/step";
    }
  }
  return "text/plain";
}
/** Detect common formats from magic bytes. Returns null when unrecognized. */
export function sniffMimeType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    (asciiAt(bytes, "GIF87a", 0) || asciiAt(bytes, "GIF89a", 0))
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    asciiAt(bytes, "RIFF", 0) &&
    asciiAt(bytes, "WEBP", 8)
  ) {
    return "image/webp";
  }
  if (bytes.length >= 5 && asciiAt(bytes, "%PDF-", 0)) return "application/pdf";
  if (bytes.length >= 4 && startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    return detectZipMime(bytes);
  }
  if (bytes.length >= 12 && asciiAt(bytes, "ftyp", 4)) {
    const brand = String.fromCharCode(
      bytes[8] ?? 0,
      bytes[9] ?? 0,
      bytes[10] ?? 0,
      bytes[11] ?? 0,
    );
    return ISO_BMFF_BRANDS[brand] ?? null;
  }
  if (bytes.length >= 4 && asciiAt(bytes, "ID3", 0)) return "audio/mpeg";
  if (
    bytes.length >= 2 &&
    bytes[0] === 0xff &&
    (bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2)
  ) {
    return "audio/mpeg";
  }
  return detectTextMime(bytes);
}
export type ModerationResult = { flagged: boolean; categories: string[] };
export type ModerationItemResult = ModerationResult;
export type ModerationAggregation = ModerationResult;
/** Flagged iff ANY item is flagged; categories are the sorted union. */
export function aggregateModerationResults(
  results: ModerationItemResult[],
  options?: { onlyCategories?: string[] },
): ModerationAggregation {
  const only = options?.onlyCategories ? new Set(options.onlyCategories) : null;
  const categories = new Set<string>();
  let flagged = false;
  for (const r of results) {
    const relevant = only
      ? r.categories.filter((c) => only.has(c))
      : r.categories;
    if (r.flagged && (!only || relevant.length > 0)) flagged = true;
    if (r.flagged) for (const c of relevant) categories.add(c);
  }
  return { flagged, categories: [...categories].sort() };
}
/**
 * Fail closed unless the provider returned one well-formed result per item.
 * Any non-boolean category verdict or flagged=false with true category throws.
 */
export function assertModerationResultsComplete(
  results: unknown,
  expectedCount: number,
): asserts results is Array<{
  flagged: boolean;
  categories?: Record<string, boolean>;
}> {
  if (!Number.isSafeInteger(expectedCount) || expectedCount <= 0) {
    throw new Error("Moderation results validation needs a positive count");
  }
  if (!Array.isArray(results)) {
    throw new Error(
      `Moderation results incomplete: expected ${expectedCount} results, received non-array`,
    );
  }
  if (results.length !== expectedCount) {
    throw new Error(
      `Moderation results incomplete: expected ${expectedCount} results, received ${results.length}`,
    );
  }
  for (let index = 0; index < results.length; index += 1) {
    const entry: unknown = results[index];
    if (!isRecord(entry)) {
      throw new Error(`Moderation result ${index} is malformed`);
    }
    if (typeof entry.flagged !== "boolean") {
      throw new Error(
        `Moderation result ${index} is malformed: flagged must be boolean`,
      );
    }
    if (entry.categories === undefined) continue;
    if (!isRecord(entry.categories)) {
      throw new Error(
        `Moderation result ${index} is malformed: categories must be an object`,
      );
    }
    for (const categoryKey of Object.getOwnPropertyNames(entry.categories)) {
      const categoryValue = entry.categories[categoryKey];
      if (typeof categoryValue !== "boolean") {
        throw new Error(
          `Moderation result ${index} is malformed: category ${categoryKey} must be boolean`,
        );
      }
      if (!entry.flagged && categoryValue) {
        throw new Error(
          `Moderation result ${index} is malformed: flagged is false but category ${categoryKey} is true`,
        );
      }
    }
  }
}
/** Content may proceed only when moderation completed clean (fail-closed). */
export function canSubmitWithModeration(moderation: {
  status: "pending" | "clean" | "flagged" | "skipped-no-key";
}): {
  allowed: boolean;
  reason?: "moderation-pending" | "moderation-flagged" | "moderation-skipped";
} {
  switch (moderation.status) {
    case "clean":
      return { allowed: true };
    case "pending":
      return { allowed: false, reason: "moderation-pending" };
    case "flagged":
      return { allowed: false, reason: "moderation-flagged" };
    case "skipped-no-key":
      return { allowed: false, reason: "moderation-skipped" };
    default:
      throw new Error(
        `Unknown moderation status: ${String((moderation as { status?: unknown }).status)}`,
      );
  }
}
