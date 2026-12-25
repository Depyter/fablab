// Entrypoint journey for the verified-email platform-admin bootstrap gate.
//
// Feasibility (verified by running this suite under convex-test):
// - The *unverified* branch is a real Better Auth journey: `t.fetch` POSTs to
//   `/api/auth/sign-up/email` under `VITE_ENV=preview` (so email/password auth
//   is enabled), Better Auth creates the user through the HTTP router, the
//   component fires the app `user.onCreate` trigger, and the trigger threads
//   `user.emailVerified` into `upsertProfileFromAuthUser`.
// - The *verified* branch cannot be completed over pure HTTP in this repo:
//   Better Auth sign-up hardcodes `emailVerified: false`, and flipping it
//   requires a verify-email token that is only minted by
//   `sendVerificationEmailFn`, which throws `VERIFICATION_EMAIL_NOT_ENABLED`
//   when no `emailVerification.sendVerificationEmail` callback is configured.
//   `createAuthOptions` registers no such callback (and adding one is outside
//   this task's owned scope). The verified branch is therefore exercised
//   through the actual trigger handler path (`internal.auth.onCreate`, the
//   same mutation the component invokes) after the Better Auth row is marked
//   verified via the adapter — this file does not claim a pure HTTP signup
//   for the verified branch.
import { describe, expect, test } from "vitest";
import { components, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

// PLATFORM_ADMIN_EMAILS / CURRENT_SITE_URL / BETTER_AUTH_SECRET are outside
// the curated testEnv fixture surface, so this file uses a small local
// saver/restorer for them (mirroring subsystem-identity-auth-calendar).
async function withAuthEnv<T>(
  values: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(values)) {
      const prev = previous.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }
}

async function profileByEmail(ctx: Ctx, email: string) {
  return await ctx.t.run(async (c) => {
    const rows = await c.db.query("userProfile").collect();
    return rows.find((row) => row.email === email) ?? null;
  });
}

async function bootstrapAuditsFor(
  ctx: Ctx,
  profileId: Id<"userProfile">,
): Promise<number> {
  return await ctx.t.run(async (c) => {
    const rows = await c.db.query("auditEvents").collect();
    return rows.filter(
      (row) =>
        row.action === "profile.bootstrapAdmin" && row.targetId === profileId,
    ).length;
  });
}

async function signupViaHttp(ctx: Ctx, email: string, name: string) {
  const res = await ctx.t.fetch("/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://journey.example.test",
    },
    body: JSON.stringify({ name, email, password: "password-123" }),
  });
  const body = (await res.json()) as {
    token?: string;
    user?: { id: string; email: string; emailVerified: boolean };
    message?: string;
  };
  return { res, body };
}

const JOURNEY_ENV = {
  CURRENT_SITE_URL: "https://journey.example.test",
  BETTER_AUTH_SECRET: "test-secret-0123456789abcdefghijklmnop",
} as const;

describe("identity entrypoint journey: verified-email bootstrap gate", () => {
  test("real BA signup (preview) of an allowlisted unverified email gets no platform admin and no audit", async () => {
    const ctx = await setupUsers();
    await withEnv({ VITE_ENV: "preview" }, async () => {
      await withAuthEnv(
        {
          ...JOURNEY_ENV,
          PLATFORM_ADMIN_EMAILS: "journey-admin@example.com",
        },
        async () => {
          const { res, body } = await signupViaHttp(
            ctx,
            "journey-admin@example.com",
            "Journey Admin",
          );
          expect(res.status).toBe(200);
          expect(body.user?.emailVerified).toBe(false);
          expect(body.user?.email).toBe("journey-admin@example.com");

          const profile = await profileByEmail(
            ctx,
            "journey-admin@example.com",
          );
          if (!profile) throw new Error("journey profile missing after signup");
          expect(profile.privileges ?? []).toEqual([]);
          expect(profile.platformAdmin).toBe(false);
          expect(await bootstrapAuditsFor(ctx, profile._id)).toBe(0);
        },
      );
    });
  });

  test("verified trigger path promotes the signup-created profile exactly once", async () => {
    const ctx = await setupUsers();
    await withEnv({ VITE_ENV: "preview" }, async () => {
      await withAuthEnv(
        {
          ...JOURNEY_ENV,
          PLATFORM_ADMIN_EMAILS: "journey-promote@example.com",
        },
        async () => {
          // Real signup first: unverified, so the gate holds.
          const { res, body } = await signupViaHttp(
            ctx,
            "journey-promote@example.com",
            "Journey Promote",
          );
          expect(res.status).toBe(200);
          expect(body.user?.emailVerified).toBe(false);
          if (!body.user) throw new Error("signup response missing user");
          const baUserId = body.user.id;
          const created = await profileByEmail(
            ctx,
            "journey-promote@example.com",
          );
          expect(created?.privileges ?? []).toEqual([]);

          // Mark the Better Auth row verified (the step no HTTP flow in this
          // repo can perform — see header), then drive the *actual* onCreate
          // trigger handler with the verified user document.
          await ctx.t.run(async (c) => {
            await c.runMutation(components.betterAuth.adapter.updateOne, {
              input: {
                model: "user",
                where: [{ field: "_id", value: baUserId }],
                update: { emailVerified: true },
              },
            });
          });
          const fireOnCreate = async () =>
            await ctx.t.mutation(internal.auth.onCreate, {
              model: "user",
              doc: {
                _id: baUserId,
                name: "Journey Promote",
                email: "journey-promote@example.com",
                emailVerified: true,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            });
          await fireOnCreate();
          const promoted = await profileByEmail(
            ctx,
            "journey-promote@example.com",
          );
          expect(promoted?._id).toBe(created?._id);
          expect(promoted?.privileges).toEqual([
            "platform.admin",
            "org.create",
          ]);
          expect(promoted?.platformAdmin).toBe(true);
          if (!promoted) throw new Error("promoted profile missing");
          expect(await bootstrapAuditsFor(ctx, promoted._id)).toBe(1);

          // Replay is idempotent: no duplicate grant audit.
          await fireOnCreate();
          expect(await bootstrapAuditsFor(ctx, promoted._id)).toBe(1);
        },
      );
    });
  });

  test("trigger-level insert: unverified allowlisted onCreate gets nothing, verified onCreate bootstraps", async () => {
    const ctx = await setupUsers();
    await withAuthEnv(
      {
        ...JOURNEY_ENV,
        PLATFORM_ADMIN_EMAILS:
          "trigger-unverified@example.com, trigger-verified@example.com",
      },
      async () => {
        const now = Date.now();
        await ctx.t.mutation(internal.auth.onCreate, {
          model: "user",
          doc: {
            _id: "trigger-unverified-auth",
            name: "Trigger Unverified",
            email: "trigger-unverified@example.com",
            emailVerified: false,
            createdAt: now,
            updatedAt: now,
          },
        });
        const unverifiedProfile = await profileByEmail(
          ctx,
          "trigger-unverified@example.com",
        );
        expect(unverifiedProfile?.privileges ?? []).toEqual([]);
        expect(unverifiedProfile?.platformAdmin).toBe(false);
        if (!unverifiedProfile) {
          throw new Error("unverified trigger profile missing");
        }
        expect(await bootstrapAuditsFor(ctx, unverifiedProfile._id)).toBe(0);

        await ctx.t.mutation(internal.auth.onCreate, {
          model: "user",
          doc: {
            _id: "trigger-verified-auth",
            name: "Trigger Verified",
            email: "trigger-verified@example.com",
            emailVerified: true,
            createdAt: now,
            updatedAt: now,
          },
        });
        const verifiedProfile = await profileByEmail(
          ctx,
          "trigger-verified@example.com",
        );
        expect(verifiedProfile?.privileges).toEqual([
          "platform.admin",
          "org.create",
        ]);
        expect(verifiedProfile?.platformAdmin).toBe(true);
        if (!verifiedProfile)
          throw new Error("verified trigger profile missing");
        expect(await bootstrapAuditsFor(ctx, verifiedProfile._id)).toBe(1);
      },
    );
  });
});
