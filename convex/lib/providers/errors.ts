// Provider error sanitizer: extracts a message and redacts secrets/PII before
// persistence or logging.
import { truncateUtf16Safe } from "../text";

export interface SanitizeProviderErrorMessageOptions {
  fallback?: string;
  maxLength?: number;
  /** Additional literal secrets (e.g. configured API keys) to redact. */
  extraSecrets?: ReadonlyArray<string>;
}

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
  const working =
    typeof value === "string"
      ? value
      : value instanceof Error
        ? value.message || value.name
        : "";
  if (!working) return boundedFallback;
  const redacted = (options.extraSecrets ?? [])
    .filter((secret) => typeof secret === "string" && secret.length > 0)
    .reduce((text, secret) => text.split(secret).join("[redacted]"), working)
    .replace(/\p{Cc}/gu, " ")
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (match) => {
      const trailingMatch = /[.,;)\]}]+$/.exec(match);
      const trailing = trailingMatch ? trailingMatch[0] : "";
      const candidate = trailing ? match.slice(0, -trailing.length) : match;
      try {
        const parsed = new URL(candidate);
        return `${parsed.origin}${parsed.pathname}${trailing}`;
      } catch {
        return (
          candidate.replace(/\/\/[^/\s@]+@/, "//").replace(/[?#].*$/, "") +
          trailing
        );
      }
    })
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
