import { describe, expect, it, vi } from "vitest";
import {
  getAuthEnv,
  getConvexDeployment,
  getDummySeederConfig,
  getDummySeederDisabledReasons,
  getOAuthProxyAllowedOrigins,
  getOAuthProxyProductionUrl,
  getOAuthProxySecret,
  getOpenAiConfig,
  getPlatformAdminEmails,
  getResendConfig,
  getSiteUrl,
  getViteEnv,
  isDevelopmentEnvironment,
  isDummySeederEnabled,
  isPreviewEnvironment,
  isProductionDeployment,
  isUnmoderatedFilesAllowed,
  isUnmoderatedTextAllowed,
  requireBetterAuthSecret,
  resolveOAuthProxyProductionUrl,
} from "../convex/lib/config";
import {
  assertFileModerationTransition,
  assertModerationTransition,
  canFileModerationTransition,
  canModerationTransition,
  FILE_MODERATION_STATUSES,
  FILE_MODERATION_TRANSITIONS,
  type FileModerationStatus,
  isFileModerationStatus,
  isModerationAttemptExhausted,
  isModerationLeaseActive,
  isModerationStatus,
  isModerationVisible,
  isTerminalModerationStatus,
  MODERATION_MAX_ATTEMPTS,
  MODERATION_RETRY_DELAYS_MS,
  MODERATION_STATUSES,
  MODERATION_TRANSITIONS,
  moderationLeaseUntil,
  moderationRetryAt,
} from "../convex/lib/moderationState";
import {
  classifyProviderError,
  isPermanentProviderError,
  isTransientProviderError,
  PermanentProviderError,
  TransientProviderError,
} from "../convex/lib/providers/errors";
import {
  type ModerationInput,
  moderateInputs,
  moderateTexts,
  type OpenAiModerationClient,
  parseModerationResponse,
} from "../convex/lib/providers/openai";
import {
  createResendComponentAdapter,
  getProviderEmailStatus,
  normalizeProviderEmailStatus,
  normalizeResendEmailId,
  type ResendEmailMessage,
  type ResendStatusReader,
  reconcileProviderEmailStatus,
  sendEmail,
  shouldAdvanceProviderStatus,
} from "../convex/lib/providers/resend";

type EnvName =
  | "VITE_ENV"
  | "CURRENT_SITE_URL"
  | "OAUTH_PROXY_PRODUCTION_URL"
  | "OAUTH_PROXY_SECRET"
  | "OAUTH_PROXY_ALLOWED_ORIGINS"
  | "BETTER_AUTH_SECRET"
  | "GOOGLE_CLIENT_ID"
  | "GOOGLE_CLIENT_SECRET"
  | "OPENAI_API_KEY"
  | "ALLOW_UNMODERATED_FILES"
  | "ALLOW_UNMODERATED_TEXT"
  | "RESEND_API_KEY"
  | "RESEND_TEST_MODE"
  | "RESEND_WEBHOOK_SECRET"
  | "PLATFORM_ADMIN_EMAILS"
  | "ENABLE_DUMMY_SEEDER"
  | "CONVEX_DEPLOYMENT";

const ENV_KEYS: readonly EnvName[] = [
  "VITE_ENV",
  "CURRENT_SITE_URL",
  "OAUTH_PROXY_PRODUCTION_URL",
  "OAUTH_PROXY_SECRET",
  "OAUTH_PROXY_ALLOWED_ORIGINS",
  "BETTER_AUTH_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "OPENAI_API_KEY",
  "ALLOW_UNMODERATED_FILES",
  "ALLOW_UNMODERATED_TEXT",
  "RESEND_API_KEY",
  "RESEND_TEST_MODE",
  "RESEND_WEBHOOK_SECRET",
  "PLATFORM_ADMIN_EMAILS",
  "ENABLE_DUMMY_SEEDER",
  "CONVEX_DEPLOYMENT",
];

async function withSavedConfigEnv<T>(
  overrides: Partial<Record<EnvName, string | undefined>>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const previous = new Map<EnvName, string | undefined>();
  for (const key of ENV_KEYS) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides) as Array<
    [EnvName, string | undefined]
  >) {
    if (value !== undefined) process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected function to reject");
}

const RESEND_MESSAGE: ResendEmailMessage = {
  from: "Iskolab <notifications@example.test>",
  to: "delivered+fixture@resend.dev",
  subject: "Hello",
  html: "<p>Hello</p>",
  text: "Hello",
  idempotencyKey: "fixture-key",
};

describe("typed config module", () => {
  it("defaults fail-closed with no environment variables", async () => {
    await withSavedConfigEnv({}, () => {
      expect(getViteEnv()).toBeUndefined();
      expect(isPreviewEnvironment()).toBe(false);
      expect(isDevelopmentEnvironment()).toBe(false);
      expect(getSiteUrl()).toBeUndefined();
      expect(getOAuthProxyProductionUrl()).toBeUndefined();
      expect(getOAuthProxySecret()).toBeUndefined();
      expect(getOAuthProxyAllowedOrigins()).toEqual([]);
      expect(resolveOAuthProxyProductionUrl(undefined, false)).toBeUndefined();
      expect(getAuthEnv()).toEqual({
        siteUrl: undefined,
        secret: undefined,
        google: { clientId: undefined, clientSecret: undefined },
      });
      expect(() => requireBetterAuthSecret()).toThrow(
        /BETTER_AUTH_SECRET is not configured/,
      );
      expect(getOpenAiConfig()).toEqual({ apiKey: undefined });
      expect(isUnmoderatedFilesAllowed()).toBe(false);
      expect(isUnmoderatedTextAllowed()).toBe(false);
      expect(getResendConfig()).toEqual({
        testMode: false,
        apiKey: undefined,
        webhookSecret: undefined,
      });
      expect(getPlatformAdminEmails()).toEqual([]);
      expect(getConvexDeployment()).toBeUndefined();
      expect(getDummySeederConfig()).toEqual({
        viteEnv: undefined,
        deployment: "",
        enabled: false,
      });
      expect(isProductionDeployment()).toBe(false);
      expect(getDummySeederDisabledReasons()).toEqual([
        'VITE_ENV must be "development"',
        'ENABLE_DUMMY_SEEDER must be "true"',
      ]);
      expect(isDummySeederEnabled()).toBe(false);
    });
  });

  it("parses environment, auth, Google, site URL and secret branches", async () => {
    await withSavedConfigEnv(
      {
        VITE_ENV: "preview",
        CURRENT_SITE_URL: "https://preview.example.test",
        OAUTH_PROXY_PRODUCTION_URL: "  https://prod.example.test/ ",
        OAUTH_PROXY_SECRET: "  proxy-secret-value  ",
        OAUTH_PROXY_ALLOWED_ORIGINS:
          " https://pr-*-preview.example.test , , https://staging.example.test ",
        BETTER_AUTH_SECRET: "secret-value",
        GOOGLE_CLIENT_ID: "client-id",
        GOOGLE_CLIENT_SECRET: "client-secret",
      },
      () => {
        expect(getViteEnv()).toBe("preview");
        expect(isPreviewEnvironment()).toBe(true);
        expect(isDevelopmentEnvironment()).toBe(false);
        expect(getSiteUrl()).toBe("https://preview.example.test");
        expect(getOAuthProxyProductionUrl()).toBe("https://prod.example.test/");
        expect(getOAuthProxySecret()).toBe("proxy-secret-value");
        expect(getOAuthProxyAllowedOrigins()).toEqual([
          "https://pr-*-preview.example.test",
          "https://staging.example.test",
        ]);
        expect(
          resolveOAuthProxyProductionUrl("https://preview.example.test", true),
        ).toBe("https://prod.example.test");
        expect(getAuthEnv()).toEqual({
          siteUrl: "https://preview.example.test",
          secret: "secret-value",
          google: { clientId: "client-id", clientSecret: "client-secret" },
        });
        expect(requireBetterAuthSecret()).toBe("secret-value");
      },
    );

    await withSavedConfigEnv({ VITE_ENV: "development" }, () => {
      expect(isPreviewEnvironment()).toBe(true);
      expect(isDevelopmentEnvironment()).toBe(true);
    });

    await withSavedConfigEnv({ VITE_ENV: "production" }, () => {
      expect(isPreviewEnvironment()).toBe(false);
      expect(isDevelopmentEnvironment()).toBe(false);
    });

    await withSavedConfigEnv({ VITE_ENV: "Development" }, () => {
      expect(isPreviewEnvironment()).toBe(false);
      expect(isDevelopmentEnvironment()).toBe(false);
    });

    await withSavedConfigEnv({ BETTER_AUTH_SECRET: "" }, () => {
      expect(getAuthEnv().secret).toBeUndefined();
      expect(() => requireBetterAuthSecret()).toThrow(
        /BETTER_AUTH_SECRET is not configured/,
      );
    });
  });

  it("reads env at call time rather than import time", async () => {
    await withSavedConfigEnv({}, () => {
      expect(isPreviewEnvironment()).toBe(false);
      expect(getOpenAiConfig().apiKey).toBeUndefined();
      process.env.VITE_ENV = "development";
      process.env.OPENAI_API_KEY = "live-key";
      expect(isPreviewEnvironment()).toBe(true);
      expect(isDevelopmentEnvironment()).toBe(true);
      expect(getOpenAiConfig().apiKey).toBe("live-key");
    });
  });

  it("applies exact-true bypass semantics", async () => {
    for (const value of ["true", "TRUE", "1", " true ", "yes", ""]) {
      await withSavedConfigEnv(
        { ALLOW_UNMODERATED_FILES: value, ALLOW_UNMODERATED_TEXT: value },
        () => {
          expect(isUnmoderatedFilesAllowed()).toBe(value === "true");
          expect(isUnmoderatedTextAllowed()).toBe(value === "true");
        },
      );
    }
  });

  it("parses resend config and platform admin allowlist", async () => {
    await withSavedConfigEnv(
      {
        RESEND_TEST_MODE: "true",
        RESEND_API_KEY: "re_key",
        RESEND_WEBHOOK_SECRET: "whsec_fixture",
        PLATFORM_ADMIN_EMAILS:
          " Alice@Example.com , , BOB@EXAMPLE.COM,  carol@example.com ",
      },
      () => {
        expect(getResendConfig()).toEqual({
          testMode: true,
          apiKey: "re_key",
          webhookSecret: "whsec_fixture",
        });
        expect(getPlatformAdminEmails()).toEqual([
          "alice@example.com",
          "bob@example.com",
          "carol@example.com",
        ]);
      },
    );

    await withSavedConfigEnv(
      {
        RESEND_TEST_MODE: "TRUE",
        RESEND_API_KEY: "",
        RESEND_WEBHOOK_SECRET: "",
        PLATFORM_ADMIN_EMAILS: " , , ",
      },
      () => {
        expect(getResendConfig()).toEqual({
          testMode: false,
          apiKey: undefined,
          webhookSecret: undefined,
        });
        expect(getPlatformAdminEmails()).toEqual([]);
      },
    );
  });

  it("enforces the full dummy-seeder gate and exact reasons", async () => {
    await withSavedConfigEnv(
      {
        VITE_ENV: "development",
        ENABLE_DUMMY_SEEDER: "true",
        CONVEX_DEPLOYMENT: "dev:local",
      },
      () => {
        expect(getConvexDeployment()).toBe("dev:local");
        expect(getDummySeederConfig()).toEqual({
          viteEnv: "development",
          deployment: "dev:local",
          enabled: true,
        });
        expect(getDummySeederDisabledReasons()).toEqual([]);
        expect(isDummySeederEnabled()).toBe(true);
        expect(isProductionDeployment("dev:local")).toBe(false);
        expect(isProductionDeployment("prod:acme")).toBe(true);
        expect(isProductionDeployment()).toBe(false);
      },
    );

    await withSavedConfigEnv(
      {
        VITE_ENV: "preview",
        ENABLE_DUMMY_SEEDER: "false",
        CONVEX_DEPLOYMENT: "prod:acme",
      },
      () => {
        expect(isProductionDeployment()).toBe(true);
        expect(getDummySeederDisabledReasons()).toEqual([
          'VITE_ENV must be "development"',
          "production deployments are not allowed",
          'ENABLE_DUMMY_SEEDER must be "true"',
        ]);
        expect(isDummySeederEnabled()).toBe(false);
      },
    );
  });
});

describe("moderation state machine and visibility gate", () => {
  it("accepts only exact statuses in guards", () => {
    for (const status of MODERATION_STATUSES) {
      expect(isModerationStatus(status)).toBe(true);
      expect(isFileModerationStatus(status)).toBe(true);
    }
    expect(isFileModerationStatus("skipped")).toBe(true);
    expect(isModerationStatus("skipped")).toBe(false);
    for (const bad of [undefined, null, "", "CLEAN", "superseded", 1]) {
      expect(isModerationStatus(bad)).toBe(false);
      expect(isFileModerationStatus(bad)).toBe(false);
    }
  });

  it("visits only clean as publicly visible", () => {
    expect(isModerationVisible("clean")).toBe(true);
    for (const hidden of [
      "pending",
      "flagged",
      "failed",
      "skipped",
      undefined,
      null,
      "",
      "unknown",
    ]) {
      expect(isModerationVisible(hidden)).toBe(false);
    }
  });

  it("defines exhaustive deterministic generic transition matrix", () => {
    const others = <T extends string>(statuses: readonly T[], from: T) =>
      statuses.filter((status) => status !== from);
    expect(MODERATION_TRANSITIONS).toEqual({
      pending: ["clean", "flagged", "failed"],
      clean: ["pending", "flagged", "failed"],
      flagged: ["pending", "clean", "failed"],
      failed: ["pending", "clean", "flagged"],
    });
    for (const from of MODERATION_STATUSES) {
      for (const to of MODERATION_STATUSES) {
        const allowed = others(MODERATION_STATUSES, from).includes(to);
        expect(canModerationTransition(from, to), `${from}->${to}`).toBe(
          allowed,
        );
        if (allowed) {
          expect(() => assertModerationTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertModerationTransition(from, to)).toThrow(
            /Invalid moderation status transition/,
          );
        }
      }
    }
    // Legacy/initial undefined may enter any generic status.
    for (const to of MODERATION_STATUSES) {
      expect(canModerationTransition(undefined, to)).toBe(true);
      expect(() => assertModerationTransition(undefined, to)).not.toThrow();
    }
    // `skipped` belongs only to the file status helpers.
    expect(canModerationTransition("pending", "skipped" as never)).toBe(false);
    expect(canModerationTransition("skipped" as never, "pending")).toBe(false);
    expect(() =>
      assertModerationTransition("pending", "skipped" as never),
    ).toThrow(/Unknown moderation status/);
    expect(() =>
      assertModerationTransition("skipped" as never, "clean"),
    ).toThrow(/Unknown moderation status/);
    expect(() => assertModerationTransition("bogus" as never, "clean")).toThrow(
      /Unknown moderation status/,
    );
    expect(() =>
      assertModerationTransition("pending", "bogus" as never),
    ).toThrow(/Unknown moderation status/);
  });

  it("defines exhaustive deterministic file transition matrix including skipped", () => {
    const expected: Record<
      FileModerationStatus,
      readonly FileModerationStatus[]
    > = {
      pending: ["clean", "flagged", "failed", "skipped"],
      clean: ["pending", "flagged", "failed", "skipped"],
      flagged: ["pending", "clean", "failed", "skipped"],
      failed: ["pending", "clean", "flagged", "skipped"],
      skipped: ["pending", "clean", "flagged", "failed"],
    };
    expect(FILE_MODERATION_TRANSITIONS).toEqual(expected);
    for (const from of FILE_MODERATION_STATUSES) {
      for (const to of FILE_MODERATION_STATUSES) {
        const allowed = expected[from].includes(to);
        expect(canFileModerationTransition(from, to), `${from}->${to}`).toBe(
          allowed,
        );
        if (allowed) {
          expect(() => assertFileModerationTransition(from, to)).not.toThrow();
        } else {
          expect(() => assertFileModerationTransition(from, to)).toThrow(
            /Invalid moderation status transition/,
          );
        }
      }
    }
    for (const to of FILE_MODERATION_STATUSES) {
      expect(canFileModerationTransition(undefined, to)).toBe(true);
      expect(() => assertFileModerationTransition(undefined, to)).not.toThrow();
    }
    expect(canFileModerationTransition("pending", "skipped")).toBe(true);
    expect(canFileModerationTransition("flagged", "skipped")).toBe(true);
    expect(() =>
      assertFileModerationTransition("bogus" as never, "clean"),
    ).toThrow(/Unknown moderation status/);
    expect(() =>
      assertFileModerationTransition("pending", "bogus" as never),
    ).toThrow(/Unknown moderation status/);
  });

  it("classifies terminal statuses", () => {
    for (const terminal of ["clean", "flagged", "failed", "skipped"]) {
      expect(isTerminalModerationStatus(terminal)).toBe(true);
    }
    for (const active of ["pending", undefined, "other"]) {
      expect(isTerminalModerationStatus(active)).toBe(false);
    }
  });

  it("computes leases and exponential retry timestamps with validation", () => {
    expect(moderationLeaseUntil(1_000)).toBe(61_000);
    expect(moderationLeaseUntil(1_000, 500)).toBe(1_500);
    expect(() => moderationLeaseUntil(-1)).toThrow(/now/);
    expect(() => moderationLeaseUntil(1.5)).toThrow(/now/);
    expect(() => moderationLeaseUntil(1_000, 0)).toThrow(/leaseMs/);
    expect(isModerationLeaseActive(undefined, 1_000)).toBe(false);
    expect(isModerationLeaseActive(1_001, 1_000)).toBe(true);
    expect(isModerationLeaseActive(1_000, 1_000)).toBe(false);
    expect(isModerationLeaseActive(999, 1_000)).toBe(false);

    expect(MODERATION_RETRY_DELAYS_MS).toEqual([30_000, 120_000]);
    // attempts is the 1-based failure count recorded by moderationQueue: the
    // first failure (attempts=1) retries after 30s, the second after 120s.
    expect(moderationRetryAt(1_000, 1)).toBe(31_000);
    expect(moderationRetryAt(1_000, 2)).toBe(121_000);
    expect(moderationRetryAt(1_000, 3)).toBe(121_000);
    expect(moderationRetryAt(1_000, 100)).toBe(121_000);
    expect(() => moderationRetryAt(-1, 1)).toThrow(/now/);
    expect(() => moderationRetryAt(1.5, 1)).toThrow(/now/);
    expect(() => moderationRetryAt(1_000, 0)).toThrow(/attempts/);
    expect(() => moderationRetryAt(1_000, -1)).toThrow(/attempts/);
    expect(() => moderationRetryAt(1_000, 1.5)).toThrow(/attempts/);
    expect(isModerationAttemptExhausted(MODERATION_MAX_ATTEMPTS - 1)).toBe(
      false,
    );
    expect(isModerationAttemptExhausted(MODERATION_MAX_ATTEMPTS)).toBe(true);
    expect(isModerationAttemptExhausted(MODERATION_MAX_ATTEMPTS + 1)).toBe(
      true,
    );
  });
});

describe("provider error classification", () => {
  it("gives explicit permanent HTTP statuses precedence over transient keywords", () => {
    for (const message of [
      "HTTP 400: timeout while reading response body",
      "status 401: network unavailable",
      "HTTP 403: too many requests",
      "status code 422: temporary validation error",
    ]) {
      const error = classifyProviderError("test", new Error(message));
      expect(error, message).toBeInstanceOf(PermanentProviderError);
      expect(isPermanentProviderError(error)).toBe(true);
      expect(isTransientProviderError(error)).toBe(false);
    }
  });

  it("does not treat bare numbers as transient status codes", () => {
    for (const message of [
      "500 records processed",
      "429 items queued",
      "The limit is 408 ms",
      "request payload has 422 bytes",
    ]) {
      const error = classifyProviderError("test", new Error(message), {
        fallbackKind: "permanent",
      });
      expect(error, message).toBeInstanceOf(PermanentProviderError);
    }
    for (const message of [
      "HTTP 429 rate limited",
      "status 503",
      "statusCode=502",
      "HTTP/1.1 500",
    ]) {
      const error = classifyProviderError("test", new Error(message));
      expect(error, message).toBeInstanceOf(TransientProviderError);
    }
  });
});

describe("OpenAI moderation adapter", () => {
  it("posts text and image inputs, validates cardinality, and normalizes labels", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          results: [
            { flagged: false, categories: { violence: false } },
            {
              flagged: true,
              categories: { violence: true, unknown_cat: true, hate: false },
            },
          ],
        }),
        { status: 200 },
      );
    };
    const inputs: ModerationInput[] = [
      { type: "text", text: "hello" },
      {
        type: "image_url",
        image_url: { url: "https://files.example.test/a.png" },
      },
    ];
    const result = await moderateInputs(inputs, {
      apiKey: "test-key",
      fetchImpl,
      retryBaseDelayMs: 0,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/moderations");
    expect(calls[0]?.init?.method).toBe("POST");
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-key");
    expect(headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(String(calls[0]?.init?.body)) as {
      model: string;
      input: ModerationInput[];
    };
    expect(body).toEqual({ model: "omni-moderation-latest", input: inputs });
    expect(result).toEqual({
      flagged: true,
      categories: ["unknown_cat", "violent content"],
      results: [
        { flagged: false, categories: [] },
        {
          flagged: true,
          categories: ["unknown_cat", "violent content"],
        },
      ],
    });
  });

  it("fails closed when categories are active despite flagged:false", () => {
    expect(() =>
      parseModerationResponse(
        {
          results: [
            { flagged: false, categories: { custom_category: true } },
            { flagged: true },
          ],
        },
        2,
      ),
    ).toThrow(PermanentProviderError);
    expect(() =>
      parseModerationResponse(
        {
          results: [
            { flagged: false, categories: { custom_category: true } },
            { flagged: true },
          ],
        },
        2,
      ),
    ).toThrow(/flagged is false but category custom_category is true/);
    expect(() =>
      parseModerationResponse(
        { results: [{ flagged: false, categories: { weird: true } }] },
        1,
        { weird: "friendly label" },
      ),
    ).toThrow(PermanentProviderError);
    expect(() =>
      parseModerationResponse(
        { results: [{ flagged: false, categories: { weird: true } }] },
        1,
        { weird: "friendly label" },
      ),
    ).toThrow(/flagged is false but category weird is true/);
  });

  it("supports an injectable client without an API key", async () => {
    const create = vi.fn(
      async (
        _params: { model: string; input: ModerationInput[] },
        _options?: { signal?: AbortSignal },
      ) => ({
        results: [{ flagged: false, categories: {} }],
      }),
    );
    const client: OpenAiModerationClient = { moderations: { create } };
    const result = await moderateInputs(
      [{ type: "text", text: "client path" }],
      { client, retryBaseDelayMs: 0 },
    );
    expect(result).toEqual({
      flagged: false,
      categories: [],
      results: [{ flagged: false, categories: [] }],
    });
    expect(create).toHaveBeenCalledTimes(1);
    const call = create.mock.calls[0];
    expect(call?.[0]).toEqual({
      model: "omni-moderation-latest",
      input: [{ type: "text", text: "client path" }],
    });
    expect(call?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("sanitizes injected-client errors without leaking provider messages or causes", async () => {
    const secret = "SECRET_CLIENT_PROVIDER_BODY_DO_NOT_PERSIST";
    for (const [status, ExpectedError, expectedMessage] of [
      [
        400,
        PermanentProviderError,
        "OpenAI moderation request failed with status 400",
      ],
      [
        401,
        PermanentProviderError,
        "OpenAI moderation request failed with status 401",
      ],
      [
        429,
        TransientProviderError,
        "OpenAI moderation request failed with status 429",
      ],
      [
        503,
        TransientProviderError,
        "OpenAI moderation request failed with status 503",
      ],
    ] as const) {
      const error = await captureError(() =>
        moderateInputs([{ type: "text", text: "secret" }], {
          client: {
            moderations: {
              create: async () => {
                throw Object.assign(new Error(`provider body: ${secret}`), {
                  status,
                  cause: new Error(secret),
                });
              },
            },
          },
          maxAttempts: 1,
          retryBaseDelayMs: 0,
          sleep: async () => {},
        }),
      );
      expect(error, `status ${status}`).toBeInstanceOf(ExpectedError);
      expect(String((error as Error).message)).toBe(expectedMessage);
      expect(String((error as Error).message)).not.toContain(secret);
      expect((error as Error).cause).toBeUndefined();
      expect(String((error as Error).cause)).not.toContain(secret);
      expect((error as { status?: number }).status).toBe(status);
    }

    const plainError = await captureError(() =>
      moderateInputs([{ type: "text", text: "secret" }], {
        client: {
          moderations: {
            create: async () => {
              throw new Error(`provider body: ${secret}`);
            },
          },
        },
        maxAttempts: 1,
        retryBaseDelayMs: 0,
        sleep: async () => {},
      }),
    );
    expect(plainError).toBeInstanceOf(TransientProviderError);
    expect(String((plainError as Error).message)).toBe(
      "OpenAI moderation request failed",
    );
    expect(String((plainError as Error).message)).not.toContain(secret);
    expect((plainError as Error).cause).toBeUndefined();
  });

  it("retries transient HTTP and network failures with exponential backoff", async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const fetchImpl = async () => {
      attempts += 1;
      if (attempts === 1) return new Response("busy", { status: 503 });
      if (attempts === 2) throw new Error("network down");
      return new Response(
        JSON.stringify({
          results: [{ flagged: false, categories: {} }],
        }),
        { status: 200 },
      );
    };
    const result = await moderateInputs([{ type: "text", text: "retry me" }], {
      apiKey: "test-key",
      fetchImpl,
      maxAttempts: 4,
      retryBaseDelayMs: 10,
      retryMaxDelayMs: 100,
      sleep: async (delay) => {
        sleeps.push(delay);
      },
    });
    expect(result.flagged).toBe(false);
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([10, 20]);
  });

  it("classifies permanent errors, omits raw provider bodies, and does not retry them", async () => {
    let attempts = 0;
    const secretBody = '{"error":"SECRET_PROVIDER_BODY_DO_NOT_PERSIST"}';
    const fetchImpl = async () => {
      attempts += 1;
      return new Response(secretBody, { status: 400 });
    };
    const error = await captureError(() =>
      moderateInputs([{ type: "text", text: "bad" }], {
        apiKey: "test-key",
        fetchImpl,
        sleep: async () => {},
      }),
    );
    expect(error).toBeInstanceOf(PermanentProviderError);
    expect(isPermanentProviderError(error)).toBe(true);
    expect(isTransientProviderError(error)).toBe(false);
    expect((error as PermanentProviderError).status).toBe(400);
    expect(String((error as Error).message)).toBe(
      "OpenAI moderation request failed with status 400",
    );
    expect(String((error as Error).message)).not.toContain(
      "SECRET_PROVIDER_BODY",
    );
    expect(String((error as Error).cause)).not.toContain(
      "SECRET_PROVIDER_BODY",
    );
    expect(attempts).toBe(1);

    const transientSecretBody = '{"error":"SECRET_TRANSIENT_BODY"}';
    const transientError = await captureError(() =>
      moderateInputs([{ type: "text", text: "busy" }], {
        apiKey: "test-key",
        fetchImpl: async () =>
          new Response(transientSecretBody, { status: 503 }),
        maxAttempts: 1,
        sleep: async () => {},
      }),
    );
    expect(transientError).toBeInstanceOf(TransientProviderError);
    expect(String((transientError as Error).message)).toBe(
      "OpenAI moderation request failed with status 503",
    );
    expect(String((transientError as Error).message)).not.toContain(
      "SECRET_TRANSIENT_BODY",
    );

    const invalidJsonBody = "SECRET_JSON_BODY_NOT_VALID";
    const invalidJsonError = await captureError(() =>
      moderateInputs([{ type: "text", text: "bad json" }], {
        apiKey: "test-key",
        fetchImpl: async () => new Response(invalidJsonBody, { status: 200 }),
        sleep: async () => {},
      }),
    );
    expect(invalidJsonError).toBeInstanceOf(PermanentProviderError);
    expect(String((invalidJsonError as Error).message)).toBe(
      "OpenAI moderation response is malformed: invalid JSON",
    );
    expect(String((invalidJsonError as Error).message)).not.toContain(
      "SECRET_JSON_BODY",
    );
    expect(String((invalidJsonError as Error).cause)).not.toContain(
      "SECRET_JSON_BODY",
    );
  });

  it("rejects non-boolean category verdicts and invalid categoryLabels options", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            results: [{ flagged: false, categories: { violence: "yes" } }],
          }),
          { status: 200 },
        ),
    );
    const categoryError = await captureError(() =>
      moderateInputs([{ type: "text", text: "bad category" }], {
        apiKey: "test-key",
        fetchImpl,
        sleep: async () => {},
      }),
    );
    expect(categoryError).toBeInstanceOf(PermanentProviderError);
    expect(String((categoryError as Error).message)).toMatch(
      /category violence must be boolean/,
    );

    for (const badCategories of [
      { violence: 1 },
      { violence: null },
      { violence: undefined },
    ]) {
      expect(() =>
        parseModerationResponse(
          { results: [{ flagged: false, categories: badCategories }] },
          1,
        ),
      ).toThrow(/must be boolean/);
    }

    const unusedFetch = vi.fn(async () => new Response("{}"));
    for (const badLabels of [
      null,
      [],
      "labels",
      42,
      { violence: 1 },
      { violence: null },
    ]) {
      const optionError = await captureError(() =>
        moderateInputs([{ type: "text", text: "labels" }], {
          apiKey: "test-key",
          fetchImpl: unusedFetch,
          categoryLabels: badLabels as never,
        }),
      );
      expect(String((optionError as Error).message)).toMatch(/categoryLabels/);
      expect(() =>
        parseModerationResponse(
          { results: [{ flagged: false, categories: {} }] },
          1,
          badLabels as never,
        ),
      ).toThrow(/categoryLabels/);
    }
    expect(unusedFetch).not.toHaveBeenCalled();
  });

  it("keeps timeout active while reading stalled response bodies", async () => {
    const makeStalledResponse = (status: number): Response =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"results":['));
          },
        }),
        { status },
      );

    let successAttempts = 0;
    const successError = await captureError(() =>
      moderateInputs([{ type: "text", text: "stalled success" }], {
        apiKey: "test-key",
        fetchImpl: async () => {
          successAttempts += 1;
          return makeStalledResponse(200);
        },
        timeoutMs: 10,
        maxAttempts: 2,
        retryBaseDelayMs: 0,
        sleep: async () => {},
      }),
    );
    expect(successError).toBeInstanceOf(TransientProviderError);
    expect(String((successError as Error).message)).toContain("timed out");
    expect(successAttempts).toBe(2);

    let errorAttempts = 0;
    const errorBodyTimeout = await captureError(() =>
      moderateInputs([{ type: "text", text: "stalled error" }], {
        apiKey: "test-key",
        fetchImpl: async () => {
          errorAttempts += 1;
          return makeStalledResponse(400);
        },
        timeoutMs: 10,
        maxAttempts: 1,
        sleep: async () => {},
      }),
    );
    expect(errorBodyTimeout).toBeInstanceOf(TransientProviderError);
    expect(String((errorBodyTimeout as Error).message)).toContain("timed out");
    expect(errorAttempts).toBe(1);
  });

  it("fails closed on malformed or incomplete provider payloads", async () => {
    for (const payload of [
      undefined,
      null,
      {},
      { results: [] },
      { results: [{ flagged: false, categories: {} }] },
      {
        results: [
          { flagged: false, categories: {} },
          { flagged: "no", categories: {} },
        ],
      },
      {
        results: [
          { flagged: false, categories: [] },
          { flagged: false, categories: {} },
        ],
      },
    ]) {
      const fetchImpl = async () =>
        new Response(JSON.stringify(payload), { status: 200 });
      const error = await captureError(() =>
        moderateInputs(
          [
            { type: "text", text: "a" },
            { type: "text", text: "b" },
          ],
          { apiKey: "test-key", fetchImpl, sleep: async () => {} },
        ),
      );
      expect(error).toBeInstanceOf(PermanentProviderError);
      expect(String((error as Error).message)).toMatch(
        /incomplete|malformed|non-array/,
      );
    }
  });

  it("times out requests, treats timeout as transient, and retries up to maxAttempts", async () => {
    let attempts = 0;
    const fetchImpl = async (
      _input: string | URL | Request,
      init?: RequestInit,
    ) => {
      attempts += 1;
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      });
    };
    const error = await captureError(() =>
      moderateInputs([{ type: "text", text: "slow" }], {
        apiKey: "test-key",
        fetchImpl,
        timeoutMs: 5,
        maxAttempts: 2,
        retryBaseDelayMs: 0,
        sleep: async () => {},
      }),
    );
    expect(error).toBeInstanceOf(TransientProviderError);
    expect(isTransientProviderError(error)).toBe(true);
    expect(String((error as Error).message)).toContain("timed out");
    expect(attempts).toBe(2);
  });

  it("requires an API key on the fetch path, validates inputs, and filters blank texts", async () => {
    await withSavedConfigEnv({ OPENAI_API_KEY: undefined }, async () => {
      const fetchImpl = vi.fn(async () => new Response("{}"));
      const error = await captureError(() =>
        moderateInputs([{ type: "text", text: "hello" }], { fetchImpl }),
      );
      expect(error).toBeInstanceOf(PermanentProviderError);
      expect(String((error as Error).message)).toContain(
        "OPENAI_API_KEY is not configured",
      );
      expect(fetchImpl).not.toHaveBeenCalled();

      const emptyInputError = await captureError(() =>
        moderateInputs([], { apiKey: "test-key", fetchImpl }),
      );
      expect(emptyInputError).toBeInstanceOf(PermanentProviderError);
      const badInputError = await captureError(() =>
        moderateInputs([{ type: "image_url", image_url: { url: "" } }], {
          apiKey: "test-key",
          fetchImpl,
        }),
      );
      expect(badInputError).toBeInstanceOf(PermanentProviderError);
    });

    const receivedBodies: Array<{ input: ModerationInput[] }> = [];
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        receivedBodies.push(
          JSON.parse(String(init?.body)) as { input: ModerationInput[] },
        );
        return new Response(
          JSON.stringify({
            results: [
              { flagged: false, categories: {} },
              { flagged: false, categories: {} },
            ],
          }),
          { status: 200 },
        );
      },
    );
    await expect(
      moderateTexts(["  ", "\n\t"], { apiKey: "test-key", fetchImpl }),
    ).resolves.toEqual({ flagged: false, categories: [], results: [] });
    expect(fetchImpl).not.toHaveBeenCalled();

    const filtered = await moderateTexts(["alpha", "   ", "beta"], {
      apiKey: "test-key",
      fetchImpl,
    });
    expect(filtered.flagged).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(receivedBodies[0]?.input).toEqual([
      { type: "text", text: "alpha" },
      { type: "text", text: "beta" },
    ]);
  });
});

describe("Resend provider adapter", () => {
  it("normalizes send result ids and forwards the message", async () => {
    const messages: ResendEmailMessage[] = [];
    for (const rawResult of [
      "email_1",
      { id: "email_2" },
      { emailId: "email_3" },
      { _id: "email_4" },
    ]) {
      const result = await sendEmail(
        {
          sendEmail: async (message) => {
            messages.push(message);
            return rawResult;
          },
        },
        RESEND_MESSAGE,
        { timeoutMs: 100 },
      );
      expect(result.id).toMatch(/^email_[1-4]$/);
    }
    expect(messages).toHaveLength(4);
    expect(messages[0]).toEqual(RESEND_MESSAGE);
    expect(normalizeResendEmailId("email_1")).toBe("email_1");
    expect(normalizeResendEmailId({ emailId: "email_2" })).toBe("email_2");
    for (const bad of [undefined, null, "", 42, {}, { id: "" }]) {
      expect(() => normalizeResendEmailId(bad)).toThrow(/invalid email id/);
    }
  });

  it("classifies timeout, transient, and permanent send failures", async () => {
    const timeoutError = await captureError(() =>
      sendEmail(
        { sendEmail: async () => new Promise(() => undefined) },
        RESEND_MESSAGE,
        { timeoutMs: 5 },
      ),
    );
    expect(timeoutError).toBeInstanceOf(TransientProviderError);
    expect(isTransientProviderError(timeoutError)).toBe(true);

    const rateLimitError = await captureError(() =>
      sendEmail(
        {
          sendEmail: async () => {
            throw Object.assign(new Error("too many"), { status: 429 });
          },
        },
        RESEND_MESSAGE,
        { timeoutMs: 100 },
      ),
    );
    expect(rateLimitError).toBeInstanceOf(TransientProviderError);

    const badRequestError = await captureError(() =>
      sendEmail(
        {
          sendEmail: async () => {
            throw Object.assign(new Error("bad request"), { status: 400 });
          },
        },
        RESEND_MESSAGE,
        { timeoutMs: 100 },
      ),
    );
    expect(badRequestError).toBeInstanceOf(PermanentProviderError);

    const configError = await captureError(() =>
      sendEmail(
        {
          sendEmail: async () => {
            throw new Error("API key is not set");
          },
        },
        RESEND_MESSAGE,
        { timeoutMs: 100 },
      ),
    );
    expect(configError).toBeInstanceOf(PermanentProviderError);

    const networkError = await captureError(() =>
      sendEmail(
        {
          sendEmail: async () => {
            throw new Error("network reset");
          },
        },
        RESEND_MESSAGE,
        { timeoutMs: 100 },
      ),
    );
    expect(networkError).toBeInstanceOf(TransientProviderError);
  });

  it("validates message shape before invoking the sender", async () => {
    const send = vi.fn(async () => "email_1");
    for (const message of [
      { ...RESEND_MESSAGE, from: "" },
      { ...RESEND_MESSAGE, to: "" },
      { ...RESEND_MESSAGE, subject: undefined as unknown as string },
      { ...RESEND_MESSAGE, html: 1 as unknown as string },
    ]) {
      const error = await captureError(() =>
        sendEmail({ sendEmail: send }, message, { timeoutMs: 100 }),
      );
      expect(error).toBeInstanceOf(PermanentProviderError);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("classifies Resend validation and terminal errors as permanent", async () => {
    for (const message of [
      "Cannot provide both html/text and template",
      "Subject is required when not using a template",
      "Email has already been sent",
      "Email not found",
      "Missing required field: to",
      "Invalid `from` field",
      "Template not found",
    ]) {
      const error = await captureError(() =>
        sendEmail(
          {
            sendEmail: async () => {
              throw new Error(message);
            },
          },
          RESEND_MESSAGE,
          { timeoutMs: 100 },
        ),
      );
      expect(error, message).toBeInstanceOf(PermanentProviderError);
      expect(isPermanentProviderError(error)).toBe(true);
    }
  });

  it("keeps cancelled terminal status over bounced/failed/complained flags", () => {
    for (const flags of [
      { bounced: true },
      { complained: true },
      { failed: true },
      { deliveryDelayed: true },
      {
        bounced: true,
        complained: true,
        failed: true,
        deliveryDelayed: true,
      },
    ]) {
      const result = normalizeProviderEmailStatus("email_cancelled", {
        status: "cancelled",
        ...flags,
      });
      expect(result?.status, JSON.stringify(flags)).toBe("cancelled");
      expect(result?.terminal).toBe(true);
    }
  });

  it("normalizes provider email statuses and rejects malformed payloads", () => {
    expect(
      normalizeProviderEmailStatus("email_1", {
        status: "delivered",
        errorMessage: null,
        bounced: false,
        complained: false,
        failed: false,
        deliveryDelayed: false,
        opened: true,
        clicked: false,
      }),
    ).toEqual({
      emailId: "email_1",
      status: "delivered",
      errorMessage: null,
      bounced: false,
      complained: false,
      failed: false,
      deliveryDelayed: false,
      opened: true,
      clicked: false,
      terminal: false,
    });
    expect(
      normalizeProviderEmailStatus("email_1", {
        status: "delivered",
        complained: true,
      })?.status,
    ).toBe("complained");
    expect(
      normalizeProviderEmailStatus("email_1", { status: "sent", bounced: true })
        ?.status,
    ).toBe("bounced");
    expect(
      normalizeProviderEmailStatus("email_1", {
        status: "queued",
        failed: true,
      })?.status,
    ).toBe("failed");
    expect(
      normalizeProviderEmailStatus("email_1", { status: "bounced" })?.terminal,
    ).toBe(true);
    expect(
      normalizeProviderEmailStatus("email_1", {
        status: "delivery_delayed",
      })?.status,
    ).toBe("delivery_delayed");
    // Stale deliveryDelayed flag never overrides an explicit status at/above
    // delivery_delayed.
    for (const [status, expected] of [
      ["delivered", "delivered"],
      ["bounced", "bounced"],
      ["failed", "failed"],
      ["cancelled", "cancelled"],
      ["sent", "delivery_delayed"],
      ["queued", "delivery_delayed"],
      ["waiting", "delivery_delayed"],
      ["delivery_delayed", "delivery_delayed"],
    ] as const) {
      expect(
        normalizeProviderEmailStatus("email_1", {
          status,
          deliveryDelayed: true,
        })?.status,
        `${status}+deliveryDelayed`,
      ).toBe(expected);
      expect(
        normalizeProviderEmailStatus("email_1", {
          status,
          deliveryDelayed: false,
        })?.status,
        `${status}-deliveryDelayed`,
      ).toBe(status);
    }
    expect(
      normalizeProviderEmailStatus("email_1", {
        status: "delivered",
        complained: true,
        deliveryDelayed: true,
      })?.status,
    ).toBe("complained");
    expect(
      normalizeProviderEmailStatus("email_1", {
        status: "cancelled",
        deliveryDelayed: true,
      })?.terminal,
    ).toBe(true);
    expect(normalizeProviderEmailStatus("email_1", null)).toBeNull();
    expect(
      normalizeProviderEmailStatus("email_1", { status: "queued" }),
    ).toEqual({
      emailId: "email_1",
      status: "queued",
      errorMessage: null,
      bounced: false,
      complained: false,
      failed: false,
      deliveryDelayed: false,
      opened: false,
      clicked: false,
      terminal: false,
    });
    for (const bad of [
      undefined,
      "delivered",
      [],
      {},
      { status: "nonsense" },
      { status: "sent", bounced: "yes" },
      { status: "sent", errorMessage: 1 },
    ]) {
      expect(() => normalizeProviderEmailStatus("email_1", bad)).toThrow(
        /malformed|unknown|boolean|string/,
      );
    }
  });

  it("reads/reconciles provider status with timeout handling", async () => {
    const reader: ResendStatusReader = {
      status: async (emailId) => ({
        status: "delivered",
        errorMessage: null,
        bounced: false,
        complained: false,
        failed: false,
        deliveryDelayed: false,
        opened: true,
        clicked: false,
        emailId,
      }),
    };
    const status = await getProviderEmailStatus(reader, "email_9", {
      timeoutMs: 100,
    });
    expect(status).toMatchObject({
      emailId: "email_9",
      status: "delivered",
      opened: true,
    });

    const missingReader: ResendStatusReader = {
      status: async () => null,
    };
    expect(
      await getProviderEmailStatus(missingReader, "email_missing"),
    ).toBeNull();
    expect(
      await reconcileProviderEmailStatus(
        missingReader,
        "email_missing",
        "sent",
      ),
    ).toBeNull();

    const fresh = await reconcileProviderEmailStatus(
      reader,
      "email_9",
      undefined,
    );
    expect(fresh?.shouldUpdate).toBe(true);
    const regressed = await reconcileProviderEmailStatus(
      reader,
      "email_9",
      "sent",
    );
    expect(regressed?.shouldUpdate).toBe(true);
    expect(
      await reconcileProviderEmailStatus(reader, "email_9", "delivered"),
    ).toMatchObject({ shouldUpdate: false });
    expect(
      await reconcileProviderEmailStatus(reader, "email_9", "bounced"),
    ).toMatchObject({ shouldUpdate: false });
    expect(
      await reconcileProviderEmailStatus(reader, "email_9", "cancelled"),
    ).toMatchObject({ shouldUpdate: false });
    expect(shouldAdvanceProviderStatus(undefined, "sent")).toBe(true);
    expect(shouldAdvanceProviderStatus("waiting", "queued")).toBe(true);
    expect(shouldAdvanceProviderStatus("queued", "cancelled")).toBe(true);
    expect(shouldAdvanceProviderStatus("waiting", "cancelled")).toBe(true);
    expect(shouldAdvanceProviderStatus("queued", "sent")).toBe(true);
    expect(shouldAdvanceProviderStatus("sent", "delivery_delayed")).toBe(true);
    expect(shouldAdvanceProviderStatus("delivered", "sent")).toBe(false);
    expect(shouldAdvanceProviderStatus("delivered", "delivery_delayed")).toBe(
      false,
    );
    expect(shouldAdvanceProviderStatus("delivered", "complained")).toBe(true);
    expect(shouldAdvanceProviderStatus("complained", "bounced")).toBe(true);
    expect(shouldAdvanceProviderStatus("bounced", "failed")).toBe(false);
    expect(shouldAdvanceProviderStatus("failed", "complained")).toBe(false);
    expect(shouldAdvanceProviderStatus("cancelled", "delivered")).toBe(false);
    expect(shouldAdvanceProviderStatus("cancelled", "failed")).toBe(false);
    // Unknown statuses fail closed on either side (including undefined first).
    expect(shouldAdvanceProviderStatus("bogus", "delivered")).toBe(false);

    const timeoutError = await captureError(() =>
      getProviderEmailStatus(
        { status: async () => new Promise(() => undefined) },
        "email_slow",
        { timeoutMs: 5 },
      ),
    );
    expect(timeoutError).toBeInstanceOf(TransientProviderError);

    const statusError = await captureError(() =>
      getProviderEmailStatus(
        {
          status: async () => {
            throw Object.assign(new Error("unavailable"), { status: 503 });
          },
        },
        "email_err",
      ),
    );
    expect(statusError).toBeInstanceOf(TransientProviderError);
    expect(
      await captureError(() => getProviderEmailStatus(reader, "")),
    ).toBeInstanceOf(PermanentProviderError);
  });

  it("adapts a component-like client with fixed ctx", async () => {
    const ctx = { marker: "ctx" };
    const sendCalls: Array<{ ctx: typeof ctx; message: ResendEmailMessage }> =
      [];
    const statusCalls: Array<{ ctx: typeof ctx; emailId: string }> = [];
    const adapter = createResendComponentAdapter(
      {
        sendEmail: async (passedCtx, message) => {
          sendCalls.push({ ctx: passedCtx, message });
          return { id: "component_email" };
        },
        status: async (passedCtx, emailId) => {
          statusCalls.push({ ctx: passedCtx, emailId });
          return { status: "sent" };
        },
      },
      ctx,
    );
    expect(await sendEmail(adapter.sender, RESEND_MESSAGE)).toEqual({
      id: "component_email",
    });
    expect(sendCalls[0]).toEqual({ ctx, message: RESEND_MESSAGE });
    expect(
      await getProviderEmailStatus(adapter.statusReader, "component_email"),
    ).toMatchObject({ status: "sent", emailId: "component_email" });
    expect(statusCalls[0]).toEqual({ ctx, emailId: "component_email" });

    const noStatusAdapter = createResendComponentAdapter(
      { sendEmail: async () => "email_only" },
      ctx,
    );
    const noStatusError = await captureError(() =>
      getProviderEmailStatus(noStatusAdapter.statusReader, "email_only"),
    );
    expect(noStatusError).toBeInstanceOf(PermanentProviderError);
  });
});
