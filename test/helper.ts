// biome-ignore-all lint/style/noNonNullAssertion: Biome cannot infer properly that asserted values exist.
import rateLimiterComponent from "@convex-dev/rate-limiter/test";
import resendComponent from "@convex-dev/resend/test";
import { convexTest } from "convex-test";
import betterAuthSchema from "../convex/betterAuth/schema";
import schema from "../convex/schema";

const betterAuthModules = import.meta.glob(
  "../convex/betterAuth/**/*.{ts,tsx}",
);

process.env.RESEND_TEST_MODE = "true";
process.env.RESEND_API_KEY ??= "test-api-key";
process.env.DISABLE_SCHEDULED_EMAILS = "true";
// Existing fixtures stay unaffected by text moderation. Queue tests explicitly
// unset this flag and never use a developer OPENAI_API_KEY.
process.env.ALLOW_UNMODERATED_TEXT = "true";
delete process.env.OPENAI_API_KEY;

export async function flushScheduledFunctions(t: {
  finishAllScheduledFunctions: (advanceTimers: () => void) => Promise<void>;
}) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await t.finishAllScheduledFunctions(() => {});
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

  // Create initial users directly in the rebuilt profile table.
  const makerId = await t.run(async (ctx) => {
    await ctx.db.insert("userProfile", {
      userId: "1",
      email: "delivered+harley@resend.dev",
      name: "Harley",
      privileges: [],
      accountStatus: "active",
    });

    await ctx.db.insert("userProfile", {
      userId: "2",
      email: "delivered+aera@resend.dev",
      name: "Aera",
      privileges: ["platform.admin", "org.create"],
      accountStatus: "active",
    });

    return await ctx.db.insert("userProfile", {
      userId: "3",
      email: "delivered+maker@resend.dev",
      name: "Maker",
      privileges: ["org.create"],
      accountStatus: "active",
    });
  });

  const tHarley = t.withIdentity({ subject: "1", name: "Harley" });
  const tAera = t.withIdentity({ subject: "2", name: "Aera" });
  const tMaker = t.withIdentity({ subject: "3", name: "Maker" });

  return { t, tHarley, tAera, tMaker, makerId };
}
