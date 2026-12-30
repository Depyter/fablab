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
import { captureError } from "./fixtures";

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

const noop = async () => {};
const moderationOptions = (opts?: Parameters<typeof moderateInputs>[1]) => ({
  apiKey: "test-key",
  sleep: noop,
  ...opts,
});
const moderateText = (
  text: string,
  opts?: Parameters<typeof moderateInputs>[1],
) => moderateInputs([{ type: "text", text }], moderationOptions(opts));
const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
const rawResponse = (body: string, status: number) => async () =>
  new Response(body, { status });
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
const stalledResponse = (status: number) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) =>
        controller.enqueue(new TextEncoder().encode('{"results":[')),
    }),
    { status },
  );

function expectSyncError(
  fn: () => unknown,
  ExpectedError: typeof PermanentProviderError,
  pattern: RegExp,
) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ExpectedError);
  expect(String((caught as Error).message)).toMatch(pattern);
}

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

const expectNoSecretLeak = (err: unknown, secret: string) => {
  expect(String((err as Error).message)).not.toContain(secret);
  expect((err as Error).cause).toBeUndefined();
  expect(String((err as Error).cause)).not.toContain(secret);
};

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

  it("defines exhaustive deterministic generic transition matrix", () => {
    expect(MODERATION_TRANSITIONS).toEqual({
      pending: ["clean", "flagged", "failed"],
      clean: ["pending", "flagged", "failed"],
      flagged: ["pending", "clean", "failed"],
      failed: ["pending", "clean", "flagged"],
    });
    const canTransition = canModerationTransition;
    const assertTransition = assertModerationTransition;
    for (const from of MODERATION_STATUSES) {
      for (const to of MODERATION_STATUSES) {
        const allowed = from !== to;
        expect(canTransition(from, to), `${from}->${to}`).toBe(allowed);
        if (allowed) expect(() => assertTransition(from, to)).not.toThrow();
        else
          expect(() => assertTransition(from, to)).toThrow(
            /Invalid moderation status transition/,
          );
      }
    }
    for (const to of MODERATION_STATUSES) {
      expect(canTransition(undefined, to)).toBe(true);
      expect(() => assertTransition(undefined, to)).not.toThrow();
    }
    expect(canTransition("pending", "skipped" as never)).toBe(false);
    expect(canTransition("skipped" as never, "pending")).toBe(false);
    for (const [from, to] of [
      ["pending", "skipped"],
      ["skipped", "clean"],
      ["bogus", "clean"],
      ["pending", "bogus"],
    ] as const) {
      expect(() => assertTransition(from as never, to as never)).toThrow(
        /Unknown moderation status/,
      );
    }
  });

  it("defines exhaustive deterministic file transition matrix including skipped", () => {
    const expectedTransitions: Record<
      FileModerationStatus,
      readonly FileModerationStatus[]
    > = {
      pending: ["clean", "flagged", "failed", "skipped"],
      clean: ["pending", "flagged", "failed", "skipped"],
      flagged: ["pending", "clean", "failed", "skipped"],
      failed: ["pending", "clean", "flagged", "skipped"],
      skipped: ["pending", "clean", "flagged", "failed"],
    };
    expect(FILE_MODERATION_TRANSITIONS).toEqual(expectedTransitions);
    const canTransition = canFileModerationTransition;
    const assertTransition = assertFileModerationTransition;
    for (const from of FILE_MODERATION_STATUSES) {
      for (const to of FILE_MODERATION_STATUSES) {
        const allowed = expectedTransitions[from].includes(to);
        expect(canTransition(from, to), `${from}->${to}`).toBe(allowed);
        if (allowed) expect(() => assertTransition(from, to)).not.toThrow();
        else
          expect(() => assertTransition(from, to)).toThrow(
            /Invalid moderation status transition/,
          );
      }
    }
    for (const to of FILE_MODERATION_STATUSES) {
      expect(canTransition(undefined, to)).toBe(true);
      expect(() => assertTransition(undefined, to)).not.toThrow();
    }
    expect(canTransition("pending", "skipped")).toBe(true);
    expect(canTransition("flagged", "skipped")).toBe(true);
    for (const [from, to] of [
      ["bogus", "clean"],
      ["pending", "bogus"],
    ] as const) {
      expect(() => assertTransition(from as never, to as never)).toThrow(
        /Unknown moderation status/,
      );
    }
  });

  it("classifies terminal statuses", () => {
    for (const status of ["clean", "flagged", "failed", "skipped"])
      expect(isTerminalModerationStatus(status)).toBe(true);
    for (const candidate of ["pending", undefined, "other"])
      expect(isTerminalModerationStatus(candidate)).toBe(false);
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
    for (const [attempt, expected] of [
      [1, 31_000],
      [2, 121_000],
      [3, 121_000],
      [100, 121_000],
    ] as const) {
      expect(moderationRetryAt(1_000, attempt)).toBe(expected);
    }
    for (const [now, attempts, pattern] of [
      [-1, 1, /now/],
      [1.5, 1, /now/],
      [1_000, 0, /attempts/],
      [1_000, -1, /attempts/],
      [1_000, 1.5, /attempts/],
    ] as const) {
      expect(() => moderationRetryAt(now, attempts)).toThrow(pattern);
    }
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
  it("posts text and image inputs, validates cardinality, and normalizes labels", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      calls.push({ url: String(input), init });
      return jsonResponse({
        results: [
          { flagged: false, categories: { violence: false } },
          {
            flagged: true,
            categories: { violence: true, unknown_cat: true, hate: false },
          },
        ],
      });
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
    expect(calls[0]?.init?.headers).toMatchObject({
      Authorization: "Bearer test-key",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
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

  it("fails closed when categories are active despite flagged:false", () => {
    expectSyncError(
      () =>
        parseModerationResponse(
          {
            results: [
              { flagged: false, categories: { custom_category: true } },
              { flagged: true },
            ],
          },
          2,
        ),
      PermanentProviderError,
      /flagged is false but category custom_category is true/,
    );
    expectSyncError(
      () =>
        parseModerationResponse(
          { results: [{ flagged: false, categories: { weird: true } }] },
          1,
          { weird: "friendly label" },
        ),
      PermanentProviderError,
      /flagged is false but category weird is true/,
    );
  });

  it("supports an injectable client without an API key", async () => {
    const create = vi.fn(
      async (
        _p: { model: string; input: ModerationInput[] },
        _o?: { signal?: AbortSignal },
      ) => ({ results: [{ flagged: false, categories: {} }] }),
    );
    const client: OpenAiModerationClient = { moderations: { create } };
    const res = await moderateInputs([{ type: "text", text: "client path" }], {
      client,
      retryBaseDelayMs: 0,
    });
    expect(res).toEqual({
      flagged: false,
      categories: [],
      results: [{ flagged: false, categories: [] }],
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).toEqual({
      model: "omni-moderation-latest",
      input: [{ type: "text", text: "client path" }],
    });
    expect(create.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("sanitizes injected-client errors without leaking provider messages or causes", async () => {
    const secret = "SECRET_CLIENT_PROVIDER_BODY_DO_NOT_PERSIST";
    const runClientErr = (errObj: Error) =>
      moderateInputs([{ type: "text", text: "secret" }], {
        client: {
          moderations: {
            create: async () => {
              throw errObj;
            },
          },
        },
        maxAttempts: 1,
        retryBaseDelayMs: 0,
        sleep: noop,
      });

    for (const [status, ExpectedError] of [
      [400, PermanentProviderError],
      [401, PermanentProviderError],
      [429, TransientProviderError],
      [503, TransientProviderError],
    ] as const) {
      const err = await expectAsyncError(
        () =>
          runClientErr(
            Object.assign(new Error(`provider body: ${secret}`), {
              status,
              cause: new Error(secret),
            }),
          ),
        ExpectedError,
        `OpenAI moderation request failed with status ${status}`,
        `status ${status}`,
      );
      expectNoSecretLeak(err, secret);
      expect((err as { status?: number }).status).toBe(status);
    }

    const plainErr = await expectAsyncError(
      () => runClientErr(new Error(`provider body: ${secret}`)),
      TransientProviderError,
      "OpenAI moderation request failed",
    );
    expectNoSecretLeak(plainErr, secret);
  });

  it("retries transient HTTP and network failures with exponential backoff", async () => {
    const sleeps: number[] = [];
    let attempts = 0;
    const res = await moderateText("retry me", {
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) return new Response("busy", { status: 503 });
        if (attempts === 2) throw new Error("network down");
        return jsonResponse({ results: [{ flagged: false, categories: {} }] });
      },
      maxAttempts: 4,
      retryBaseDelayMs: 10,
      retryMaxDelayMs: 100,
      sleep: async (d) => void sleeps.push(d),
    });
    expect(res.flagged).toBe(false);
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([10, 20]);
  });

  it("classifies permanent errors, omits raw provider bodies, and does not retry them", async () => {
    let attempts = 0;
    const err = await expectAsyncError(
      () =>
        moderateText("bad", {
          fetchImpl: async () => {
            attempts += 1;
            return new Response(
              '{"error":"SECRET_PROVIDER_BODY_DO_NOT_PERSIST"}',
              { status: 400 },
            );
          },
        }),
      PermanentProviderError,
      "OpenAI moderation request failed with status 400",
    );
    expect(isPermanentProviderError(err)).toBe(true);
    expect(isTransientProviderError(err)).toBe(false);
    expect((err as PermanentProviderError).status).toBe(400);
    expectNoSecretLeak(err, "SECRET_PROVIDER_BODY");
    expect(attempts).toBe(1);

    const transient = await expectAsyncError(
      () =>
        moderateText("busy", {
          fetchImpl: rawResponse('{"error":"SECRET_TRANSIENT_BODY"}', 503),
          maxAttempts: 1,
        }),
      TransientProviderError,
      "OpenAI moderation request failed with status 503",
    );
    expectNoSecretLeak(transient, "SECRET_TRANSIENT_BODY");

    const invalidJson = await expectAsyncError(
      () =>
        moderateText("bad json", {
          fetchImpl: rawResponse("SECRET_JSON_BODY_NOT_VALID", 200),
        }),
      PermanentProviderError,
      "OpenAI moderation response is malformed: invalid JSON",
    );
    expectNoSecretLeak(invalidJson, "SECRET_JSON_BODY");
  });

  it("rejects non-boolean category verdicts and invalid categoryLabels options", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({
        results: [{ flagged: false, categories: { violence: "yes" } }],
      }),
    );
    await expectAsyncError(
      () => moderateText("bad category", { fetchImpl }),
      PermanentProviderError,
      /category violence must be boolean/,
    );

    for (const bad of [
      { violence: 1 },
      { violence: null },
      { violence: undefined },
    ]) {
      expect(() =>
        parseModerationResponse(
          { results: [{ flagged: false, categories: bad }] },
          1,
        ),
      ).toThrow(/must be boolean/);
    }

    const unused = vi.fn(async () => new Response("{}"));
    for (const badLabels of [
      null,
      [],
      "labels",
      42,
      { violence: 1 },
      { violence: null },
    ]) {
      const optErr = await captureError(() =>
        moderateInputs(
          [{ type: "text", text: "labels" }],
          moderationOptions({
            fetchImpl: unused,
            categoryLabels: badLabels as never,
          }),
        ),
      );
      expect(String((optErr as Error).message)).toMatch(/categoryLabels/);
      expect(() =>
        parseModerationResponse(
          { results: [{ flagged: false, categories: {} }] },
          1,
          badLabels as never,
        ),
      ).toThrow(/categoryLabels/);
    }
    expect(unused).not.toHaveBeenCalled();
  });

  it("keeps timeout active while reading stalled response bodies", async () => {
    for (const [status, maxAttempts] of [
      [200, 2],
      [400, 1],
    ] as const) {
      let attempts = 0;
      await expectAsyncError(
        () =>
          moderateText(`stalled ${status}`, {
            fetchImpl: async () => {
              attempts += 1;
              return stalledResponse(status);
            },
            timeoutMs: 10,
            maxAttempts,
            retryBaseDelayMs: 0,
          }),
        TransientProviderError,
        /timed out/,
      );
      expect(attempts).toBe(maxAttempts);
    }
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
      await expectAsyncError(
        () =>
          moderateInputs(
            [
              { type: "text", text: "a" },
              { type: "text", text: "b" },
            ],
            moderationOptions({ fetchImpl: async () => jsonResponse(payload) }),
          ),
        PermanentProviderError,
        /incomplete|malformed|non-array/,
      );
    }
  });

  it("times out requests, treats timeout as transient, and retries up to maxAttempts", async () => {
    let attempts = 0;
    const err = await expectAsyncError(
      () =>
        moderateText("slow", {
          fetchImpl: async (_input, init) => {
            attempts += 1;
            return await new Promise<Response>((_, reject) =>
              init?.signal?.addEventListener("abort", () =>
                reject(new Error("aborted")),
              ),
            );
          },
          timeoutMs: 5,
          maxAttempts: 2,
          retryBaseDelayMs: 0,
        }),
      TransientProviderError,
      /timed out/,
    );
    expect(isTransientProviderError(err)).toBe(true);
    expect(attempts).toBe(2);
  });

  it("requires an API key on the fetch path, validates inputs, and filters blank texts", async () => {
    await envCase({ OPENAI_API_KEY: undefined }, async () => {
      const fetchImpl = vi.fn(async () => new Response("{}"));
      await expectAsyncError(
        () => moderateInputs([{ type: "text", text: "hello" }], { fetchImpl }),
        PermanentProviderError,
        /OPENAI_API_KEY is not configured/,
      );
      expect(fetchImpl).not.toHaveBeenCalled();

      await expectAsyncError(
        () => moderateInputs([], { apiKey: "test-key", fetchImpl }),
        PermanentProviderError,
      );
      await expectAsyncError(
        () =>
          moderateInputs([{ type: "image_url", image_url: { url: "" } }], {
            apiKey: "test-key",
            fetchImpl,
          }),
        PermanentProviderError,
      );
    });

    const bodies: Array<{ input: ModerationInput[] }> = [];
    const fetchImpl = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(
          JSON.parse(String(init?.body)) as { input: ModerationInput[] },
        );
        return jsonResponse({
          results: [
            { flagged: false, categories: {} },
            { flagged: false, categories: {} },
          ],
        });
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
    expect(bodies[0]?.input).toEqual([
      { type: "text", text: "alpha" },
      { type: "text", text: "beta" },
    ]);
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
