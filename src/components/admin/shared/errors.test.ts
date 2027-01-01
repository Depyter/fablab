import { ConvexError, type Value } from "convex/values";
import { describe, expect, it } from "vitest";
import {
  cleanErrorMessage,
  deserializeConvexErrorPayload,
  deserializeSafeErrorPayload,
  extractErrorRequestId,
  formatAdminError,
  formatSerializedErrorMessage,
  resolveErrorBoundaryDisplay,
  serializeConvexErrorPayload,
} from "./errors";

const FALLBACK = "Something went wrong. Please try again.";
const expectClean = (input: unknown, expected: string) =>
  expect(cleanErrorMessage(input)).toBe(expected);
const expectFallback = (inputs: unknown[]) => {
  for (const input of inputs) expectClean(input, FALLBACK);
};
describe("cleanErrorMessage", () => {
  it("returns plain Error and string messages unchanged", () => {
    expectClean(new Error("Booking not found"), "Booking not found");
    expectClean("Forbidden: insufficient-role", "Forbidden: insufficient-role");
  });
  it("strips Convex envelopes with Uncaught ConvexError markers", () => {
    expectClean(
      new Error(
        "[CONVEX M(bookings:updateStatus)] [Request ID: req-1] Server Error Uncaught ConvexError: Booking not found\n at handler (convex/bookings/service.ts:10)",
      ),
      "Booking not found",
    );
    expectClean(
      "[CONVEX M(bookings:updateStatus)] Server Error\nUncaught ConvexError: Forbidden: insufficient-role\n at handler",
      "Forbidden: insufficient-role",
    );
  });
  it("strips CONVEX/Request ID/Server Error envelopes without a marker", () => {
    expectClean(
      "[CONVEX M(files:getFileStatuses)] [Request ID: abc123] Server Error\nSomething exploded\n at handler (x)",
      "Something exploded",
    );
    expectClean(
      "[CONVEX M(x)] [Request ID: y] Server Error: Permission denied",
      "Permission denied",
    );
    expectClean(
      "[CONVEX M(x)] [Request ID: y] Server Error\nError: Something broke",
      "Something broke",
    );
  });
  it("preserves mid-sentence ConvexError mentions instead of truncating before them", () => {
    expectClean(
      "Failed to parse ConvexError: invalid JSON payload",
      "Failed to parse ConvexError: invalid JSON payload",
    );
  });
  it("keeps only the first meaningful line", () => {
    expectClean(
      new Error("First line\nSecond line\n  Third line"),
      "First line",
    );
  });
  it("falls back when an Error has a non-string message", () => {
    for (const message of [null, 123, { text: "nested" }]) {
      const malformed = new Error("placeholder");
      (malformed as unknown as { message: unknown }).message = message;
      expectClean(malformed, FALLBACK);
    }
  });
  it("handles nested error-like objects and ConvexError data", () => {
    expectClean({ message: "Top level message" }, "Top level message");
    expectClean({ error: { message: "Inner detail" } }, "Inner detail");
    expectClean({ data: { message: "Nested payload" } }, "Nested payload");
    expectClean({ data: "Direct data string" }, "Direct data string");
    const convexLike = new Error("") as Error & { data?: unknown };
    convexLike.data = { message: "Payload message" };
    expectClean(convexLike, "Payload message");
  });
  it("unwraps single-line and multiline JSON-serialized ConvexError payloads", () => {
    expectClean(
      'Uncaught ConvexError: "Quoted friendly message"',
      "Quoted friendly message",
    );
    expectClean(
      'Uncaught ConvexError: {"message":"Object friendly message"}',
      "Object friendly message",
    );
    expectClean(
      'Uncaught ConvexError: {\n  "message": "Multiline message"\n}\n  at handler (convex/x.ts:12)',
      "Multiline message",
    );
    expectClean(
      'Uncaught ConvexError: {\n  "error": "Inner error"\n}',
      "Inner error",
    );
  });
  it("falls back for raw JSON objects, malformed JSON, stack-only traces, and Called by client", () => {
    expectFallback([
      '{"code": 500, "ok": false}',
      '{\n  "foo": "bar"\n}',
      "{",
      "Called by client",
      "  at handler (convex/x.ts:10:5)\n  at invoke (node:internal:1:1)",
      "[CONVEX M(x)] Server Error\n  at handler (convex/x.ts:10:5)",
    ]);
  });
  it("falls back for empty or unusable errors", () => {
    expectFallback([
      null,
      undefined,
      {},
      new Error(""),
      "   ",
      "[CONVEX M(x)] [Request ID: y] Server Error",
    ]);
  });
  it("caps long messages at exact 220 characters with an ellipsis", () => {
    const cleaned = cleanErrorMessage(new Error("x".repeat(300)));
    expect(cleaned).toHaveLength(220);
    expect(cleaned.endsWith("…")).toBe(true);
    expect(cleaned.slice(0, -1)).toBe("x".repeat(219));
    expectClean(new Error("y".repeat(220)), "y".repeat(220));
  });
  it("formatAdminError is an alias of the canonical cleaner", () => {
    expect(formatAdminError(new Error("Hello"))).toBe("Hello");
    expect(formatAdminError(null)).toBe(FALLBACK);
  });
  it("extracts optional Convex Request IDs without exposing stack frames", () => {
    expect(
      extractErrorRequestId(
        new Error(
          "[CONVEX Q(bookings:list)] [Request ID: 9f1a2b3c4d5e] Server Error\n  at handler (convex/bookings.ts:12)",
        ),
      ),
    ).toBe("9f1a2b3c4d5e");
    expect(extractErrorRequestId(new Error("Plain error"))).toBeNull();
    expect(extractErrorRequestId(null)).toBeNull();
  });
  it("hides raw runtime errors and stack traces in production while preserving explicit ConvexError and rate-limit copy", () => {
    const rawErr = new TypeError("fetch failed: ECONNREFUSED 127.0.0.1");
    expect(resolveErrorBoundaryDisplay(rawErr, false)).toMatchObject({
      message: FALLBACK,
      devStack: undefined,
    });
    const devRaw = resolveErrorBoundaryDisplay(rawErr, true);
    expect(devRaw.message).toBe("fetch failed: ECONNREFUSED 127.0.0.1");
    expect(devRaw.devStack).toContain("TypeError");
    expect(
      resolveErrorBoundaryDisplay(
        new ConvexError("Booking slot is no longer available"),
        false,
      ),
    ).toMatchObject({
      message: "Booking slot is no longer available",
      devStack: undefined,
    });
    expect(
      resolveErrorBoundaryDisplay(
        new ConvexError({
          kind: "RateLimited",
          name: "login",
          retryAfter: 12_300,
        }),
        false,
      ).message,
    ).toBe("Too many requests. Please wait 13s before trying again.");
    const serverEnv = new Error(
      "[CONVEX Q(bookings:list)] [Request ID: req-xyz-99] Server Error: internal secret",
    );
    expect(resolveErrorBoundaryDisplay(serverEnv, false)).toMatchObject({
      message: FALLBACK,
      requestId: "req-xyz-99",
      devStack: undefined,
    });
    expect(formatSerializedErrorMessage(rawErr, false)).toBe(FALLBACK);
    expect(formatSerializedErrorMessage(rawErr, true)).toBe(
      "fetch failed: ECONNREFUSED 127.0.0.1",
    );
    expect(formatSerializedErrorMessage(serverEnv, false)).toBe(
      `[Request ID: req-xyz-99] ${FALLBACK}`,
    );
  });
  it("round-trips ConvexError payloads with Request IDs and safely handles malformed or non-Convex inputs", () => {
    const roundTrip = (err: ConvexError<Value>) =>
      deserializeConvexErrorPayload(serializeConvexErrorPayload(err));
    const errWithReqId = new ConvexError({
      kind: "RateLimited",
      name: "login",
      retryAfter: 5000,
    });
    errWithReqId.message =
      "[CONVEX M(auth:login)] [Request ID: req-hyd-42] Server Error Uncaught ConvexError";
    const hydrated = roundTrip(errWithReqId);
    expect(hydrated).toBeInstanceOf(ConvexError);
    expect(extractErrorRequestId(hydrated)).toBe("req-hyd-42");
    expect(resolveErrorBoundaryDisplay(hydrated, false).message).toBe(
      "Too many requests. Please wait 5s before trying again.",
    );
    expectClean(new ConvexError(null), FALLBACK);
    const badDataErr = new ConvexError(undefined as never);
    badDataErr.message = "[Request ID: req-undef-1] Custom failure";
    const badHydrated = roundTrip(badDataErr);
    expect(badHydrated).toBeInstanceOf(ConvexError);
    expect(extractErrorRequestId(badHydrated)).toBe("req-undef-1");
    expectClean(badHydrated, "Custom failure");
    for (const payload of [
      123,
      "{bad-json",
      JSON.stringify({ d: { $integer: "not-base64" }, r: "bad id!" }),
    ]) {
      expectClean(deserializeConvexErrorPayload(payload), FALLBACK);
    }
    expect(
      extractErrorRequestId(
        deserializeConvexErrorPayload(
          JSON.stringify({ d: "ok", r: "bad id!" }),
        ),
      ),
    ).toBeNull();
    expect(deserializeSafeErrorPayload(42).message).toBe(FALLBACK);
    expect(deserializeSafeErrorPayload("Safe").message).toBe("Safe");
  });
});
