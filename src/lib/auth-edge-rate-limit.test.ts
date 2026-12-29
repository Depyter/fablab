import { describe, expect, it, vi } from "vitest";
import {
  classifyEdgeAuthRateLimitBucket,
  decodeAuthPathname,
  type EdgeRateLimiter,
  enforceEdgeAuthRateLimit,
  extractEdgeClientIp,
  isEdgeRateLimiter,
  normalizeAuthRateLimitPath,
  normalizeRateLimitIp,
} from "./auth-edge-rate-limit";

describe("auth-edge-rate-limit", () => {
  it("normalizes slashes and casing and decodes percent-encoded auth paths", () => {
    expect(normalizeAuthRateLimitPath("/api/auth/sign-in/social/")).toBe(
      "/api/auth/sign-in/social",
    );
    expect(normalizeAuthRateLimitPath("/api/auth//SIGN-IN/Email///")).toBe(
      "/api/auth/sign-in/email",
    );
    expect(decodeAuthPathname("/%61pi/auth/sign-in/social")).toBe(
      "/api/auth/sign-in/social",
    );
    expect(decodeAuthPathname("/api/auth/%E0%A4%A")).toBeNull();
  });

  it("resolves dot segments and percent-encoded dot segments into route groups while preserving .well-known exemptions", () => {
    expect(normalizeAuthRateLimitPath("/")).toBe("/");
    expect(normalizeAuthRateLimitPath("/api/auth/./sign-in/email")).toBe(
      "/api/auth/sign-in/email",
    );
    expect(normalizeAuthRateLimitPath("/api/auth/foo/../sign-up/email")).toBe(
      "/api/auth/sign-up/email",
    );
    expect(
      normalizeAuthRateLimitPath(
        "/api/auth/convex/.well-known/openid-configuration",
      ),
    ).toBe("/api/auth/convex/.well-known/openid-configuration");
    expect(classifyEdgeAuthRateLimitBucket("/api/auth/./sign-in/email")).toBe(
      "sign-in",
    );
    expect(
      classifyEdgeAuthRateLimitBucket("/api/auth/sign-in/../sign-up/email"),
    ).toBe("sign-up");
    expect(
      classifyEdgeAuthRateLimitBucket("/api/auth/foo/../callback/google"),
    ).toBe("callback");

    const classifyEncoded = (pathname: string): string | null => {
      const decoded = decodeAuthPathname(pathname);
      return decoded === null ? null : classifyEdgeAuthRateLimitBucket(decoded);
    };
    expect(classifyEncoded("/api/auth/%2e/sign-in/email")).toBe("sign-in");
    expect(classifyEncoded("/api/auth/%2e/sign-up/email")).toBe("sign-up");
    expect(classifyEncoded("/api/auth/%2e/callback/google")).toBe("callback");
    expect(classifyEncoded("/api/auth/foo/%2e%2e/sign-in/email")).toBe(
      "sign-in",
    );
    expect(
      classifyEncoded("/api/auth/%2e%2e/%2e%2e/api/auth/sign-in/email"),
    ).toBe("sign-in");
    expect(
      normalizeAuthRateLimitPath(
        decodeAuthPathname("/api/auth/%2e%2e/api/auth/sign-in/email") ?? "",
      ),
    ).toBe("/api/api/auth/sign-in/email");
    expect(
      classifyEncoded("/api/auth/convex/.well-known/openid-configuration"),
    ).toBeNull();
    expect(
      classifyEncoded("/api/auth/convex/%2e/.well-known/openid-configuration"),
    ).toBe("other");
  });

  it("groups all non-exempt /api/auth/* routes into fixed buckets while exempting read and sign-out endpoints", () => {
    expect(classifyEdgeAuthRateLimitBucket("/api/auth/sign-in")).toBe(
      "sign-in",
    );
    expect(classifyEdgeAuthRateLimitBucket("/api/auth/sign-in/social")).toBe(
      "sign-in",
    );
    expect(classifyEdgeAuthRateLimitBucket("/api/auth/SIGN-IN/email/")).toBe(
      "sign-in",
    );
    expect(classifyEdgeAuthRateLimitBucket("/api/auth/sign-up/email")).toBe(
      "sign-up",
    );
    expect(classifyEdgeAuthRateLimitBucket("/api/auth/callback/google")).toBe(
      "callback",
    );
    expect(classifyEdgeAuthRateLimitBucket("/api/auth/callback/spray-1")).toBe(
      "callback",
    );
    // Mutation endpoints and random 404 probes collapse into the shared "other"
    // bucket so they cannot bypass the edge limiter or flood Convex rateLimit.
    expect(classifyEdgeAuthRateLimitBucket("/api/auth/change-password")).toBe(
      "other",
    );
    expect(classifyEdgeAuthRateLimitBucket("/api/auth/junk-12345")).toBe(
      "other",
    );

    expect(classifyEdgeAuthRateLimitBucket("/api/auth/get-session")).toBeNull();
    expect(
      classifyEdgeAuthRateLimitBucket("/api/auth/convex/token"),
    ).toBeNull();
    expect(classifyEdgeAuthRateLimitBucket("/api/auth/convex/jwks")).toBeNull();
    expect(
      classifyEdgeAuthRateLimitBucket(
        "/api/auth/convex/.well-known/openid-configuration",
      ),
    ).toBeNull();
    expect(classifyEdgeAuthRateLimitBucket("/api/auth/jwks")).toBeNull();
    expect(classifyEdgeAuthRateLimitBucket("/api/auth/sign-out")).toBeNull();
  });

  it("masks IPv6 addresses to /64 subnets and collapses IPv4-mapped IPv6 addresses", () => {
    expect(normalizeRateLimitIp("2001:db8:abcd:12::1")).toBe(
      "2001:0db8:abcd:0012::/64",
    );
    expect(
      normalizeRateLimitIp("2001:0db8:abcd:0012:ffff:ffff:ffff:9999"),
    ).toBe("2001:0db8:abcd:0012::/64");
    expect(normalizeRateLimitIp("::ffff:203.0.113.10")).toBe("203.0.113.10");
    expect(normalizeRateLimitIp("203.0.113.10")).toBe("203.0.113.10");
  });

  it("extracts cf-connecting-ip first, masks IPv6, and rejects multi-hop or malformed IP headers", () => {
    expect(
      extractEdgeClientIp(
        new Request("https://fablab.harleyvan.com/api/auth/sign-in/social", {
          headers: {
            "cf-connecting-ip": "2001:db8:1:2::42",
            "x-forwarded-for": "198.51.100.1, 10.0.0.1",
          },
        }),
      ),
    ).toBe("2001:0db8:0001:0002::/64");

    expect(
      extractEdgeClientIp(
        new Request("https://fablab.harleyvan.com/api/auth/sign-in/social", {
          headers: { "x-forwarded-for": "198.51.100.5" },
        }),
      ),
    ).toBe("198.51.100.5");

    expect(
      extractEdgeClientIp(
        new Request("https://fablab.harleyvan.com/api/auth/sign-in/social", {
          headers: { "x-forwarded-for": "198.51.100.5, 10.0.0.1" },
        }),
      ),
    ).toBeNull();

    expect(
      extractEdgeClientIp(
        new Request("https://fablab.harleyvan.com/api/auth/sign-in/social", {
          headers: { "cf-connecting-ip": "203.0.113.10 evil" },
        }),
      ),
    ).toBeNull();
  });

  it("validates EdgeRateLimiter shape with isEdgeRateLimiter", () => {
    expect(
      isEdgeRateLimiter({ limit: () => Promise.resolve({ success: true }) }),
    ).toBe(true);
    expect(isEdgeRateLimiter(null)).toBe(false);
    expect(isEdgeRateLimiter(undefined)).toBe(false);
    expect(isEdgeRateLimiter({ limit: "not-a-fn" })).toBe(false);
  });

  it("returns JSON 429 with Cache-Control: no-store and collapses suffix/IPv6/percent-encoded variants into one bucket", async () => {
    const keys: string[] = [];
    const limiter: EdgeRateLimiter = {
      limit: ({ key }) => {
        keys.push(key);
        return Promise.resolve({ success: keys.length <= 1 });
      },
    };

    const req1 = new Request(
      "https://fablab.harleyvan.com/%61pi/auth/callback/google",
      {
        method: "GET",
        headers: { "cf-connecting-ip": "2001:db8:cafe:1::1" },
      },
    );
    const req2 = new Request(
      "https://fablab.harleyvan.com/api/auth/callback/spray-999/?code=x",
      {
        method: "GET",
        headers: { "cf-connecting-ip": "2001:db8:cafe:1::beef" },
      },
    );

    expect(await enforceEdgeAuthRateLimit(req1, limiter)).toBeNull();
    const blocked = await enforceEdgeAuthRateLimit(req2, limiter);
    expect(blocked?.status).toBe(429);
    expect(blocked?.statusText).toBe("Too Many Requests");
    expect(blocked?.headers.get("Retry-After")).toBe("60");
    expect(blocked?.headers.get("Cache-Control")).toBe("no-store");
    expect(blocked?.headers.get("Content-Type")).toContain("application/json");
    expect(await blocked?.json()).toEqual({
      code: "TOO_MANY_REQUESTS",
      message: "Too many requests. Please try again later.",
    });
    expect(keys).toEqual([
      "2001:0db8:cafe:0001::/64:callback",
      "2001:0db8:cafe:0001::/64:callback",
    ]);
  });

  it("shares the canonical sign-in bucket key for dot-segment and encoded-slash paths", async () => {
    const keys: string[] = [];
    const limiter: EdgeRateLimiter = {
      limit: ({ key }) => {
        keys.push(key);
        return Promise.resolve({ success: true });
      },
    };

    for (const path of [
      "/api/auth/%2e/sign-in/email",
      "/api/auth/./sign-in/email",
      "/api/auth/foo/../sign-in/email",
      "/api/auth/sign-in/email",
      "/api/auth/sign-in%2femail",
    ]) {
      const req = new Request(`https://fablab.harleyvan.com${path}`, {
        method: "POST",
        headers: { "cf-connecting-ip": "203.0.113.42" },
      });
      expect(await enforceEdgeAuthRateLimit(req, limiter)).toBeNull();
    }

    expect(keys).toEqual([
      "203.0.113.42:sign-in",
      "203.0.113.42:sign-in",
      "203.0.113.42:sign-in",
      "203.0.113.42:sign-in",
      "203.0.113.42:sign-in",
    ]);
  });

  it("never lets dot-segment traversal bypass the edge limiter via exempt paths or /api/auth escape", async () => {
    const keys: string[] = [];
    const limiter: EdgeRateLimiter = {
      limit: ({ key }) => {
        keys.push(key);
        return Promise.resolve({ success: true });
      },
    };

    for (const path of [
      "/api/auth/x%2f..%2fget-session",
      "/api/auth/convex%2f.%2f.well-known/openid-configuration",
      "/api/auth/x%2f..%2f..%2fflood-probe",
      "/api/auth%2f..%2fflood-probe",
    ]) {
      const req = new Request(`https://fablab.harleyvan.com${path}`, {
        method: "GET",
        headers: { "cf-connecting-ip": "203.0.113.42" },
      });
      expect(await enforceEdgeAuthRateLimit(req, limiter)).toBeNull();
    }

    expect(keys).toEqual([
      "203.0.113.42:other",
      "203.0.113.42:other",
      "203.0.113.42:other",
      "203.0.113.42:other",
    ]);
  });

  it("grants EXEMPT_AUTH_PATHS only on exact canonical raw pathnames (blocking //, uppercase, %67, %2f, and trailing /)", async () => {
    const keys: string[] = [];
    const limiter: EdgeRateLimiter = {
      limit: ({ key }) => {
        keys.push(key);
        return Promise.resolve({ success: true });
      },
    };

    for (const path of [
      "/api/auth//get-session",
      "/api/auth///get-session",
      "/api/auth/GET-SESSION",
      "/api/auth/%67et-session",
      "/api/auth/%2fget-session",
      "/api/auth/get-session%2f",
      "/api/auth/get-session/",
      "/api/auth//sign-out",
      "/api/auth/convex//token",
    ]) {
      const req = new Request(`https://fablab.harleyvan.com${path}`, {
        method: "GET",
        headers: { "cf-connecting-ip": "203.0.113.42" },
      });
      expect(await enforceEdgeAuthRateLimit(req, limiter)).toBeNull();
    }

    expect(keys).toEqual(Array(9).fill("203.0.113.42:other"));
  });

  it("rejects malformed percent-encoding with 400 before touching the limiter", async () => {
    const limitSpy = vi.fn(() => Promise.resolve({ success: true }));
    const req = new Request("https://fablab.harleyvan.com/api/auth/%E0%A4%A", {
      headers: { "cf-connecting-ip": "203.0.113.42" },
    });
    const res = await enforceEdgeAuthRateLimit(req, { limit: limitSpy });
    expect(res?.status).toBe(400);
    expect(res?.headers.get("Cache-Control")).toBe("no-store");
    expect(limitSpy).not.toHaveBeenCalled();
  });

  it("never calls the limiter for exempt read/sign-out endpoints", async () => {
    const limitSpy = vi.fn(() => Promise.resolve({ success: false }));
    const limiter: EdgeRateLimiter = { limit: limitSpy };

    for (const path of [
      "/api/auth/convex/token",
      "/api/auth/get-session",
      "/api/auth/convex/jwks",
      "/api/auth/convex/.well-known/openid-configuration",
      "/api/auth/sign-out",
    ]) {
      const req = new Request(`https://fablab.harleyvan.com${path}`, {
        headers: { "cf-connecting-ip": "203.0.113.42" },
      });
      expect(await enforceEdgeAuthRateLimit(req, limiter)).toBeNull();
    }
    expect(limitSpy).not.toHaveBeenCalled();
  });

  it("fails open when binding is absent or throws unexpectedly", async () => {
    const req = new Request(
      "https://fablab.harleyvan.com/api/auth/callback/google?code=abc",
      {
        headers: { "cf-connecting-ip": "203.0.113.42" },
      },
    );
    expect(await enforceEdgeAuthRateLimit(req, undefined)).toBeNull();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const brokenLimiter: EdgeRateLimiter = {
        limit: () => Promise.reject(new Error("binding unavailable")),
      };
      expect(await enforceEdgeAuthRateLimit(req, brokenLimiter)).toBeNull();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
