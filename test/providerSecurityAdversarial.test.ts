import { isNonRetryableError } from "@convex-dev/workpool";
import { ConvexError } from "convex/values";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sanitizeProviderErrorMessage } from "../convex/lib/providers/errors";
import { moderateInputs } from "../convex/lib/providers/openai";
import { processEmailEvent } from "../convex/notify/service/emailEvents";
import { validateWebhookUrl } from "../shared/webhook";
import { captureError } from "./fixtures";

const openaiMock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("openai", () => ({
  default: Object.assign(
    class MockOpenAI {
      moderations = { create: openaiMock.create };
    },
    {
      APIError: class MockAPIError extends Error {},
      APIConnectionTimeoutError: class MockTimeoutError extends Error {},
    },
  ),
}));

const SECRET = "SECRET_MARKER_DO_NOT_LEAK_123456";
afterEach(() => {
  vi.restoreAllMocks();
  openaiMock.create.mockReset();
});
const hasControlChars = (v: string) =>
  [...v].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
function errorText(error: unknown): string {
  if (
    error instanceof ConvexError &&
    typeof error.data === "object" &&
    error.data !== null &&
    "message" in error.data &&
    typeof (error.data as { message?: unknown }).message === "string"
  ) {
    return (error.data as { message: string }).message;
  }
  return error instanceof Error ? error.message : String(error);
}
function expectNoSecret(error: unknown): Error {
  expect(error).toBeInstanceOf(Error);
  const err = error as Error;
  expect(err.message).not.toContain(SECRET);
  expect(err.cause).toBeUndefined();
  expect(String(err.cause)).not.toContain(SECRET);
  expect(JSON.stringify(err)).not.toContain(SECRET);
  return err;
}
let moderationKeySeq = 0;
const rejectModeration = async (thrown: unknown) => {
  openaiMock.create.mockRejectedValueOnce(thrown);
  return await captureError(() =>
    moderateInputs([{ type: "text", text: "hello" }], {
      apiKey: `test-key-security-${++moderationKeySeq}`,
    }),
  );
};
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
describe("OpenAI provider error sanitization", () => {
  it("sanitizes secret-bearing Error throws and preserves status classification", async () => {
    for (const [status, retryable] of [
      [400, false],
      [429, true],
      [503, true],
    ] as const) {
      const err = expectNoSecret(
        await rejectModeration(
          Object.assign(new Error(`provider body ${SECRET}`), {
            status,
            cause: new Error(SECRET),
          }),
        ),
      );
      expect(isNonRetryableError(err)).toBe(!retryable);
      expect(errorText(err)).toBe(
        `OpenAI moderation request failed with status ${status}`,
      );
    }
    const plain = expectNoSecret(
      await rejectModeration(new Error(`network down ${SECRET}`)),
    );
    expect(isNonRetryableError(plain)).toBe(false);
    expect(errorText(plain)).toBe("OpenAI moderation request failed");
  });

  it("sanitizes thrown strings and plain objects without leaking cause or detail", async () => {
    for (const [label, thrown, retryable, message] of [
      [
        "thrown string",
        `fetch exploded ${SECRET}`,
        true,
        "OpenAI moderation request failed",
      ],
      [
        "plain object 401",
        { status: 401, message: SECRET, cause: new Error(SECRET) },
        false,
        "OpenAI moderation request failed with status 401",
      ],
      [
        "plain object 429",
        { status: 429, code: "rate_limit", detail: SECRET },
        true,
        "OpenAI moderation request failed with status 429",
      ],
      [
        "plain object without status",
        { message: SECRET, nested: { cause: SECRET } },
        true,
        "OpenAI moderation request failed",
      ],
      [
        "spoofed ProviderError",
        Object.assign(new Error(SECRET), {
          name: "ProviderError",
          provider: "openai",
          status: 400,
          cause: new Error(SECRET),
        }),
        false,
        "OpenAI moderation request failed with status 400",
      ],
    ] as const) {
      const err = expectNoSecret(await rejectModeration(thrown));
      expect(isNonRetryableError(err), label).toBe(!retryable);
      expect(errorText(err), label).toBe(message);
    }
  });

  it("classifies a transient thrown object without retrying inside the provider helper", async () => {
    const error = expectNoSecret(
      await rejectModeration({ status: 503, message: SECRET }),
    );
    expect(isNonRetryableError(error)).toBe(false);
    expect(error.message).toBe(
      "OpenAI moderation request failed with status 503",
    );
    expect(openaiMock.create).toHaveBeenCalledTimes(1);
  });

  it("maps timeouts to a sanitized transient error", async () => {
    const error = expectNoSecret(
      await rejectModeration(
        Object.assign(new Error(`aborted ${SECRET}`), {
          name: "APIConnectionTimeoutError",
        }),
      ),
    );
    expect(isNonRetryableError(error)).toBe(false);
    expect(error.message).toContain("timed out");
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
