// Typed call-time environment config accessor (no import-time caching).
// Optional getters return `undefined`; required secrets use require helpers.
function readEnv(name: string): string | undefined {
  if (typeof process === "undefined") {
    return undefined;
  }
  const proc: { env?: Record<string, string | undefined> } = process;
  return proc.env?.[name];
}

function readNonEmptyEnv(name: string): string | undefined {
  const value = readEnv(name)?.trim();
  return value !== undefined && value.length > 0 ? value : undefined;
}

export function getViteEnv(): string | undefined {
  return readEnv("VITE_ENV");
}

export function isPreviewEnvironment(): boolean {
  const env = readEnv("VITE_ENV");
  return env === "preview" || env === "development";
}

export function isDevelopmentEnvironment(): boolean {
  return readEnv("VITE_ENV") === "development";
}

export function getSiteUrl(): string | undefined {
  return readNonEmptyEnv("CURRENT_SITE_URL");
}

export function getOAuthProxyProductionUrl(): string | undefined {
  return readNonEmptyEnv("OAUTH_PROXY_PRODUCTION_URL");
}

export function getOAuthProxySecret(): string | undefined {
  return readNonEmptyEnv("OAUTH_PROXY_SECRET");
}

export function getOAuthProxyAllowedOrigins(): string[] {
  const raw = readEnv("OAUTH_PROXY_ALLOWED_ORIGINS");
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseSiteOrigin(raw: string, label: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid absolute URL`);
  }
}

/**
 * Resolve canonical `https://` origin for Better Auth `oAuthProxy`. Production
 * checks are enforced here so callers cannot bypass them on `prod:*` deployments.
 */
export function resolveOAuthProxyProductionUrl(
  siteUrl: string | undefined,
  isPreview: boolean,
): string | undefined {
  const effectivePreview = isPreview && !isProductionDeployment();
  const raw = getOAuthProxyProductionUrl();
  if (raw !== undefined) {
    const parsed = parseSiteOrigin(raw, "OAUTH_PROXY_PRODUCTION_URL");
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
      const parsedSite = parseSiteOrigin(siteUrl, "CURRENT_SITE_URL");
      if (parsed.origin !== parsedSite.origin) {
        throw new Error(
          "OAUTH_PROXY_PRODUCTION_URL must match CURRENT_SITE_URL origin in production",
        );
      }
    }
    return parsed.origin;
  }

  if (!effectivePreview && siteUrl !== undefined) {
    const parsedSite = parseSiteOrigin(siteUrl, "CURRENT_SITE_URL");
    if (parsedSite.protocol !== "https:") {
      throw new Error("CURRENT_SITE_URL must use https:// in production");
    }
    return parsedSite.origin;
  }

  return undefined;
}

interface ResolvedAuthOrigin {
  siteUrl: string | undefined;
  trustedOrigins: string[];
  isHttps: boolean;
}

/**
 * Resolve Better Auth `baseURL`, `trustedOrigins`, and HTTPS flag fail-closed.
 * Non-preview/non-development environments require an HTTPS `CURRENT_SITE_URL`;
 * only `VITE_ENV=development` permits `http://`.
 */
export function resolveAuthSiteOrigin(): ResolvedAuthOrigin {
  const raw = readNonEmptyEnv("CURRENT_SITE_URL");
  const isProd = !isPreviewEnvironment() || isProductionDeployment();
  const isDev = isDevelopmentEnvironment() && !isProductionDeployment();

  if (raw === undefined) {
    if (isProd) {
      throw new Error("CURRENT_SITE_URL is not configured for production");
    }
    return { siteUrl: undefined, trustedOrigins: [], isHttps: false };
  }

  const parsed = parseSiteOrigin(raw, "CURRENT_SITE_URL");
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

  return { siteUrl: raw, trustedOrigins: [parsed.origin], isHttps };
}

interface AuthEnv {
  siteUrl: string | undefined;
  secret: string | undefined;
  google: { clientId: string | undefined; clientSecret: string | undefined };
}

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

export function requireBetterAuthSecret(): string {
  const secret = readNonEmptyEnv("BETTER_AUTH_SECRET");
  if (secret === undefined) {
    throw new Error("BETTER_AUTH_SECRET is not configured");
  }
  return secret;
}

export function getOpenAiConfig(): { apiKey?: string } {
  return { apiKey: readNonEmptyEnv("OPENAI_API_KEY") };
}

export function isUnmoderatedFilesAllowed(): boolean {
  return readEnv("ALLOW_UNMODERATED_FILES") === "true";
}

export function isUnmoderatedTextAllowed(): boolean {
  return readEnv("ALLOW_UNMODERATED_TEXT") === "true";
}

export function getResendConfig(): {
  testMode: boolean;
  apiKey?: string;
  webhookSecret?: string;
} {
  return {
    testMode: readEnv("RESEND_TEST_MODE") === "true",
    apiKey: readNonEmptyEnv("RESEND_API_KEY"),
    webhookSecret: readNonEmptyEnv("RESEND_WEBHOOK_SECRET"),
  };
}

export function getPlatformAdminEmails(): string[] {
  const raw = readEnv("PLATFORM_ADMIN_EMAILS");
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

export function getConvexDeployment(): string | undefined {
  return readEnv("CONVEX_DEPLOYMENT");
}

interface DummySeederConfig {
  viteEnv: string | undefined;
  deployment: string;
  enabled: boolean;
}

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

export function isDummySeederEnabled(
  config: DummySeederConfig = getDummySeederConfig(),
): boolean {
  return getDummySeederDisabledReasons(config).length === 0;
}
