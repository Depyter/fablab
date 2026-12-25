import rateLimiterComponent from "@convex-dev/rate-limiter/test";
import resendComponent from "@convex-dev/resend/test";
import { convexTest } from "convex-test";
import { components } from "../convex/_generated/api";
import betterAuthSchema from "../convex/betterAuth/schema";
import schema from "../convex/schema";
import { setWebhookDeliveryEgressForTests } from "../convex/webhooks/service/delivery";
import { sanitizeInheritedTestEnvironment } from "./testEnv";

const betterAuthModules = import.meta.glob(
  "../convex/betterAuth/**/*.{ts,tsx}",
);

// Fail-closed default: strip any developer/deployment moderation bypass,
// provider key, allowlist, or deployment flag inherited from the shell before
// installing deterministic test defaults. Tests opt in explicitly through
// ./testEnv (enableUnmoderatedTextForTests / withEnv).
sanitizeInheritedTestEnvironment();

process.env.RESEND_TEST_MODE = "true";
process.env.RESEND_API_KEY = "test-api-key";
if (!process.env.BETTER_AUTH_SECRET) {
  process.env.BETTER_AUTH_SECRET = "test-secret-0123456789abcdefghijklmnop";
}
process.env.DISABLE_SCHEDULED_EMAILS = "true";

// Explicit deterministic webhook egress resolver for the test harness only.
// Production resolver selection in convex/webhooks/service/delivery.ts never
// consults NODE_ENV/VITEST; suites that mock global fetch install this in the
// test process so egress URL/address validation still runs without real DNS.
export const TEST_EGRESS_RESOLVED_ADDRESS = "93.184.216.34";

export function installDeterministicWebhookEgressForTests(): void {
  setWebhookDeliveryEgressForTests({
    resolver: {
      resolve: async () => [TEST_EGRESS_RESOLVED_ADDRESS],
    },
  });
}

installDeterministicWebhookEgressForTests();

export async function flushScheduledFunctions(t: {
  finishAllScheduledFunctions: (advanceTimers: () => void) => Promise<void>;
}) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await t.finishAllScheduledFunctions(() => {});
}

type TestConvex = Awaited<ReturnType<typeof setupUsers>>["t"];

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
 *
 * @returns Three users: Harley (Client), Aera (Admin) and Maker (Maker).
 */
export async function setupUsers() {
  const t = convexTest(schema, import.meta.glob("../convex/**/*.{ts,tsx}"));
  rateLimiterComponent.register(t);
  resendComponent.register(t);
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
