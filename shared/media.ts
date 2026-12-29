// Pure media helpers: magic-byte MIME sniffing (never trust client claims)
// and moderation-result aggregation policy.

/** Maximum prefix inspected by `sniffMimeType` for text/SVG/OOXML markers. */
export const MEDIA_SNIFF_WINDOW_BYTES = 64 * 1024;

function startsWith(
  bytes: Uint8Array,
  signature: number[],
  offset = 0,
): boolean {
  return signature.every((b, i) => bytes[offset + i] === b);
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

/**
 * When a sample window clips a UTF-8 byte stream in the middle of a multi-byte
 * code point, return the length excluding that incomplete trailing sequence.
 * Invalid bytes elsewhere in the window are left for the fatal decoder to
 * reject; we never shrink the window to accept a shorter valid prefix.
 */
function clippedUtf8Length(bytes: Uint8Array): number {
  if (bytes.length <= MEDIA_SNIFF_WINDOW_BYTES) return bytes.length;
  const window = bytes.subarray(0, MEDIA_SNIFF_WINDOW_BYTES);
  let index = window.length - 1;
  let continuation = 0;
  while (index >= 0 && continuation < 3) {
    const byte = window[index];
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    index -= 1;
    continuation += 1;
  }
  if (index < 0) return window.length;
  const lead = window[index];
  if (lead === undefined) return window.length;
  let expected = 0;
  if (lead >= 0xc2 && lead <= 0xdf) expected = 2;
  else if (lead >= 0xe0 && lead <= 0xef) expected = 3;
  else if (lead >= 0xf0 && lead <= 0xf4) expected = 4;
  const available = window.length - index;
  if (expected > 0 && available < expected) return index;
  return window.length;
}

/**
 * Find the index just past the closing `>` of a leading `<!DOCTYPE ...>`
 * declaration, respecting quotes, `[...]` internal subsets, XML comments, and
 * processing instructions. Returns -1 when unclosed so the caller stops safely.
 */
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
    if (ch === "[") {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      if (bracketDepth > 0) bracketDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === ">" && bracketDepth === 0) {
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

/**
 * Skip an optional UTF-8 BOM, leading whitespace, XML declaration, processing
 * instructions, comments and doctype before checking for an SVG root element.
 * Case-insensitive so `<SVG>` cannot slip past the SVG moderation path.
 * Loops to a fixed point over arbitrarily many prolog tokens (each branch
 * advances past a delimiter, so the loop always terminates).
 */
function stripSvgProlog(text: string): string {
  let rest = text.replace(/^\uFEFF/, "").trimStart();
  for (;;) {
    if (rest.startsWith("<?")) {
      const end = rest.indexOf("?>");
      if (end === -1) return rest;
      rest = rest.slice(end + 2).trimStart();
      continue;
    }
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      if (end === -1) return rest;
      rest = rest.slice(end + 3).trimStart();
      continue;
    }
    if (/^<!DOCTYPE/i.test(rest)) {
      const end = skipDoctype(rest);
      if (end === -1) return rest;
      rest = rest.slice(end).trimStart();
      continue;
    }
    break;
  }
  return rest;
}

function isSvgDocument(text: string): boolean {
  return /^<svg(?=[\s/>:])/i.test(stripSvgProlog(text));
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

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

/**
 * Parse ZIP local-file headers sequentially within the sample window and
 * return the exact entry names. Per PKWARE APPNOTE §4.3.7, the file name
 * begins immediately at offset 30, followed by the extra field, then the
 * compressed data. Streamed entries (general purpose bit 3 with
 * compressedSize === 0) scan forward within the sniff window for the next
 * local-file header signature.
 */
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
      const byte = bytes[index] as number;
      if (byte < 0x20 || byte > 0x7e) {
        printable = false;
        break;
      }
      name += String.fromCharCode(byte);
    }
    if (printable) names.add(name);
    const dataStart = nameEnd + extraLength;
    if ((flags & 0x08) !== 0 && compressedSize === 0) {
      const scanFrom = Math.max(dataStart, pos + 1);
      const next = findNextLocalHeader(bytes, scanFrom, limit);
      if (next === -1 || next <= pos) break;
      pos = next;
      continue;
    }
    const next = dataStart + compressedSize;
    if (next <= pos) break;
    pos = next;
  }
  return names;
}

/** Check only that a JSON object/array starts with a structurally valid token. */
function looksLikeJsonStart(trimmed: string): boolean {
  if (trimmed.startsWith("{")) {
    const next = trimmed.slice(1).trimStart();
    return next.startsWith('"') || next.startsWith("}");
  }
  if (trimmed.startsWith("[")) {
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
  return false;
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

/** Detect common formats from magic bytes. Returns null when unrecognized. */
export function sniffMimeType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && startsWith(bytes, [0xff, 0xd8, 0xff]))
    return "image/jpeg";
  if (
    bytes.length >= 6 &&
    (asciiAt(bytes, "GIF87a", 0) || asciiAt(bytes, "GIF89a", 0))
  )
    return "image/gif";
  if (
    bytes.length >= 12 &&
    asciiAt(bytes, "RIFF", 0) &&
    asciiAt(bytes, "WEBP", 8)
  )
    return "image/webp";
  if (bytes.length >= 5 && asciiAt(bytes, "%PDF-", 0)) return "application/pdf";
  if (bytes.length >= 4 && startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    // OOXML containers keep part names in plaintext local-file headers.
    const names = zipEntryNames(bytes);
    if (names.has("word/document.xml")) {
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    }
    if (names.has("xl/workbook.xml")) {
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    }
    if (names.has("ppt/presentation.xml")) {
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    }
    if (names.has("3D/3dmodel.model")) {
      return "application/vnd.ms-3mfdocument";
    }
    return "application/zip";
  }
  if (bytes.length >= 12 && asciiAt(bytes, "ftyp", 4)) {
    // ISO-BMFF major brand at offset 8 discriminates AVIF/HEIF/QuickTime/MP4.
    const brand = String.fromCharCode(
      bytes[8] as number,
      bytes[9] as number,
      bytes[10] as number,
      bytes[11] as number,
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
  // Text formats: printable ASCII/UTF-8 (tabs/newlines allowed), no NULs.
  // Validate the bounded window once; invalid UTF-8 anywhere in the window is
  // binary (never retry with a shorter prefix). The only permitted trimming is
  // an incomplete UTF-8 sequence split by the 64 KiB sample boundary.
  if (bytes.length > 0) {
    const decodeLength = clippedUtf8Length(bytes);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(0, decodeLength),
      );
    } catch {
      return null;
    }
    if (isPrintableText(text)) {
      if (isSvgDocument(text)) return "image/svg+xml";
      const trimmed = text.replace(/^\uFEFF/, "").trimStart();
      if (looksLikeJsonStart(trimmed)) {
        return "application/json";
      }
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
  }
  return null;
}

export interface ModerationItemResult {
  flagged: boolean;
  categories: string[];
}

export interface ModerationAggregation {
  flagged: boolean;
  categories: string[];
}

/**
 * Aggregate per-item moderation results. Policy: flagged iff ANY item is
 * flagged (optionally restricted to `onlyCategories`); categories are the
 * sorted union of contributing labels. This is the spec-level fix for the
 * old results[0]-only bug.
 */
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
    // Trust the API's flagged bit even with no category labels, unless an
    // onlyCategories allowlist filter applies.
    if (r.flagged && (!only || relevant.length > 0)) flagged = true;
    if (r.flagged) for (const c of relevant) categories.add(c);
  }
  return { flagged, categories: [...categories].sort() };
}

/**
 * Fail closed unless the provider returned one well-formed result per input
 * item. Prevents empty/partial/malformed responses from being aggregated into
 * an empty-array "not flagged" clean verdict (provider cardinality bug).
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
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`Moderation result ${index} is malformed`);
    }
    const candidate = entry as { flagged?: unknown; categories?: unknown };
    if (typeof candidate.flagged !== "boolean") {
      throw new Error(
        `Moderation result ${index} is malformed: flagged must be boolean`,
      );
    }
    if (candidate.categories !== undefined) {
      if (
        typeof candidate.categories !== "object" ||
        candidate.categories === null ||
        Array.isArray(candidate.categories)
      ) {
        throw new Error(
          `Moderation result ${index} is malformed: categories must be an object`,
        );
      }
      // Fail closed on any non-boolean category verdict; provider payloads
      // are untrusted and numeric/null/string values must not be silently
      // treated as "not flagged". Check every own property, not just
      // enumerable keys.
      const categoryRecord = candidate.categories as Record<string, unknown>;
      for (const categoryKey of Object.getOwnPropertyNames(categoryRecord)) {
        const categoryValue = categoryRecord[categoryKey];
        if (typeof categoryValue !== "boolean") {
          throw new Error(
            `Moderation result ${index} is malformed: category ${categoryKey} must be boolean`,
          );
        }
        if (!candidate.flagged && categoryValue) {
          throw new Error(
            `Moderation result ${index} is malformed: flagged is false but category ${categoryKey} is true`,
          );
        }
      }
    }
  }
}

/** Submission gate: content may proceed only when moderation completed clean (fail-closed). */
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
