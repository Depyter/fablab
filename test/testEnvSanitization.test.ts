// Regression coverage for fail-closed test environment sanitization:
// inherited shell/CI secrets and deployment flags must never leak into tests,
// helper test defaults must win over inherited real keys, and withEnv must
// never restore sanitized or inherited values.
import { afterEach, describe, expect, test, vi } from "vitest";
import "./helper";
import {
  SANITIZED_TEST_ENV_KEYS,
  sanitizeInheritedTestEnvironment,
} from "./testEnv";

const SENSITIVE_ENV_KEYS = SANITIZED_TEST_ENV_KEYS;

const SEEDED_INHERITED_ENV: Record<
  (typeof SENSITIVE_ENV_KEYS)[number],
  string
> = {
  ALLOW_UNMODERATED_TEXT: "true",
  ALLOW_UNMODERATED_FILES: "true",
  OPENAI_API_KEY: "sk-inherited-secret",
  RESEND_TEST_MODE: "false",
  RESEND_API_KEY: "re_inherited_secret",
  RESEND_WEBHOOK_SECRET: "whsec_inherited-secret",
  DISABLE_SCHEDULED_EMAILS: "false",
  VITE_ENV: "development",
  PLATFORM_ADMIN_EMAILS: "delivered+harley@resend.dev",
  ENABLE_DUMMY_SEEDER: "true",
  CONVEX_DEPLOYMENT: "prod:inherited",
  BETTER_AUTH_SECRET: "inherited-auth-secret",
  CURRENT_SITE_URL: "https://inherited.example.test",
  OAUTH_PROXY_PRODUCTION_URL: "https://prod-inherited.example.test",
  OAUTH_PROXY_SECRET: "inherited-oauth-proxy-secret",
  OAUTH_PROXY_ALLOWED_ORIGINS: "https://pr-*-inherited.example.test",
  GOOGLE_CLIENT_ID: "inherited-google-id",
  GOOGLE_CLIENT_SECRET: "inherited-google-secret",
};

// Static import of ./helper has already sanitized the real shell environment
// and installed deterministic defaults; preserve that baseline across tests.
const BASELINE_ENV = new Map<string, string | undefined>();
for (const key of SENSITIVE_ENV_KEYS) {
  BASELINE_ENV.set(key, process.env[key]);
}

afterEach(() => {
  for (const key of SENSITIVE_ENV_KEYS) {
    const value = BASELINE_ENV.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  vi.resetModules();
});

describe("inherited test environment sanitization", () => {
  test("helper installs deterministic test defaults after sanitizing inherited secrets", () => {
    expect(process.env.RESEND_TEST_MODE).toBe("true");
    expect(process.env.RESEND_API_KEY).toBe("test-api-key");
    expect(process.env.DISABLE_SCHEDULED_EMAILS).toBe("true");
    expect(process.env.BETTER_AUTH_SECRET).toBe(
      "test-secret-0123456789abcdefghijklmnop",
    );
    expect(process.env.OPENAI_API_KEY).toBeUndefined();
    expect(process.env.RESEND_WEBHOOK_SECRET).toBeUndefined();
    expect(process.env.ALLOW_UNMODERATED_TEXT).toBeUndefined();
    expect(process.env.ALLOW_UNMODERATED_FILES).toBeUndefined();
    expect(process.env.PLATFORM_ADMIN_EMAILS).toBeUndefined();
    expect(process.env.ENABLE_DUMMY_SEEDER).toBeUndefined();
    expect(process.env.VITE_ENV).toBeUndefined();
    expect(process.env.CONVEX_DEPLOYMENT).toBeUndefined();
    expect(process.env.CURRENT_SITE_URL).toBeUndefined();
    expect(process.env.OAUTH_PROXY_PRODUCTION_URL).toBeUndefined();
    expect(process.env.OAUTH_PROXY_SECRET).toBeUndefined();
    expect(process.env.OAUTH_PROXY_ALLOWED_ORIGINS).toBeUndefined();
    expect(process.env.GOOGLE_CLIENT_ID).toBeUndefined();
    expect(process.env.GOOGLE_CLIENT_SECRET).toBeUndefined();
  });

  test("sanitizeInheritedTestEnvironment removes every inherited sensitive key", () => {
    const env: Record<string, string | undefined> = {
      UNMANAGED_TEST_VAR: "keep-me",
      ...SEEDED_INHERITED_ENV,
    };
    const inherited: Record<string, string | undefined> = {
      ...SEEDED_INHERITED_ENV,
    };

    sanitizeInheritedTestEnvironment(env, inherited);

    for (const key of SENSITIVE_ENV_KEYS) {
      expect(env[key], key).toBeUndefined();
    }
    expect(env.UNMANAGED_TEST_VAR).toBe("keep-me");
  });

  test("sanitize preserves explicit test overrides that differ from inherited values", () => {
    const env: Record<string, string | undefined> = {
      ...SEEDED_INHERITED_ENV,
      OPENAI_API_KEY: "explicit-test-key",
      RESEND_API_KEY: "test-api-key",
    };
    const inherited: Record<string, string | undefined> = {
      ...SEEDED_INHERITED_ENV,
    };

    sanitizeInheritedTestEnvironment(env, inherited);

    expect(env.OPENAI_API_KEY).toBe("explicit-test-key");
    expect(env.RESEND_API_KEY).toBe("test-api-key");
    expect(env.RESEND_WEBHOOK_SECRET).toBeUndefined();
    expect(env.BETTER_AUTH_SECRET).toBeUndefined();
  });

  test("withEnv never restores inherited secrets or flags", async () => {
    for (const key of SENSITIVE_ENV_KEYS) {
      process.env[key] = SEEDED_INHERITED_ENV[key];
    }
    vi.resetModules();
    const fresh = await import("./testEnv");

    // Simulate inherited values still present when withEnv runs: restoration
    // must delete them rather than put the inherited secrets/flags back.
    await fresh.withEnv(
      { OPENAI_API_KEY: "test-key", RESEND_API_KEY: undefined },
      () => {
        expect(process.env.OPENAI_API_KEY).toBe("test-key");
        expect(process.env.RESEND_API_KEY).toBeUndefined();
      },
    );
    expect(process.env.OPENAI_API_KEY).toBeUndefined();
    expect(process.env.RESEND_API_KEY).toBeUndefined();

    // Explicit test values (different from inherited) restore normally.
    process.env.RESEND_WEBHOOK_SECRET = "explicit-test-secret";
    await fresh.withEnv({ RESEND_WEBHOOK_SECRET: "override" }, () => {
      expect(process.env.RESEND_WEBHOOK_SECRET).toBe("override");
    });
    expect(process.env.RESEND_WEBHOOK_SECRET).toBe("explicit-test-secret");
  });

  test("withEnv restores test defaults installed after sanitization", async () => {
    for (const key of SENSITIVE_ENV_KEYS) {
      process.env[key] = SEEDED_INHERITED_ENV[key];
    }
    process.env.RESEND_API_KEY = "test-api-key";
    vi.resetModules();
    const fresh = await import("./testEnv");

    fresh.sanitizeInheritedTestEnvironment();
    for (const key of SENSITIVE_ENV_KEYS) {
      expect(process.env[key], key).toBeUndefined();
    }

    // Mimic test/helper.ts installing deterministic defaults after sanitize;
    // this default intentionally equals the inherited RESEND_API_KEY value.
    process.env.RESEND_API_KEY = "test-api-key";
    await fresh.withEnv({ RESEND_API_KEY: "override" }, () => {
      expect(process.env.RESEND_API_KEY).toBe("override");
    });
    expect(process.env.RESEND_API_KEY).toBe("test-api-key");

    // Sanitized inherited secret must stay absent after withEnv restores.
    await fresh.withEnv({ OPENAI_API_KEY: "test-key" }, () => {
      expect(process.env.OPENAI_API_KEY).toBe("test-key");
    });
    expect(process.env.OPENAI_API_KEY).toBeUndefined();
  });
});
