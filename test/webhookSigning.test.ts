import { describe, expect, it } from "vitest";
import {
  signWebhookPayload,
  verifyWebhookSignature,
} from "../convex/webhooks/service/signing";

describe("webhook signing", () => {
  it("signs and verifies payloads with Web Crypto HMAC-SHA-256", async () => {
    const secret = "super-secret-webhook-key-123";
    const body = JSON.stringify({ eventType: "booking.created", id: "e1" });
    const header = await signWebhookPayload(secret, 1700000000, body);
    const nowSeconds = 1700000000;
    expect(header).toBe(
      "t=1700000000,v1=d452da7f7ce0035f118f80f6780eb81d4f4b5eab905838d2dbf56157059f6f46",
    );
    expect(
      await verifyWebhookSignature(secret, header, body, { nowSeconds }),
    ).toBe(true);
    const [, v1Part] = header.split(",");
    expect(
      await verifyWebhookSignature(
        secret,
        `${v1Part}, ${header.split(",")[0]}`,
        body,
        { nowSeconds },
      ),
    ).toBe(true);
    expect(
      await verifyWebhookSignature(secret, header, `${body} `, { nowSeconds }),
    ).toBe(false);
    expect(
      await verifyWebhookSignature("wrong-secret-webhook-key", header, body, {
        nowSeconds,
      }),
    ).toBe(false);
    expect(
      await verifyWebhookSignature(
        secret,
        header.replace("1700000000", "1700000001"),
        body,
        { nowSeconds },
      ),
    ).toBe(false);
  });

  it("rejects malformed headers and enforces required freshness", async () => {
    const secret = "super-secret-webhook-key-123";
    const body = "{}";
    const header = await signWebhookPayload(secret, 1000, body);
    for (const bad of [
      "",
      "t=1000",
      `v1=${"a".repeat(64)}`,
      `t=1000,v1=${"A".repeat(64)}`,
      `t=-1,v1=${"a".repeat(64)}`,
      `t=01000,v1=${"a".repeat(64)}`,
      `t=1000,v1=${"a".repeat(63)}`,
      `t=1000,v1=${"a".repeat(64)},t=1000`,
      `t=1000,v1=${"a".repeat(64)},x=1`,
      "garbage",
    ]) {
      expect(
        await verifyWebhookSignature(secret, bad, body, { nowSeconds: 1000 }),
      ).toBe(false);
    }
    const freshCases: Array<[number, number | undefined, boolean]> = [
      [1000, 0, true],
      [1060, 60, true],
      [1061, 60, false],
      [1300, undefined, true],
      [1301, undefined, false],
      [700, undefined, true],
      [699, undefined, false],
    ];
    for (const [nowSeconds, toleranceSeconds, expected] of freshCases) {
      expect(
        await verifyWebhookSignature(secret, header, body, {
          nowSeconds,
          ...(toleranceSeconds !== undefined ? { toleranceSeconds } : {}),
        }),
      ).toBe(expected);
    }
  });

  it("rejects invalid signing inputs", async () => {
    await expect(signWebhookPayload("", 1, "x")).rejects.toThrow(/secret/);
    for (const timestamp of [-1, 1.5]) {
      await expect(
        signWebhookPayload("secret", timestamp, "x"),
      ).rejects.toThrow(/timestamp/);
    }
    await expect(
      verifyWebhookSignature("", "t=1,v1=x", "x", { nowSeconds: 1 }),
    ).rejects.toThrow(/secret/);
    await expect(
      verifyWebhookSignature("secret", undefined as never, "x", {
        nowSeconds: 1,
      }),
    ).rejects.toThrow(/header/);
    await expect(
      verifyWebhookSignature("secret", "t=1,v1=x", "x", { nowSeconds: -1 }),
    ).rejects.toThrow(/nowSeconds/);
  });
});
