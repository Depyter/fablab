// T6: deterministic regression tests for the pure shared comms kernels
// (notifications scheduling/backoff/idempotency, webhook crypto + SSRF URL
// validation, and notification template helpers). No clocks, env, or DB.
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildNotificationEmailHtml,
  DEFAULT_NOTIFICATION_TEMPLATES,
  escapeHtml,
  extractTemplatePlaceholders,
  normalizeRecipientEmail,
  renderNotificationSubject,
  renderTemplate,
  renderTemplateText,
  sanitizeHeaderText,
  TEMPLATE_VARIABLES,
  unescapeHtml,
} from "../convex/notify/templateData";
import {
  applyQuietHours,
  coalesceBucket,
  computeReminderTimes,
  idempotencyKey,
  retryBackoffSeconds,
} from "./notifications";
import {
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  hmacSha256Hex,
  hmacSha256HexBytes,
  sha256Hex,
  sha256HexBytes,
  signWebhookPayload,
  validateWebhookUrl,
  verifyWebhookSignature,
} from "./webhook";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

describe("shared notifications kernel regression", () => {
  it("computeReminderTimes sorts, filters by now boundary, and rejects bad offsets", () => {
    const reference = Date.UTC(2026, 5, 1, 12, 0, 0);
    const reminders = [
      { offsetMinutesBefore: 0, channel: "inApp" },
      { offsetMinutesBefore: 60, channel: "email" },
      { offsetMinutesBefore: 15 },
    ];
    const all = computeReminderTimes(reference, reminders);
    expect(all).toEqual([
      {
        offsetMinutesBefore: 60,
        channel: "email",
        fireAt: reference - 60 * MINUTE_MS,
      },
      { offsetMinutesBefore: 15, fireAt: reference - 15 * MINUTE_MS },
      { offsetMinutesBefore: 0, channel: "inApp", fireAt: reference },
    ]);
    // fireAt <= now is filtered (boundary equal excluded); later ones remain.
    const offsetsAt = (now: number) =>
      computeReminderTimes(reference, reminders, { now }).map(
        (r) => r.offsetMinutesBefore,
      );
    expect(offsetsAt(reference)).toEqual([]);
    expect(offsetsAt(reference - 1)).toEqual([0]);
    expect(offsetsAt(reference - 15 * MINUTE_MS)).toEqual([0]);
    expect(offsetsAt(reference - 15 * MINUTE_MS + 1)).toEqual([0]);
    expect(offsetsAt(reference - 15 * MINUTE_MS - 1)).toEqual([15, 0]);
    expect(offsetsAt(reference - 60 * MINUTE_MS)).toEqual([15, 0]);
    expect(offsetsAt(reference - 60 * MINUTE_MS - 1)).toEqual([60, 15, 0]);
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        computeReminderTimes(reference, [{ offsetMinutesBefore: bad }]),
      ).toThrow(/offsetMinutesBefore/);
    }
    expect(computeReminderTimes(reference, [])).toEqual([]);
  });

  it("applyQuietHours handles every window shape, boundaries, and offsets", () => {
    const day = Date.UTC(2026, 3, 6); // fixed Monday UTC
    const at = (hour: number, minute = 0) =>
      day + hour * 3_600_000 + minute * MINUTE_MS;

    // Same-day window [09:00, 17:00): start inclusive, end exclusive.
    const sameDay = {
      startMinuteOfDay: 540,
      endMinuteOfDay: 1020,
      offsetMinutes: 0,
    };
    expect(applyQuietHours(at(8, 59), sameDay)).toBe(at(8, 59));
    expect(applyQuietHours(at(9, 0), sameDay)).toBe(at(17, 0));
    expect(applyQuietHours(at(16, 59), sameDay)).toBe(at(17, 0));
    expect(applyQuietHours(at(17, 0), sameDay)).toBe(at(17, 0));

    // Overnight window [22:00, 07:00).
    const overnight = {
      startMinuteOfDay: 1320,
      endMinuteOfDay: 420,
      offsetMinutes: 0,
    };
    expect(applyQuietHours(at(21, 59), overnight)).toBe(at(21, 59));
    expect(applyQuietHours(at(22, 0), overnight)).toBe(at(7, 0) + DAY_MS);
    expect(applyQuietHours(at(23, 30), overnight)).toBe(at(7, 0) + DAY_MS);
    expect(applyQuietHours(at(0, 30), overnight)).toBe(at(7, 0));
    expect(applyQuietHours(at(6, 59), overnight)).toBe(at(7, 0));
    expect(applyQuietHours(at(7, 0), overnight)).toBe(at(7, 0));

    // start === end is a full-day quiet window (never "disabled").
    const fullDay = {
      startMinuteOfDay: 600,
      endMinuteOfDay: 600,
      offsetMinutes: 0,
    };
    expect(applyQuietHours(day, fullDay)).toBe(at(10, 0));
    expect(applyQuietHours(at(9, 59), fullDay)).toBe(at(10, 0));
    expect(applyQuietHours(at(10, 0), fullDay)).toBe(at(10, 0) + DAY_MS);
    expect(applyQuietHours(at(12, 0), fullDay)).toBe(at(10, 0) + DAY_MS);
    const zeroFullDay = {
      startMinuteOfDay: 0,
      endMinuteOfDay: 0,
      offsetMinutes: 0,
    };
    expect(applyQuietHours(at(12), zeroFullDay)).toBe(day + DAY_MS);

    // Bound edges: 0 and 1439 are valid; start=1439,end=0 wraps at midnight.
    expect(
      applyQuietHours(at(0), {
        startMinuteOfDay: 1439,
        endMinuteOfDay: 0,
        offsetMinutes: 0,
      }),
    ).toBe(at(0));
    expect(
      applyQuietHours(at(23, 59), {
        startMinuteOfDay: 1439,
        endMinuteOfDay: 0,
        offsetMinutes: 0,
      }),
    ).toBe(at(0) + DAY_MS);

    // Positive offset (+08:00) crosses UTC day boundaries.
    const plus8 = {
      startMinuteOfDay: 0,
      endMinuteOfDay: 60,
      offsetMinutes: 480,
    };
    const utc1600 = day + 16 * 3_600_000; // local next day 00:00
    expect(applyQuietHours(utc1600, plus8)).toBe(utc1600 + 3_600_000);
    expect(applyQuietHours(utc1600 - 1, plus8)).toBe(utc1600 - 1);
    // Negative offset (-05:00): local 00:30 = UTC 05:30.
    const minus5 = {
      startMinuteOfDay: 0,
      endMinuteOfDay: 60,
      offsetMinutes: -300,
    };
    expect(applyQuietHours(day + 5 * 3_600_000 + 30 * MINUTE_MS, minus5)).toBe(
      day + 6 * 3_600_000,
    );
    // Offset extremes are accepted.
    expect(
      applyQuietHours(at(12), {
        startMinuteOfDay: 600,
        endMinuteOfDay: 600,
        offsetMinutes: 840,
      }),
    ).toBeGreaterThan(at(12));
    expect(
      applyQuietHours(at(12), {
        startMinuteOfDay: 600,
        endMinuteOfDay: 600,
        offsetMinutes: -840,
      }),
    ).toBeGreaterThan(at(12));

    // Grid sweep: every minute of a day either passes through or defers
    // strictly ahead to the configured end boundary.
    for (const offsetMinutes of [-840, -300, 0, 480, 840]) {
      for (const [s, e] of [
        [0, 0],
        [540, 1020],
        [1320, 420],
        [600, 600],
        [1439, 1439],
      ] as const) {
        const quiet = { startMinuteOfDay: s, endMinuteOfDay: e, offsetMinutes };
        const offMs = offsetMinutes * MINUTE_MS;
        for (let minute = 0; minute < 1440; minute += 7) {
          // Pick a UTC instant whose local minute-of-day equals `minute`.
          const localStart = Math.floor((day + offMs) / DAY_MS) * DAY_MS;
          const ts = localStart + minute * MINUTE_MS - offMs;
          const result = applyQuietHours(ts, quiet);
          const inQuiet =
            s === e
              ? true
              : e > s
                ? minute >= s && minute < e
                : minute >= s || minute < e;
          if (!inQuiet) {
            expect(result).toBe(ts);
          } else {
            expect(result).toBeGreaterThan(ts);
            const localMinute = Math.floor(
              ((((result + offMs) % DAY_MS) + DAY_MS) % DAY_MS) / MINUTE_MS,
            );
            expect(localMinute).toBe(e);
          }
        }
      }
    }

    // Invalid inputs throw rather than falling back.
    expect(() => applyQuietHours(Number.NaN, overnight)).toThrow(/ts must be/);
    expect(() => applyQuietHours(1.5, overnight)).toThrow(/ts must be/);
    expect(() =>
      applyQuietHours(day, null as unknown as typeof overnight),
    ).toThrow(/quiet hours must be an object/);
    expect(() =>
      applyQuietHours(day, "x" as unknown as typeof overnight),
    ).toThrow(/quiet hours must be an object/);
    for (const [s, e] of [
      [-1, 60],
      [1440, 60],
      [1.5, 60],
      [60, -1],
      [60, 1440],
      [60, 2.5],
    ] as const) {
      expect(() =>
        applyQuietHours(day, {
          startMinuteOfDay: s,
          endMinuteOfDay: e,
          offsetMinutes: 0,
        }),
      ).toThrow(/MinuteOfDay|quietHours/);
    }
    for (const offsetMinutes of [-841, 841, 1.5, Number.NaN]) {
      expect(() =>
        applyQuietHours(day, {
          startMinuteOfDay: 0,
          endMinuteOfDay: 60,
          offsetMinutes,
        }),
      ).toThrow(/offsetMinutes/);
    }
  });

  it("coalesceBucket floors deterministic windows and rejects invalid windows", () => {
    expect(coalesceBucket(0, 15)).toBe(0);
    expect(coalesceBucket(15 * MINUTE_MS - 1, 15)).toBe(0);
    expect(coalesceBucket(15 * MINUTE_MS, 15)).toBe(1);
    expect(coalesceBucket(-1, 15)).toBe(-1);
    expect(coalesceBucket(3_600_000, 1)).toBe(60);
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => coalesceBucket(0, bad)).toThrow(/windowMinutes/);
    }
  });

  it("retryBackoffSeconds doubles, caps, and validates all options", () => {
    expect(retryBackoffSeconds(0)).toBe(30);
    expect(retryBackoffSeconds(1)).toBe(60);
    expect(retryBackoffSeconds(2)).toBe(120);
    expect(retryBackoffSeconds(3)).toBe(240);
    expect(retryBackoffSeconds(4)).toBe(480);
    expect(retryBackoffSeconds(7)).toBe(3600); // capped
    expect(retryBackoffSeconds(1000)).toBe(3600);
    expect(retryBackoffSeconds(0, { baseSeconds: 7.5, maxSeconds: 100 })).toBe(
      7.5,
    );
    expect(retryBackoffSeconds(3, { baseSeconds: 10, maxSeconds: 50 })).toBe(
      50,
    );
    // A cap below base wins immediately.
    expect(retryBackoffSeconds(0, { baseSeconds: 100, maxSeconds: 10 })).toBe(
      10,
    );
    for (const badAttempt of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => retryBackoffSeconds(badAttempt)).toThrow(/attempt/);
    }
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 0.5]) {
      // 0.5 is a positive finite number; only non-positive/non-finite throw.
      if (bad === 0.5) continue;
      expect(() =>
        retryBackoffSeconds(0, { baseSeconds: bad, maxSeconds: 30 }),
      ).toThrow(/baseSeconds/);
      expect(() =>
        retryBackoffSeconds(0, { baseSeconds: 30, maxSeconds: bad }),
      ).toThrow(/maxSeconds/);
    }
    expect(() =>
      retryBackoffSeconds(0, { baseSeconds: "5" as unknown as number }),
    ).toThrow(/baseSeconds/);
    expect(() =>
      retryBackoffSeconds(0, { maxSeconds: "5" as unknown as number }),
    ).toThrow(/maxSeconds/);
  });

  it("idempotencyKey is delimiter-safe, unicode-safe, and injective on sampled parts", () => {
    expect(idempotencyKey([])).toMatch(/^[0-9a-f]{32}$/);
    expect(idempotencyKey([])).not.toBe(idempotencyKey([""]));
    expect(idempotencyKey(["a", "b"])).not.toBe(idempotencyKey(["ab"]));
    expect(idempotencyKey(["a\u001fb"])).not.toBe(
      idempotencyKey(["a\u001f", "b"]),
    );
    expect(idempotencyKey(["a\u0000b"])).not.toBe(idempotencyKey(["a", "b"]));
    expect(idempotencyKey(["😀"])).not.toBe(
      idempotencyKey(["\ud83d", "\ude00"]),
    );
    expect(idempotencyKey(["null"])).not.toBe(idempotencyKey(["\u001f"]));
    expect(idempotencyKey(["a"])).toBe(idempotencyKey(["a"]));
    expect(idempotencyKey(["a", "b"])).not.toBe(idempotencyKey(["b", "a"]));

    const tokens = [
      "",
      "a",
      "\u0000",
      "\u001f",
      "null",
      "undefined",
      "😀",
      "\ud800",
      "\udc00",
      "a\u001fb",
      "a\u0000b",
    ];
    const seen = new Map<string, string[]>();
    for (const a of tokens) {
      for (const b of tokens) {
        for (const list of [[a], [a, b], ["", a, b], [a, "", b]]) {
          const key = idempotencyKey(list);
          expect(key).toMatch(/^[0-9a-f]{32}$/);
          const previous = seen.get(key);
          if (previous) expect(previous).toEqual(list);
          else seen.set(key, list);
        }
      }
    }

    fc.assert(
      fc.property(
        fc.array(fc.string({ maxLength: 12 }), { maxLength: 4 }),
        (parts) => {
          const key = idempotencyKey(parts);
          return (
            /^[0-9a-f]{32}$/.test(key) && key === idempotencyKey([...parts])
          );
        },
      ),
      { numRuns: 200, seed: 20261225 },
    );
  });
});

describe("shared webhook kernel regression", () => {
  it("signs/verifies boundary timestamps and rejects malformed headers", () => {
    const secret = "t6-webhook-secret-0123456789abcdef";
    const body = '{"event":"x","n":1}';
    const sign = (timestamp: number) =>
      signWebhookPayload(secret, timestamp, body);

    const t0 = sign(0);
    expect(t0).toMatch(/^t=0,v1=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(secret, t0, body, { nowSeconds: 0 })).toBe(
      true,
    );
    expect(
      verifyWebhookSignature(secret, t0, body, {
        nowSeconds: 0,
        toleranceSeconds: 0,
      }),
    ).toBe(true);
    expect(verifyWebhookSignature(secret, t0, body, { nowSeconds: 1 })).toBe(
      true,
    );
    expect(
      verifyWebhookSignature(secret, t0, body, {
        nowSeconds: 301,
      }),
    ).toBe(false);
    expect(DEFAULT_WEBHOOK_TOLERANCE_SECONDS).toBe(300);

    const maxSafe = Number.MAX_SAFE_INTEGER;
    const maxHeader = sign(maxSafe);
    expect(
      verifyWebhookSignature(secret, maxHeader, body, {
        nowSeconds: maxSafe,
        toleranceSeconds: 0,
      }),
    ).toBe(true);

    // Header whitespace is tolerated; duplicates/unknown keys/malformed parts fail.
    const header = sign(1000);
    const [tPart, v1Part] = header.split(",");
    const sigHex = (v1Part ?? "").slice("v1=".length);
    expect(
      verifyWebhookSignature(secret, ` ${tPart} , ${v1Part} `, body, {
        nowSeconds: 1000,
      }),
    ).toBe(true);
    const malformed = [
      "",
      "t=1000",
      `v1=${sigHex}`,
      `t=1000,v1=${sigHex},`,
      `,t=1000,v1=${sigHex}`,
      `t=,v1=${sigHex}`,
      `=1000,v1=${sigHex}`,
      "t=1000,v1=",
      `t=1000,v1=${sigHex},t=1000`,
      `t=1000,v1=${sigHex},v1=${sigHex}`,
      `t=1000,v1=${sigHex},x=1`,
      `t=01000,v1=${sigHex}`,
      `t=+1000,v1=${sigHex}`,
      `t=-1,v1=${sigHex}`,
      `t=9007199254740992,v1=${sigHex}`,
      `t=1000,v1=${sigHex.toUpperCase()}`,
      `t=1000,v1=${sigHex.slice(0, 63)}`,
      `t=1000,v1=${sigHex}00`,
      `t=1000 v1=${sigHex}`,
      `t=1000,v1=${sigHex.replace(/^./, "g")}`,
    ];
    for (const bad of malformed) {
      expect(
        verifyWebhookSignature(secret, bad, body, { nowSeconds: 1000 }),
        bad,
      ).toBe(false);
    }
    // Wrong body/secret fails constant-time digest comparison.
    expect(
      verifyWebhookSignature(secret, header, `${body} `, { nowSeconds: 1000 }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(`${secret}-other`, header, body, {
        nowSeconds: 1000,
      }),
    ).toBe(false);

    // Invalid argument types and extrema throw.
    expect(() => signWebhookPayload("", 0, body)).toThrow(/secret/);
    expect(() => signWebhookPayload(secret, -1, body)).toThrow(/timestamp/);
    expect(() => signWebhookPayload(secret, 1.5, body)).toThrow(/timestamp/);
    expect(() => signWebhookPayload(secret, Number.NaN, body)).toThrow(
      /timestamp/,
    );
    expect(() =>
      signWebhookPayload(secret, Number.POSITIVE_INFINITY, body),
    ).toThrow(/timestamp/);
    expect(() =>
      signWebhookPayload(secret, 1, 123 as unknown as string),
    ).toThrow(/body/);
    expect(() =>
      signWebhookPayload(secret, 1, null as unknown as string),
    ).toThrow(/body/);
    expect(() =>
      verifyWebhookSignature("", header, body, { nowSeconds: 1000 }),
    ).toThrow(/secret/);
    expect(() =>
      verifyWebhookSignature(secret, 1 as unknown as string, body, {
        nowSeconds: 1000,
      }),
    ).toThrow(/header/);
    expect(() =>
      verifyWebhookSignature(secret, null as unknown as string, body, {
        nowSeconds: 1000,
      }),
    ).toThrow(/header/);
    expect(() =>
      verifyWebhookSignature(secret, header, 1 as unknown as string, {
        nowSeconds: 1000,
      }),
    ).toThrow(/body/);
    expect(() =>
      verifyWebhookSignature(secret, header, body, undefined as never),
    ).toThrow(/nowSeconds/);
    expect(() =>
      verifyWebhookSignature(secret, header, body, null as never),
    ).toThrow(/nowSeconds/);
    expect(() =>
      verifyWebhookSignature(secret, header, body, "x" as never),
    ).toThrow(/nowSeconds/);
    for (const badNow of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        verifyWebhookSignature(secret, header, body, { nowSeconds: badNow }),
      ).toThrow(/nowSeconds/);
    }
    for (const badTolerance of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(() =>
        verifyWebhookSignature(secret, header, body, {
          nowSeconds: 1000,
          toleranceSeconds: badTolerance,
        }),
      ).toThrow(/toleranceSeconds/);
    }
    expect(
      verifyWebhookSignature(secret, sign(1000), body, {
        nowSeconds: 1060,
        toleranceSeconds: 60,
      }),
    ).toBe(true);
    expect(
      verifyWebhookSignature(secret, sign(1000), body, {
        nowSeconds: 1061,
        toleranceSeconds: 60,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature(secret, sign(1000), body, {
        nowSeconds: 940,
        toleranceSeconds: 60,
      }),
    ).toBe(true);
    expect(
      verifyWebhookSignature(secret, sign(1000), body, {
        nowSeconds: 939,
        toleranceSeconds: 60,
      }),
    ).toBe(false);
  });

  it("hashes/encodes raw bytes and lone surrogates with strict validation", () => {
    expect(sha256HexBytes([])).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256HexBytes([])).toBe(sha256Hex(""));
    // Lone high and lone low surrogates both encode as U+FFFD.
    expect(sha256Hex("\ud800")).toBe(sha256Hex("\udc00"));
    expect(sha256Hex("\ud800")).toBe(sha256Hex("\ufffd"));
    expect(sha256Hex("A\ud800B")).toBe(sha256Hex("A\ufffdB"));
    expect(hmacSha256Hex("key", "héllo 😀")).toBe(
      hmacSha256HexBytes(
        Array.from(new TextEncoder().encode("key")),
        Array.from(new TextEncoder().encode("héllo 😀")),
      ),
    );
    // Empty key/message are valid byte arrays.
    expect(hmacSha256HexBytes([], [])).toMatch(/^[0-9a-f]{64}$/);

    expect(() => sha256HexBytes("abc" as unknown as number[])).toThrow(
      /array of bytes/,
    );
    expect(() => sha256HexBytes([256])).toThrow(/0, 255/);
    expect(() => sha256HexBytes([1.5])).toThrow(/0, 255/);
    expect(() => sha256Hex(123 as unknown as string)).toThrow(
      /input must be a string/,
    );
    expect(() => sha256Hex(null as unknown as string)).toThrow(
      /input must be a string/,
    );
    expect(() => hmacSha256HexBytes([1, 256], [1])).toThrow(/0, 255/);
    expect(() => hmacSha256HexBytes(null as unknown as number[], [1])).toThrow(
      /array of bytes/,
    );
    expect(() => hmacSha256HexBytes([1], "x" as unknown as number[])).toThrow(
      /array of bytes/,
    );
  });

  it("validateWebhookUrl enforces protocol, credentials, controls, and canonicalization", () => {
    expect(
      validateWebhookUrl(" https://Webhook.Example.COM:443/hook?b=2&a=1#frag "),
    ).toBe("https://webhook.example.com/hook?b=2&a=1#frag");
    expect(validateWebhookUrl("https://Example.COM:8443/hook")).toBe(
      "https://example.com:8443/hook",
    );
    // Percent-encoded / IDN hostnames canonicalize to punycode.
    expect(validateWebhookUrl("https://exa%6dple.org/hook")).toBe(
      "https://example.org/hook",
    );
    expect(validateWebhookUrl("https://bücher.example/hook")).toBe(
      "https://xn--bcher-kva.example/hook",
    );
    expect(validateWebhookUrl("https://example.org./hook")).toBe(
      "https://example.org./hook",
    );
    expect(validateWebhookUrl("https://[1:2:3:4:5:6:7:8]/hook")).toBe(
      "https://[1:2:3:4:5:6:7:8]/hook",
    );

    const badInputs: Array<[unknown, RegExp]> = [
      [123, /url must be a string/],
      [null, /url must be a string/],
      ["https://example.org/\u0000", /control/],
      ["https://example.org/\u0085", /control/],
      ["", /empty/],
      ["   ", /empty/],
      ["not a url", /valid https/],
      ["http://example.org/hook", /https/],
      ["ftp://example.org/hook", /https/],
      ["javascript:alert(1)", /https/],
      ["https://user@example.org/hook", /credentials/],
      ["https://:pass@example.org/hook", /credentials/],
      ["https://user:pass@example.org/hook", /credentials/],
      ["https://127.1/hook", /local or private|valid/],
      ["https://2130706433/hook", /local or private|valid/],
      ["https://0x7f000001/hook", /local or private|valid/],
      ["https://1..2/hook", /valid/],
      ["https://1.2.3.4../hook", /valid IPv4/],
      ["https://1.2.3.4.../hook", /valid IPv4/],
      ["https://[fe80::1%25eth0]/hook", /valid/],
    ];
    for (const [raw, pattern] of badInputs) {
      expect(() => validateWebhookUrl(raw as string), String(raw)).toThrow(
        pattern,
      );
    }

    // Hostname suffix deny list, including trailing-dot bypass attempts.
    const blockedHosts = [
      "localhost",
      "localhost.",
      "foo.localhost",
      "foo.localhost.",
      "printer.local",
      "printer.local.",
      "metadata.google.internal",
      "x.localdomain",
      "x.home.arpa",
      "x.lan",
      "x.corp",
      "x.intranet",
      "x.private",
      "x.home",
      "x.test",
      "x.invalid",
      "singlelabel",
      "singlelabel.",
    ];
    for (const host of blockedHosts) {
      expect(() => validateWebhookUrl(`https://${host}/hook`), host).toThrow(
        /local or private/,
      );
    }
    // Public hostnames, including names that merely contain a blocked label.
    for (const host of [
      "example.org",
      "sub.example.co.uk",
      "localhost.example.org",
      "local.example.com",
      "invalid.example.com",
      "xn--bcher-kva.example",
    ]) {
      expect(
        () => validateWebhookUrl(`https://${host}/hook`),
        host,
      ).not.toThrow();
    }

    // Full special-purpose IPv4 boundary matrix (blocked unless marked valid).
    const blockedIPv4 = [
      "0.0.0.0",
      "0.0.0.1",
      "0.255.255.255",
      "10.0.0.0",
      "10.255.255.255",
      "100.64.0.0",
      "100.64.0.1",
      "100.127.255.255",
      "127.0.0.1",
      "127.255.255.255",
      "169.254.0.1",
      "169.254.255.255",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.1",
      "192.0.0.255",
      "192.0.2.1",
      "192.0.2.255",
      "192.88.99.1",
      "192.88.99.255",
      "192.168.0.1",
      "192.168.255.255",
      "198.18.0.1",
      "198.19.255.255",
      "198.51.100.1",
      "198.51.100.255",
      "203.0.113.1",
      "203.0.113.255",
      "224.0.0.1",
      "239.255.255.255",
      "240.0.0.1",
      "255.255.255.255",
    ];
    for (const ip of blockedIPv4) {
      expect(() => validateWebhookUrl(`https://${ip}/hook`), ip).toThrow(
        /local or private/,
      );
    }
    const allowedIPv4 = [
      "1.0.0.1",
      "8.8.8.8",
      "9.255.255.255",
      "11.0.0.1",
      "100.63.255.255",
      "100.128.0.1",
      "126.255.255.255",
      "128.0.0.1",
      "169.253.255.255",
      "169.255.0.1",
      "172.15.255.255",
      "172.32.0.1",
      "192.0.1.1",
      "192.0.3.1",
      "192.88.100.1",
      "192.167.255.255",
      "192.169.0.1",
      "198.17.255.255",
      "198.20.0.1",
      "198.51.101.1",
      "203.0.114.1",
      "223.255.255.255",
    ];
    for (const ip of allowedIPv4) {
      expect(validateWebhookUrl(`https://${ip}/hook`), ip).toBe(
        `https://${ip}/hook`,
      );
    }

    // Special-purpose IPv6 ranges and their boundaries.
    const blockedIPv6 = [
      "::",
      "::1",
      "0:0:0:0:0:0:0:0",
      "0:0:0:0:0:0:0:1",
      "::ffff:0.0.0.0",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::ffff:8.8.8.8",
      "::0.0.0.0",
      "::8.8.8.8",
      "::1.1.1.1",
      "::10.0.0.1",
      "::127.0.0.1",
      "::ffff:0:0:0",
      "::ffff:0:127.0.0.1",
      "::ffff:0:8.8.8.8",
      "::ffff:0:10.0.0.1",
      "::ffff:0:ffff:ffff",
      "64:ff9b::1",
      "64:ff9b::8.8.8.8",
      "64:ff9b::ffff:ffff",
      "64:ff9b:1::1",
      "64:ff9b:1:ffff::1",
      "100::",
      "100::1",
      "100::ffff:ffff",
      "2001::",
      "2001::1",
      "2001:1::1",
      "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff",
      "2001:100::1",
      "2001:0:4136:e378:8000:63bf:3fff:fdd2",
      "2001:2::1",
      "2001:2:0:ffff::1",
      "2001:20::1",
      "2001:2f::1",
      "2001:2f:ffff::1",
      "2001:30::1",
      "2001:db8::1",
      "3fff::",
      "3fff::1",
      "3fff:0fff:ffff:ffff:ffff:ffff:ffff:ffff",
      "5f00::",
      "5f00::1",
      "5f00:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "2002::1",
      "2002:808:808::1",
      "fc00::1",
      "fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "fe80::1",
      "febf::1",
      "fec0::1",
      "feff::1",
      "ff00::1",
      "ff02::1",
      "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    ];
    for (const ip of blockedIPv6) {
      expect(() => validateWebhookUrl(`https://[${ip}]/hook`), ip).toThrow(
        /local or private/,
      );
    }
    const allowedIPv6 = [
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
      "2001:db9::1",
      "2001:200::1",
      "2001:4860:4860::8844",
      "2003::1",
      "3fff:1000::1",
      "5eff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      "5f01::1",
      "64:ff9b:2::1",
      "100:0:0:1::1",
      "fbff::1",
      "fe7f::1",
    ];
    for (const ip of allowedIPv6) {
      expect(validateWebhookUrl(`https://[${ip}]/hook`), ip).toBe(
        `https://[${ip.toLowerCase()}]/hook`,
      );
    }
  });
});

describe("notification template data helpers regression", () => {
  it("escapes/unescapes HTML, sanitizes headers, builds email HTML, and validates recipients", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
    expect(unescapeHtml(escapeHtml(`<a href="x" title='y'>&</a>`))).toBe(
      `<a href="x" title='y'>&</a>`,
    );
    expect(unescapeHtml("&amp;lt; &unknown; &#39; &#x27;")).toBe(
      "&lt; &unknown; ' &#x27;",
    );
    expect(escapeHtml("")).toBe("");
    expect(unescapeHtml("")).toBe("");

    expect(sanitizeHeaderText("  A\r\n\tB\u0000C\u007fD\u0085E\u009fF  ")).toBe(
      "A B C D E F",
    );
    expect(sanitizeHeaderText("no controls")).toBe("no controls");
    expect(sanitizeHeaderText("  \r\n  ")).toBe("");

    expect(buildNotificationEmailHtml("a<br/>b\nc\r\nd\re")).toBe(
      "<!doctype html><html><body><p>a<br/>b<br/>c<br/>d<br/>e</p></body></html>",
    );
    expect(buildNotificationEmailHtml("&lt;b&gt; &amp;")).toContain(
      "&lt;b&gt; &amp;",
    );

    expect(normalizeRecipientEmail("  delivered+a@resend.dev  ")).toBe(
      "delivered+a@resend.dev",
    );
    expect(normalizeRecipientEmail("USER.Name+tag@Sub.Example.CO.UK")).toBe(
      "USER.Name+tag@Sub.Example.CO.UK",
    );
    expect(normalizeRecipientEmail("a@b.c")).toBe("a@b.c");
    const atMax = `${"a".repeat(249)}@b.co`;
    expect(atMax.length).toBe(254);
    expect(normalizeRecipientEmail(atMax)).toBe(atMax);
    const invalidEmails = [
      "",
      "   ",
      "not-an-email",
      "a@b",
      "a@b.",
      "a@.b.co",
      "a@b..co",
      "a@-b.co",
      "a@b-.co",
      "@b.co",
      "a b@c.co",
      " a@b.co\r\nBcc: x@y.z",
      "a\u0000@b.co",
      "a\u0085@b.co",
      `${"a".repeat(250)}@b.co`, // 255 chars
    ];
    for (const raw of invalidEmails) {
      expect(normalizeRecipientEmail(raw), raw).toBeNull();
    }
    expect(normalizeRecipientEmail(`${"a".repeat(250)}@b.co`)).toBeNull();
  });

  it("renders templates strictly: malformed braces, missing/empty vars, escaping", () => {
    expect(extractTemplatePlaceholders("a{{x}}b{{ y }}c{{x}}")).toEqual([
      "x",
      "y",
      "x",
    ]);
    expect(extractTemplatePlaceholders("plain {brace} text")).toEqual([]);
    expect(renderTemplate("", {})).toBe("");
    expect(
      renderTemplate("{{ a }}-{{b}}-{{c}}", { a: "<&>", b: 1, c: true }),
    ).toBe("&lt;&amp;&gt;-1-true");
    expect(renderTemplateText("{{a}}", { a: "<&>" })).toBe("<&>");
    expect(
      renderNotificationSubject("Subject {{x}}", { x: "A\r\nB\u0000C" }),
    ).toBe("Subject A B C");

    const malformed = [
      ["{{a", /unclosed/],
      ["{{", /unclosed/],
      ["a}}b", /unexpected closing/],
      ["a}}b{{a}}", /unexpected closing/],
      ["{{}}", /Malformed notification template placeholder/],
      ["{{ }}", /Malformed notification template placeholder/],
      ["{{a b}}", /Malformed notification template placeholder/],
      ["{{a-b}}", /Malformed notification template placeholder/],
      ["{{a}}{{b", /unclosed/],
      ["{{a}}{{}}", /Malformed notification template placeholder/],
    ] as const;
    for (const [template, pattern] of malformed) {
      expect(() => extractTemplatePlaceholders(template), template).toThrow(
        pattern,
      );
      expect(
        () => renderTemplate(template, { a: "x", b: "y" }),
        template,
      ).toThrow(pattern);
    }
    expect(() => renderTemplate("{{missing}}", {})).toThrow(
      /Missing notification template variable: missing/,
    );
    expect(() => renderTemplate("{{toString}}", {})).toThrow(/Missing/);
    expect(() => renderTemplate("{{constructor}}", {})).toThrow(/Missing/);
    expect(() =>
      renderTemplate("{{a}}", { a: undefined as unknown as string }),
    ).toThrow(/Empty notification template variable: a/);
    expect(() =>
      renderTemplate("{{a}}", { a: null as unknown as string }),
    ).toThrow(/Empty notification template variable: a/);
    expect(() =>
      renderTemplate("{{a}}", { a: undefined as unknown as number }),
    ).toThrow(/Empty/);
    // Empty string/number zero/false are valid values.
    expect(renderTemplate("{{a}}{{b}}{{c}}", { a: "", b: 0, c: false })).toBe(
      "0false",
    );
  });

  it("ships valid default templates whose placeholders are all declared allowed vars", () => {
    const keys = Object.keys(DEFAULT_NOTIFICATION_TEMPLATES);
    expect(new Set(keys)).toEqual(new Set(Object.keys(TEMPLATE_VARIABLES)));
    for (const key of keys) {
      const tpl = DEFAULT_NOTIFICATION_TEMPLATES[key];
      const allowed = TEMPLATE_VARIABLES[key];
      if (!tpl || !allowed) throw new Error(`missing template ${key}`);
      expect(tpl.subjectTemplate.trim().length).toBeGreaterThan(0);
      expect(tpl.bodyTemplate.trim().length).toBeGreaterThan(0);
      const placeholders = [
        ...extractTemplatePlaceholders(tpl.subjectTemplate),
        ...extractTemplatePlaceholders(tpl.bodyTemplate),
      ];
      for (const placeholder of placeholders) {
        expect(allowed, `${key}:${placeholder}`).toContain(placeholder);
      }
      const vars: Record<string, string> = {};
      for (const allowedKey of allowed) vars[allowedKey] = `v-${allowedKey}`;
      expect(renderTemplate(tpl.subjectTemplate, vars)).not.toContain("{{");
      expect(renderTemplate(tpl.bodyTemplate, vars)).not.toContain("{{");
      expect(renderNotificationSubject(tpl.subjectTemplate, vars)).not.toMatch(
        /[\r\n]/,
      );
    }
  });
});
