import migrationsComponent from "@convex-dev/migrations/test";
import presenceComponent from "@convex-dev/presence/test";
import rateLimiterComponent from "@convex-dev/rate-limiter/test";
import resendComponent from "@convex-dev/resend/test";
import workpoolComponent from "@convex-dev/workpool/test";
import { convexTest } from "convex-test";
import { components } from "../convex/_generated/api";
import betterAuthSchema from "../convex/betterAuth/schema";
import { moderationWorkpool } from "../convex/content/service/moderationWorkpool";
import schema from "../convex/schema";
import { webhookWorkpool } from "../convex/webhooks/service/webhookWorkpool";
import { installDeterministicTestEnvDefaults } from "./testEnv";

export { withFakeClock } from "./clockHelper";

const convexModules = import.meta.glob("../convex/**/*.{ts,tsx}");
const betterAuthModules = import.meta.glob(
  "../convex/betterAuth/**/*.{ts,tsx}",
);

// Unit tests drive moderation and webhook actions deterministically through
// test/moderationHelper.ts and test/webhookHelper.ts; keep background Workpool
// loops from claiming the same work concurrently. Dedicated Workpool
// integration tests opt back in.
moderationWorkpool.options.maxParallelism = 0;
webhookWorkpool.options.maxParallelism = 0;

// Fail-closed default: strip any developer/deployment moderation bypass,
// provider key, allowlist, or deployment flag inherited from the shell before
// installing deterministic test defaults. Tests opt in explicitly through
// ./testEnv (withUnmoderatedText / enableUnmoderatedTextForTests / withEnv).
installDeterministicTestEnvDefaults();

export async function flushScheduledFunctions(t: {
  finishAllScheduledFunctions: (advanceTimers: () => void) => Promise<void>;
}) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await t.finishAllScheduledFunctions(() => {});
}

export type TestSetup = Awaited<ReturnType<typeof setupUsers>>;
export type TestConvex = TestSetup["t"];
export type TestActor = ReturnType<TestConvex["withIdentity"]>;

// Legacy subject aliases ("1"/"2"/"3") map to the generated Better Auth user
// ids assigned to the three seeded profiles in setupUsers().
const testSubjectAliases = new WeakMap<object, Record<string, string>>();

export function resolveTestSubject(t: object, subject: string): string {
  return testSubjectAliases.get(t)?.[subject] ?? subject;
}

export async function createBetterAuthUser(
  t: TestConvex,
  data: {
    name: string;
    email: string;
    emailVerified?: boolean;
    role?: string;
  },
): Promise<string> {
  return await t.run(async (ctx) => {
    const user = await ctx.runMutation(components.betterAuth.adapter.create, {
      input: {
        model: "user",
        data: {
          name: data.name,
          email: data.email,
          emailVerified: data.emailVerified ?? true,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          ...(data.role ? { role: data.role } : {}),
        },
      },
    });
    return (user as { _id: string })._id;
  });
}

/**
 * Create a fresh Convex test instance seeded with three Better Auth users and
 * matching profiles: Harley (no privileges), Aera (platform admin), and Maker
 * (org creator).
 * @returns The test instance, per-user actor views, and seeded profile/auth ids.
 */
export async function setupUsers() {
  const t = convexTest({
    schema,
    modules: convexModules,
    transactionLimits: true,
  });
  presenceComponent.register(t);
  rateLimiterComponent.register(t);
  migrationsComponent.register(t);
  resendComponent.register(t);
  workpoolComponent.register(t, "moderationWorkpool");
  workpoolComponent.register(t, "webhookWorkpool");
  t.registerComponent("betterAuth", betterAuthSchema, betterAuthModules);

  // Create matching Better Auth users first: invitation acceptance and ban
  // mirroring fail closed without a verified Better Auth account.
  const harleyAuthId = await createBetterAuthUser(t, {
    name: "Harley",
    email: "delivered+harley@resend.dev",
  });
  const aeraAuthId = await createBetterAuthUser(t, {
    name: "Aera",
    email: "delivered+aera@resend.dev",
  });
  const makerAuthId = await createBetterAuthUser(t, {
    name: "Maker",
    email: "delivered+maker@resend.dev",
  });

  // Create initial users directly in the rebuilt profile table.
  const { harleyId, aeraId, makerId } = await t.run(async (ctx) => {
    const harleyId = await ctx.db.insert("userProfile", {
      userId: harleyAuthId,
      email: "delivered+harley@resend.dev",
      name: "Harley",
      privileges: [],
      platformAdmin: false,
      accountStatus: "active",
    });

    const aeraId = await ctx.db.insert("userProfile", {
      userId: aeraAuthId,
      email: "delivered+aera@resend.dev",
      name: "Aera",
      privileges: ["platform.admin", "org.create"],
      platformAdmin: true,
      accountStatus: "active",
    });

    const makerId = await ctx.db.insert("userProfile", {
      userId: makerAuthId,
      email: "delivered+maker@resend.dev",
      name: "Maker",
      privileges: ["org.create"],
      platformAdmin: false,
      accountStatus: "active",
    });

    return { harleyId, aeraId, makerId };
  });

  testSubjectAliases.set(t, {
    "1": harleyAuthId,
    "2": aeraAuthId,
    "3": makerAuthId,
  });

  const tHarley = t.withIdentity({ subject: harleyAuthId, name: "Harley" });
  const tAera = t.withIdentity({ subject: aeraAuthId, name: "Aera" });
  const tMaker = t.withIdentity({ subject: makerAuthId, name: "Maker" });

  return {
    t,
    tHarley,
    tAera,
    tMaker,
    makerId,
    harleyId,
    aeraId,
    harleyAuthId,
    aeraAuthId,
    makerAuthId,
  };
}
