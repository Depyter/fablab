import { isRateLimitError } from "@convex-dev/rate-limiter";
import {
  ConvexError,
  convexToJson,
  type JSONValue,
  jsonToConvex,
  type Value,
} from "convex/values";

const FALLBACK_MESSAGE = "Something went wrong. Please try again.";
const MAX_ERROR_LENGTH = 220;
const MAX_EXTRACT_DEPTH = 4;

const ENVELOPE_PREFIXES = [
  /^\[CONVEX[^\]]*\]\s*/i,
  /^\[Request ID:[^\]]*\]\s*/i,
  /^Server Error:?\s*/i,
  /^Uncaught\s+(?:Error|ConvexError):?\s*/i,
  /^ConvexError:\s*/i,
  /^Error:\s*/i,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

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
    // ConvexError carries user-facing payloads in `data`.
    if (isRecord(value) && "data" in value && value.data !== undefined) {
      collectMessageCandidates(value.data, depth + 1, out);
    }
    return;
  }
  if (isRecord(value)) {
    for (const key of ["message", "error", "data", "cause", "detail"]) {
      if (key in value) {
        collectMessageCandidates(value[key], depth + 1, out);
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

function extractCandidates(err: unknown): string[] {
  const candidates: string[] = [];
  collectMessageCandidates(err, 0, candidates);
  return candidates;
}

type JsonParseResult =
  { kind: "message"; value: string } | { kind: "unusable" } | { kind: "none" };

function parseJsonMessage(text: string): JsonParseResult {
  if (text === "null" || text === "undefined") return { kind: "unusable" };
  if (!text.startsWith('"') && !text.startsWith("{")) return { kind: "none" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text.startsWith("{") ? { kind: "unusable" } : { kind: "none" };
  }
  const direct = nonEmptyString(parsed);
  if (direct !== null) return { kind: "message", value: direct };
  if (isRecord(parsed)) {
    const message =
      nonEmptyString(parsed.message) ?? nonEmptyString(parsed.error);
    if (message !== null) return { kind: "message", value: message };
    if (isRecord(parsed.error)) {
      const nested = nonEmptyString(parsed.error.message);
      if (nested !== null) return { kind: "message", value: nested };
    }
  }
  return { kind: "unusable" };
}

function stripStackNoise(raw: string): string {
  const kept: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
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
  for (let step = 0; step < 8; step++) {
    const before = text;
    for (const prefix of ENVELOPE_PREFIXES) {
      text = text.replace(prefix, "");
    }
    text = text.trimStart();
    if (text === before) break;
  }
  text = stripStackNoise(text);
  if (!text) return null;

  const parsed = parseJsonMessage(text);
  if (parsed.kind === "unusable") return null;
  const candidate =
    parsed.kind === "message"
      ? parsed.value
      : (text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0) ?? "");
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
  // `isRateLimitError` reads `err.data.kind` without a null check.
  return (
    err instanceof ConvexError && isRecord(err.data) && isRateLimitError(err)
  );
}

/** Canonical admin error formatter: one cleaned line capped at 220 chars. */
export function cleanErrorMessage(err: unknown): string {
  if (isSafeRateLimitError(err)) {
    const seconds = Math.max(1, Math.ceil(err.data.retryAfter / 1000));
    return `Too many requests. Please wait ${seconds}s before trying again.`;
  }
  for (const candidate of extractCandidates(err)) {
    const cleaned = cleanEnvelope(candidate);
    if (cleaned) return cleaned;
  }
  return FALLBACK_MESSAGE;
}

const REQUEST_ID_PATTERN = /\[Request ID:\s*([A-Za-z0-9._-]{1,128})\]/i;

/** Extract an optional Convex request ID for support correlation. */
export function extractErrorRequestId(err: unknown): string | null {
  for (const candidate of extractCandidates(err)) {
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
 * Resolve what the root error boundary may display: production collapses raw
 * runtime failures to the fallback; development shows cleaned copy + stacks.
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

/** Sanitize an `Error` message before SSR dehydration / server-function output. */
export function formatSerializedErrorMessage(
  err: Error,
  isDev: boolean,
): string {
  if (isDev) return err.message;
  const requestId = extractErrorRequestId(err);
  return requestId !== null
    ? `[Request ID: ${requestId}] ${FALLBACK_MESSAGE}`
    : FALLBACK_MESSAGE;
}

const SAFE_REQUEST_ID_VALUE = /^[A-Za-z0-9._-]{1,128}$/;

/** Safely serialize a `ConvexError` payload while preserving its request ID. */
export function serializeConvexErrorPayload(err: ConvexError<Value>): string {
  const requestId = extractErrorRequestId(err);
  try {
    return JSON.stringify({ d: convexToJson(err.data), r: requestId });
  } catch {
    return JSON.stringify({ d: cleanErrorMessage(err), r: requestId });
  }
}

/** Safely deserialize a `ConvexError` payload from untrusted JSON input. */
export function deserializeConvexErrorPayload(
  raw: unknown,
): ConvexError<Value> {
  if (typeof raw !== "string") return new ConvexError(FALLBACK_MESSAGE);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new ConvexError(FALLBACK_MESSAGE);
  }
  if (!isRecord(parsed)) return new ConvexError(FALLBACK_MESSAGE);
  let data: Value = FALLBACK_MESSAGE;
  if ("d" in parsed && parsed.d !== undefined) {
    try {
      data = jsonToConvex(parsed.d as JSONValue);
    } catch {
      data = FALLBACK_MESSAGE;
    }
  }
  const err = new ConvexError<Value>(data);
  if (typeof parsed.r === "string" && SAFE_REQUEST_ID_VALUE.test(parsed.r)) {
    err.message = `[Request ID: ${parsed.r}] ${err.message}`;
  }
  return err;
}

/** Safely deserialize a sanitized `Error` payload from untrusted input. */
export function deserializeSafeErrorPayload(raw: unknown): Error {
  return new Error(typeof raw === "string" ? raw : FALLBACK_MESSAGE);
}

/** Alias kept for callers that prefer the explicit formatter name. */
export function formatAdminError(err: unknown): string {
  return cleanErrorMessage(err);
}
