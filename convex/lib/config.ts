// Single typed environment/config accessor for Convex functions.
//
// Every getter reads process.env at call time (no import-time caching) so
// Vitest `withEnv` fixtures and runtime env rotation observe current values.
// Secrets are never cast from possibly-undefined values: optional getters
// return `undefined` and required secrets go through explicit require helpers.

function readEnv(name: string): string | undefined {
  if (typeof process === "undefined") {
    return undefined;
  }
  const proc: { env?: Record<string, string | undefined> } = process;
  return proc.env?.[name];
}

function readNonEmptyEnv(name: string): string | undefined {
  const value = readEnv(name);
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Raw VITE_ENV value, if set. */
export function getViteEnv(): string | undefined {
  return readEnv("VITE_ENV");
}

/** True only for preview/development environments. */
export function isPreviewEnvironment(): boolean {
  const env = readEnv("VITE_ENV");
  return env === "preview" || env === "development";
}

/** True only for development environments. */
export function isDevelopmentEnvironment(): boolean {
  return readEnv("VITE_ENV") === "development";
}

/** Current site URL (Better Auth baseURL), if configured. */
export function getSiteUrl(): string | undefined {
  return readNonEmptyEnv("CURRENT_SITE_URL");
}

/**
 * Optional production origin for Better Auth's `oAuthProxy` plugin (e.g.
 * `https://fablab.harleyvan.com`). Set on preview deployments so Google OAuth
 * routes through production's registered callback URI and returns back to the
 * preview origin.
 */
export function getOAuthProxyProductionUrl(): string | undefined {
  return readNonEmptyEnv("OAUTH_PROXY_PRODUCTION_URL");
}

/**
 * Optional dedicated encryption secret for Better Auth's `oAuthProxy` plugin.
 * Recommended so production and preview deployments do not need to share
 * `BETTER_AUTH_SECRET`. When unset, Better Auth falls back to
 * `BETTER_AUTH_SECRET`.
 */
export function getOAuthProxySecret(): string | undefined {
  return readNonEmptyEnv("OAUTH_PROXY_SECRET");
}

/**
 * Optional comma-separated allowlist of preview origins (exact origins or
 * `*` host wildcards, e.g.
 * `https://pr-*-fablab-preview.acabalharleyvan.workers.dev`) permitted as
 * production `oAuthProxy` redirect targets.
 */
export function getOAuthProxyAllowedOrigins(): string[] {
  const raw = readEnv("OAUTH_PROXY_ALLOWED_ORIGINS");
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Resolve the canonical `https://` origin used by Better Auth's `oAuthProxy`
 * plugin.
 *
 * - Enforces `!isProductionDeployment()` internally so callers cannot bypass
 *   production checks on `prod:*` deployments.
 * - When `OAUTH_PROXY_PRODUCTION_URL` is configured, it must be a valid
 *   credential-free `https://` origin with no path/query/hash (trailing `/`
 *   allowed); malformed or non-HTTPS values fail closed.
 * - When unset in production (`!effectivePreview`) and `siteUrl` is defined,
 *   defaults to `new URL(siteUrl).origin` (validating HTTPS) so production
 *   automatically handles stateless OAuth proxy callbacks for preview
 *   deployments without extra env config.
 * - When unset in preview/development (`effectivePreview`), returns `undefined`.
 */
export function resolveOAuthProxyProductionUrl(
  siteUrl: string | undefined,
  isPreview: boolean,
): string | undefined {
  const effectivePreview = isPreview && !isProductionDeployment();
  const raw = getOAuthProxyProductionUrl();
  if (raw !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(
        "OAUTH_PROXY_PRODUCTION_URL must be a valid absolute URL",
      );
    }
    if (parsed.protocol !== "https:") {
      throw new Error("OAUTH_PROXY_PRODUCTION_URL must use https://");
    }
    if (parsed.username.length > 0 || parsed.password.length > 0) {
      throw new Error(
        "OAUTH_PROXY_PRODUCTION_URL must not contain credentials",
      );
    }
    if (
      parsed.pathname !== "/" ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      throw new Error(
        "OAUTH_PROXY_PRODUCTION_URL must be a bare origin without path, query, or fragment",
      );
    }
    if (!effectivePreview && siteUrl !== undefined) {
      let parsedSite: URL;
      try {
        parsedSite = new URL(siteUrl);
      } catch {
        throw new Error("CURRENT_SITE_URL must be a valid absolute URL");
      }
      if (parsed.origin !== parsedSite.origin) {
        throw new Error(
          "OAUTH_PROXY_PRODUCTION_URL must match CURRENT_SITE_URL origin in production",
        );
      }
    }
    return parsed.origin;
  }

  if (!effectivePreview && siteUrl !== undefined) {
    let parsedSite: URL;
    try {
      parsedSite = new URL(siteUrl);
    } catch {
      throw new Error("CURRENT_SITE_URL must be a valid absolute URL");
    }
    if (parsedSite.protocol !== "https:") {
      throw new Error("CURRENT_SITE_URL must use https:// in production");
    }
    return parsedSite.origin;
  }

  return undefined;
}

export interface ResolvedAuthOrigin {
  siteUrl: string | undefined;
  trustedOrigins: string[];
  isHttps: boolean;
}

/**
 * Resolve Better Auth `baseURL`, explicit `trustedOrigins`, and protocol flag
 * from `CURRENT_SITE_URL`. Matches `isPreviewEnvironment()`'s fail-closed
 * posture: any non-preview/non-development environment (including self-hosted
 * production where `VITE_ENV` and `CONVEX_DEPLOYMENT` may both be unset) fails
 * closed if `CURRENT_SITE_URL` is missing, malformed, or not `https://`.
 * Hosted preview (`VITE_ENV=preview`) also requires `https://` so preview
 * cookies stay `Secure` and OAuth callbacks never traverse plaintext HTTP;
 * only `VITE_ENV=development` permits `http://`.
 */
export function resolveAuthSiteOrigin(): ResolvedAuthOrigin {
  const raw = readNonEmptyEnv("CURRENT_SITE_URL");
  const isProd = !isPreviewEnvironment() || isProductionDeployment();
  const isDev = isDevelopmentEnvironment() && !isProductionDeployment();

  if (raw === undefined || raw.length === 0) {
    if (isProd) {
      throw new Error("CURRENT_SITE_URL is not configured for production");
    }
    return { siteUrl: undefined, trustedOrigins: [], isHttps: false };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("CURRENT_SITE_URL must be a valid absolute URL");
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error("CURRENT_SITE_URL must not contain credentials");
  }

  const isHttps = parsed.protocol === "https:";
  if (!isHttps && parsed.protocol !== "http:") {
    throw new Error("CURRENT_SITE_URL must use http:// or https://");
  }
  if (isProd && !isHttps) {
    throw new Error("CURRENT_SITE_URL must use https:// in production");
  }
  if (!isDev && !isHttps) {
    throw new Error("CURRENT_SITE_URL must use https:// in preview");
  }

  return {
    siteUrl: raw,
    trustedOrigins: [parsed.origin],
    isHttps,
  };
}

export interface GoogleAuthEnv {
  clientId: string | undefined;
  clientSecret: string | undefined;
}

export interface AuthEnv {
  siteUrl: string | undefined;
  secret: string | undefined;
  google: GoogleAuthEnv;
}

/** Optional Better Auth environment values; callers decide which are required. */
export function getAuthEnv(): AuthEnv {
  return {
    siteUrl: getSiteUrl(),
    secret: readNonEmptyEnv("BETTER_AUTH_SECRET"),
    google: {
      clientId: readNonEmptyEnv("GOOGLE_CLIENT_ID"),
      clientSecret: readNonEmptyEnv("GOOGLE_CLIENT_SECRET"),
    },
  };
}

/** Required Better Auth secret; throws a clear error when missing/empty. */
export function requireBetterAuthSecret(): string {
  const secret = readNonEmptyEnv("BETTER_AUTH_SECRET");
  if (secret === undefined) {
    throw new Error("BETTER_AUTH_SECRET is not configured");
  }
  return secret;
}

export interface OpenAiConfig {
  apiKey?: string;
}

/** OpenAI provider config; absence of the key leaves moderation fail-closed. */
export function getOpenAiConfig(): OpenAiConfig {
  return { apiKey: readNonEmptyEnv("OPENAI_API_KEY") };
}

/** File-gateway bypass: only exactly ALLOW_UNMODERATED_FILES=true enables it. */
export function isUnmoderatedFilesAllowed(): boolean {
  return readEnv("ALLOW_UNMODERATED_FILES") === "true";
}

/** Text-moderation bypass: only exactly ALLOW_UNMODERATED_TEXT=true enables it. */
export function isUnmoderatedTextAllowed(): boolean {
  return readEnv("ALLOW_UNMODERATED_TEXT") === "true";
}

export interface ResendConfig {
  testMode: boolean;
  apiKey?: string;
  webhookSecret?: string;
}

/** Resend component config. Test-mode apiKey fallback is applied by the caller. */
export function getResendConfig(): ResendConfig {
  return {
    testMode: readEnv("RESEND_TEST_MODE") === "true",
    apiKey: readNonEmptyEnv("RESEND_API_KEY"),
    webhookSecret: readNonEmptyEnv("RESEND_WEBHOOK_SECRET"),
  };
}

/** Comma-separated platform-admin allowlist (trimmed, lowercased, non-empty). */
export function getPlatformAdminEmails(): string[] {
  const raw = readEnv("PLATFORM_ADMIN_EMAILS");
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

/** Raw deployment id (e.g. "prod:..." / "dev:..." / "anonymous:..."). */
export function getConvexDeployment(): string | undefined {
  return readEnv("CONVEX_DEPLOYMENT");
}

export interface DummySeederConfig {
  viteEnv: string | undefined;
  deployment: string;
  enabled: boolean;
}

/** Raw dummy-seeder gate values. Use isDummySeederEnabled() for the full gate. */
export function getDummySeederConfig(): DummySeederConfig {
  return {
    viteEnv: readEnv("VITE_ENV"),
    deployment: readEnv("CONVEX_DEPLOYMENT") ?? "",
    enabled: readEnv("ENABLE_DUMMY_SEEDER") === "true",
  };
}

export function isProductionDeployment(
  deployment: string | undefined = readEnv("CONVEX_DEPLOYMENT") ?? "",
): boolean {
  return deployment.startsWith("prod:");
}

/** Returns the exact guard failures (ordered) for the dummy seeder. */
export function getDummySeederDisabledReasons(
  config: DummySeederConfig = getDummySeederConfig(),
): string[] {
  const problems: string[] = [];
  if (config.viteEnv !== "development") {
    problems.push('VITE_ENV must be "development"');
  }
  if (isProductionDeployment(config.deployment)) {
    problems.push("production deployments are not allowed");
  }
  if (!config.enabled) {
    problems.push('ENABLE_DUMMY_SEEDER must be "true"');
  }
  return problems;
}

/** Full dev-only dummy seeder gate: development + non-prod + enabled flag. */
export function isDummySeederEnabled(
  config: DummySeederConfig = getDummySeederConfig(),
): boolean {
  return getDummySeederDisabledReasons(config).length === 0;
}
