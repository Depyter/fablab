// Shared provider error classification and sanitization for moderation,
// email, and outbound webhook adapters.
// Transient errors are safe to retry with backoff; permanent errors must fail
// closed without retrying (bad config, invalid request, malformed response).
import { truncateUtf16Safe } from "../text";

export type ProviderErrorKind = "transient" | "permanent";

export interface ProviderErrorOptions {
  provider: string;
  status?: number;
  code?: string;
  cause?: unknown;
}

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly provider: string;
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly retryable: boolean;

  constructor(
    message: string,
    kind: ProviderErrorKind,
    options: ProviderErrorOptions,
  ) {
    super(message);
    this.name =
      kind === "transient"
        ? "TransientProviderError"
        : "PermanentProviderError";
    this.kind = kind;
    this.provider = options.provider;
    this.status = options.status;
    this.code = options.code;
    this.retryable = kind === "transient";
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export class TransientProviderError extends ProviderError {
  constructor(message: string, options: ProviderErrorOptions) {
    super(message, "transient", options);
    this.name = "TransientProviderError";
  }
}

export class PermanentProviderError extends ProviderError {
  constructor(message: string, options: ProviderErrorOptions) {
    super(message, "permanent", options);
    this.name = "PermanentProviderError";
  }
}

export function isTransientProviderError(error: unknown): boolean {
  return error instanceof ProviderError && error.kind === "transient";
}

export function isPermanentProviderError(error: unknown): boolean {
  return error instanceof ProviderError && error.kind === "permanent";
}

/** Extract an HTTP-ish status code from SDK/fetch errors without trusting shape. */
export function statusCodeFromUnknown(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as Record<string, unknown>;
  const candidates: unknown[] = [
    record.status,
    record.statusCode,
    record.httpStatus,
    (record.response as Record<string, unknown> | undefined)?.status,
  ];
  for (const candidate of candidates) {
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate >= 100 &&
      candidate <= 599
    ) {
      return candidate;
    }
  }
  return undefined;
}

/** Network/timeout/rate-limit/5xx statuses worth retrying. */
export function isTransientHttpStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 409 ||
    status === 425 ||
    status === 429 ||
    status >= 500
  );
}

const TRANSIENT_ERROR_NAMES = new Set([
  "AbortError",
  "TimeoutError",
  "APIConnectionError",
  "APIConnectionTimeoutError",
]);

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

const TRANSIENT_MESSAGE_PATTERN =
  /\btimed?\s*out\b|\btimeout\b|\bnetwork\b|\btemporar(?:y|ily)\b|\brate.?limit(?:ed|ing)?\b|\btoo many requests\b|\b(?:ECONN[A-Z]+|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE)\b|\b(?:status\s*(?:code)?\s*[:=]?\s*|HTTP(?:\/[\d.]+)?\s+)(?:408|409|425|429|5\d\d)\b/i;

const PERMANENT_STATUS_MESSAGE_PATTERN =
  /\b(?:status\s*(?:code)?\s*[:=]?\s*|HTTP(?:\/[\d.]+)?\s+)(?:400|401|402|403|404|405|406|407|410|411|412|413|414|415|416|417|421|422|423|424|426|428|431|451)\b/i;

export interface SanitizeProviderErrorMessageOptions {
  fallback?: string;
  maxLength?: number;
}

/**
 * Redact, strip control characters from, collapse whitespace in, and bound a
 * provider-supplied error/reason string before it is persisted or logged.
 * Known credential shapes (key prefixes, Bearer tokens, `key=value` secrets),
 * email addresses (PII), and control characters never survive; benign text
 * is preserved verbatim apart from whitespace/control normalization. Empty or
 * non-string input yields the fallback (default "Provider error").
 */
function redactUrlSecrets(raw: string): string {
  const trailingMatch = /[.,;)\]}]+$/.exec(raw);
  const trailing = trailingMatch ? trailingMatch[0] : "";
  const candidate = trailing ? raw.slice(0, -trailing.length) : raw;
  try {
    const parsed = new URL(candidate);
    return `${parsed.origin}${parsed.pathname}${trailing}`;
  } catch {
    return (
      candidate.replace(/\/\/[^/\s@]+@/, "//").replace(/[?#].*$/, "") + trailing
    );
  }
}

/**
 * Redact secrets/tokens/PII, URL credentials/query params, and control
 * characters from provider error text, then bound the UTF-16 length before
 * persisting to DB/audits or logging.
 */
export function sanitizeProviderErrorMessage(
  value: unknown,
  options: SanitizeProviderErrorMessageOptions = {},
): string {
  const fallback = options.fallback ?? "Provider error";
  const maxLength =
    options.maxLength !== undefined &&
    Number.isSafeInteger(options.maxLength) &&
    options.maxLength > 0
      ? options.maxLength
      : 500;
  const boundedFallback =
    truncateUtf16Safe(fallback, maxLength) ||
    truncateUtf16Safe("Provider error", maxLength);
  if (typeof value !== "string") return boundedFallback;
  const redacted = value
    .replace(/\p{Cc}/gu, " ")
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (match) => redactUrlSecrets(match))
    .replace(/\b(?:re|sk|rk|pk|whsec)[_-][A-Za-z0-9_-]{4,}\b/gi, "[redacted]")
    .replace(
      /\b(authorization)(\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?[^\s,;]+/gi,
      "$1$2[redacted]",
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password)\b(\s*[:=]\s*)[^\s,;]+/gi,
      "$1$2[redacted]",
    )
    .replace(
      /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
      "[redacted]",
    )
    .replace(/\s+/g, " ")
    .trim();
  if (!redacted) return boundedFallback;
  return truncateUtf16Safe(redacted, maxLength) || boundedFallback;
}

export function classifyProviderError(
  provider: string,
  error: unknown,
  options: { fallbackKind?: ProviderErrorKind } = {},
): ProviderError {
  if (error instanceof ProviderError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const status = statusCodeFromUnknown(error);
  const codeValue =
    typeof error === "object" && error !== null
      ? (error as { code?: unknown }).code
      : undefined;
  const code = typeof codeValue === "string" ? codeValue : undefined;
  if (status !== undefined) {
    if (isTransientHttpStatus(status)) {
      return new TransientProviderError(
        message || `${provider} HTTP ${status}`,
        {
          provider,
          status,
          code,
          cause: error,
        },
      );
    }
    return new PermanentProviderError(message || `${provider} HTTP ${status}`, {
      provider,
      status,
      code,
      cause: error,
    });
  }
  const name = error instanceof Error ? error.name : "";
  // Explicit permanent HTTP status/message patterns win over transient
  // keywords (e.g. "HTTP 400: timeout"). Bare numbers never match: numeric
  // statuses require an HTTP/status-code context.
  if (PERMANENT_STATUS_MESSAGE_PATTERN.test(message)) {
    return new PermanentProviderError(message || `${provider} request failed`, {
      provider,
      code,
      cause: error,
    });
  }
  const transient =
    TRANSIENT_ERROR_NAMES.has(name) ||
    (code !== undefined && TRANSIENT_ERROR_CODES.has(code)) ||
    TRANSIENT_MESSAGE_PATTERN.test(message);
  if (transient) {
    return new TransientProviderError(message || `${provider} request failed`, {
      provider,
      code,
      cause: error,
    });
  }
  const fallbackKind = options.fallbackKind ?? "transient";
  if (fallbackKind === "permanent") {
    return new PermanentProviderError(message || `${provider} request failed`, {
      provider,
      code,
      cause: error,
    });
  }
  return new TransientProviderError(message || `${provider} request failed`, {
    provider,
    code,
    cause: error,
  });
}
