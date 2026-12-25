import { afterEach, describe, expect, it, vi } from "vitest";
import { moderateMessageAction } from "../convex/comms/service/chatMessages";
import { createDohResolver } from "../convex/lib/providers/doh";
import {
  PermanentProviderError,
  ProviderError,
  sanitizeProviderErrorMessage,
  TransientProviderError,
} from "../convex/lib/providers/errors";
import { moderateInputs } from "../convex/lib/providers/openai";
import { processEmailEvent } from "../convex/notify/service/emailEvents";
import {
  isBlockedResolvedIpAddress,
  validateResolvedAddresses,
  validateWebhookUrl,
} from "../shared/webhook";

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
  it("blocks non-global-unicast literals and resolved addresses", () => {
    for (const url of [
      "https://[4000::1]/hook",
      "https://[f000::1]/hook",
      "https://[fe00::1]/hook",
      "https://[::ffff:1:7f00:1]/hook",
    ]) {
      expect(() => validateWebhookUrl(url), url).toThrow();
    }
    for (const address of [
      "4000::1",
      "f000::1",
      "fe00::1",
      "::ffff:1:7f00:1",
    ]) {
      expect(isBlockedResolvedIpAddress(address), address).toBe(true);
      expect(() => validateResolvedAddresses("example.com", [address])).toThrow(
        /blocked/,
      );
    }
  });

  it("allows public global unicast and strips all trailing dots for checks", () => {
    expect(validateWebhookUrl("https://[2001:4860:4860::8888]/hook")).toBe(
      "https://[2001:4860:4860::8888]/hook",
    );
    expect(isBlockedResolvedIpAddress("2001:4860:4860::8888")).toBe(false);
    for (const url of [
      "https://printer.local../hook",
      "https://server.test.../hook",
      "https://127.0.0.1../hook",
      "https://foo.localhost../hook",
    ]) {
      expect(() => validateWebhookUrl(url), url).toThrow();
    }
    expect(validateWebhookUrl("https://example.com../hook")).toBe(
      "https://example.com../hook",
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

function makeModerationCtx(runMutationImpl?: () => Promise<unknown>) {
  const scheduled: unknown[][] = [];
  const mutations: unknown[] = [];
  const ctx = {
    runQuery: async () => ({
      _id: "msg_1",
      content: "hello",
      moderationStatus: "pending",
    }),
    runMutation: async (_ref: unknown, args: unknown) => {
      mutations.push(args);
      if (runMutationImpl) return await runMutationImpl();
      return undefined;
    },
    scheduler: {
      runAfter: async (...args: unknown[]) => {
        scheduled.push(args);
      },
    },
  };
  return { ctx, scheduled, mutations };
}

const secretClient = {
  moderations: {
    create: async () => {
      throw Object.assign(new Error(`provider ${SECRET}`), {
        status: 503,
        cause: new Error(SECRET),
      });
    },
  },
};

describe("chat moderation action logging", () => {
  it("logs only sanitized provider messages, never the raw error object", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { ctx, scheduled } = makeModerationCtx();
    await moderateMessageAction(
      ctx as never,
      { messageId: "msg_1" as never, attempt: 0 },
      { client: secretClient },
    );
    const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).not.toContain(SECRET);
    expect(logged).toContain(
      "OpenAI moderation request failed with status 503",
    );
    expect(scheduled).toHaveLength(1);
    for (const call of errorSpy.mock.calls) {
      for (const arg of call) {
        expect(arg).not.toBeInstanceOf(Error);
        expect(typeof arg).toBe("string");
      }
    }
  });

  it("does not leak secrets when marking moderation failed also fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { ctx } = makeModerationCtx(async () => {
      throw new Error(`db exploded ${SECRET}`);
    });
    await moderateMessageAction(
      ctx as never,
      { messageId: "msg_1" as never, attempt: 2 },
      { client: secretClient },
    );
    const logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(logged).not.toContain(SECRET);
    expect(logged).toContain("unexpected moderation error");
    for (const call of errorSpy.mock.calls) {
      for (const arg of call) {
        expect(arg).not.toBeInstanceOf(Error);
      }
    }
  });
});

const DOH_HOST = "webhook.example.com";

function validDohPayload(type: "A" | "AAAA"): unknown {
  return type === "A"
    ? {
        Status: 0,
        Answer: [{ name: DOH_HOST, type: 1, TTL: 300, data: "93.184.216.34" }],
      }
    : {
        Status: 0,
        Answer: [
          { name: DOH_HOST, type: 28, TTL: 300, data: "2606:4700:4700::1111" },
        ],
      };
}

function dohResolverFor(payloadForType: (type: "A" | "AAAA") => unknown) {
  return createDohResolver({
    fetchImpl: async (input) => {
      const type = new URL(String(input)).searchParams.get("type") as
        | "A"
        | "AAAA";
      return new Response(JSON.stringify(payloadForType(type)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
}

describe("DoH strict response validation", () => {
  it("accepts valid A/AAAA with case and trailing-dot normalized names", async () => {
    const resolver = dohResolverFor((type) => {
      const payload = validDohPayload(type) as {
        Answer: Array<{ name: string }>;
      };
      const first = payload.Answer[0];
      if (first) {
        first.name =
          type === "A" ? "WEBHOOK.EXAMPLE.COM." : "Webhook.Example.Com..";
      }
      return payload;
    });
    await expect(resolver.resolve("Webhook.Example.Com...")).resolves.toEqual([
      "93.184.216.34",
      "2606:4700:4700::1111",
    ]);
  });

  it("ignores CNAME records themselves but follows a chained CNAME target", async () => {
    const resolver = dohResolverFor((type) =>
      type === "A"
        ? {
            Status: 0,
            Answer: [
              { name: DOH_HOST, type: 5, data: "canonical.example.com." },
              { name: "canonical.example.com", type: 1, data: "93.184.216.34" },
            ],
          }
        : {
            Status: 0,
            Answer: [
              { name: DOH_HOST, type: 5, data: "canonical.example.com" },
              {
                name: "CANONICAL.EXAMPLE.COM.",
                type: 28,
                data: "2606:4700:4700::1111",
              },
            ],
          },
    );
    await expect(resolver.resolve(DOH_HOST)).resolves.toEqual([
      "93.184.216.34",
      "2606:4700:4700::1111",
    ]);
  });

  it("returns no addresses for a CNAME-only Status 0 answer", async () => {
    const resolver = dohResolverFor(() => ({
      Status: 0,
      Answer: [{ name: DOH_HOST, type: 5, data: "canonical.example.com" }],
    }));
    await expect(resolver.resolve(DOH_HOST)).resolves.toEqual([]);
  });

  it("keeps DNS status classification for SERVFAIL and NXDOMAIN", async () => {
    const servfail = dohResolverFor(() => ({ Status: 2 }));
    const servfailError = await captureError(() => servfail.resolve(DOH_HOST));
    expect(servfailError).toBeInstanceOf(TransientProviderError);

    const nxdomain = dohResolverFor(() => ({ Status: 3 }));
    const nxdomainError = await captureError(() => nxdomain.resolve(DOH_HOST));
    expect(nxdomainError).toBeInstanceOf(PermanentProviderError);
  });

  const malformedCases: Array<{
    label: string;
    payload: (type: "A" | "AAAA") => unknown;
  }> = [
    { label: "null payload", payload: () => null },
    { label: "string payload", payload: () => "ok" },
    { label: "array payload", payload: () => [] },
    { label: "missing Status", payload: () => ({ Answer: [] }) },
    {
      label: "string Status",
      payload: () => ({ Status: "0", Answer: [] }),
    },
    { label: "missing Answer", payload: () => ({ Status: 0 }) },
    {
      label: "non-array Answer",
      payload: () => ({ Status: 0, Answer: { name: DOH_HOST } }),
    },
    {
      label: "null answer entry",
      payload: () => ({ Status: 0, Answer: [null] }),
    },
    {
      label: "array answer entry",
      payload: () => ({ Status: 0, Answer: [[]] }),
    },
    {
      label: "missing entry name",
      payload: (type) => ({
        Status: 0,
        Answer: [
          type === "A"
            ? { type: 1, data: "93.184.216.34" }
            : { type: 28, data: "2606:4700:4700::1111" },
        ],
      }),
    },
    {
      label: "mismatched entry name",
      payload: (type) => ({
        Status: 0,
        Answer: [
          type === "A"
            ? { name: "other.example.com", type: 1, data: "93.184.216.34" }
            : {
                name: "other.example.com",
                type: 28,
                data: "2606:4700:4700::1111",
              },
        ],
      }),
    },
    {
      label: "canonical name without preceding CNAME",
      payload: (type) => ({
        Status: 0,
        Answer: [
          type === "A"
            ? {
                name: "canonical.example.com",
                type: 1,
                data: "93.184.216.34",
              }
            : {
                name: "canonical.example.com",
                type: 28,
                data: "2606:4700:4700::1111",
              },
        ],
      }),
    },
    {
      label: "non-string entry name",
      payload: (type) => ({
        Status: 0,
        Answer: [
          type === "A"
            ? { name: 42, type: 1, data: "93.184.216.34" }
            : { name: 42, type: 28, data: "2606:4700:4700::1111" },
        ],
      }),
    },
    {
      label: "missing entry type",
      payload: (type) => ({
        Status: 0,
        Answer: [
          type === "A"
            ? { name: DOH_HOST, data: "93.184.216.34" }
            : { name: DOH_HOST, data: "2606:4700:4700::1111" },
        ],
      }),
    },
    {
      label: "wrong-family entry type",
      payload: (type) => ({
        Status: 0,
        Answer: [
          type === "A"
            ? { name: DOH_HOST, type: 28, data: "2606:4700:4700::1111" }
            : { name: DOH_HOST, type: 1, data: "93.184.216.34" },
        ],
      }),
    },
    {
      label: "non-address entry type",
      payload: (type) => ({
        Status: 0,
        Answer: [
          type === "A"
            ? { name: DOH_HOST, type: 16, data: "93.184.216.34" }
            : { name: DOH_HOST, type: 16, data: "2606:4700:4700::1111" },
        ],
      }),
    },
    {
      label: "missing entry data",
      payload: (type) => ({
        Status: 0,
        Answer: [
          type === "A"
            ? { name: DOH_HOST, type: 1 }
            : { name: DOH_HOST, type: 28 },
        ],
      }),
    },
    {
      label: "non-string entry data",
      payload: (type) => ({
        Status: 0,
        Answer: [
          type === "A"
            ? { name: DOH_HOST, type: 1, data: 123 }
            : { name: DOH_HOST, type: 28, data: 123 },
        ],
      }),
    },
    {
      label: "empty entry data",
      payload: (type) => ({
        Status: 0,
        Answer: [
          type === "A"
            ? { name: DOH_HOST, type: 1, data: "  " }
            : { name: DOH_HOST, type: 28, data: "" },
        ],
      }),
    },
    {
      label: "address data in wrong family",
      payload: (type) => ({
        Status: 0,
        Answer: [
          type === "A"
            ? { name: DOH_HOST, type: 1, data: "::1" }
            : { name: DOH_HOST, type: 28, data: "93.184.216.34" },
        ],
      }),
    },
    {
      label: "malformed IP data",
      payload: (type) => ({
        Status: 0,
        Answer: [
          type === "A"
            ? { name: DOH_HOST, type: 1, data: "999.1.1.1" }
            : { name: DOH_HOST, type: 28, data: "gggg::1" },
        ],
      }),
    },
    {
      label: "CNAME chain to unauthorized name",
      payload: (type) => ({
        Status: 0,
        Answer: [
          { name: DOH_HOST, type: 5, data: "canonical.example.com" },
          type === "A"
            ? { name: "other.example.com", type: 1, data: "93.184.216.34" }
            : {
                name: "other.example.com",
                type: 28,
                data: "2606:4700:4700::1111",
              },
        ],
      }),
    },
    {
      label: "CNAME with mismatched name",
      payload: () => ({
        Status: 0,
        Answer: [
          { name: "other.example.com", type: 5, data: "canonical.example.com" },
        ],
      }),
    },
  ];

  for (const malformed of malformedCases) {
    it(`rejects malformed DoH payload: ${malformed.label}`, async () => {
      const resolver = dohResolverFor(malformed.payload);
      const error = await captureError(() => resolver.resolve(DOH_HOST));
      expect(error, malformed.label).toBeInstanceOf(PermanentProviderError);
    });
  }

  it("rejects invalid JSON without leaking the body in message or cause", async () => {
    const resolver = createDohResolver({
      fetchImpl: async () =>
        new Response(`not json ${SECRET}`, { status: 200 }),
    });
    const error = await captureError(() => resolver.resolve(DOH_HOST));
    const providerError = expectNoSecret(error);
    expect(providerError).toBeInstanceOf(PermanentProviderError);
    expect(providerError.message).toContain("invalid JSON");
  });
});

describe("Resend email.failed reason redaction", () => {
  it("sanitizeProviderErrorMessage redacts secrets/PII/controls and bounds length", () => {
    const sanitized = sanitizeProviderErrorMessage(
      `to victim@example.com Bearer abc.def-123 api_key=${SECRET} sk-proj-abcdefghij\u0000\u0007\nend\u007f`,
      { fallback: "Email failed", maxLength: 500 },
    );
    expect(sanitized).not.toContain(SECRET);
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
