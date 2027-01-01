import type { AuthFunctions } from "@convex-dev/better-auth";
import { createClient, type GenericCtx } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { APIError } from "better-auth/api";
import { type BetterAuthOptions, betterAuth } from "better-auth/minimal";
import { oAuthProxy } from "better-auth/plugins/oauth-proxy";
import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import { env } from "./_generated/server";
import authConfig from "./auth.config";
import authSchema from "./betterAuth/schema";
import { authzQuery } from "./lib/authz";
import {
  isProductionDeployment,
  resolveAuthSiteOrigin,
  resolveOAuthProxyProductionUrl,
} from "./lib/config";

type BetterAuthPlugin = NonNullable<BetterAuthOptions["plugins"]>[number];

const RATE_LIMIT_DATABASE = { enabled: true, storage: "database" as const };
const EMAIL_PASSWORD_COMMON = {
  requireEmailVerification: false,
  autoSignIn: true,
  minPasswordLength: 8,
};
const RATE_LIMIT_EXEMPT = {
  "/convex/token": false,
  "/convex/jwks": false,
  "/convex/.well-known/openid-configuration": false,
  "/get-session": false,
  "/jwks": false,
  "/sign-out": false,
} as const;

const authfunctions: AuthFunctions = internal.auth;

export const authComponent = createClient<DataModel, typeof authSchema>(
  components.betterAuth,
  {
    local: { schema: authSchema },
    authFunctions: authfunctions,
    triggers: {
      user: {
        // Sync userProfile idempotently. Platform-admin bootstrap is an explicit
        // verified-email allowlist server-side; Better Auth roles grant nothing.
        onCreate: async (ctx, user) => {
          await ctx.runMutation(
            internal.identity.profiles.upsertProfileFromAuthUser,
            {
              authUserId: user._id,
              name: user.name,
              email: user.email,
              emailVerified: user.emailVerified,
            },
          );
        },
        onUpdate: async (ctx, newUser) => {
          await ctx.runMutation(
            internal.identity.profiles.syncProfileFromAuthUpdate,
            {
              authUserId: newUser._id,
              name: newUser.name,
              email: newUser.email,
              banned: newUser.banned ?? undefined,
              banReason: newUser.banReason ?? null,
              banExpiresAt: newUser.banExpires ?? null,
            },
          );
        },
        onDelete: async (ctx, user) => {
          await ctx.runMutation(
            internal.identity.profiles.suspendProfileOnAuthDelete,
            { authUserId: user._id },
          );
        },
      },
    },
  },
);

// Env-free options for schema/adapter generation inside convex/betterAuth.
// Keeps rateLimit.storage "database" and convex({ authConfig }) so getAuthTables
// preserves the schema and unique rateLimit.key index.
export const createAuthSchemaOptions = (ctx: GenericCtx<DataModel>) =>
  ({
    database: authComponent.adapter(ctx),
    rateLimit: RATE_LIMIT_DATABASE,
    emailAndPassword: { enabled: true, ...EMAIL_PASSWORD_COMMON },
    socialProviders: {
      google: { clientId: "", prompt: "select_account" as const },
    },
    plugins: [convex({ authConfig })],
  }) satisfies BetterAuthOptions;

// Exact origin or `*` wildcard within host labels (e.g. pr-*-x.workers.dev).
// Wildcards never cross `.` or `/`, so they cannot match arbitrary hosts.
function matchesAllowedProxyOrigin(
  candidateOrigin: string,
  pattern: string,
): boolean {
  const normalized = pattern.trim().replace(/\/+$/u, "");
  if (!normalized) return false;
  if (!normalized.includes("*")) {
    try {
      return new URL(normalized).origin === candidateOrigin;
    } catch {
      return false;
    }
  }
  const split = normalized.indexOf("://");
  if (split <= 0) return false;
  const host = normalized.slice(split + 3).toLowerCase();
  if (host.includes("/")) return false;
  let parsed: URL;
  try {
    parsed = new URL(candidateOrigin);
  } catch {
    return false;
  }
  if (parsed.protocol !== `${normalized.slice(0, split).toLowerCase()}:`) {
    return false;
  }
  const body = host
    .split("*")
    .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("[^./]*");
  return new RegExp(`^${body}$`, "u").test(parsed.host.toLowerCase());
}

function isAllowedProxyRedirect(
  location: string,
  allowedOrigins: ReadonlyArray<string>,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(location);
  } catch {
    return false;
  }
  if (allowedOrigins.length === 0) return parsed.protocol === "https:";
  return allowedOrigins.some((pattern) =>
    matchesAllowedProxyOrigin(parsed.origin, pattern),
  );
}

function readRedirectFromError(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  if (!("statusCode" in error) || error.statusCode !== 302) return null;
  if (!("headers" in error) || !(error.headers instanceof Headers)) return null;
  return error.headers.get("location");
}

function createHardenedOAuthProxyPlugin(options: {
  productionURL: string;
  currentOrigin: string;
  isPreview: boolean;
  secret?: string;
  allowedOrigins: ReadonlyArray<string>;
}): BetterAuthPlugin {
  const base = oAuthProxy({
    productionURL: options.productionURL,
    currentURL: options.currentOrigin,
    maxAge: 30,
    ...(options.secret !== undefined ? { secret: options.secret } : {}),
  });
  // Never expose the deprecated `/oauth-proxy-callback` alias. Production strips
  // all completion endpoints so it stays a stateless passthrough and can never
  // mint a production session from an encrypted proxy profile.
  const endpoints: BetterAuthPlugin["endpoints"] = options.isPreview
    ? { oAuthProxyCompletion: base.endpoints.oAuthProxyCompletion }
    : {};
  // Production validates outgoing redirect targets before returning the 302.
  const before = options.isPreview
    ? base.hooks.before
    : base.hooks.before.map((hook) => ({
        ...hook,
        handler: async (ctx: Parameters<typeof hook.handler>[0]) => {
          try {
            await hook.handler(ctx);
          } catch (error) {
            const location = readRedirectFromError(error);
            if (
              location?.includes("/oauth-proxy") &&
              !isAllowedProxyRedirect(location, options.allowedOrigins)
            ) {
              throw new APIError(
                "FOUND",
                undefined,
                new Headers({ Location: "/admin?error=invalid_callback_url" }),
              );
            }
            throw error;
          }
        },
      }));
  return {
    ...base,
    endpoints,
    hooks: { ...base.hooks, before },
  };
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

function oauthProxyAllowedOrigins(): string[] {
  const raw = env.OAUTH_PROXY_ALLOWED_ORIGINS;
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export const createAuthOptions = (ctx: GenericCtx<DataModel>) => {
  const siteUrlValue = nonEmpty(env.CURRENT_SITE_URL);
  const secret = nonEmpty(env.BETTER_AUTH_SECRET);
  if (secret === undefined) {
    throw new Error("BETTER_AUTH_SECRET is not configured");
  }
  const clientId = nonEmpty(env.GOOGLE_CLIENT_ID);
  const clientSecret = nonEmpty(env.GOOGLE_CLIENT_SECRET);
  const { siteUrl, trustedOrigins, isHttps } = resolveAuthSiteOrigin();
  // Fail closed on production even if VITE_ENV is misconfigured.
  const viteEnvValue = env.VITE_ENV;
  const isPreview =
    (viteEnvValue === "preview" || viteEnvValue === "development") &&
    !isProductionDeployment();
  const useSecureCookies = siteUrl !== undefined ? isHttps : !isPreview;
  const proxyProductionUrl = resolveOAuthProxyProductionUrl(
    siteUrlValue,
    isPreview,
  );
  if (proxyProductionUrl !== undefined && siteUrl === undefined) {
    throw new Error(
      "CURRENT_SITE_URL must be configured when OAUTH_PROXY_PRODUCTION_URL is set",
    );
  }
  const currentOrigin =
    siteUrl !== undefined ? new URL(siteUrl).origin : undefined;
  const proxySecret = nonEmpty(env.OAUTH_PROXY_SECRET);
  const googleConfigured = clientId !== undefined && clientSecret !== undefined;
  const googleEnabled =
    !isPreview || proxyProductionUrl !== undefined || googleConfigured;
  return {
    baseURL: siteUrl,
    ...(trustedOrigins.length > 0 ? { trustedOrigins } : {}),
    secret,
    advanced: { useSecureCookies, disableOriginCheck: false },
    rateLimit: {
      ...RATE_LIMIT_DATABASE,
      // Persist buckets in Convex (atomic incrementOne) across serverless cold
      // starts. Per-IP limits run at the Worker edge; DB limits are a deployment
      // backstop against direct *.convex.site floods and skip hot read paths.
      customRules: {
        ...RATE_LIMIT_EXEMPT,
        ...(isPreview
          ? {
              "/sign-in/email": { window: 60, max: 30 },
              "/sign-up/email": { window: 60, max: 20 },
            }
          : {}),
        ...(googleEnabled
          ? { "/sign-in/social": { window: 60, max: 120 } }
          : {}),
        // Double-wildcard covers /callback/:id and /callback/:id/oauth-proxy.
        "/callback/**": { window: 60, max: 120 },
      },
    },
    // No /login route: OAuth/auth errors redirect to /admin's SignInPanel.
    onAPIError: { errorURL: "/admin" },
    database: authComponent.adapter(ctx),
    // Email/password is preview-only; production relies on Google OAuth.
    emailAndPassword: { enabled: isPreview, ...EMAIL_PASSWORD_COMMON },
    socialProviders: googleEnabled
      ? {
          // Empty clientId keeps Google registered so prod misconfiguration
          // surfaces through OAuth flow rather than disappearing silently.
          google: {
            clientId: clientId ?? "",
            clientSecret,
            prompt: "select_account" as const,
          },
        }
      : {},
    plugins: [
      // Preview OAuth proxies through production's callback URI; production
      // exposes no completion endpoints and validates outgoing redirect hosts.
      ...(proxyProductionUrl !== undefined && currentOrigin !== undefined
        ? [
            createHardenedOAuthProxyPlugin({
              productionURL: proxyProductionUrl,
              currentOrigin,
              isPreview,
              ...(proxySecret !== undefined ? { secret: proxySecret } : {}),
              allowedOrigins: oauthProxyAllowedOrigins(),
            }),
          ]
        : []),
      // Never add Better Auth's admin plugin: app privileges live in Convex
      // userProfile only.
      convex({ authConfig }),
    ],
  } satisfies BetterAuthOptions;
};

export const { onCreate, onUpdate, onDelete } = authComponent.triggersApi();

export const createAuth = (ctx: GenericCtx<DataModel>) =>
  betterAuth(createAuthOptions(ctx));

// No raw authComponent.clientApi() export: it bypasses the profile/suspension
// authz gate. This is the supported current-user surface.
export const getCurrentUser = authzQuery({
  args: {},
  handler: (ctx) => ctx.actor.user,
});
