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
  requireBetterAuthSecret,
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

export const createAuthOptions = (ctx: GenericCtx<DataModel>) => {
  const authEnv = getAuthEnv();
  const secret = requireBetterAuthSecret();
  const isPreview = isPreviewEnvironment();
  // Better Auth's option type requires a string clientId, but existing
  // deployments/tests intentionally pass undefined when Google OAuth env is
  // absent (production misconfiguration must still surface via OAuth flow).
  const googleProvider = {
    clientId: authEnv.google.clientId,
    clientSecret: authEnv.google.clientSecret,
    prompt: "select_account" as const,
  } as unknown as {
    clientId: string;
    clientSecret: string | undefined;
    prompt: "select_account";
  };

  return {
    baseURL: authEnv.siteUrl,
    secret,
    rateLimit: {
      enabled: true,
      customRules: {
        ...(isPreview
          ? {
              "/sign-in/email": { window: 60, max: 5 },
              "/sign-up/email": { window: 60, max: 3 },
            }
          : {
              "/sign-in/social": { window: 60, max: 10 },
            }),
        "/callback/*": { window: 60, max: 10 },
      },
    },
    onAPIError: {
      errorURL: "/login",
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
  handler: async (ctx) => {
    return ctx.actor.user;
  },
});
