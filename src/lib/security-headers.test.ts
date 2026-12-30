import { describe, expect, it } from "vitest";
import {
  buildContentSecurityPolicy,
  buildSecurityHeaders,
  generateCspNonce,
  isHttpsRequestUrl,
  shouldApplyDocumentCsp,
} from "./security-headers";

const csp = (
  opts: Partial<Parameters<typeof buildContentSecurityPolicy>[0]> = {},
) =>
  buildContentSecurityPolicy({
    nonce: "n==",
    isHttps: true,
    isDev: false,
    posthogEnabled: true,
    ...opts,
  });

describe("security-headers", () => {
  it("generates distinct 128-bit base64 CSP nonces", () => {
    const a = generateCspNonce();
    const b = generateCspNonce();
    expect(a).not.toBe(b);
    for (const nonce of [a, b]) expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });

  it("emits HSTS only for HTTPS requests alongside baseline security headers", () => {
    expect(buildSecurityHeaders({ isHttps: true })).toEqual({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
    });

    const httpHeaders = buildSecurityHeaders({ isHttps: false });
    expect(httpHeaders["Strict-Transport-Security"]).toBeUndefined();
    expect(httpHeaders["X-Content-Type-Options"]).toBe("nosniff");
    expect(httpHeaders["X-Frame-Options"]).toBe("DENY");
  });

  it("detects HTTPS strictly from request URL protocol", () => {
    for (const [url, expected] of [
      ["https://fablab.harleyvan.com/admin", true],
      ["http://localhost:3000/admin", false],
      ["not-a-url", false],
    ] as const) {
      expect(isHttpsRequestUrl(url)).toBe(expected);
    }
  });

  it("applies document CSP only to non-API, non-serverFn GET/HEAD requests", () => {
    for (const [url, init, expected] of [
      ["https://fablab.harleyvan.com/", undefined, true],
      ["https://fablab.harleyvan.com/admin/today", { method: "HEAD" }, true],
      ["https://fablab.harleyvan.com/api/auth/get-session", undefined, false],
      ["https://fablab.harleyvan.com/_serverFn/getAuth", undefined, false],
      ["https://fablab.harleyvan.com/admin/today", { method: "POST" }, false],
    ] as Array<[string, RequestInit | undefined, boolean]>) {
      expect(shouldApplyDocumentCsp(new Request(url, init))).toBe(expected);
    }
  });

  it("builds enforcing CSP in production with media-src, Convex wss/https, PostHog companion assets, and upgrade-insecure-requests", () => {
    const out = csp({
      nonce: "testNonce123==",
      convexUrl: "https://cool-cat-123.convex.cloud/extra/path",
      convexSiteUrl: "https://cool-cat-123.convex.site",
      posthogHost: "https://us.i.posthog.com",
    });

    expect(out.headerName).toBe("Content-Security-Policy");
    for (const directive of [
      "default-src 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "script-src 'self' 'nonce-testNonce123==' 'strict-dynamic';",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: blob: https://*.googleusercontent.com https://cool-cat-123.convex.cloud https://cool-cat-123.convex.site",
      "media-src 'self' blob: https://cool-cat-123.convex.cloud https://cool-cat-123.convex.site",
      "connect-src 'self' https://cool-cat-123.convex.cloud wss://cool-cat-123.convex.cloud https://cool-cat-123.convex.site wss://cool-cat-123.convex.site https://us.i.posthog.com https://us-assets.i.posthog.com",
      "upgrade-insecure-requests",
    ]) {
      expect(out.value).toContain(directive);
    }
  });

  it("resolves PostHog default US Cloud, EU/app/us aliases, and custom reverse proxies", () => {
    for (const [i, [posthogHost, expected]] of (
      [
        [
          "",
          "connect-src 'self' https://us.i.posthog.com https://us-assets.i.posthog.com",
        ],
        [
          "https://app.posthog.com",
          "connect-src 'self' https://us.i.posthog.com https://us-assets.i.posthog.com",
        ],
        [
          "https://eu.posthog.com",
          "connect-src 'self' https://eu.i.posthog.com https://eu-assets.i.posthog.com",
        ],
        [
          "https://ph.fablab.harleyvan.com/ingest",
          "connect-src 'self' https://ph.fablab.harleyvan.com;",
        ],
        ["/ingest", "connect-src 'self';"],
      ] as const
    ).entries()) {
      expect(csp({ nonce: `n${i + 1}==`, posthogHost }).value).toContain(
        expected,
      );
    }
  });

  it("uses Report-Only in Vite dev mode and tolerates malformed/empty env URLs", () => {
    const out = csp({
      nonce: "devNonce==",
      isHttps: false,
      isDev: true,
      convexUrl: "javascript:alert(1)",
      convexSiteUrl: "   ",
      posthogHost: "not a url",
      posthogEnabled: false,
    });

    expect(out.headerName).toBe("Content-Security-Policy-Report-Only");
    expect(out.value).not.toContain("javascript:");
    expect(out.value).not.toContain("upgrade-insecure-requests");
    expect(out.value).toContain(
      "script-src 'self' 'nonce-devNonce==' 'strict-dynamic';",
    );
    expect(out.value).toContain("connect-src 'self';");
  });
});
