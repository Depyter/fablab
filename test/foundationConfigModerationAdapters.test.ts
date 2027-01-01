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
  classifyProviderError,
  isPermanentProviderError,
  isTransientProviderError,
  PermanentProviderError,
  TransientProviderError,
} from "../convex/lib/providers/errors";
import {
  isPermanentModerationError,
  type ModerationInput,
  ModerationRequestError,
  moderateInputs,
  moderateTexts,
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

const SAMPLE_MESSAGE: ResendEmailMessage = {
  from: "Iskolab <notifications@example.test>",
  to: "delivered+fixture@resend.dev",
  subject: "Hello",
  html: "<p>Hello</p>",
  text: "Hello",
  idempotencyKey: "fixture-key",
};

const normalizeStatus = (payload: unknown) =>
  normalizeProviderEmailStatus("email_1", payload);
const sendMessage = (
  sender: Parameters<typeof sendEmail>[0],
  msg = SAMPLE_MESSAGE,
  timeoutMs = 100,
) => sendEmail(sender, msg, { timeoutMs });
const failingSender = (err: unknown) => ({
  sendEmail: async () => {
    throw err;
  },
});
const getEmailStatus = (
  reader: ResendStatusReader,
  id: string,
  timeoutMs?: number,
) => getProviderEmailStatus(reader, id, timeoutMs ? { timeoutMs } : undefined);
const reconcileEmailStatus = (
  reader: ResendStatusReader,
  id: string,
  previousStatus?: string,
) => reconcileProviderEmailStatus(reader, id, previousStatus);

async function expectAsyncError(
  fn: () => Promise<unknown>,
  ExpectedError: typeof PermanentProviderError | typeof TransientProviderError,
  pattern?: RegExp | string,
  label?: string,
) {
  const err = await captureError(fn);
  expect(err, label).toBeInstanceOf(ExpectedError);
  if (pattern !== undefined) {
    const msg = String((err as Error).message);
    if (typeof pattern === "string") expect(msg, label).toBe(pattern);
    else expect(msg, label).toMatch(pattern);
  }
  return err;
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

describe("provider error classification", () => {
  it("gives explicit permanent HTTP statuses precedence over transient keywords", () => {
    for (const msg of [
      "HTTP 400: timeout while reading response body",
      "status 401: network unavailable",
      "HTTP 403: too many requests",
      "status code 422: temporary validation error",
    ]) {
      const error = classifyProviderError("test", new Error(msg));
      expect(error, msg).toBeInstanceOf(PermanentProviderError);
      expect(isPermanentProviderError(error)).toBe(true);
      expect(isTransientProviderError(error)).toBe(false);
    }
  });

  it("does not treat bare numbers as transient status codes", () => {
    for (const msg of [
      "500 records processed",
      "429 items queued",
      "The limit is 408 ms",
      "request payload has 422 bytes",
    ]) {
      const err = classifyProviderError("test", new Error(msg), {
        fallbackKind: "permanent",
      });
      expect(err, msg).toBeInstanceOf(PermanentProviderError);
    }
    for (const msg of [
      "HTTP 429 rate limited",
      "status 503",
      "statusCode=502",
      "HTTP/1.1 500",
    ]) {
      expect(classifyProviderError("test", new Error(msg)), msg).toBeInstanceOf(
        TransientProviderError,
      );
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

describe("Resend provider adapter", () => {
  it("normalizes send result ids and forwards the message", async () => {
    const messages: ResendEmailMessage[] = [];
    for (const rawId of [
      "email_1",
      { id: "email_2" },
      { emailId: "email_3" },
      { _id: "email_4" },
    ]) {
      const res = await sendMessage({
        sendEmail: async (m) => {
          messages.push(m);
          return rawId;
        },
      });
      expect(res.id).toMatch(/^email_[1-4]$/);
    }
    expect(messages).toHaveLength(4);
    expect(messages[0]).toEqual(SAMPLE_MESSAGE);
    expect(normalizeResendEmailId("email_1")).toBe("email_1");
    expect(normalizeResendEmailId({ emailId: "email_2" })).toBe("email_2");
    for (const bad of [undefined, null, "", 42, {}, { id: "" }]) {
      expect(() => normalizeResendEmailId(bad)).toThrow(/invalid email id/);
    }
  });

  it("classifies timeout, transient, and permanent send failures", async () => {
    const timeoutErr = await expectAsyncError(
      () =>
        sendMessage(
          { sendEmail: async () => new Promise(() => undefined) },
          SAMPLE_MESSAGE,
          5,
        ),
      TransientProviderError,
    );
    expect(isTransientProviderError(timeoutErr)).toBe(true);

    for (const [err, ExpectedError] of [
      [
        Object.assign(new Error("too many"), { status: 429 }),
        TransientProviderError,
      ],
      [
        Object.assign(new Error("bad request"), { status: 400 }),
        PermanentProviderError,
      ],
      [new Error("API key is not set"), PermanentProviderError],
      [new Error("network reset"), TransientProviderError],
    ] as const) {
      await expectAsyncError(
        () => sendMessage(failingSender(err)),
        ExpectedError,
      );
    }
  });

  it("validates message shape before invoking the sender", async () => {
    const sendFn = vi.fn(async () => "email_1");
    for (const msg of [
      { ...SAMPLE_MESSAGE, from: "" },
      { ...SAMPLE_MESSAGE, to: "" },
      { ...SAMPLE_MESSAGE, subject: undefined as unknown as string },
      { ...SAMPLE_MESSAGE, html: 1 as unknown as string },
    ]) {
      await expectAsyncError(
        () => sendMessage({ sendEmail: sendFn }, msg),
        PermanentProviderError,
      );
    }
    expect(sendFn).not.toHaveBeenCalled();
  });

  it("classifies Resend validation and terminal errors as permanent", async () => {
    for (const msg of [
      "Cannot provide both html/text and template",
      "Subject is required when not using a template",
      "Email has already been sent",
      "Email not found",
      "Missing required field: to",
      "Invalid `from` field",
      "Template not found",
    ]) {
      const err = await expectAsyncError(
        () => sendMessage(failingSender(new Error(msg))),
        PermanentProviderError,
        undefined,
        msg,
      );
      expect(isPermanentProviderError(err)).toBe(true);
    }
  });

  it("keeps cancelled terminal status over bounced/failed/complained flags", () => {
    for (const flags of [
      { bounced: true },
      { complained: true },
      { failed: true },
      { deliveryDelayed: true },
      { bounced: true, complained: true, failed: true, deliveryDelayed: true },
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
    const BASE = {
      emailId: "email_1",
      errorMessage: null,
      bounced: false,
      complained: false,
      failed: false,
      deliveryDelayed: false,
      opened: false,
      clicked: false,
      terminal: false,
    };
    expect(
      normalizeStatus({
        status: "delivered",
        errorMessage: null,
        bounced: false,
        complained: false,
        failed: false,
        deliveryDelayed: false,
        opened: true,
        clicked: false,
      }),
    ).toEqual({ ...BASE, status: "delivered", opened: true });
    for (const [payload, expected] of [
      [{ status: "delivered", complained: true }, "complained"],
      [{ status: "sent", bounced: true }, "bounced"],
      [{ status: "queued", failed: true }, "failed"],
      [{ status: "delivery_delayed" }, "delivery_delayed"],
      [
        { status: "delivered", complained: true, deliveryDelayed: true },
        "complained",
      ],
    ] as const) {
      expect(normalizeStatus(payload)?.status).toBe(expected);
    }
    expect(normalizeStatus({ status: "bounced" })?.terminal).toBe(true);
    expect(
      normalizeStatus({ status: "cancelled", deliveryDelayed: true })?.terminal,
    ).toBe(true);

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
        normalizeStatus({ status, deliveryDelayed: true })?.status,
        `${status}+delay`,
      ).toBe(expected);
      expect(
        normalizeStatus({ status, deliveryDelayed: false })?.status,
        `${status}-delay`,
      ).toBe(status);
    }

    expect(normalizeStatus(null)).toBeNull();
    expect(normalizeStatus({ status: "queued" })).toEqual({
      ...BASE,
      status: "queued",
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
      expect(() => normalizeStatus(bad)).toThrow(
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
    expect(await getEmailStatus(reader, "email_9", 100)).toMatchObject({
      emailId: "email_9",
      status: "delivered",
      opened: true,
    });

    const missing: ResendStatusReader = { status: async () => null };
    expect(await getEmailStatus(missing, "email_missing")).toBeNull();
    expect(
      await reconcileEmailStatus(missing, "email_missing", "sent"),
    ).toBeNull();

    for (const [previousStatus, expectedShouldUpdate] of [
      [undefined, true],
      ["sent", true],
      ["delivered", false],
      ["bounced", false],
      ["cancelled", false],
    ] as const) {
      expect(
        await reconcileEmailStatus(reader, "email_9", previousStatus),
      ).toMatchObject({
        shouldUpdate: expectedShouldUpdate,
      });
    }

    for (const [from, to, allowed] of [
      [undefined, "sent", true],
      ["waiting", "queued", true],
      ["queued", "cancelled", true],
      ["waiting", "cancelled", true],
      ["queued", "sent", true],
      ["sent", "delivery_delayed", true],
      ["delivered", "sent", false],
      ["delivered", "delivery_delayed", false],
      ["delivered", "complained", true],
      ["complained", "bounced", true],
      ["bounced", "failed", false],
      ["failed", "complained", false],
      ["cancelled", "delivered", false],
      ["cancelled", "failed", false],
      ["bogus", "delivered", false],
    ] as const) {
      expect(
        shouldAdvanceProviderStatus(from, to),
        `${String(from)}->${to}`,
      ).toBe(allowed);
    }

    await expectAsyncError(
      () =>
        getEmailStatus(
          { status: async () => new Promise(() => undefined) },
          "email_slow",
          5,
        ),
      TransientProviderError,
    );
    await expectAsyncError(
      () =>
        getEmailStatus(
          {
            status: async () => {
              throw Object.assign(new Error("unavailable"), { status: 503 });
            },
          },
          "email_err",
        ),
      TransientProviderError,
    );
    await expectAsyncError(
      () => getEmailStatus(reader, ""),
      PermanentProviderError,
    );
  });

  it("adapts a component-like client with fixed ctx", async () => {
    const ctx = { marker: "ctx" };
    const sendCalls: Array<{ ctx: typeof ctx; message: ResendEmailMessage }> =
      [];
    const statusCalls: Array<{ ctx: typeof ctx; emailId: string }> = [];
    const adapter = createResendComponentAdapter(
      {
        sendEmail: async (c, message) => {
          sendCalls.push({ ctx: c, message });
          return { id: "component_email" };
        },
        status: async (c, emailId) => {
          statusCalls.push({ ctx: c, emailId });
          return { status: "sent" };
        },
      },
      ctx,
    );
    expect(await sendMessage(adapter.sender)).toEqual({
      id: "component_email",
    });
    expect(sendCalls[0]).toEqual({ ctx, message: SAMPLE_MESSAGE });
    expect(
      await getEmailStatus(adapter.statusReader, "component_email"),
    ).toMatchObject({
      status: "sent",
      emailId: "component_email",
    });
    expect(statusCalls[0]).toEqual({ ctx, emailId: "component_email" });

    const noStatus = createResendComponentAdapter(
      { sendEmail: async () => "email_only" },
      ctx,
    );
    await expectAsyncError(
      () => getEmailStatus(noStatus.statusReader, "email_only"),
      PermanentProviderError,
    );
  });
});
