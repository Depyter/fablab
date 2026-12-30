import { describe, expect, it } from "vitest";
import {
  hmacSha256Hex,
  hmacSha256HexBytes,
  sha256Hex,
  sha256HexBytes,
  signWebhookPayload,
  validateWebhookUrl,
  verifyWebhookSignature,
} from "./webhook";

const asciiBytes = (text: string): number[] =>
  Array.from(text, (ch) => ch.charCodeAt(0));
const repeated = (byte: number, count: number): number[] =>
  new Array<number>(count).fill(byte);
describe("webhook crypto kernel", () => {
  it("matches FIPS SHA-256 vectors", () => {
    for (const [input, expected] of [
      ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
      [
        "abc",
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      ],
      [
        "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
        "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
      ],
      [
        "héllo 😀",
        "a53c56966616f0ec3ed9db7ea07a6034430149528bbaba8966c284f9373669c2",
      ],
      // Lone surrogate encodes as U+FFFD.
      [
        "\ud800",
        "83d544ccc223c057d2bf80d3f2a32982c32c3c0db8e2674820da5064783fb097",
      ],
    ] as const) {
      expect(sha256Hex(input)).toBe(expected);
    }
    expect(sha256HexBytes(asciiBytes("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
  it("throws on invalid hash inputs", () => {
    for (const bad of [[256], [-1], [1.5]]) {
      expect(() => sha256HexBytes(bad)).toThrow(/0, 255/);
    }
    expect(() => hmacSha256HexBytes([0], [-1])).toThrow(/0, 255/);
  });
  it("matches RFC 4231 HMAC-SHA-256 vectors (cases 1-4, 6-7)", () => {
    const key4 = Array.from({ length: 25 }, (_, i) => i + 1);
    expect(hmacSha256HexBytes(repeated(0x0b, 20), asciiBytes("Hi There"))).toBe(
      "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
    );
    expect(hmacSha256Hex("Jefe", "what do ya want for nothing?")).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );
    expect(hmacSha256HexBytes(repeated(0xaa, 20), repeated(0xdd, 50))).toBe(
      "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe",
    );
    expect(hmacSha256HexBytes(key4, repeated(0xcd, 50))).toBe(
      "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b",
    );
    expect(
      hmacSha256HexBytes(
        repeated(0x0c, 20),
        asciiBytes("Test With Truncation"),
      ).slice(0, 32),
    ).toBe("a3b6167473100ee06e0c796c2955552b");
    expect(
      hmacSha256HexBytes(
        repeated(0xaa, 131),
        asciiBytes("Test Using Larger Than Block-Size Key - Hash Key First"),
      ),
    ).toBe("60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54");
    expect(
      hmacSha256HexBytes(
        repeated(0xaa, 131),
        asciiBytes(
          "This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.",
        ),
      ),
    ).toBe("9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2");
  });
  it("hashes UTF-8 strings identically to byte vectors", () => {
    expect(hmacSha256Hex("super-secret-webhook-key-123", "héllo 😀")).toBe(
      "dc0df6a3766c7236360a82d81914f31d7cc675f9a63847c62819d5a4c4491683",
    );
    expect(
      hmacSha256HexBytes(
        asciiBytes("Jefe"),
        asciiBytes("what do ya want for nothing?"),
      ),
    ).toBe(hmacSha256Hex("Jefe", "what do ya want for nothing?"));
  });
  it("signs and verifies payloads with the t=...,v1=... header", () => {
    const secret = "super-secret-webhook-key-123";
    const body = JSON.stringify({ eventType: "booking.created", id: "e1" });
    const header = signWebhookPayload(secret, 1700000000, body);
    const nowSeconds = 1700000000;
    expect(header).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
    expect(header).toBe(
      `t=1700000000,v1=${hmacSha256Hex(secret, `1700000000.${body}`)}`,
    );
    expect(verifyWebhookSignature(secret, header, body, { nowSeconds })).toBe(
      true,
    );
    const [, v1Part] = header.split(",");
    expect(
      verifyWebhookSignature(
        secret,
        `${v1Part}, ${header.split(",")[0]}`,
        body,
        { nowSeconds },
      ),
    ).toBe(true);
    expect(
      verifyWebhookSignature(secret, header, `${body} `, { nowSeconds }),
    ).toBe(false);
    expect(
      verifyWebhookSignature("wrong-secret-webhook-key", header, body, {
        nowSeconds,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(
        secret,
        header.replace("1700000000", "1700000001"),
        body,
        { nowSeconds },
      ),
    ).toBe(false);
  });
  it("rejects malformed headers and enforces required freshness", () => {
    const secret = "super-secret-webhook-key-123";
    const body = "{}";
    const header = signWebhookPayload(secret, 1000, body);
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
        verifyWebhookSignature(secret, bad, body, { nowSeconds: 1000 }),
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
        verifyWebhookSignature(secret, header, body, {
          nowSeconds,
          ...(toleranceSeconds !== undefined ? { toleranceSeconds } : {}),
        }),
      ).toBe(expected);
    }
    expect(() =>
      verifyWebhookSignature(secret, header, body, undefined as never),
    ).toThrow(/nowSeconds/);
    expect(() =>
      verifyWebhookSignature(secret, header, body, {
        nowSeconds: 1000,
        toleranceSeconds: -1,
      }),
    ).toThrow(/toleranceSeconds/);
  });
  it("validates and canonicalizes webhook URLs against SSRF", () => {
    for (const [input, expected] of [
      [
        " https://Webhook.Example.COM/hook?b=2&a=1 ",
        "https://webhook.example.com/hook?b=2&a=1",
      ],
      ["https://8.8.8.8/hook", "https://8.8.8.8/hook"],
      [
        "https://[2606:4700:4700::1111]/hook",
        "https://[2606:4700:4700::1111]/hook",
      ],
      ["https://192.0.1.1/hook", "https://192.0.1.1/hook"],
      ["https://198.20.0.1/hook", "https://198.20.0.1/hook"],
      [
        "https://[2001:4860:4860::8888]/hook",
        "https://[2001:4860:4860::8888]/hook",
      ],
      ["https://[2001:db9::1]/hook", "https://[2001:db9::1]/hook"],
      ["https://192.31.195.255/hook", "https://192.31.195.255/hook"],
      ["https://192.31.197.1/hook", "https://192.31.197.1/hook"],
      ["https://192.52.192.255/hook", "https://192.52.192.255/hook"],
      ["https://192.175.47.255/hook", "https://192.175.47.255/hook"],
      ["https://192.175.49.1/hook", "https://192.175.49.1/hook"],
      ["https://example.com./hook", "https://example.com./hook"],
    ] as const) {
      expect(validateWebhookUrl(input)).toBe(expected);
    }
    const blockedText = `
      http://example.org/hook ftp://example.org/hook javascript:alert(1)
      https://user:pass@example.org/hook https://localhost/hook https://LOCALHOST./hook
      https://foo.localhost/hook https://metadata.google.internal/computeMetadata/v1/
      https://printer.local/hook https://intranet/hook https://127.0.0.1/hook https://127.1/hook
      https://2130706433/hook https://0x7f000001/hook https://10.0.0.5/hook https://172.16.0.1/hook
      https://172.31.255.255/hook https://192.168.1.10/hook https://169.254.169.254/latest/meta-data/
      https://100.64.0.1/hook https://0.0.0.0/hook https://255.255.255.255/hook https://192.0.0.1/hook
      https://192.0.0.168/hook https://192.0.2.1/hook https://192.31.196.1/hook https://192.52.193.1/hook
      https://192.88.99.1/hook https://192.175.48.1/hook https://198.18.0.1/hook
      https://198.19.255.255/hook https://198.51.100.1/hook https://203.0.113.1/hook
      https://224.0.0.1/hook https://239.255.255.250/hook https://240.0.0.1/hook https://[::1]/hook
      https://[0:0:0:0:0:0:0:1]/hook https://[::]/hook https://[fc00::1]/hook https://[fd12:3456::1]/hook
      https://[fe80::1]/hook https://[::ffff:127.0.0.1]/hook https://[::ffff:10.0.0.1]/hook
      https://[::ffff:169.254.169.254]/hook https://[::ffff:8.8.8.8]/hook https://[64:ff9b::1]/hook
      https://[64:ff9b:1::1]/hook https://[100::1]/hook https://[2001::1]/hook https://[2001:2::1]/hook
      https://[2001:20::1]/hook https://[2001:2f::1]/hook https://[2001:db8::1]/hook
      https://[2002::1]/hook https://[fec0::1]/hook https://[ff02::1]/hook https://[4000::1]/hook
      https://[f000::1]/hook https://[fe00::1]/hook https://[::ffff:1:7f00:1]/hook
      https://printer.local../hook https://localhost../hook https://foo.localhost.../hook
      https://server.test../hook https://127.0.0.1../hook https://metadata.google.internal../hook
      https://example.com../hook https://1..2/hook https://.example.com/hook https://example..com/hook
      https://example.localdomain/hook https://example.home.arpa/hook https://printer.lan/hook
      https://server.corp/hook https://server.intranet/hook https://server.private/hook
      https://server.home/hook https://server.test/hook https://server.invalid/hook
      https://singlelabel/hook
    `;
    const blocked = [
      "",
      "   ",
      "not a url",
      "https://example.org/\npath",
      "https://exa\u0000mple.org/hook",
      ...blockedText.trim().split(/\s+/),
    ];
    for (const bad of blocked) {
      expect(() => validateWebhookUrl(bad), bad).toThrow();
    }
    expect(() => validateWebhookUrl("https://example.com../hook")).toThrow(
      /empty labels/,
    );
  });
  it("rejects non-canonical/octal/hex IPv4 literals fail-closed", () => {
    for (const blocked of [
      "https://0177.0.0.1/hook",
      "https://012.000.000.001/hook",
      "https://0x7f000001/hook",
      "https://192.168.001.001/hook",
    ]) {
      expect(() => validateWebhookUrl(blocked), blocked).toThrow();
    }
  });
  it("throws on invalid signing inputs", () => {
    expect(() => signWebhookPayload("", 1, "x")).toThrow(/secret/);
    for (const timestamp of [-1, 1.5]) {
      expect(() => signWebhookPayload("secret", timestamp, "x")).toThrow(
        /timestamp/,
      );
    }
    expect(() =>
      verifyWebhookSignature("", "t=1,v1=x", "x", { nowSeconds: 1 }),
    ).toThrow(/secret/);
    expect(() =>
      verifyWebhookSignature("secret", undefined as never, "x", {
        nowSeconds: 1,
      }),
    ).toThrow(/header/);
    expect(() =>
      verifyWebhookSignature("secret", "t=1,v1=x", "x", { nowSeconds: -1 }),
    ).toThrow(/nowSeconds/);
  });
});
