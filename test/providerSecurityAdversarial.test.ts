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
import { captureError } from "./fixtures";

const SECRET = "SECRET_MARKER_DO_NOT_LEAK_123456";
type ModerationOptions = NonNullable<Parameters<typeof moderateInputs>[1]>;
type FetchImpl = NonNullable<ModerationOptions["fetchImpl"]>;
afterEach(() => {
  vi.restoreAllMocks();
});
const hasControlChars = (v: string) =>
  [...v].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
function expectNoSecret(error: unknown): ProviderError {
  expect(error).toBeInstanceOf(ProviderError);
  const err = error as ProviderError;
  expect(err.message).not.toContain(SECRET);
  expect(err.cause).toBeUndefined();
  expect(String(err.cause)).not.toContain(SECRET);
  expect(JSON.stringify(err)).not.toContain(SECRET);
  return err;
}
const rejectModeration = (
  fetchImpl: FetchImpl,
  overrides: Partial<ModerationOptions> = {},
) =>
  captureError(() =>
    moderateInputs([{ type: "text", text: "hello" }], {
      apiKey: "test-key",
      fetchImpl,
      maxAttempts: 1,
      sleep: async () => {},
      ...overrides,
    }),
  );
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
    for (const [status, Expected] of [
      [400, PermanentProviderError],
      [429, TransientProviderError],
      [503, TransientProviderError],
    ] as const) {
      const err = expectNoSecret(
        await rejectModeration(async () => {
          throw Object.assign(new Error(`provider body ${SECRET}`), {
            status,
            cause: new Error(SECRET),
          });
        }),
      );
      expect(err).toBeInstanceOf(Expected);
      expect(err).toMatchObject({
        message: `OpenAI moderation request failed with status ${status}`,
        status,
      });
    }
    const plain = expectNoSecret(
      await rejectModeration(async () => {
        throw new Error(`network down ${SECRET}`);
      }),
    );
    expect(plain).toBeInstanceOf(TransientProviderError);
    expect(plain).toMatchObject({
      message: "OpenAI moderation request failed",
      status: undefined,
    });
  });
  it("sanitizes thrown strings and plain objects without leaking cause or detail", async () => {
    for (const [label, thrown, Expected, message, status] of [
      [
        "thrown string",
        `fetch exploded ${SECRET}`,
        TransientProviderError,
        "OpenAI moderation request failed",
      ],
      [
        "plain object 401",
        { status: 401, message: SECRET, cause: new Error(SECRET) },
        PermanentProviderError,
        "OpenAI moderation request failed with status 401",
        401,
      ],
      [
        "plain object 429",
        { status: 429, code: "rate_limit", detail: SECRET },
        TransientProviderError,
        "OpenAI moderation request failed with status 429",
        429,
      ],
      [
        "plain object without status",
        { message: SECRET, nested: { cause: SECRET } },
        TransientProviderError,
        "OpenAI moderation request failed",
      ],
      [
        "spoofed ProviderError",
        new PermanentProviderError(SECRET, {
          provider: "openai",
          status: 400,
          cause: new Error(SECRET),
        }),
        PermanentProviderError,
        "OpenAI moderation request failed with status 400",
        400,
      ],
    ] as const) {
      const err = expectNoSecret(
        await rejectModeration(() => Promise.reject(thrown)),
      );
      expect(err, label).toBeInstanceOf(Expected);
      expect(err.message, label).toBe(message);
      expect(err.status, label).toBe(status);
    }
  });
  it("preserves transient retry classification after sanitizing a thrown object", async () => {
    let attempts = 0;
    const result = await moderateInputs([{ type: "text", text: "retry me" }], {
      apiKey: "test-key",
      fetchImpl: async () => {
        attempts += 1;
        if (attempts === 1)
          return Promise.reject({ status: 503, message: SECRET });
        return new Response(
          JSON.stringify({ results: [{ flagged: false, categories: {} }] }),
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
      await rejectModeration(
        async (_input, init) =>
          await new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new Error(`aborted ${SECRET}`)),
            );
          }),
        { timeoutMs: 5 },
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
    for (const secret of [
      SECRET,
      "dXNlcjpwYXNz",
      "u:p@",
      "sig=1",
      "victim@example.com",
      "abc.def-123",
      "sk-proj-abcdefghij",
    ]) {
      expect(sanitized).not.toContain(secret);
    }
    expect(sanitized).toContain("https://hooks.example.com/wh");
    expect(hasControlChars(sanitized)).toBe(false);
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
      query: () => ({ withIndex: () => ({ take: async () => [row] }) }),
      patch: async (
        _t: string,
        _id: string,
        patch: Record<string, unknown>,
      ) => {
        patches.push(patch);
      },
      insert: async (_t: string, record: Record<string, unknown>) => {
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
    for (const secret of [
      SECRET,
      "victim@example.com",
      "token-abc-123",
      "re_1234567890abcdef",
    ]) {
      expect(error).not.toContain(secret);
    }
    expect(hasControlChars(error)).toBe(false);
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
    for (const [reason, expected] of [
      ["Mailbox unavailable", "Mailbox unavailable"],
      ["x".repeat(700), "x".repeat(500)],
      ["   ", "Email failed"],
      [{ detail: SECRET }, "Email failed"],
    ] as const) {
      const { patches } = await runFailedEvent(reason);
      expect(patches[0]?.error).toBe(expected);
      expect(JSON.stringify(patches)).not.toContain(SECRET);
    }
  });
});
