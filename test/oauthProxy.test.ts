// End-to-end integration and security tests for Better Auth's `oAuthProxy`
// flow between a Cloudflare Workers preview origin and production origin.
import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createAuthOptions } from "../convex/auth";
import { resolveOAuthProxyProductionUrl } from "../convex/lib/config";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

const PREVIEW_ORIGIN =
  "https://pr-136-fablab-preview.acabalharleyvan.workers.dev";
const PROD_ORIGIN = "https://fablab.harleyvan.com";
const SHARED_SECRET = "shared-oauth-proxy-secret-0123456789abcdef";
const GOOGLE_CLIENT_ID = "test-google-client-id.apps.googleusercontent.com";
const GOOGLE_CLIENT_SECRET = "test-google-client-secret";
const GOOGLE_KID = "test-google-rsa-key-1";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const PREVIEW_ENV = {
  VITE_ENV: "preview",
  CURRENT_SITE_URL: PREVIEW_ORIGIN,
  OAUTH_PROXY_PRODUCTION_URL: PROD_ORIGIN,
  BETTER_AUTH_SECRET: SHARED_SECRET,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
};
const PROD_ENV = {
  VITE_ENV: "production",
  CURRENT_SITE_URL: PROD_ORIGIN,
  OAUTH_PROXY_PRODUCTION_URL: undefined,
  BETTER_AUTH_SECRET: SHARED_SECRET,
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
};

const forwardedHeaders = (origin: string) => ({
  "x-better-auth-forwarded-host": new URL(origin).host,
  "x-better-auth-forwarded-proto": "https",
});

const get = (ctx: Ctx, origin: string, path: string) =>
  ctx.t.fetch(path, { method: "GET", headers: forwardedHeaders(origin) });

const signIn = (ctx: Ctx, origin: string, extra: Record<string, string> = {}) =>
  ctx.t.fetch("/api/auth/sign-in/social", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin,
      ...forwardedHeaders(origin),
    },
    body: JSON.stringify({
      provider: "google",
      callbackURL: "/admin/today",
      ...extra,
    }),
  });

const profileByEmail = (ctx: Ctx, email: string) =>
  ctx.t.run(async (c) => {
    const rows = await c.db.query("userProfile").collect();
    return rows.find((row) => row.email === email) ?? null;
  });

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function createMockGoogleOidcFixture(claims: {
  sub: string;
  email: string;
  name: string;
  emailVerified: boolean;
}) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const publicJwk = publicKey.export({ format: "jwk" }) as Record<
    string,
    unknown
  >;
  const jwksPayload = {
    keys: [
      {
        ...publicJwk,
        kid: GOOGLE_KID,
        alg: "RS256",
        use: "sig",
      },
    ],
  };

  const nowSeconds = Math.floor(Date.now() / 1000);
  const headerB64 = toBase64Url(
    JSON.stringify({ alg: "RS256", typ: "JWT", kid: GOOGLE_KID }),
  );
  const payloadB64 = toBase64Url(
    JSON.stringify({
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: claims.sub,
      email: claims.email,
      email_verified: claims.emailVerified,
      name: claims.name,
      picture: "https://lh3.googleusercontent.com/a/test-avatar",
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const signingInput = `${headerB64}.${payloadB64}`;
  const signature = sign(
    "RSA-SHA256",
    Buffer.from(signingInput, "utf8"),
    privateKey,
  );
  const idToken = `${signingInput}.${toBase64Url(signature)}`;

  return { jwksPayload, idToken };
}

function installGoogleFetchMock(fixture: {
  jwksPayload: unknown;
  idToken: string;
}) {
  const tokenRequests: Array<{
    url: string;
    params: URLSearchParams;
  }> = [];

  const mockFetch = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url === "https://oauth2.googleapis.com/token") {
        const rawBody =
          typeof init?.body === "string"
            ? init.body
            : init?.body instanceof URLSearchParams
              ? init.body.toString()
              : "";
        tokenRequests.push({
          url,
          params: new URLSearchParams(rawBody),
        });
        return new Response(
          JSON.stringify({
            access_token: "mock-google-access-token",
            id_token: fixture.idToken,
            expires_in: 3600,
            token_type: "Bearer",
            scope: "openid email profile",
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }

      if (url === "https://www.googleapis.com/oauth2/v3/certs") {
        return new Response(JSON.stringify(fixture.jwksPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`Unexpected outbound fetch during OAuth test: ${url}`);
    },
  );

  vi.stubGlobal("fetch", mockFetch);
  return { mockFetch, tokenRequests };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OAUTH_PROXY_PRODUCTION_URL config resolution", () => {
  test("defaults to CURRENT_SITE_URL origin in production and undefined in preview when unset", async () => {
    await withEnv({ OAUTH_PROXY_PRODUCTION_URL: undefined }, () => {
      expect(resolveOAuthProxyProductionUrl(PROD_ORIGIN, false)).toBe(
        PROD_ORIGIN,
      );
      expect(resolveOAuthProxyProductionUrl(PREVIEW_ORIGIN, true)).toBe(
        undefined,
      );
    });
  });

  test("normalizes trailing slash and rejects malformed, non-HTTPS, credentialed, path, or prod-mismatched URLs", async () => {
    await withEnv({ OAUTH_PROXY_PRODUCTION_URL: `${PROD_ORIGIN}/` }, () => {
      expect(resolveOAuthProxyProductionUrl(PREVIEW_ORIGIN, true)).toBe(
        PROD_ORIGIN,
      );
      expect(resolveOAuthProxyProductionUrl(PROD_ORIGIN, false)).toBe(
        PROD_ORIGIN,
      );
    });

    for (const [value, pattern] of [
      ["not-a-url", /valid absolute URL/],
      ["http://fablab.harleyvan.com", /must use https:\/\//],
      [
        "https://user:pass@fablab.harleyvan.com",
        /must not contain credentials/,
      ],
      ["https://fablab.harleyvan.com/api/auth", /bare origin/],
    ] as const) {
      await withEnv({ OAUTH_PROXY_PRODUCTION_URL: value }, () => {
        expect(() =>
          resolveOAuthProxyProductionUrl(PREVIEW_ORIGIN, true),
        ).toThrow(pattern);
      });
    }

    await withEnv(
      { OAUTH_PROXY_PRODUCTION_URL: "https://other.example.test" },
      () => {
        expect(() =>
          resolveOAuthProxyProductionUrl(PROD_ORIGIN, false),
        ).toThrow(/must match CURRENT_SITE_URL origin in production/);
      },
    );
  });

  test("registers oAuthProxy and google social provider in preview when OAUTH_PROXY_PRODUCTION_URL is configured", async () => {
    await withEnv(PREVIEW_ENV, () => {
      const options = createAuthOptions({} as never);
      expect(options.emailAndPassword.enabled).toBe(true);
      expect(options.socialProviders).toHaveProperty("google");
      expect(options.rateLimit.customRules["/sign-in/social"]).toEqual({
        window: 60,
        max: 120,
      });
      expect(options.rateLimit.customRules["/callback/**"]).toEqual({
        window: 60,
        max: 120,
      });
      expect(options.plugins.map((p) => p.id)).toContain("oauth-proxy");
    });
  });

  test("fails closed when OAUTH_PROXY_PRODUCTION_URL is set without CURRENT_SITE_URL or when preview uses HTTP", async () => {
    await withEnv(
      {
        VITE_ENV: "preview",
        CURRENT_SITE_URL: undefined,
        OAUTH_PROXY_PRODUCTION_URL: PROD_ORIGIN,
        BETTER_AUTH_SECRET: SHARED_SECRET,
      },
      () => {
        expect(() => createAuthOptions({} as never)).toThrow(
          /CURRENT_SITE_URL must be configured when OAUTH_PROXY_PRODUCTION_URL is set/,
        );
      },
    );

    await withEnv(
      {
        VITE_ENV: "preview",
        CURRENT_SITE_URL: "http://pr-136-fablab-preview.example.test",
        BETTER_AUTH_SECRET: SHARED_SECRET,
      },
      () => {
        expect(() => createAuthOptions({} as never)).toThrow(
          /CURRENT_SITE_URL must use https:\/\/ in preview/,
        );
      },
    );

    await withEnv(
      {
        VITE_ENV: "preview",
        CONVEX_DEPLOYMENT: "prod:fablab-live",
        OAUTH_PROXY_PRODUCTION_URL: "https://other.example.test",
      },
      () => {
        expect(() => resolveOAuthProxyProductionUrl(PROD_ORIGIN, true)).toThrow(
          /must match CURRENT_SITE_URL origin in production/,
        );
      },
    );

    await withEnv({ OAUTH_PROXY_PRODUCTION_URL: undefined }, () => {
      expect(() =>
        resolveOAuthProxyProductionUrl("http://insecure.example.test", false),
      ).toThrow(/CURRENT_SITE_URL must use https:\/\/ in production/);
    });
  });
});

describe("Better Auth oAuthProxy end-to-end round-trip (preview <-> production)", () => {
  test("preview sign-in routes through production Google callback and returns a verified preview session without mutating production", async () => {
    const preview = await setupUsers();
    const production = await setupUsers();
    const oauthEmail = "preview-tester@example.com";

    const fixture = createMockGoogleOidcFixture({
      sub: "google-sub-preview-tester-1",
      email: oauthEmail,
      name: "Preview Tester",
      emailVerified: true,
    });
    const { tokenRequests } = installGoogleFetchMock(fixture);

    // Step 1: Preview Cloudflare Worker forwards POST /api/auth/sign-in/social
    const signInResponse = await withEnv(PREVIEW_ENV, () =>
      signIn(preview, PREVIEW_ORIGIN),
    );

    expect(signInResponse.status).toBe(200);
    const signInBody = (await signInResponse.json()) as {
      url?: string;
      redirect?: boolean;
    };
    expect(signInBody.redirect).toBe(true);
    expect(typeof signInBody.url).toBe("string");

    const googleAuthUrl = new URL(signInBody.url ?? "");
    expect(googleAuthUrl.origin).toBe("https://accounts.google.com");
    expect(googleAuthUrl.pathname).toBe("/o/oauth2/v2/auth");
    expect(googleAuthUrl.searchParams.get("client_id")).toBe(GOOGLE_CLIENT_ID);
    expect(googleAuthUrl.searchParams.get("redirect_uri")).toBe(
      `${PROD_ORIGIN}/api/auth/callback/google`,
    );
    const encryptedState = googleAuthUrl.searchParams.get("state");
    expect(encryptedState).toBeTruthy();

    // Step 2: Google redirects browser to production /api/auth/callback/google
    const prodCallbackResponse = await withEnv(PROD_ENV, () =>
      get(
        production,
        PROD_ORIGIN,
        `/api/auth/callback/google?code=mock-auth-code&state=${encodeURIComponent(encryptedState ?? "")}`,
      ),
    );

    expect(prodCallbackResponse.status).toBe(302);
    const proxyReturnLocation = prodCallbackResponse.headers.get("location");
    expect(proxyReturnLocation).toBeTruthy();

    const proxyReturnUrl = new URL(proxyReturnLocation ?? "");
    expect(proxyReturnUrl.origin).toBe(PREVIEW_ORIGIN);
    expect(proxyReturnUrl.pathname).toBe(
      "/api/auth/callback/google/oauth-proxy",
    );
    expect(proxyReturnUrl.searchParams.get("callbackURL")).toBe("/admin/today");
    expect(proxyReturnUrl.searchParams.get("profile")).toBeTruthy();

    // Verify Google token exchange used production's registered redirect_uri.
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]?.params.get("redirect_uri")).toBe(
      `${PROD_ORIGIN}/api/auth/callback/google`,
    );
    expect(tokenRequests[0]?.params.get("code")).toBe("mock-auth-code");

    // Production stays stateless: no userProfile created on production for the preview login.
    expect(await profileByEmail(production, oauthEmail)).toBeNull();

    // Step 3: Browser follows 302 back to preview /api/auth/callback/google/oauth-proxy
    const completionPath = `${proxyReturnUrl.pathname}${proxyReturnUrl.search}`;
    const previewCompletionResponse = await withEnv(
      { ...PREVIEW_ENV, PLATFORM_ADMIN_EMAILS: oauthEmail },
      () => get(preview, PREVIEW_ORIGIN, completionPath),
    );

    expect(previewCompletionResponse.status).toBe(302);
    expect(previewCompletionResponse.headers.get("location")).toBe(
      "/admin/today",
    );
    const setCookieHeader =
      previewCompletionResponse.headers.get("set-cookie") ?? "";
    expect(setCookieHeader).toContain("__Secure-better-auth.session_token=");
    expect(setCookieHeader).toContain("HttpOnly");
    expect(setCookieHeader).toContain("Secure");

    // Preview userProfile was created with verified Google email and bootstrapped as platform admin.
    const previewProfile = await profileByEmail(preview, oauthEmail);
    expect(previewProfile).not.toBeNull();
    expect(previewProfile?.name).toBe("Preview Tester");
    expect(previewProfile?.platformAdmin).toBe(true);
    expect(previewProfile?.privileges).toEqual([
      "platform.admin",
      "org.create",
    ]);

    // Step 4: Replaying the same completion callback fails closed (verification consumed once).
    const replayResponse = await withEnv(PREVIEW_ENV, () =>
      get(preview, PREVIEW_ORIGIN, completionPath),
    );

    expect(replayResponse.status).toBe(302);
    expect(replayResponse.headers.get("location")).toContain(
      "error=state_mismatch",
    );
  });

  test("rejects untrusted callbackURL on preview oauth-proxy completion endpoint", async () => {
    const preview = await setupUsers();
    const res = await withEnv(PREVIEW_ENV, () =>
      get(
        preview,
        PREVIEW_ORIGIN,
        "/api/auth/callback/google/oauth-proxy?callbackURL=https://evil.example.test/steal&profile=bogus",
      ),
    );

    expect(res.status).toBe(403);
  });

  test("production fails closed when BETTER_AUTH_SECRET does not match preview", async () => {
    const preview = await setupUsers();
    const production = await setupUsers();

    const signInResponse = await withEnv(PREVIEW_ENV, () =>
      signIn(preview, PREVIEW_ORIGIN),
    );

    const { url } = (await signInResponse.json()) as { url: string };
    const encryptedState = new URL(url).searchParams.get("state") ?? "";

    const prodResponse = await withEnv(
      {
        ...PROD_ENV,
        BETTER_AUTH_SECRET: "different-prod-secret-9876543210fedcba",
      },
      () =>
        get(
          production,
          PROD_ORIGIN,
          `/api/auth/callback/google?code=mock-auth-code&state=${encodeURIComponent(encryptedState)}`,
        ),
    );

    // Unable to decrypt proxy package -> falls back to regular callback -> fails state check.
    expect(prodResponse.status).toBe(302);
    expect(prodResponse.headers.get("location")).toContain("error=");
    expect(prodResponse.headers.get("location")).not.toContain(PREVIEW_ORIGIN);
  });

  test("normal production Google sign-in skips proxy when origin matches productionURL", async () => {
    const production = await setupUsers();
    const res = await withEnv(PROD_ENV, () => signIn(production, PROD_ORIGIN));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { url?: string; redirect?: boolean };
    expect(body.redirect).toBe(true);
    const googleUrl = new URL(body.url ?? "");
    expect(googleUrl.searchParams.get("redirect_uri")).toBe(
      `${PROD_ORIGIN}/api/auth/callback/google`,
    );
    // Unproxied Better Auth state is a 32-char random token (not a long hex-encrypted proxy package).
    const state = googleUrl.searchParams.get("state") ?? "";
    expect(state.length).toBe(32);
  });

  test("production disables oauth-proxy completion endpoints and deprecated alias returns 404 everywhere", async () => {
    const production = await setupUsers();
    const preview = await setupUsers();

    const prodCompletionRes = await withEnv(PROD_ENV, () =>
      get(
        production,
        PROD_ORIGIN,
        "/api/auth/callback/google/oauth-proxy?callbackURL=%2Fadmin%2Ftoday&profile=abc",
      ),
    );
    expect(prodCompletionRes.status).toBe(404);

    const prodDeprecatedRes = await withEnv(PROD_ENV, () =>
      get(
        production,
        PROD_ORIGIN,
        "/api/auth/oauth-proxy-callback?callbackURL=%2Fadmin%2Ftoday&profile=abc",
      ),
    );
    expect(prodDeprecatedRes.status).toBe(404);

    const previewDeprecatedRes = await withEnv(PREVIEW_ENV, () =>
      get(
        preview,
        PREVIEW_ORIGIN,
        "/api/auth/oauth-proxy-callback?callbackURL=%2Fadmin%2Ftoday&profile=abc",
      ),
    );
    expect(previewDeprecatedRes.status).toBe(404);
  });

  test("OAUTH_PROXY_SECRET isolates proxy encryption from BETTER_AUTH_SECRET and OAUTH_PROXY_ALLOWED_ORIGINS gates redirect targets", async () => {
    const preview = await setupUsers();
    const production = await setupUsers();
    const proxySecret = "dedicated-oauth-proxy-secret-0123456789abcdef";
    const oauthEmail = "isolated-proxy-user@example.com";
    const previewSecret = "preview-only-secret-aaaaaaaaaaaaaaaaaaaaaaaa";
    const prodSecret = "prod-only-secret-bbbbbbbbbbbbbbbbbbbbbbbbbb";

    const fixture = createMockGoogleOidcFixture({
      sub: "google-sub-isolated-1",
      email: oauthEmail,
      name: "Isolated Proxy User",
      emailVerified: false,
    });
    installGoogleFetchMock(fixture);

    const signInRes = await withEnv(
      {
        ...PREVIEW_ENV,
        OAUTH_PROXY_SECRET: proxySecret,
        BETTER_AUTH_SECRET: previewSecret,
      },
      () =>
        signIn(preview, PREVIEW_ORIGIN, {
          errorCallbackURL: `${PREVIEW_ORIGIN}/admin`,
        }),
    );
    expect(signInRes.status).toBe(200);
    const { url } = (await signInRes.json()) as { url: string };
    const encryptedState = new URL(url).searchParams.get("state") ?? "";

    const callbackPath = `/api/auth/callback/google?code=mock-code&state=${encodeURIComponent(encryptedState)}`;
    const prodBaseEnv = {
      ...PROD_ENV,
      OAUTH_PROXY_SECRET: proxySecret,
      BETTER_AUTH_SECRET: prodSecret,
    };

    // Disallowed preview origin is blocked on production before leaking encrypted profile.
    const blockedProdRes = await withEnv(
      {
        ...prodBaseEnv,
        OAUTH_PROXY_ALLOWED_ORIGINS: "https://pr-*-other-app.workers.dev",
      },
      () => get(production, PROD_ORIGIN, callbackPath),
    );
    expect(blockedProdRes.status).toBe(302);
    expect(blockedProdRes.headers.get("location")).toBe(
      "/admin?error=invalid_callback_url",
    );

    // Matching wildcard allowlist succeeds with distinct prod vs preview BETTER_AUTH_SECRET.
    const allowedProdRes = await withEnv(
      {
        ...prodBaseEnv,
        OAUTH_PROXY_ALLOWED_ORIGINS:
          "https://pr-*-fablab-preview.acabalharleyvan.workers.dev",
      },
      () => get(production, PROD_ORIGIN, callbackPath),
    );
    expect(allowedProdRes.status).toBe(302);
    const returnUrl = new URL(allowedProdRes.headers.get("location") ?? "");
    expect(returnUrl.origin).toBe(PREVIEW_ORIGIN);

    // Unverified Google email must NOT bootstrap PLATFORM_ADMIN_EMAILS on preview.
    const completionRes = await withEnv(
      {
        ...PREVIEW_ENV,
        OAUTH_PROXY_SECRET: proxySecret,
        BETTER_AUTH_SECRET: previewSecret,
        PLATFORM_ADMIN_EMAILS: oauthEmail,
      },
      () =>
        get(
          preview,
          PREVIEW_ORIGIN,
          `${returnUrl.pathname}${returnUrl.search}`,
        ),
    );
    expect(completionRes.status).toBe(302);
    expect(completionRes.headers.get("location")).toBe("/admin/today");

    const profile = await profileByEmail(preview, oauthEmail);
    expect(profile).not.toBeNull();
    expect(profile?.platformAdmin).toBe(false);
    expect(profile?.privileges ?? []).toEqual([]);
  });
});
