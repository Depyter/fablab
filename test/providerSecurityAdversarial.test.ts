import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PermanentProviderError,
  ProviderError,
  sanitizeProviderErrorMessage,
  TransientProviderError,
} from "../convex/lib/providers/errors";
import { moderateInputs } from "../convex/lib/providers/openai";
import { processEmailEvent } from "../convex/notify/service/emailEvents";
import { validateWebhookUrl } from "../shared/webhook";

const SECRET = "SECRET_MARKER_DO_NOT_LEAK_123456";

afterEach(() => {
  vi.restoreAllMocks();
});

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected function to reject");
}

function hasControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function expectNoSecret(error: unknown): ProviderError {
  expect(error).toBeInstanceOf(ProviderError);
  const providerError = error as ProviderError;
  expect(providerError.message).not.toContain(SECRET);
  expect(providerError.cause).toBeUndefined();
  expect(String(providerError.cause)).not.toContain(SECRET);
  expect(JSON.stringify(providerError)).not.toContain(SECRET);
  return providerError;
}

describe("IPv6 SSRF fail-closed outside 2000::/3", () => {
  it("blocks non-global-unicast literals", () => {
    for (const url of [
      "https://[4000::1]/hook",
      "https://[f000::1]/hook",
      "https://[fe00::1]/hook",
      "https://[::ffff:1:7f00:1]/hook",
    ]) {
      expect(() => validateWebhookUrl(url), url).toThrow();
    }
  });

  it("allows public global unicast and rejects double trailing dots", () => {
    expect(validateWebhookUrl("https://[2001:4860:4860::8888]/hook")).toBe(
      "https://[2001:4860:4860::8888]/hook",
    );
    for (const url of [
      "https://printer.local../hook",
      "https://server.test.../hook",
      "https://127.0.0.1../hook",
      "https://foo.localhost../hook",
    ]) {
      expect(() => validateWebhookUrl(url), url).toThrow();
    }
    expect(() => validateWebhookUrl("https://example.com../hook")).toThrow(
      /empty labels/,
    );
    expect(validateWebhookUrl("https://example.com./hook")).toBe(
      "https://example.com./hook",
    );
  });
});

describe("OpenAI fetchImpl error sanitization", () => {
  it("sanitizes secret-bearing Error throws and preserves status classification", async () => {
    for (const [status, Expected, message] of [
      [
        400,
        PermanentProviderError,
        "OpenAI moderation request failed with status 400",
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
        moderateInputs([{ type: "text", text: "hello" }], {
          apiKey: "test-key",
          fetchImpl: async () => {
            throw Object.assign(new Error(`provider body ${SECRET}`), {
              status,
              cause: new Error(SECRET),
            });
          },
          maxAttempts: 1,
          sleep: async () => {},
        }),
      );
      const providerError = expectNoSecret(error);
      expect(providerError).toBeInstanceOf(Expected);
      expect(providerError.message).toBe(message);
      expect(providerError.status).toBe(status);
    }

    const plain = expectNoSecret(
      await captureError(() =>
        moderateInputs([{ type: "text", text: "hello" }], {
          apiKey: "test-key",
          fetchImpl: async () => {
            throw new Error(`network down ${SECRET}`);
          },
          maxAttempts: 1,
          sleep: async () => {},
        }),
      ),
    );
    expect(plain).toBeInstanceOf(TransientProviderError);
    expect(plain.message).toBe("OpenAI moderation request failed");
    expect(plain.status).toBeUndefined();
  });

  it("sanitizes thrown strings and plain objects without leaking cause or detail", async () => {
    const cases: Array<{
      label: string;
      thrown: unknown;
      Expected: typeof PermanentProviderError | typeof TransientProviderError;
      message: string;
      status?: number;
    }> = [
      {
        label: "thrown string",
        thrown: `fetch exploded ${SECRET}`,
        Expected: TransientProviderError,
        message: "OpenAI moderation request failed",
      },
      {
        label: "plain object 401",
        thrown: { status: 401, message: SECRET, cause: new Error(SECRET) },
        Expected: PermanentProviderError,
        message: "OpenAI moderation request failed with status 401",
        status: 401,
      },
      {
        label: "plain object 429",
        thrown: { status: 429, code: "rate_limit", detail: SECRET },
        Expected: TransientProviderError,
        message: "OpenAI moderation request failed with status 429",
        status: 429,
      },
      {
        label: "plain object without status",
        thrown: { message: SECRET, nested: { cause: SECRET } },
        Expected: TransientProviderError,
        message: "OpenAI moderation request failed",
      },
      {
        label: "spoofed ProviderError",
        thrown: new PermanentProviderError(SECRET, {
          provider: "openai",
          status: 400,
          cause: new Error(SECRET),
        }),
        Expected: PermanentProviderError,
        message: "OpenAI moderation request failed with status 400",
        status: 400,
      },
    ];
    for (const testCase of cases) {
      const error = await captureError(() =>
        moderateInputs([{ type: "text", text: "hello" }], {
          apiKey: "test-key",
          fetchImpl: async () => {
            throw testCase.thrown;
          },
          maxAttempts: 1,
          sleep: async () => {},
        }),
      );
      const providerError = expectNoSecret(error);
      expect(providerError, testCase.label).toBeInstanceOf(testCase.Expected);
      expect(providerError.message, testCase.label).toBe(testCase.message);
      expect(providerError.status, testCase.label).toBe(testCase.status);
    }
  });

  it("preserves transient retry classification after sanitizing a thrown object", async () => {
    let attempts = 0;
    const result = await moderateInputs([{ type: "text", text: "retry me" }], {
      apiKey: "test-key",
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1) {
          // biome-ignore lint/style/useThrowOnlyError: intentionally throws non-Error object to verify secret redaction
          throw { status: 503, message: SECRET };
        }
        return new Response(
          JSON.stringify({
            results: [{ flagged: false, categories: {} }],
          }),
          { status: 200 },
        );
      },
      maxAttempts: 2,
      retryBaseDelayMs: 0,
      sleep: async () => {},
    });
    expect(result.flagged).toBe(false);
    expect(attempts).toBe(2);
  });

  it("preserves its own timeout ProviderError for fetchImpl-abort rejections", async () => {
    const error = expectNoSecret(
      await captureError(() =>
        moderateInputs([{ type: "text", text: "slow" }], {
          apiKey: "test-key",
          fetchImpl: async (_input, init) =>
            await new Promise<Response>((_, reject) => {
              init?.signal?.addEventListener("abort", () => {
                reject(new Error(`aborted ${SECRET}`));
              });
            }),
          timeoutMs: 5,
          maxAttempts: 1,
          sleep: async () => {},
        }),
      ),
    );
    expect(error).toBeInstanceOf(TransientProviderError);
    expect(error.message).toContain("timed out");
    expect(error.code).toBe("timeout");
  });
});

describe("Resend email.failed reason redaction", () => {
  it("sanitizeProviderErrorMessage redacts secrets/PII/controls and bounds length", () => {
    const sanitized = sanitizeProviderErrorMessage(
      `to victim@example.com Authorization: Basic dXNlcjpwYXNz Bearer abc.def-123 https://u:p@hooks.example.com/wh?key=${SECRET}&sig=1 api_key=${SECRET} sk-proj-abcdefghij\u0000\u0007\nend\u007f`,
      { fallback: "Email failed", maxLength: 500 },
    );
    expect(sanitized).not.toContain(SECRET);
    expect(sanitized).not.toContain("dXNlcjpwYXNz");
    expect(sanitized).not.toContain("u:p@");
    expect(sanitized).not.toContain("sig=1");
    expect(sanitized).toContain("https://hooks.example.com/wh");
    expect(sanitized).not.toContain("victim@example.com");
    expect(sanitized).not.toContain("abc.def-123");
    expect(sanitized).not.toContain("sk-proj-abcdefghij");
    expect(hasControlCharacters(sanitized)).toBe(false);
    expect(sanitized.length).toBeLessThanOrEqual(500);
    expect(sanitizeProviderErrorMessage("Mailbox unavailable")).toBe(
      "Mailbox unavailable",
    );
    expect(sanitizeProviderErrorMessage("x".repeat(700))).toBe("x".repeat(500));
    expect(
      sanitizeProviderErrorMessage(" \u0000 ", { fallback: "Email failed" }),
    ).toBe("Email failed");
    expect(
      sanitizeProviderErrorMessage(
        { reason: SECRET },
        { fallback: "Email failed" },
      ),
    ).toBe("Email failed");
  });

  async function runFailedEvent(reason: unknown) {
    const patches: Array<Record<string, unknown>> = [];
    const audits: Array<Record<string, unknown>> = [];
    const row = {
      _id: "delivery_1",
      organizationId: "org_1",
      providerStatus: undefined,
    };
    const fakeDb = {
      query: () => ({
        withIndex: () => ({
          take: async () => [row],
        }),
      }),
      patch: async (
        _table: string,
        _id: string,
        patch: Record<string, unknown>,
      ) => {
        patches.push(patch);
      },
      insert: async (_table: string, record: Record<string, unknown>) => {
        audits.push(record);
      },
    };
    const result = await processEmailEvent({ db: fakeDb } as never, {
      id: "re_failed_1" as never,
      event: {
        type: "email.failed",
        created_at: "2026-12-21T00:00:00.000Z",
        data: { failed: { reason } },
      } as never,
    });
    return { patches, audits, result };
  }

  it("does not persist secret/PII/control characters from the failed reason", async () => {
    const { patches, audits, result } = await runFailedEvent(
      `Mailbox victim@example.com rejected Bearer token-abc-123 api_key=${SECRET} re_1234567890abcdef\u0000\u0007\ninjected\u007f`,
    );
    expect(result).toEqual({ updated: 1, providerStatus: "failed" });
    expect(patches).toHaveLength(1);
    const error = String(patches[0]?.error ?? "");
    expect(error).not.toContain(SECRET);
    expect(error).not.toContain("victim@example.com");
    expect(error).not.toContain("token-abc-123");
    expect(error).not.toContain("re_1234567890abcdef");
    expect(hasControlCharacters(error)).toBe(false);
    expect(error.length).toBeLessThanOrEqual(500);
    expect(patches[0]).toMatchObject({
      status: "failed",
      providerStatus: "failed",
    });
    for (const audit of audits) {
      expect(JSON.stringify(audit)).not.toContain(SECRET);
      expect(JSON.stringify(audit)).not.toContain("victim@example.com");
    }
  });

  it("preserves benign reasons, bounds long reasons, and defaults blank/non-string reasons", async () => {
    const benign = await runFailedEvent("Mailbox unavailable");
    expect(benign.patches[0]?.error).toBe("Mailbox unavailable");

    const long = await runFailedEvent("x".repeat(700));
    expect(long.patches[0]?.error).toBe("x".repeat(500));

    const blank = await runFailedEvent("   ");
    expect(blank.patches[0]?.error).toBe("Email failed");

    const nonString = await runFailedEvent({ detail: SECRET });
    expect(nonString.patches[0]?.error).toBe("Email failed");
    expect(JSON.stringify(nonString.patches)).not.toContain(SECRET);
  });
});
