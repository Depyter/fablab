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
  FILE_MODERATION_STATUSES,
  isFileModerationStatus,
  isModerationStatus,
  isModerationVisible,
  MODERATION_STATUSES,
} from "../convex/lib/moderationState";
import {
  isPermanentModerationError,
  type ModerationInput,
  ModerationRequestError,
  moderateInputs,
  moderateTexts,
  parseModerationResponse,
} from "../convex/lib/providers/openai";
import { captureError } from "./fixtures";

const openaiMock = vi.hoisted(() => ({
  create: vi.fn(),
  constructorArgs: [] as unknown[],
}));
vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
    constructor(options: unknown) {
      openaiMock.constructorArgs.push(options);
    }
  },
}));

const ENV_KEYS = (
  "VITE_ENV CURRENT_SITE_URL OAUTH_PROXY_PRODUCTION_URL OAUTH_PROXY_SECRET " +
  "OAUTH_PROXY_ALLOWED_ORIGINS BETTER_AUTH_SECRET GOOGLE_CLIENT_ID " +
  "GOOGLE_CLIENT_SECRET OPENAI_API_KEY ALLOW_UNMODERATED_FILES " +
  "ALLOW_UNMODERATED_TEXT RESEND_API_KEY RESEND_TEST_MODE RESEND_WEBHOOK_SECRET " +
  "PLATFORM_ADMIN_EMAILS ENABLE_DUMMY_SEEDER CONVEX_DEPLOYMENT"
).split(" ");

async function envCase<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const k of ENV_KEYS) {
    prev.set(k, process.env[k]);
    delete process.env[k];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const k of ENV_KEYS) {
      const v = prev.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("typed config module", () => {
  it("defaults fail-closed with no environment variables", async () => {
    await envCase({}, () => {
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
    await envCase(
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

    for (const [viteEnv, prev, dev] of [
      ["development", true, true],
      ["production", false, false],
      ["Development", false, false],
    ] as const) {
      await envCase({ VITE_ENV: viteEnv }, () => {
        expect(isPreviewEnvironment()).toBe(prev);
        expect(isDevelopmentEnvironment()).toBe(dev);
      });
    }

    await envCase({ BETTER_AUTH_SECRET: "" }, () => {
      expect(getAuthEnv().secret).toBeUndefined();
      expect(() => requireBetterAuthSecret()).toThrow(
        /BETTER_AUTH_SECRET is not configured/,
      );
    });
  });

  it("reads env at call time rather than import time", async () => {
    await envCase({}, () => {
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
    for (const v of ["true", "TRUE", "1", " true ", "yes", ""]) {
      await envCase(
        { ALLOW_UNMODERATED_FILES: v, ALLOW_UNMODERATED_TEXT: v },
        () => {
          expect(isUnmoderatedFilesAllowed()).toBe(v === "true");
          expect(isUnmoderatedTextAllowed()).toBe(v === "true");
        },
      );
    }
  });

  it("parses resend config and platform admin allowlist", async () => {
    await envCase(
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

    await envCase(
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
    await envCase(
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

    await envCase(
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
    for (const candidate of [
      "pending",
      "flagged",
      "failed",
      "skipped",
      undefined,
      null,
      "",
      "unknown",
    ]) {
      expect(isModerationVisible(candidate)).toBe(false);
    }
  });

  it("enforces strict content and file transition guards", () => {
    expect(() => assertModerationTransition(undefined, "clean")).not.toThrow();
    for (const to of ["clean", "flagged", "failed"] as const) {
      expect(() => assertModerationTransition("pending", to)).not.toThrow();
      expect(() => assertModerationTransition(to, "pending")).not.toThrow();
    }
    for (const [from, to] of [
      ["clean", "flagged"],
      ["clean", "failed"],
      ["flagged", "clean"],
      ["failed", "clean"],
    ] as const) {
      expect(() => assertModerationTransition(from, to)).toThrow(
        /Invalid moderation status transition/,
      );
    }
    expect(() =>
      assertFileModerationTransition("pending", "skipped"),
    ).not.toThrow();
    expect(() => assertFileModerationTransition("clean", "skipped")).toThrow(
      /Invalid moderation status transition/,
    );
    for (const to of FILE_MODERATION_STATUSES) {
      expect(() => assertFileModerationTransition(undefined, to)).not.toThrow();
    }
    for (const [from, to] of [
      ["bogus", "clean"],
      ["pending", "bogus"],
    ] as const) {
      expect(() =>
        assertModerationTransition(from as never, to as never),
      ).toThrow(/Unknown moderation status/);
      expect(() =>
        assertFileModerationTransition(from as never, to as never),
      ).toThrow(/Unknown moderation status/);
    }
  });
});

describe("OpenAI moderation adapter", () => {
  it("posts text and image inputs through the stock SDK and normalizes labels", async () => {
    openaiMock.create.mockReset();
    openaiMock.constructorArgs.length = 0;
    openaiMock.create.mockResolvedValueOnce({
      results: [
        { flagged: false, categories: { violence: false } },
        {
          flagged: true,
          categories: { violence: true, unknown_cat: true, hate: false },
        },
      ],
    });
    const inputs: ModerationInput[] = [
      { type: "text", text: "hello" },
      {
        type: "image_url",
        image_url: { url: "https://files.example.test/a.png" },
      },
    ];
    const result = await moderateInputs(inputs, {
      apiKey: "test-key-openai-adapter",
    });
    expect(openaiMock.constructorArgs).toContainEqual({
      apiKey: "test-key-openai-adapter",
      timeout: 10_000,
      maxRetries: 0,
    });
    expect(openaiMock.create).toHaveBeenCalledTimes(1);
    expect(openaiMock.create).toHaveBeenCalledWith({
      model: "omni-moderation-latest",
      input: inputs,
    });
    expect(result).toEqual({
      flagged: true,
      categories: ["unknown_cat", "violent content"],
      results: [
        { flagged: false, categories: [] },
        { flagged: true, categories: ["unknown_cat", "violent content"] },
      ],
    });
  });

  it("fails closed when categories are active despite flagged:false or results are malformed", () => {
    for (const [payload, count, pattern] of [
      [
        {
          results: [{ flagged: false, categories: { custom_category: true } }],
        },
        1,
        /flagged is false but category custom_category is true/,
      ],
      [{ results: [] }, 2, /incomplete/],
      [{ results: [{ flagged: "no", categories: {} }] }, 1, /malformed/],
    ] as const) {
      let caught: unknown;
      try {
        parseModerationResponse(payload, count);
      } catch (error) {
        caught = error;
      }
      expect(caught, String(pattern)).toBeInstanceOf(ModerationRequestError);
      expect(String((caught as Error).message)).toMatch(pattern);
      expect(isPermanentModerationError(caught)).toBe(true);
    }
  });

  it("validates inputs and missing keys before calling the SDK", async () => {
    openaiMock.create.mockReset();
    await expect(
      moderateInputs([], { apiKey: "test-key-empty" }),
    ).rejects.toThrow(/at least one input/);
    await expect(
      moderateInputs([{ type: "image_url", image_url: { url: "" } }], {
        apiKey: "test-key-bad-url",
      }),
    ).rejects.toThrow(/malformed/);
    await envCase({ OPENAI_API_KEY: undefined }, async () => {
      const error = await captureError(() =>
        moderateInputs([{ type: "text", text: "hello" }]),
      );
      expect(error).toBeInstanceOf(ModerationRequestError);
      expect(isPermanentModerationError(error)).toBe(true);
      expect(String((error as Error).message)).toBe(
        "OPENAI_API_KEY is not configured",
      );
    });
    await expect(
      moderateTexts(["  ", "\n\t"], { apiKey: "test-key-blank" }),
    ).resolves.toEqual({ flagged: false, categories: [], results: [] });
    expect(openaiMock.create).not.toHaveBeenCalled();

    openaiMock.create.mockResolvedValueOnce({
      results: [
        { flagged: false, categories: {} },
        { flagged: false, categories: {} },
      ],
    });
    await moderateTexts(["alpha", "   ", "beta"], {
      apiKey: "test-key-filtered",
    });
    expect(openaiMock.create).toHaveBeenCalledWith({
      model: "omni-moderation-latest",
      input: [
        { type: "text", text: "alpha" },
        { type: "text", text: "beta" },
      ],
    });
  });

  it("sanitizes provider errors, marks permanent statuses non-retryable, and never retries in-process", async () => {
    const secret = "SECRET_PROVIDER_BODY_DO_NOT_PERSIST";
    for (const [status, retryable] of [
      [400, false],
      [401, false],
      [429, true],
      [503, true],
    ] as const) {
      openaiMock.create.mockReset();
      openaiMock.create.mockRejectedValueOnce(
        Object.assign(new Error(`provider body: ${secret}`), {
          status,
          cause: new Error(secret),
        }),
      );
      const error = await captureError(() =>
        moderateInputs([{ type: "text", text: "secret" }], {
          apiKey: `test-key-status-${status}`,
        }),
      );
      expect(error).toBeInstanceOf(ModerationRequestError);
      const err = error as ModerationRequestError;
      expect(err.message).toBe(
        `OpenAI moderation request failed with status ${status}`,
      );
      expect(err.retryable).toBe(retryable);
      expect(err.status).toBe(status);
      expect(err.cause).toBeUndefined();
      expect(err.message).not.toContain(secret);
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
    }

    openaiMock.create.mockReset();
    openaiMock.create.mockRejectedValueOnce(
      Object.assign(new Error(`network down ${secret}`), {
        name: "APIConnectionTimeoutError",
      }),
    );
    const timeout = await captureError(() =>
      moderateInputs([{ type: "text", text: "slow" }], {
        apiKey: "test-key-timeout",
      }),
    );
    expect(timeout).toBeInstanceOf(ModerationRequestError);
    expect((timeout as ModerationRequestError).retryable).toBe(true);
    expect((timeout as Error).message).toBe(
      "OpenAI moderation request timed out",
    );
    expect((timeout as Error).message).not.toContain(secret);

    openaiMock.create.mockReset();
    openaiMock.create.mockRejectedValueOnce(
      new Error(`network down ${secret}`),
    );
    const transient = await captureError(() =>
      moderateInputs([{ type: "text", text: "hello" }], {
        apiKey: "test-key-network",
      }),
    );
    expect(transient).toBeInstanceOf(ModerationRequestError);
    expect((transient as ModerationRequestError).retryable).toBe(true);
    expect((transient as Error).message).toBe(
      "OpenAI moderation request failed",
    );
    expect((transient as Error).message).not.toContain(secret);
  });

  it("throws malformed payloads as permanent errors", async () => {
    openaiMock.create.mockReset();
    openaiMock.create.mockResolvedValueOnce({ results: [] });
    const error = await captureError(() =>
      moderateInputs(
        [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
        { apiKey: "test-key-malformed" },
      ),
    );
    expect(error).toBeInstanceOf(ModerationRequestError);
    expect(isPermanentModerationError(error)).toBe(true);
    expect(String((error as Error).message)).toMatch(/incomplete/);
  });
});
