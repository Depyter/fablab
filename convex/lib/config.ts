// Single typed environment/config accessor for Convex functions.
//
// Every getter reads process.env at call time (no import-time caching) so
// Vitest `withEnv` fixtures and runtime env rotation observe current values.
// Secrets are never cast from possibly-undefined values: optional getters
// return `undefined` and required secrets go through explicit require helpers.

function readEnv(name: string): string | undefined {
  if (typeof process === "undefined" || process.env === undefined) {
    return undefined;
  }
  return process.env[name];
}

function readNonEmptyEnv(name: string): string | undefined {
  const value = readEnv(name);
  return value !== undefined && value.length > 0 ? value : undefined;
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
  return readEnv("CURRENT_SITE_URL");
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
