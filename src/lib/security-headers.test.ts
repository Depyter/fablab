import { describe, expect, it } from "vitest";
import {
  buildContentSecurityPolicy,
  buildSecurityHeaders,
  generateCspNonce,
  isHttpsRequestUrl,
  shouldApplyDocumentCsp,
} from "./security-headers";

describe("security-headers", () => {
  it("generates distinct 128-bit base64 CSP nonces", () => {
    const a = generateCspNonce();
    const b = generateCspNonce();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(b).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });

  it("emits HSTS only for HTTPS requests alongside baseline security headers", () => {
    const httpsHeaders = buildSecurityHeaders({ isHttps: true });
    expect(httpsHeaders).toEqual({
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
    expect(isHttpsRequestUrl("https://fablab.harleyvan.com/admin")).toBe(true);
    expect(isHttpsRequestUrl("http://localhost:3000/admin")).toBe(false);
    expect(isHttpsRequestUrl("not-a-url")).toBe(false);
  });

  it("applies document CSP only to non-API, non-serverFn GET/HEAD requests", () => {
    expect(
      shouldApplyDocumentCsp(new Request("https://fablab.harleyvan.com/")),
    ).toBe(true);
    expect(
      shouldApplyDocumentCsp(
        new Request("https://fablab.harleyvan.com/admin/today", {
          method: "HEAD",
        }),
      ),
    ).toBe(true);
    expect(
      shouldApplyDocumentCsp(
        new Request("https://fablab.harleyvan.com/api/auth/get-session"),
      ),
    ).toBe(false);
    expect(
      shouldApplyDocumentCsp(
        new Request("https://fablab.harleyvan.com/_serverFn/getAuth"),
      ),
    ).toBe(false);
    expect(
      shouldApplyDocumentCsp(
        new Request("https://fablab.harleyvan.com/admin/today", {
          method: "POST",
        }),
      ),
    ).toBe(false);
  });

  it("builds enforcing CSP in production with media-src, Convex wss/https, PostHog companion assets, and upgrade-insecure-requests", () => {
    const csp = buildContentSecurityPolicy({
      nonce: "testNonce123==",
      isHttps: true,
      isDev: false,
      convexUrl: "https://cool-cat-123.convex.cloud/extra/path",
      convexSiteUrl: "https://cool-cat-123.convex.site",
      posthogHost: "https://us.i.posthog.com",
      posthogEnabled: true,
    });

    expect(csp.headerName).toBe("Content-Security-Policy");
    expect(csp.value).toContain("default-src 'self'");
    expect(csp.value).toContain("object-src 'none'");
    expect(csp.value).toContain("frame-ancestors 'none'");
    expect(csp.value).toContain("form-action 'self'");
    expect(csp.value).toContain(
      "script-src 'self' 'nonce-testNonce123==' 'strict-dynamic';",
    );
    expect(csp.value).toContain(
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    );
    expect(csp.value).toContain(
      "font-src 'self' https://fonts.gstatic.com data:",
    );
    expect(csp.value).toContain(
      "img-src 'self' data: blob: https://*.googleusercontent.com https://cool-cat-123.convex.cloud https://cool-cat-123.convex.site",
    );
    expect(csp.value).toContain(
      "media-src 'self' blob: https://cool-cat-123.convex.cloud https://cool-cat-123.convex.site",
    );
    expect(csp.value).toContain(
      "connect-src 'self' https://cool-cat-123.convex.cloud wss://cool-cat-123.convex.cloud https://cool-cat-123.convex.site wss://cool-cat-123.convex.site https://us.i.posthog.com https://us-assets.i.posthog.com",
    );
    expect(csp.value).toContain("upgrade-insecure-requests");
  });

  it("resolves PostHog default US Cloud, EU/app/us aliases, and custom reverse proxies", () => {
    const defaultUs = buildContentSecurityPolicy({
      nonce: "n1==",
      isHttps: true,
      isDev: false,
      posthogEnabled: true,
      posthogHost: "",
    });
    expect(defaultUs.value).toContain(
      "connect-src 'self' https://us.i.posthog.com https://us-assets.i.posthog.com",
    );

    const appAlias = buildContentSecurityPolicy({
      nonce: "n2==",
      isHttps: true,
      isDev: false,
      posthogEnabled: true,
      posthogHost: "https://app.posthog.com",
    });
    expect(appAlias.value).toContain(
      "connect-src 'self' https://us.i.posthog.com https://us-assets.i.posthog.com",
    );

    const euAlias = buildContentSecurityPolicy({
      nonce: "n3==",
      isHttps: true,
      isDev: false,
      posthogEnabled: true,
      posthogHost: "https://eu.posthog.com",
    });
    expect(euAlias.value).toContain(
      "connect-src 'self' https://eu.i.posthog.com https://eu-assets.i.posthog.com",
    );

    const customProxy = buildContentSecurityPolicy({
      nonce: "n4==",
      isHttps: true,
      isDev: false,
      posthogEnabled: true,
      posthogHost: "https://ph.fablab.harleyvan.com/ingest",
    });
    expect(customProxy.value).toContain(
      "connect-src 'self' https://ph.fablab.harleyvan.com;",
    );

    const relativeProxy = buildContentSecurityPolicy({
      nonce: "n5==",
      isHttps: true,
      isDev: false,
      posthogEnabled: true,
      posthogHost: "/ingest",
    });
    expect(relativeProxy.value).toContain("connect-src 'self';");
  });

  it("uses Report-Only in Vite dev mode and tolerates malformed/empty env URLs", () => {
    const csp = buildContentSecurityPolicy({
      nonce: "devNonce==",
      isHttps: false,
      isDev: true,
      convexUrl: "javascript:alert(1)",
      convexSiteUrl: "   ",
      posthogHost: "not a url",
      posthogEnabled: false,
    });

    expect(csp.headerName).toBe("Content-Security-Policy-Report-Only");
    expect(csp.value).not.toContain("javascript:");
    expect(csp.value).not.toContain("upgrade-insecure-requests");
    expect(csp.value).toContain(
      "script-src 'self' 'nonce-devNonce==' 'strict-dynamic';",
    );
    expect(csp.value).toContain("connect-src 'self';");
  });
});
