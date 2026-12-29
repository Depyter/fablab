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

describe("cleanErrorMessage", () => {
  it("returns plain Error and string messages unchanged", () => {
    expect(cleanErrorMessage(new Error("Booking not found"))).toBe(
      "Booking not found",
    );
    expect(cleanErrorMessage("Forbidden: insufficient-role")).toBe(
      "Forbidden: insufficient-role",
    );
  });

  it("strips Convex envelopes with Uncaught ConvexError markers", () => {
    expect(
      cleanErrorMessage(
        new Error(
          "[CONVEX M(bookings:updateStatus)] [Request ID: req-1] Server Error Uncaught ConvexError: Booking not found\n at handler (convex/bookings/service.ts:10)",
        ),
      ),
    ).toBe("Booking not found");

    expect(
      cleanErrorMessage(
        "[CONVEX M(bookings:updateStatus)] Server Error\nUncaught ConvexError: Forbidden: insufficient-role\n at handler",
      ),
    ).toBe("Forbidden: insufficient-role");
  });

  it("strips CONVEX/Request ID/Server Error envelopes without a marker", () => {
    expect(
      cleanErrorMessage(
        "[CONVEX M(files:getFileStatuses)] [Request ID: abc123] Server Error\nSomething exploded\n at handler (x)",
      ),
    ).toBe("Something exploded");
    expect(
      cleanErrorMessage(
        "[CONVEX M(x)] [Request ID: y] Server Error: Permission denied",
      ),
    ).toBe("Permission denied");
    expect(
      cleanErrorMessage(
        "[CONVEX M(x)] [Request ID: y] Server Error\nError: Something broke",
      ),
    ).toBe("Something broke");
  });

  it("preserves mid-sentence ConvexError mentions instead of truncating before them", () => {
    expect(
      cleanErrorMessage("Failed to parse ConvexError: invalid JSON payload"),
    ).toBe("Failed to parse ConvexError: invalid JSON payload");
  });

  it("keeps only the first meaningful line", () => {
    expect(
      cleanErrorMessage(new Error("First line\nSecond line\n  Third line")),
    ).toBe("First line");
  });

  it("handles nested error-like objects and ConvexError data", () => {
    expect(cleanErrorMessage({ message: "Top level message" })).toBe(
      "Top level message",
    );
    expect(cleanErrorMessage({ error: { message: "Inner detail" } })).toBe(
      "Inner detail",
    );
    expect(cleanErrorMessage({ data: { message: "Nested payload" } })).toBe(
      "Nested payload",
    );
    expect(cleanErrorMessage({ data: "Direct data string" })).toBe(
      "Direct data string",
    );

    const convexLike = new Error("") as Error & { data?: unknown };
    convexLike.data = { message: "Payload message" };
    expect(cleanErrorMessage(convexLike)).toBe("Payload message");
  });

  it("unwraps single-line and multiline JSON-serialized ConvexError payloads", () => {
    expect(
      cleanErrorMessage('Uncaught ConvexError: "Quoted friendly message"'),
    ).toBe("Quoted friendly message");
    expect(
      cleanErrorMessage(
        'Uncaught ConvexError: {"message":"Object friendly message"}',
      ),
    ).toBe("Object friendly message");
    expect(
      cleanErrorMessage(
        'Uncaught ConvexError: {\n  "message": "Multiline message"\n}\n  at handler (convex/x.ts:12)',
      ),
    ).toBe("Multiline message");
    expect(
      cleanErrorMessage('Uncaught ConvexError: {\n  "error": "Inner error"\n}'),
    ).toBe("Inner error");
  });

  it("falls back for raw JSON objects, malformed JSON, stack-only traces, and Called by client", () => {
    expect(cleanErrorMessage('{"code": 500, "ok": false}')).toBe(FALLBACK);
    expect(cleanErrorMessage('{\n  "foo": "bar"\n}')).toBe(FALLBACK);
    expect(cleanErrorMessage("{")).toBe(FALLBACK);
    expect(cleanErrorMessage("Called by client")).toBe(FALLBACK);
    expect(
      cleanErrorMessage(
        "  at handler (convex/x.ts:10:5)\n  at invoke (node:internal:1:1)",
      ),
    ).toBe(FALLBACK);
    expect(
      cleanErrorMessage(
        "[CONVEX M(x)] Server Error\n  at handler (convex/x.ts:10:5)",
      ),
    ).toBe(FALLBACK);
  });

  it("falls back for empty or unusable errors", () => {
    expect(cleanErrorMessage(null)).toBe(FALLBACK);
    expect(cleanErrorMessage(undefined)).toBe(FALLBACK);
    expect(cleanErrorMessage({})).toBe(FALLBACK);
    expect(cleanErrorMessage(new Error(""))).toBe(FALLBACK);
    expect(cleanErrorMessage("   ")).toBe(FALLBACK);
    expect(
      cleanErrorMessage("[CONVEX M(x)] [Request ID: y] Server Error"),
    ).toBe(FALLBACK);
  });

  it("caps long messages at exact 220 characters with an ellipsis", () => {
    const cleaned = cleanErrorMessage(new Error("x".repeat(300)));
    expect(cleaned).toHaveLength(220);
    expect(cleaned.endsWith("…")).toBe(true);
    expect(cleaned.slice(0, -1)).toBe("x".repeat(219));
    expect(cleanErrorMessage(new Error("y".repeat(220)))).toBe("y".repeat(220));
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
    const rawNetworkErr = new TypeError("fetch failed: ECONNREFUSED 127.0.0.1");
    const prodRaw = resolveErrorBoundaryDisplay(rawNetworkErr, false);
    expect(prodRaw.message).toBe(FALLBACK);
    expect(prodRaw.devStack).toBeUndefined();

    const devRaw = resolveErrorBoundaryDisplay(rawNetworkErr, true);
    expect(devRaw.message).toBe("fetch failed: ECONNREFUSED 127.0.0.1");
    expect(devRaw.devStack).toContain("TypeError");

    const convexErr = new ConvexError("Booking slot is no longer available");
    const prodConvex = resolveErrorBoundaryDisplay(convexErr, false);
    expect(prodConvex.message).toBe("Booking slot is no longer available");
    expect(prodConvex.devStack).toBeUndefined();

    const rateLimitErr = new ConvexError({
      kind: "RateLimited",
      name: "login",
      retryAfter: 12_300,
    });
    const prodRateLimit = resolveErrorBoundaryDisplay(rateLimitErr, false);
    expect(prodRateLimit.message).toBe(
      "Too many requests. Please wait 13s before trying again.",
    );

    const serverEnvelope = new Error(
      "[CONVEX Q(bookings:list)] [Request ID: req-xyz-99] Server Error: internal secret",
    );
    const prodEnvelope = resolveErrorBoundaryDisplay(serverEnvelope, false);
    expect(prodEnvelope.message).toBe(FALLBACK);
    expect(prodEnvelope.requestId).toBe("req-xyz-99");
    expect(prodEnvelope.devStack).toBeUndefined();

    expect(formatSerializedErrorMessage(rawNetworkErr, false)).toBe(FALLBACK);
    expect(formatSerializedErrorMessage(rawNetworkErr, true)).toBe(
      "fetch failed: ECONNREFUSED 127.0.0.1",
    );
    expect(formatSerializedErrorMessage(serverEnvelope, false)).toBe(
      `[Request ID: req-xyz-99] ${FALLBACK}`,
    );
  });

  it("round-trips ConvexError payloads with Request IDs and safely handles malformed or non-Convex inputs", () => {
    const errWithReqId = new ConvexError({
      kind: "RateLimited",
      name: "login",
      retryAfter: 5000,
    });
    errWithReqId.message =
      "[CONVEX M(auth:login)] [Request ID: req-hyd-42] Server Error Uncaught ConvexError";

    const serialized = serializeConvexErrorPayload(errWithReqId);
    const hydrated = deserializeConvexErrorPayload(serialized);
    expect(hydrated).toBeInstanceOf(ConvexError);
    expect(extractErrorRequestId(hydrated)).toBe("req-hyd-42");
    expect(resolveErrorBoundaryDisplay(hydrated, false).message).toBe(
      "Too many requests. Please wait 5s before trying again.",
    );

    // Non-Convex data (undefined) and null data never crash isRateLimitError or SSR.
    expect(cleanErrorMessage(new ConvexError(null))).toBe(FALLBACK);
    const badDataErr = new ConvexError(undefined as unknown as Value);
    badDataErr.message = "[Request ID: req-undef-1] Custom failure";
    const badHydrated = deserializeConvexErrorPayload(
      serializeConvexErrorPayload(badDataErr),
    );
    expect(badHydrated).toBeInstanceOf(ConvexError);
    expect(extractErrorRequestId(badHydrated)).toBe("req-undef-1");
    expect(cleanErrorMessage(badHydrated)).toBe("Custom failure");

    // Forged / untrusted server-function payloads never throw.
    expect(cleanErrorMessage(deserializeConvexErrorPayload(123))).toBe(
      FALLBACK,
    );
    expect(cleanErrorMessage(deserializeConvexErrorPayload("{bad-json"))).toBe(
      FALLBACK,
    );
    expect(
      cleanErrorMessage(
        deserializeConvexErrorPayload(
          JSON.stringify({ d: { $integer: "not-base64" }, r: "bad id!" }),
        ),
      ),
    ).toBe(FALLBACK);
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
