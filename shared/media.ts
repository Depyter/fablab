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
  return [...text].every((ch, i) => bytes[offset + i] === ch.charCodeAt(0));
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
 * Skip an optional UTF-8 BOM, leading whitespace, XML declaration, processing
 * instructions, comments and doctype before checking for an SVG root element.
 * Case-insensitive so `<SVG>` cannot slip past the SVG moderation path.
 */
function stripSvgProlog(text: string): string {
  let rest = text.replace(/^\uFEFF/, "").trimStart();
  for (let guard = 0; guard < 16; guard += 1) {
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
      const end = rest.indexOf(">");
      if (end === -1) return rest;
      rest = rest.slice(end + 1).trimStart();
      continue;
    }
    break;
  }
  return rest;
}

function isSvgDocument(text: string): boolean {
  return /^<svg(?=[\s/>:])/i.test(stripSvgProlog(text));
}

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
    const sample = new TextDecoder("iso-8859-1").decode(
      bytes.subarray(0, MEDIA_SNIFF_WINDOW_BYTES),
    );
    if (sample.includes("word/document.xml")) {
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    }
    if (sample.includes("xl/workbook.xml")) {
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    }
    if (sample.includes("ppt/presentation.xml")) {
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    }
    if (sample.includes("3D/3dmodel.model")) {
      return "application/vnd.ms-3mfdocument";
    }
    return "application/zip";
  }
  if (bytes.length >= 12 && asciiAt(bytes, "ftyp", 4)) {
    // ISO-BMFF major brand at offset 8 discriminates AVIF/QuickTime from MP4.
    if (asciiAt(bytes, "avif", 8) || asciiAt(bytes, "avis", 8)) {
      return "image/avif";
    }
    if (asciiAt(bytes, "qt  ", 8)) return "video/quicktime";
    return "video/mp4";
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
    if (
      !text.includes("\u0000") &&
      [...text].every(
        (ch) => ch >= " " || ch === "\n" || ch === "\r" || ch === "\t",
      )
    ) {
      if (isSvgDocument(text)) return "image/svg+xml";
      const trimmed = text.replace(/^\uFEFF/, "").trimStart();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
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
        if (typeof categoryRecord[categoryKey] !== "boolean") {
          throw new Error(
            `Moderation result ${index} is malformed: category ${categoryKey} must be boolean`,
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
