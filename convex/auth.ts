import type { AuthFunctions } from "@convex-dev/better-auth";
import { createClient, type GenericCtx } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { type BetterAuthOptions, betterAuth } from "better-auth/minimal";
import { admin } from "better-auth/plugins";
import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import authConfig from "./auth.config";
import authSchema from "./betterAuth/schema";
import { authQuery } from "./helper";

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
          // Sync the Convex userProfile (idempotent upsert). The databaseHooks
          // first-user admin promotion maps to platform privileges here, but
          // an existing platform.admin profile blocks re-arming after all
          // Better Auth users are deleted. The hook itself cannot see Convex
          // tables (component context has no app db), so it may set BA role
          // "admin" on a re-created first user; correct it here.
          const profiles = await ctx.db.query("userProfile").collect();
          const hasPlatformAdmin = profiles.some((p) =>
            (p.privileges ?? []).includes("platform.admin"),
          );
          const shouldPromote = user.role === "admin" && !hasPlatformAdmin;
          if (user.role === "admin" && hasPlatformAdmin) {
            await ctx.runMutation(internal.identity.profiles.syncAuthUserRole, {
              authUserId: user._id,
              role: "user",
            });
          }
          await ctx.runMutation(
            internal.identity.profiles.upsertProfileFromAuthUser,
            {
              authUserId: user._id,
              name: user.name,
              email: user.email,
              roleHint: shouldPromote ? "admin" : "client",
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

/** Returns `true` when email/password auth should be available.
 * We use an explicit allow-list to remain safe by default: if
 * NEXTJS_ENV is unset (production), this returns `false`.
 *
 * - `development` — set by `.dev.vars` for local dev
 * - `preview`      — set by the CI preview workflow via `bunx convex env set`
 */
function isPreviewEnvironment(): boolean {
  const env = process.env.VITE_ENV;
  return env === "preview" || env === "development";
}

export const createAuthOptions = (ctx: GenericCtx<DataModel>) => {
  const currentSiteUrl = process.env.CURRENT_SITE_URL;

  const isPreview = isPreviewEnvironment();

  return {
    baseURL: currentSiteUrl,
    secret: process.env.BETTER_AUTH_SECRET as string,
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
      errorURL: "/error",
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
    socialProviders: isPreview
      ? {}
      : {
          google: {
            clientId: process.env.GOOGLE_CLIENT_ID as string,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
            prompt: "select_account",
          },
        },

    plugins: [
      // The Convex plugin is required for Convex compatibility
      convex({ authConfig }),
      admin(),
    ],

    // Database hooks run before/after Better Auth database operations.
    // The `user.create.before` hook intercepts user creation and assigns
    // the admin role to the very first user in the deployment.
    // The trigger above then reads this role to create the matching Convex
    // userProfile.
    databaseHooks: {
      user: {
        create: {
          before: async (user, context) => {
            if (!context) {
              throw new Error("Better Auth create hook requires a context.");
            }

            // Bootstrap promotion only when the auth component has no users.
            // The hook runs in the Better Auth component context and cannot
            // read Convex app tables (no runQuery/db here), so preventing
            // re-arm relies on the Convex onCreate trigger/upsert guard: an
            // existing platform.admin profile demotes the new BA role back to
            // "user" and refuses to grant platform privileges. Residual race:
            // concurrent first user creations are serialized by the trigger
            // mutations, so at most one profile receives platform.admin.
            const userCount =
              await context.context.internalAdapter.countTotalUsers();

            if (userCount === 0) {
              return {
                data: {
                  ...user,
                  role: "admin",
                },
              };
            }

            return { data: user };
          },
        },
      },
    },
  } satisfies BetterAuthOptions;
};

export const { onCreate, onUpdate, onDelete } = authComponent.triggersApi();

export const createAuth = (ctx: GenericCtx<DataModel>) => {
  return betterAuth(createAuthOptions(ctx));
};

export const { getAuthUser } = authComponent.clientApi();

export const getCurrentUser = authQuery({
  args: {},
  handler: async (ctx) => {
    return ctx.auth.getUserIdentity();
  },
});
