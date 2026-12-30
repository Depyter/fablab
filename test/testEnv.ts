// Explicit test-environment fixtures.
//
// Importing this module has NO side effects. Integration suites opt into a
// fixture at file scope (or inside a specific test) so that the default test
// environment stays fail-closed: no moderation bypass, no inherited developer
// provider key, and no hidden global override.

// Every environment-managed key (fixture surface plus auth/deployment config
// read by convex/lib/config.ts). Shell/CI values are stripped before tests,
// and every key can be safely overridden via `withEnv`.
export const SANITIZED_TEST_ENV_KEYS = [
  "ALLOW_UNMODERATED_TEXT",
  "ALLOW_UNMODERATED_FILES",
  "OPENAI_API_KEY",
  "RESEND_TEST_MODE",
  "RESEND_API_KEY",
  "RESEND_WEBHOOK_SECRET",
  "DISABLE_SCHEDULED_EMAILS",
  "VITE_ENV",
  "PLATFORM_ADMIN_EMAILS",
  "ENABLE_DUMMY_SEEDER",
  "CONVEX_DEPLOYMENT",
  "BETTER_AUTH_SECRET",
  "CURRENT_SITE_URL",
  "OAUTH_PROXY_PRODUCTION_URL",
  "OAUTH_PROXY_SECRET",
  "OAUTH_PROXY_ALLOWED_ORIGINS",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
] as const;

export type TestEnvKey = (typeof SANITIZED_TEST_ENV_KEYS)[number];
type SanitizedTestEnvKey = TestEnvKey;

export type TestEnvOverrides = Partial<Record<TestEnvKey, string | undefined>>;

type TestEnvironment = Record<string, string | undefined>;

// Values inherited from the developer shell / CI environment are captured
// once, before any test code runs, so fail-closed sanitization can tell them
// apart from values a test sets explicitly later.
const inheritedTestEnvironment: Record<string, string | undefined> = {};
for (const key of SANITIZED_TEST_ENV_KEYS) {
  inheritedTestEnvironment[key] = process.env[key];
}

// Keys whose inherited values were removed by sanitizeInheritedTestEnvironment.
// Values present afterwards are explicit test setup (e.g. helper defaults) and
// must be restored by withEnv even if they equal the old shell value.
const sanitizedInheritedKeys = new Set<SanitizedTestEnvKey>();

function inheritedBaseline(key: TestEnvKey): string | undefined {
  return sanitizedInheritedKeys.has(key)
    ? undefined
    : inheritedTestEnvironment[key];
}

let unmoderatedTextFixtureActive = false;
let unmoderatedTextSnapshot:
  | {
      allowUnmoderatedText: string | undefined;
      openAiKey: string | undefined;
    }
  | undefined;

function setOrDeleteEnv(name: TestEnvKey, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

/**
 * Remove provider/moderation/deployment configuration inherited from the
 * developer shell so tests start fail-closed. Called once by test/helper.ts
 * before any test code runs; values set explicitly by a test afterwards are
 * preserved.
 *
 * `env` and `inherited` are injectable so unit tests can exercise the
 * sanitization contract without mutating the real process environment.
 */
export function sanitizeInheritedTestEnvironment(
  env: TestEnvironment = process.env,
  inherited: Readonly<
    Record<string, string | undefined>
  > = inheritedTestEnvironment,
): void {
  for (const key of SANITIZED_TEST_ENV_KEYS) {
    const inheritedValue = inherited[key];
    if (inheritedValue !== undefined && env[key] === inheritedValue) {
      delete env[key];
      if (env === process.env) {
        sanitizedInheritedKeys.add(key);
      }
    }
  }
}

/**
 * Explicit opt-in for suites that create/read benign content without testing
 * moderation. Enables the non-production text bypass and removes any provider
 * key so no accidental network call can occur.
 */
export function enableUnmoderatedTextForTests(): void {
  if (!unmoderatedTextFixtureActive) {
    const currentAllow = process.env.ALLOW_UNMODERATED_TEXT;
    const currentKey = process.env.OPENAI_API_KEY;
    const inheritedAllow = inheritedBaseline("ALLOW_UNMODERATED_TEXT");
    const inheritedKey = inheritedBaseline("OPENAI_API_KEY");
    unmoderatedTextSnapshot = {
      allowUnmoderatedText:
        currentAllow === undefined || currentAllow === inheritedAllow
          ? undefined
          : currentAllow,
      openAiKey:
        currentKey === undefined || currentKey === inheritedKey
          ? undefined
          : currentKey,
    };
    unmoderatedTextFixtureActive = true;
  }
  process.env.ALLOW_UNMODERATED_TEXT = "true";
  delete process.env.OPENAI_API_KEY;
}

/**
 * Turn the unmoderated-text fixture off for a test that needs fail-closed
 * behavior. Restores the pre-opt-in values when they were explicitly set;
 * inherited developer values are never restored.
 */
export function disableUnmoderatedTextForTests(): void {
  const snapshot = unmoderatedTextSnapshot;
  unmoderatedTextFixtureActive = false;
  unmoderatedTextSnapshot = undefined;
  setOrDeleteEnv("ALLOW_UNMODERATED_TEXT", snapshot?.allowUnmoderatedText);
  setOrDeleteEnv("OPENAI_API_KEY", snapshot?.openAiKey);
}

/** True while the explicit unmoderated-text fixture is active. */
export function isUnmoderatedTextForTestsEnabled(): boolean {
  return unmoderatedTextFixtureActive;
}

/**
 * Strip inherited shell/CI provider secrets and deployment flags, then install
 * deterministic test defaults (Resend test mode, deterministic Better Auth
 * secret, disabled scheduled email crons). Idempotent across setupTestEnv and
 * helper imports.
 */
export function installDeterministicTestEnvDefaults(): void {
  sanitizeInheritedTestEnvironment();
  process.env.RESEND_TEST_MODE = "true";
  process.env.RESEND_API_KEY = "test-api-key";
  if (!process.env.BETTER_AUTH_SECRET) {
    process.env.BETTER_AUTH_SECRET = "test-secret-0123456789abcdefghijklmnop";
  }
  process.env.DISABLE_SCHEDULED_EMAILS = "true";
}

/**
 * Scope the non-production unmoderated-text bypass to a single test body and
 * restore the prior environment on exit. Prefer this over file-wide opt-in for
 * new tests so fail-closed moderation remains the default.
 */
export async function withUnmoderatedText<T>(
  fn: () => T | Promise<T>,
): Promise<T> {
  return await withEnv(
    { ALLOW_UNMODERATED_TEXT: "true", OPENAI_API_KEY: undefined },
    fn,
  );
}

/**
 * Scope temporary environment overrides to a single test and always restore
 * the previous values. Use `undefined` to delete a variable while active.
 */
export async function withEnv<T>(
  overrides: TestEnvOverrides,
  fn: () => T | Promise<T>,
): Promise<T> {
  const keys = Object.keys(overrides) as TestEnvKey[];
  const previous = new Map<TestEnvKey, string | undefined>();
  for (const key of keys) {
    previous.set(key, process.env[key]);
    setOrDeleteEnv(key, overrides[key]);
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const previousValue = previous.get(key);
      // Never restore a developer-inherited secret or flag that sanitization
      // removed (or that was still present when withEnv ran). Absent stays
      // absent.
      const inherited = inheritedBaseline(key);
      setOrDeleteEnv(
        key,
        previousValue !== undefined && previousValue === inherited
          ? undefined
          : previousValue,
      );
    }
  }
}
