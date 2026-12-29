import type { AuthFunctions } from "@convex-dev/better-auth";
import { createClient, type GenericCtx } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { type BetterAuthOptions, betterAuth } from "better-auth/minimal";
import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import authConfig from "./auth.config";
import authSchema from "./betterAuth/schema";
import { authzQuery } from "./lib/authz";
import {
  getAuthEnv,
  isPreviewEnvironment,
  isProductionDeployment,
  requireBetterAuthSecret,
  resolveAuthSiteOrigin,
} from "./lib/config";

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
    rateLimit: {
      enabled: true,
      storage: "database" as const,
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      autoSignIn: true,
      minPasswordLength: 8,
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

export const createAuthOptions = (ctx: GenericCtx<DataModel>) => {
  const authEnv = getAuthEnv();
  const secret = requireBetterAuthSecret();
  const { siteUrl, trustedOrigins, isHttps } = resolveAuthSiteOrigin();
  // Fail closed on production deployments even if VITE_ENV is misconfigured.
  const isPreview = isPreviewEnvironment() && !isProductionDeployment();
  const useSecureCookies = siteUrl !== undefined ? isHttps : !isPreview;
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
    },
    rateLimit: {
      enabled: true,
      // Persist rate-limit buckets in Convex via Better Auth's atomic
      // `incrementOne` adapter mutation so limits hold across serverless
      // isolate cold starts. Per-client-IP limits run at the Cloudflare Worker
      // edge (src/app/api/auth/$.ts) where `cf-connecting-ip` is authentic;
      // these Convex DB limits act as a deployment-wide backstop against direct
      // `*.convex.site` floods while excluding high-frequency read endpoints
      // (SSR `/convex/token`, `/get-session`, JWKS) to avoid hot-row OCC writes.
      storage: "database" as const,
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
          : {
              "/sign-in/social": { window: 60, max: 120 },
            }),
        "/callback/*": { window: 60, max: 120 },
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
      requireEmailVerification: false,
      autoSignIn: true,
      minPasswordLength: 8,
    },

    // Social providers are disabled in preview because OAuth redirect URIs
    // cannot be registered for ephemeral preview deployment URLs.
    socialProviders: isPreview ? {} : { google: googleProvider },

    plugins: [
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
