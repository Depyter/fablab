import { isRateLimitError } from "@convex-dev/rate-limiter";
import {
  ConvexError,
  convexToJson,
  type JSONValue,
  jsonToConvex,
  type Value,
} from "convex/values";

// Turn a thrown Convex/React error into a short toast-safe message.
//
// Convex errors are observed in several shapes: rate-limit errors, plain
// Error/string messages, nested objects (`{ message }`, `{ data }`, `{ cause }`),
// and transport envelopes such as
//   "[CONVEX M(bookings:update)] [Request ID: ...] Server Error
//    Uncaught ConvexError: Booking not found\n at handler (...)"
// This single cleaner strips every leading envelope variant, handles multiline
// JSON payloads, drops stack/client noise, keeps the first meaningful line, and
// caps the result length.

const FALLBACK_MESSAGE = "Something went wrong. Please try again.";
const MAX_ERROR_LENGTH = 220;
const MAX_EXTRACT_DEPTH = 4;

function collectMessageCandidates(
  value: unknown,
  depth: number,
  out: string[],
): void {
  if (depth > MAX_EXTRACT_DEPTH) return;
  if (typeof value === "string") {
    if (value.trim().length > 0) out.push(value);
    return;
  }
  if (value instanceof Error) {
    if (typeof value.message === "string" && value.message.trim().length > 0) {
      out.push(value.message);
    }
    // ConvexError stores user-facing payloads in `data` separately from the
    // transport message; collect it so an empty/envelope-only message can
    // still fall back to the payload.
    const data = (value as { data?: unknown }).data;
    if (data !== undefined) {
      collectMessageCandidates(data, depth + 1, out);
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    for (const key of ["message", "error", "data", "cause", "detail"]) {
      if (key in record) {
        collectMessageCandidates(record[key], depth + 1, out);
      }
    }
    return;
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    out.push(String(value));
  }
}

type JsonParseResult =
  { kind: "message"; value: string } | { kind: "unusable" } | { kind: "none" };

function parseJsonMessage(text: string): JsonParseResult {
  if (text === "null" || text === "undefined") return { kind: "unusable" };
  if (!text.startsWith('"') && !text.startsWith("{")) return { kind: "none" };
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "string") {
      const trimmed = parsed.trim();
      return trimmed
        ? { kind: "message", value: trimmed }
        : { kind: "unusable" };
    }
    if (parsed !== null && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      if (typeof record.message === "string" && record.message.trim()) {
        return { kind: "message", value: record.message.trim() };
      }
      if (typeof record.error === "string" && record.error.trim()) {
        return { kind: "message", value: record.error.trim() };
      }
      if (
        record.error !== null &&
        typeof record.error === "object" &&
        "message" in record.error &&
        typeof record.error.message === "string"
      ) {
        const nested = record.error.message.trim();
        if (nested) return { kind: "message", value: nested };
      }
      return { kind: "unusable" };
    }
  } catch {
    if (text.startsWith("{")) return { kind: "unusable" };
    return { kind: "none" };
  }
  return { kind: "unusable" };
}

function stripStackNoise(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^at\s+\S/i.test(trimmed) || /^Called by client\b/i.test(trimmed)) {
      break;
    }
    kept.push(line);
  }
  return kept.join("\n").trim();
}

function cleanEnvelope(raw: string): string | null {
  let text = raw.trim();
  if (!text) return null;

  // Strip ONLY leading transport prefixes ("[CONVEX ...]", "[Request ID: ...]",
  // "Server Error", "Uncaught Error/ConvexError:", "ConvexError:", "Error:")
  // so mid-sentence mentions like "Failed to parse ConvexError: ..." stay intact.
  for (let step = 0; step < 8; step++) {
    const before = text;
    text = text
      .replace(/^\[CONVEX[^\]]*\]\s*/i, "")
      .replace(/^\[Request ID:[^\]]*\]\s*/i, "")
      .replace(/^Server Error:?\s*/i, "")
      .replace(/^Uncaught\s+(?:Error|ConvexError):?\s*/i, "")
      .replace(/^ConvexError:\s*/i, "")
      .replace(/^Error:\s*/i, "")
      .trimStart();
    if (text === before) break;
  }

  text = stripStackNoise(text);
  if (!text) return null;

  const jsonResult = parseJsonMessage(text);
  if (jsonResult.kind === "unusable") return null;

  const candidate =
    jsonResult.kind === "message"
      ? jsonResult.value
      : (text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0) ?? "");
  if (!candidate) return null;

  const cleaned = candidate.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_ERROR_LENGTH
    ? `${cleaned.slice(0, MAX_ERROR_LENGTH - 1)}…`
    : cleaned;
}

function isSafeRateLimitError(err: unknown): err is ConvexError<{
  kind: "RateLimited";
  name: string;
  retryAfter: number;
}> {
  // @convex-dev/rate-limiter's `isRateLimitError` reads `err.data.kind`
  // without checking `err.data != null`, throwing on `new ConvexError(null)`.
  return (
    err instanceof ConvexError &&
    typeof err.data === "object" &&
    err.data !== null &&
    isRateLimitError(err)
  );
}

/**
 * Canonical admin error formatter: surfaces rate-limit retry windows,
 * strips leading envelopes, unwraps JSON payloads, drops stack noise,
 * keeps one line, and caps at 220 characters.
 */
export function cleanErrorMessage(err: unknown): string {
  if (isSafeRateLimitError(err)) {
    const seconds = Math.max(1, Math.ceil(err.data.retryAfter / 1000));
    return `Too many requests. Please wait ${seconds}s before trying again.`;
  }
  const candidates: string[] = [];
  collectMessageCandidates(err, 0, candidates);
  for (const candidate of candidates) {
    const cleaned = cleanEnvelope(candidate);
    if (cleaned) return cleaned;
  }
  return FALLBACK_MESSAGE;
}

const REQUEST_ID_PATTERN = /\[Request ID:\s*([A-Za-z0-9._-]{1,128})\]/i;

/**
 * Extract an optional Convex request ID from an error envelope for support
 * correlation without exposing stack traces or internal frames.
 */
export function extractErrorRequestId(err: unknown): string | null {
  const candidates: string[] = [];
  collectMessageCandidates(err, 0, candidates);
  for (const candidate of candidates) {
    const match = REQUEST_ID_PATTERN.exec(candidate);
    if (match?.[1]) return match[1];
  }
  return null;
}

export interface ErrorBoundaryDisplay {
  message: string;
  requestId: string | null;
  devStack: string | undefined;
}

/**
 * Resolve what the root error boundary may display.
 * - In production (`isDev === false`), only explicit user-facing errors
 *   (`ConvexError` or Convex rate-limit errors) surface cleaned copy; raw
 *   network/runtime failures (`fetch failed`, `ECONNREFUSED`, internal crashes)
 *   collapse to the generic fallback so internal details never leak.
 * - In local development (`isDev === true`), cleaned messages and stack traces
 *   are shown to aid debugging.
 */
export function resolveErrorBoundaryDisplay(
  err: unknown,
  isDev: boolean,
): ErrorBoundaryDisplay {
  const requestId = extractErrorRequestId(err);
  if (isDev) {
    return {
      message: cleanErrorMessage(err),
      requestId,
      devStack: err instanceof Error ? err.stack : undefined,
    };
  }
  const isUserFacing = err instanceof ConvexError || isSafeRateLimitError(err);
  return {
    message: isUserFacing ? cleanErrorMessage(err) : FALLBACK_MESSAGE,
    requestId,
    devStack: undefined,
  };
}

/**
 * Sanitize an `Error` message before TanStack Start serializes it into SSR
 * dehydration `<script>` tags or server-function responses. Preserves the
 * original message in local development; in production collapses non-Convex
 * runtime failures to the generic fallback while retaining any safe opaque
 * Convex Request ID for hydration parity and support correlation.
 */
export function formatSerializedErrorMessage(
  err: Error,
  isDev: boolean,
): string {
  if (isDev) {
    return err.message;
  }
  const requestId = extractErrorRequestId(err);
  return requestId !== null
    ? `[Request ID: ${requestId}] ${FALLBACK_MESSAGE}`
    : FALLBACK_MESSAGE;
}

const SAFE_REQUEST_ID_VALUE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Safely serialize a `ConvexError` for TanStack Start SSR dehydration and
 * server-function responses while preserving any opaque `[Request ID: ...]`
 * correlation token so client hydration matches SSR output identically.
 * Falls back to cleaned message text if `err.data` is not a valid Convex value.
 */
export function serializeConvexErrorPayload(err: ConvexError<Value>): string {
  const requestId = extractErrorRequestId(err);
  try {
    const jsonData = convexToJson(err.data);
    return JSON.stringify({ d: jsonData, r: requestId });
  } catch {
    return JSON.stringify({ d: cleanErrorMessage(err), r: requestId });
  }
}

/**
 * Safely deserialize a `ConvexError` payload (including untrusted client
 * server-function inputs) without throwing on malformed JSON or invalid Convex
 * values, restoring the optional `[Request ID: ...]` onto `err.message`.
 */
export function deserializeConvexErrorPayload(
  raw: unknown,
): ConvexError<Value> {
  if (typeof raw !== "string") {
    return new ConvexError(FALLBACK_MESSAGE);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new ConvexError(FALLBACK_MESSAGE);
  }
  if (typeof parsed !== "object" || parsed === null) {
    return new ConvexError(FALLBACK_MESSAGE);
  }
  const record = parsed as Record<string, unknown>;
  let data: Value = FALLBACK_MESSAGE;
  if ("d" in record && record.d !== undefined) {
    try {
      data = jsonToConvex(record.d as JSONValue);
    } catch {
      data = FALLBACK_MESSAGE;
    }
  }
  const err = new ConvexError<Value>(data);
  if (typeof record.r === "string" && SAFE_REQUEST_ID_VALUE.test(record.r)) {
    err.message = `[Request ID: ${record.r}] ${err.message}`;
  }
  return err;
}

/**
 * Safely deserialize a sanitized `Error` payload (defending against forged
 * non-string seroval payloads on `/_serverFn/*`).
 */
export function deserializeSafeErrorPayload(raw: unknown): Error {
  return new Error(typeof raw === "string" ? raw : FALLBACK_MESSAGE);
}

/** Alias kept for callers that prefer the explicit formatter name. */
export function formatAdminError(err: unknown): string {
  return cleanErrorMessage(err);
}
