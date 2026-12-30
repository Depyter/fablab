// Pure HTTP security header and CSP helpers shared by src/start.ts and tests.
// Uses only standard Web APIs so it runs identically on workerd, Node, Bun.

export interface SecurityHeadersOptions {
  isHttps: boolean;
}

export interface ContentSecurityPolicyOptions {
  nonce: string;
  isHttps: boolean;
  isDev: boolean;
  convexUrl?: string;
  convexSiteUrl?: string;
  posthogHost?: string;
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

interface ParsedOrigin {
  httpOrigin: string;
  wsOrigin: string;
}

function parseHttpOrigin(raw: string | undefined): ParsedOrigin | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  return {
    httpOrigin: parsed.origin,
    wsOrigin: `${parsed.protocol === "https:" ? "wss:" : "ws:"}//${parsed.host}`,
  };
}

function resolvePostHogConnectOrigins(
  posthogHost: string | undefined,
  posthogEnabled: boolean,
): string[] {
  const trimmed = posthogHost?.trim();
  if (trimmed?.startsWith("/")) return [];
  const parsed = parseHttpOrigin(trimmed);
  if (parsed) {
    const mapped = POSTHOG_ORIGIN_ALIASES[parsed.httpOrigin];
    return mapped ? [...mapped] : [parsed.httpOrigin];
  }
  return posthogEnabled ? [...POSTHOG_US_ORIGINS] : [];
}

/** Generate a 128-bit cryptographic Base64 nonce via Web Crypto. */
export function generateCspNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

function uniqueTokens(tokens: ReadonlyArray<string>): string[] {
  return [...new Set(tokens.filter((token) => token.length > 0))];
}

function matchesPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/** Trust only the request URL protocol (`https:`), never forwarded headers. */
export function isHttpsRequestUrl(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

/** Apply document CSP only to GET/HEAD requests outside `/api` and `/_serverFn`. */
export function shouldApplyDocumentCsp(request: Request): boolean {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  try {
    const pathname = new URL(request.url).pathname;
    return !["/api", "/_serverFn"].some((prefix) =>
      matchesPrefix(pathname, prefix),
    );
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
 * Build a stack-aligned CSP for TanStack Start, React 19, next-themes, Radix,
 * Google Fonts, Convex realtime/storage, and PostHog telemetry.
 */
export function buildContentSecurityPolicy(
  options: ContentSecurityPolicyOptions,
): ContentSecurityPolicyHeader {
  const convex = parseHttpOrigin(options.convexUrl);
  const convexSite = parseHttpOrigin(options.convexSiteUrl);
  const convexOrigins = [convex, convexSite].filter(
    (origin): origin is ParsedOrigin => origin !== null,
  );
  const posthogOrigins = resolvePostHogConnectOrigins(
    options.posthogHost,
    options.posthogEnabled ?? false,
  );
  const httpOrigins = convexOrigins.map((origin) => origin.httpOrigin);
  const connectOrigins = convexOrigins.flatMap((origin) => [
    origin.httpOrigin,
    origin.wsOrigin,
  ]);

  const directives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    `script-src ${uniqueTokens([
      "'self'",
      `'nonce-${options.nonce}'`,
      "'strict-dynamic'",
    ]).join(" ")}`,
    `style-src ${uniqueTokens([
      "'self'",
      "'unsafe-inline'",
      GOOGLE_FONTS_STYLE_ORIGIN,
    ]).join(" ")}`,
    `font-src ${uniqueTokens([
      "'self'",
      GOOGLE_FONTS_ASSET_ORIGIN,
      "data:",
    ]).join(" ")}`,
    `img-src ${uniqueTokens([
      "'self'",
      "data:",
      "blob:",
      GOOGLE_AVATAR_ORIGIN,
      ...httpOrigins,
    ]).join(" ")}`,
    `media-src ${uniqueTokens(["'self'", "blob:", ...httpOrigins]).join(" ")}`,
    `connect-src ${uniqueTokens([
      "'self'",
      ...connectOrigins,
      ...posthogOrigins,
    ]).join(" ")}`,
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
