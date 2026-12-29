// Pure HTTP security header and Content-Security-Policy helpers shared by
// src/start.ts (Worker SSR/API responses) and unit tests. Uses only standard
// Web APIs (crypto.getRandomValues, btoa, URL) so it runs identically on
// Cloudflare workerd, Node, and Bun.

export interface SecurityHeadersOptions {
  /** Only emit Strict-Transport-Security on HTTPS requests (never localhost HTTP). */
  isHttps: boolean;
}

export interface ContentSecurityPolicyOptions {
  /** Cryptographic per-request Base64 nonce stamped onto SSR scripts. */
  nonce: string;
  /** True when serving over HTTPS (enables upgrade-insecure-requests in prod). */
  isHttps: boolean;
  /**
   * True in Vite dev mode: emits Content-Security-Policy-Report-Only so Vite
   * HMR / React Fast Refresh inline preambles are audited without breaking dev.
   */
  isDev: boolean;
  convexUrl?: string;
  convexSiteUrl?: string;
  posthogHost?: string;
  /** True when PostHog telemetry is configured (VITE_POSTHOG_TOKEN non-empty). */
  posthogEnabled?: boolean;
}

export interface ContentSecurityPolicyHeader {
  headerName: "Content-Security-Policy" | "Content-Security-Policy-Report-Only";
  value: string;
}

const GOOGLE_FONTS_STYLE_ORIGIN = "https://fonts.googleapis.com";
const GOOGLE_FONTS_ASSET_ORIGIN = "https://fonts.gstatic.com";
const GOOGLE_AVATAR_ORIGIN = "https://*.googleusercontent.com";

const POSTHOG_US_ORIGINS = [
  "https://us.i.posthog.com",
  "https://us-assets.i.posthog.com",
] as const;

const POSTHOG_EU_ORIGINS = [
  "https://eu.i.posthog.com",
  "https://eu-assets.i.posthog.com",
] as const;

const POSTHOG_ORIGIN_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "https://us.i.posthog.com": POSTHOG_US_ORIGINS,
  "https://us.posthog.com": POSTHOG_US_ORIGINS,
  "https://app.posthog.com": POSTHOG_US_ORIGINS,
  "https://eu.i.posthog.com": POSTHOG_EU_ORIGINS,
  "https://eu.posthog.com": POSTHOG_EU_ORIGINS,
};

function resolvePostHogConnectOrigins(
  posthogHost: string | undefined,
  posthogEnabled: boolean,
): string[] {
  const trimmed = posthogHost?.trim();
  // Relative reverse-proxy paths (e.g. "/ingest") are already covered by 'self'.
  if (trimmed?.startsWith("/")) {
    return [];
  }
  const parsed = parseHttpOrigin(trimmed);
  if (parsed) {
    const mapped = POSTHOG_ORIGIN_ALIASES[parsed.httpOrigin];
    return mapped ? [...mapped] : [parsed.httpOrigin];
  }
  // posthog-js defaults to US Cloud when api_host is omitted/empty.
  return posthogEnabled ? [...POSTHOG_US_ORIGINS] : [];
}

/** Generate a 128-bit cryptographic Base64 nonce via Web Crypto. */
export function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function parseHttpOrigin(raw: string | undefined): {
  httpOrigin: string;
  wsOrigin: string;
} | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  return {
    httpOrigin: parsed.origin,
    wsOrigin: `${wsProtocol}//${parsed.host}`,
  };
}

function uniqueTokens(tokens: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of tokens) {
    if (!token || seen.has(token)) continue;
    seen.add(token);
    result.push(token);
  }
  return result;
}

/**
 * Determine whether a request URL was served over HTTPS. Trusts only the
 * request URL protocol (Cloudflare terminates TLS and sets `https:` on
 * `request.url` directly, avoiding spoofable `x-forwarded-proto` headers).
 */
export function isHttpsRequestUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Document/SSR requests outside `/api/` and `/_serverFn/` receive a per-request
 * CSP nonce header. API endpoints (`/api/auth/*`) and TanStack Start server
 * function RPCs (`/_serverFn/*`) still receive baseline security headers
 * without interfering with OAuth redirects or JSON payloads.
 */
export function shouldApplyDocumentCsp(request: Request): boolean {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  try {
    const pathname = new URL(request.url).pathname;
    if (
      pathname === "/api" ||
      pathname.startsWith("/api/") ||
      pathname === "/_serverFn" ||
      pathname.startsWith("/_serverFn/")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Baseline response security headers applied to every Worker response. */
export function buildSecurityHeaders(
  options: SecurityHeadersOptions,
): Record<string, string> {
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    ...(options.isHttps
      ? {
          "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
        }
      : {}),
  };
}

/**
 * Build a stack-aligned Content-Security-Policy tailored to TanStack Start,
 * React 19, next-themes, Radix UI / Recharts / GSAP, Google Fonts, Convex
 * realtime + file storage (images & video), and PostHog telemetry.
 */
export function buildContentSecurityPolicy(
  options: ContentSecurityPolicyOptions,
): ContentSecurityPolicyHeader {
  const convex = parseHttpOrigin(options.convexUrl);
  const convexSite = parseHttpOrigin(options.convexSiteUrl);
  const posthogOrigins = resolvePostHogConnectOrigins(
    options.posthogHost,
    options.posthogEnabled ?? false,
  );

  // Strict nonce-based script policy: `'strict-dynamic'` propagates trust to
  // dynamically loaded Vite chunks / PostHog modules without loosening host
  // allowlists in CSP2 fallback browsers.
  const scriptSrc = uniqueTokens([
    "'self'",
    `'nonce-${options.nonce}'`,
    "'strict-dynamic'",
  ]);

  // Radix UI positioning, Calendar timeline slots, Recharts, and GSAP rely on
  // inline style attributes; keep script-src strictly nonce-gated while
  // allowing inline styles and Google Fonts stylesheets.
  const styleSrc = uniqueTokens([
    "'self'",
    "'unsafe-inline'",
    GOOGLE_FONTS_STYLE_ORIGIN,
  ]);

  const fontSrc = uniqueTokens(["'self'", GOOGLE_FONTS_ASSET_ORIGIN, "data:"]);

  const imgSrc = uniqueTokens([
    "'self'",
    "data:",
    "blob:",
    GOOGLE_AVATAR_ORIGIN,
    ...(convex ? [convex.httpOrigin] : []),
    ...(convexSite ? [convexSite.httpOrigin] : []),
  ]);

  // Chat messages and booking attachments render `<video>` elements backed by
  // Convex storage URLs and local object-URL previews.
  const mediaSrc = uniqueTokens([
    "'self'",
    "blob:",
    ...(convex ? [convex.httpOrigin] : []),
    ...(convexSite ? [convexSite.httpOrigin] : []),
  ]);

  const connectSrc = uniqueTokens([
    "'self'",
    ...(convex ? [convex.httpOrigin, convex.wsOrigin] : []),
    ...(convexSite ? [convexSite.httpOrigin, convexSite.wsOrigin] : []),
    ...posthogOrigins,
  ]);

  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    `script-src ${scriptSrc.join(" ")}`,
    `style-src ${styleSrc.join(" ")}`,
    `font-src ${fontSrc.join(" ")}`,
    `img-src ${imgSrc.join(" ")}`,
    `media-src ${mediaSrc.join(" ")}`,
    `connect-src ${connectSrc.join(" ")}`,
    "worker-src 'self' blob:",
    ...(options.isHttps && !options.isDev ? ["upgrade-insecure-requests"] : []),
  ];

  return {
    headerName: options.isDev
      ? "Content-Security-Policy-Report-Only"
      : "Content-Security-Policy",
    value: directives.join("; "),
  };
}
