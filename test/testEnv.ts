// Explicit test-environment fixtures.
//
// Importing this module has NO side effects. Integration suites opt into a
// fixture at file scope (or inside a specific test) so that the default test
// environment stays fail-closed: no moderation bypass, no inherited developer
// provider key, and no hidden global override.

export type TestEnvKey =
  | "ALLOW_UNMODERATED_TEXT"
  | "ALLOW_UNMODERATED_FILES"
  | "OPENAI_API_KEY"
  | "RESEND_TEST_MODE"
  | "RESEND_API_KEY"
  | "RESEND_WEBHOOK_SECRET"
  | "DISABLE_SCHEDULED_EMAILS"
  | "VITE_ENV";

export type TestEnvOverrides = Partial<Record<TestEnvKey, string | undefined>>;

// Values inherited from the developer shell / CI environment are captured
// once, before any test code runs, so fail-closed sanitization can tell them
// apart from values a test sets explicitly later.
const inheritedOpenAiKey = process.env.OPENAI_API_KEY;
const inheritedAllowUnmoderatedText = process.env.ALLOW_UNMODERATED_TEXT;
const inheritedAllowUnmoderatedFiles = process.env.ALLOW_UNMODERATED_FILES;
const inheritedResendWebhookSecret = process.env.RESEND_WEBHOOK_SECRET;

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
 * Remove provider/moderation configuration inherited from the developer
 * shell so tests start fail-closed. Called once by test/helper.ts before any
 * test code runs; values set explicitly by a test afterwards are preserved.
 */
export function sanitizeInheritedTestEnvironment(): void {
  if (
    inheritedOpenAiKey !== undefined &&
    process.env.OPENAI_API_KEY === inheritedOpenAiKey
  ) {
    delete process.env.OPENAI_API_KEY;
  }
  if (
    inheritedAllowUnmoderatedText !== undefined &&
    process.env.ALLOW_UNMODERATED_TEXT === inheritedAllowUnmoderatedText
  ) {
    delete process.env.ALLOW_UNMODERATED_TEXT;
  }
  if (
    inheritedAllowUnmoderatedFiles !== undefined &&
    process.env.ALLOW_UNMODERATED_FILES === inheritedAllowUnmoderatedFiles
  ) {
    delete process.env.ALLOW_UNMODERATED_FILES;
  }
  if (
    inheritedResendWebhookSecret !== undefined &&
    process.env.RESEND_WEBHOOK_SECRET === inheritedResendWebhookSecret
  ) {
    delete process.env.RESEND_WEBHOOK_SECRET;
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
    unmoderatedTextSnapshot = {
      allowUnmoderatedText:
        currentAllow === inheritedAllowUnmoderatedText
          ? undefined
          : currentAllow,
      openAiKey: currentKey === inheritedOpenAiKey ? undefined : currentKey,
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
  if (snapshot?.openAiKey === undefined) {
    delete process.env.OPENAI_API_KEY;
  } else {
    process.env.OPENAI_API_KEY = snapshot.openAiKey;
  }
}

/** True while the explicit unmoderated-text fixture is active. */
export function isUnmoderatedTextForTestsEnabled(): boolean {
  return unmoderatedTextFixtureActive;
}

/** Explicit opt-in for email component test mode (never sends real mail). */
export function enableResendTestModeForTests(): void {
  process.env.RESEND_TEST_MODE = "true";
  process.env.RESEND_API_KEY ??= "test-api-key";
  process.env.DISABLE_SCHEDULED_EMAILS = "true";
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
      // Never restore a developer-inherited provider key or moderation flag.
      const inherited =
        (key === "OPENAI_API_KEY" && inheritedOpenAiKey) ||
        (key === "ALLOW_UNMODERATED_TEXT" && inheritedAllowUnmoderatedText) ||
        (key === "ALLOW_UNMODERATED_FILES" && inheritedAllowUnmoderatedFiles) ||
        (key === "RESEND_WEBHOOK_SECRET" && inheritedResendWebhookSecret) ||
        undefined;
      setOrDeleteEnv(
        key,
        previousValue !== undefined && previousValue === inherited
          ? undefined
          : previousValue,
      );
    }
  }
}
