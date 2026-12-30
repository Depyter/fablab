import type { AuthFunctions } from "@convex-dev/better-auth";
import { createClient, type GenericCtx } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { APIError } from "better-auth/api";
import { type BetterAuthOptions, betterAuth } from "better-auth/minimal";
import { oAuthProxy } from "better-auth/plugins/oauth-proxy";
import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import authConfig from "./auth.config";
import authSchema from "./betterAuth/schema";
import { authzQuery } from "./lib/authz";
import {
  getAuthEnv,
  getOAuthProxyAllowedOrigins,
  getOAuthProxySecret,
  isPreviewEnvironment,
  isProductionDeployment,
  requireBetterAuthSecret,
  resolveAuthSiteOrigin,
  resolveOAuthProxyProductionUrl,
} from "./lib/config";

type BetterAuthPlugin = NonNullable<BetterAuthOptions["plugins"]>[number];

const RATE_LIMIT_DATABASE = {
  enabled: true,
  storage: "database" as const,
};

const EMAIL_PASSWORD_COMMON = {
  requireEmailVerification: false,
  autoSignIn: true,
  minPasswordLength: 8,
};

const authfunctions: AuthFunctions = internal.auth;

export const authComponent = createClient<DataModel, typeof authSchema>(
  components.betterAuth,
  {
    local: {
      schema: authSchema,
    },
    authFunctions: authfunctions,
    triggers: {
      user: {
        onCreate: async (ctx, user) => {
          // Sync the Convex userProfile (idempotent upsert). Platform admin
          // bootstrap is explicit, email-allowlisted, and requires a verified
          // email (`emailVerified === true`) server-side inside the mutation
          // (PLATFORM_ADMIN_EMAILS); Better Auth roles never grant app
          // privileges.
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
            {
              authUserId: user._id,
            },
          );
        },
      },
    },
  },
);

/**
 * Pure, env-free Better Auth options used only for schema/adapter generation
 * inside the isolated `convex/betterAuth` component (where app secrets like
 * `BETTER_AUTH_SECRET` are intentionally unavailable). Keeps
 * `rateLimit.storage: "database"` and `convex({ authConfig })` so
 * `getAuthTables` preserves the exact schema and unique `rateLimit.key` index.
 */
export const createAuthSchemaOptions = (ctx: GenericCtx<DataModel>) => {
  return {
    database: authComponent.adapter(ctx),
    rateLimit: RATE_LIMIT_DATABASE,
    emailAndPassword: {
      enabled: true,
      ...EMAIL_PASSWORD_COMMON,
    },
    socialProviders: {
      google: {
        clientId: "",
        prompt: "select_account" as const,
      },
    },
    plugins: [convex({ authConfig })],
  } satisfies BetterAuthOptions;
};

/**
 * Match a candidate redirect origin against an origin pattern (exact origin or
 * `*` wildcard within host labels, e.g.
 * `https://pr-*-fablab-preview.acabalharleyvan.workers.dev`). Wildcards never
 * cross `.` or `/` boundaries so a subdomain wildcard cannot match arbitrary
 * external hosts.
 */
function matchesAllowedProxyOrigin(
  candidateOrigin: string,
  pattern: string,
): boolean {
  const normalizedPattern = pattern.trim().replace(/\/+$/u, "");
  if (!normalizedPattern) return false;
  if (!normalizedPattern.includes("*")) {
    try {
      return new URL(normalizedPattern).origin === candidateOrigin;
    } catch {
      return false;
    }
  }
  const schemeSplit = normalizedPattern.indexOf("://");
  if (schemeSplit <= 0) return false;
  const patternScheme = normalizedPattern.slice(0, schemeSplit).toLowerCase();
  const patternHost = normalizedPattern.slice(schemeSplit + 3).toLowerCase();
  if (patternHost.includes("/")) return false;
  let parsed: URL;
  try {
    parsed = new URL(candidateOrigin);
  } catch {
    return false;
  }
  if (parsed.protocol !== `${patternScheme}:`) return false;
  const regexBody = patternHost
    .split("*")
    .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
    .join("[^./]*");
  return new RegExp(`^${regexBody}$`, "u").test(parsed.host.toLowerCase());
}

function isAllowedProxyRedirectLocation(
  location: string,
  allowedOrigins: ReadonlyArray<string>,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(location);
  } catch {
    return false;
  }
  if (allowedOrigins.length > 0) {
    return allowedOrigins.some((pattern) =>
      matchesAllowedProxyOrigin(parsed.origin, pattern),
    );
  }
  return parsed.protocol === "https:";
}

function readRedirectLocationFromError(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  if (!("statusCode" in error) || error.statusCode !== 302) return null;
  if (!("headers" in error) || !(error.headers instanceof Headers)) {
    return null;
  }
  return error.headers.get("location");
}

function createHardenedOAuthProxyPlugin(options: {
  productionURL: string;
  currentOrigin: string;
  isPreview: boolean;
  secret?: string;
  allowedOrigins: ReadonlyArray<string>;
}): BetterAuthPlugin {
  const basePlugin = oAuthProxy({
    productionURL: options.productionURL,
    currentURL: options.currentOrigin,
    maxAge: 30,
    ...(options.secret !== undefined ? { secret: options.secret } : {}),
  });

  // Never expose the deprecated `/oauth-proxy-callback` alias anywhere.
  // On production (`!isPreview`), strip ALL completion endpoints so production
  // acts strictly as a stateless OAuth passthrough and can NEVER mint a
  // production session from an encrypted proxy profile.
  const endpoints: BetterAuthPlugin["endpoints"] = options.isPreview
    ? { oAuthProxyCompletion: basePlugin.endpoints.oAuthProxyCompletion }
    : {};

  // On production, validate any outgoing OAuth proxy redirect target before
  // returning the 302 with the encrypted profile payload.
  const beforeHooks = options.isPreview
    ? basePlugin.hooks.before
    : basePlugin.hooks.before.map((hook) => ({
        ...hook,
        handler: async (
          ctx: Parameters<typeof hook.handler>[0],
        ): Promise<void> => {
          try {
            await hook.handler(ctx);
          } catch (error) {
            const location = readRedirectLocationFromError(error);
            if (
              location?.includes("/oauth-proxy") &&
              !isAllowedProxyRedirectLocation(location, options.allowedOrigins)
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
    ...basePlugin,
    endpoints,
    hooks: {
      ...basePlugin.hooks,
      before: beforeHooks,
    },
  };
}

export const createAuthOptions = (ctx: GenericCtx<DataModel>) => {
  const authEnv = getAuthEnv();
  const secret = requireBetterAuthSecret();
  const { siteUrl, trustedOrigins, isHttps } = resolveAuthSiteOrigin();
  // Fail closed on production deployments even if VITE_ENV is misconfigured.
  const isPreview = isPreviewEnvironment() && !isProductionDeployment();
  const useSecureCookies = siteUrl !== undefined ? isHttps : !isPreview;
  const oauthProxyProductionUrl = resolveOAuthProxyProductionUrl(
    siteUrl,
    isPreview,
  );
  if (oauthProxyProductionUrl !== undefined && siteUrl === undefined) {
    throw new Error(
      "CURRENT_SITE_URL must be configured when OAUTH_PROXY_PRODUCTION_URL is set",
    );
  }
  const canonicalCurrentOrigin =
    siteUrl !== undefined ? new URL(siteUrl).origin : undefined;
  const oauthProxySecret = getOAuthProxySecret();
  const oauthProxyAllowedOrigins = getOAuthProxyAllowedOrigins();
  const hasGoogleCredentials =
    authEnv.google.clientId !== undefined &&
    authEnv.google.clientSecret !== undefined;
  const googleOAuthEnabled =
    !isPreview || oauthProxyProductionUrl !== undefined || hasGoogleCredentials;
  // Better Auth's option type requires a string clientId; passing an empty
  // string when GOOGLE_CLIENT_ID is absent keeps Google registered so
  // production misconfiguration still surfaces via OAuth flow (Better Auth
  // treats "" identically to undefined via getPrimaryClientId).
  const googleProvider = {
    clientId: authEnv.google.clientId ?? "",
    clientSecret: authEnv.google.clientSecret,
    prompt: "select_account" as const,
  };

  return {
    baseURL: siteUrl,
    ...(trustedOrigins.length > 0 ? { trustedOrigins } : {}),
    secret,
    advanced: {
      useSecureCookies,
      disableOriginCheck: false,
    },
    rateLimit: {
      ...RATE_LIMIT_DATABASE,
      // Persist rate-limit buckets in Convex via Better Auth's atomic
      // `incrementOne` adapter mutation so limits hold across serverless
      // isolate cold starts. Per-client-IP limits run at the Cloudflare Worker
      // edge (src/app/api/auth/$.ts) where `cf-connecting-ip` is authentic;
      // these Convex DB limits act as a deployment-wide backstop against direct
      // `*.convex.site` floods while excluding high-frequency read endpoints
      // (SSR `/convex/token`, `/get-session`, JWKS) to avoid hot-row OCC writes.
      customRules: {
        "/convex/token": false,
        "/convex/jwks": false,
        "/convex/.well-known/openid-configuration": false,
        "/get-session": false,
        "/jwks": false,
        "/sign-out": false,
        ...(isPreview
          ? {
              "/sign-in/email": { window: 60, max: 30 },
              "/sign-up/email": { window: 60, max: 20 },
            }
          : {}),
        ...(googleOAuthEnabled
          ? {
              "/sign-in/social": { window: 60, max: 120 },
            }
          : {}),
        // Double-wildcard matches both `/callback/:id` and multi-segment
        // `/callback/:id/oauth-proxy` completion callbacks.
        "/callback/**": { window: 60, max: 120 },
      },
    },
    onAPIError: {
      // Redirect OAuth/auth errors to `/admin` where `SignInPanel` renders
      // (there is no `/login` route).
      errorURL: "/admin",
    },
    database: authComponent.adapter(ctx),

    // Email/password auth is only enabled in preview environments.
    // In production we rely on OAuth (Google), keeping the surface area small.
    emailAndPassword: {
      enabled: isPreview,
      ...EMAIL_PASSWORD_COMMON,
    },

    // Enable Google OAuth in production and whenever OAuth proxy / Google
    // credentials are configured on preview or development deployments.
    socialProviders: googleOAuthEnabled ? { google: googleProvider } : {},

    plugins: [
      // Route preview OAuth through production's registered callback URI and
      // return an encrypted profile back to the preview origin. Production
      // exposes no completion endpoints and validates outgoing redirect hosts.
      ...(oauthProxyProductionUrl !== undefined &&
      canonicalCurrentOrigin !== undefined
        ? [
            createHardenedOAuthProxyPlugin({
              productionURL: oauthProxyProductionUrl,
              currentOrigin: canonicalCurrentOrigin,
              isPreview,
              ...(oauthProxySecret !== undefined
                ? { secret: oauthProxySecret }
                : {}),
              allowedOrigins: oauthProxyAllowedOrigins,
            }),
          ]
        : []),
      // The Convex plugin is required for Convex compatibility. Do not add
      // Better Auth's admin plugin: its /api/auth/admin/* surface is not part
      // of the app's authorization model (platform privileges live in the
      // Convex userProfile only).
      convex({ authConfig }),
    ],
  } satisfies BetterAuthOptions;
};

export const { onCreate, onUpdate, onDelete } = authComponent.triggersApi();

export const createAuth = (ctx: GenericCtx<DataModel>) => {
  return betterAuth(createAuthOptions(ctx));
};

// No raw authComponent.clientApi() export: the Better Auth client API
// returns the full auth user record without the authz profile/suspension
// gate. getCurrentUser below is the supported current-user surface.

export const getCurrentUser = authzQuery({
  args: {},
  handler: (ctx) => {
    return ctx.actor.user;
  },
});
