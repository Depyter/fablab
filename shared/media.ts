// Pure media helpers: magic-byte MIME sniffing (never trust client claims)
// and moderation-result aggregation policy.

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
      bytes.subarray(0, 65_536),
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
    return "application/zip";
  }
  if (bytes.length >= 12 && asciiAt(bytes, "ftyp", 4)) return "video/mp4";
  if (bytes.length >= 4 && asciiAt(bytes, "ID3", 0)) return "audio/mpeg";
  if (
    bytes.length >= 2 &&
    bytes[0] === 0xff &&
    (bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2)
  ) {
    return "audio/mpeg";
  }
  // Text formats: printable ASCII/UTF-8 (tabs/newlines allowed), no NULs.
  // Only the first 4 KiB are sampled, so large text files still classify;
  // trim up to 3 trailing bytes when the sample splits a UTF-8 sequence.
  if (bytes.length > 0) {
    for (let take = Math.min(bytes.length, 4096); take > 0; take -= 3) {
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(
          bytes.subarray(0, take),
        );
        if (
          !text.includes("\u0000") &&
          [...text].every(
            (ch) => ch >= " " || ch === "\n" || ch === "\r" || ch === "\t",
          )
        ) {
          const trimmed = text.replace(/^\uFEFF/, "").trimStart();
          if (trimmed.includes("<svg")) return "image/svg+xml";
          if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            return "application/json";
          }
          return "text/plain";
        }
        break;
      } catch {
        if (bytes.length <= 4096) return null;
        // otherwise fall through: retry with a shorter sample
      }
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
  }
}
