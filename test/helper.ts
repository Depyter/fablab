// biome-ignore-all lint/style/noNonNullAssertion: Biome cannot infer properly that asserted values exist.
import rateLimiterComponent from "@convex-dev/rate-limiter/test";
import resendComponent from "@convex-dev/resend/test";
import { convexTest } from "convex-test";
import { api, internal } from "../convex/_generated/api";
import betterAuthSchema from "../convex/betterAuth/schema";
import schema from "../convex/schema";

const betterAuthModules = import.meta.glob(
  "../convex/betterAuth/**/*.{ts,tsx}",
);

process.env.RESEND_TEST_MODE = "true";
process.env.RESEND_API_KEY ??= "test-api-key";
process.env.DISABLE_SCHEDULED_EMAILS = "true";

export async function flushScheduledFunctions(t: {
  finishAllScheduledFunctions: (advanceTimers: () => void) => Promise<void>;
}) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await t.finishAllScheduledFunctions(() => {});
}

/**
 *
 * @returns Two users, Harley (Client) and Aera (Admin) roles.
 */
export async function setupUsers() {
  const t = convexTest(schema, import.meta.glob("../convex/**/*.{ts,tsx}"));
  rateLimiterComponent.register(t);
  resendComponent.register(t);
  t.registerComponent("betterAuth", betterAuthSchema, betterAuthModules);

  // Create Initial Users for mock
  await t.mutation(internal.users.createUserProfile, {
    userId: "1",
    email: "delivered+harley@resend.dev",
    name: "Harley",
  });

  await t.mutation(internal.users.createAdmin, {
    userId: "2",
    email: "delivered+aera@resend.dev",
    name: "Aera",
  });

  await t.mutation(internal.users.createMaker, {
    userId: "3",
    email: "delivered+maker@resend.dev",
    name: "Maker",
  });

  const tHarley = t.withIdentity({ subject: "1", name: "Harley" });
  const tAera = t.withIdentity({ subject: "2", name: "Aera" });
  const tMaker = t.withIdentity({ subject: "3", name: "Maker" });

  const makerId = await t.run(async (ctx) => {
    const maker = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) => q.eq("userId", "3"))
      .first();
    return maker!._id;
  });

  return { t, tHarley, tAera, tMaker, makerId };
}

export async function setupProject() {
  const { t, tHarley, tAera, makerId } = await setupUsers();

  await tAera.mutation(api.services.mutate.addService, {
    name: "3d printing",
    images: [],
    samples: [],
    serviceCategory: {
      type: "FABRICATION",
      materials: [],
      setupFee: 1,
      unitName: "hour",
      timeRate: 2,
    },
    requirements: ["design", "model"],
    fileTypes: [],
    description: "std to 3d printed model",
    status: "Available",
  });

  const serviceId = await t.run(async (ctx) => {
    const service = await ctx.db.query("services").first();

    return service!._id;
  });
  const now = Date.now();

  const { projectId, roomId, threadId } = await tHarley.mutation(
    api.projects.mutate.createProject,
    {
      name: "test",
      pricing: "UP",
      description: "hello",
      fulfillmentMode: "self-service",
      material: "provide-own",
      files: [],
      service: serviceId,
      notes: "pls na",
      booking: {
        startTime: now + 1000 * 60 * 60,
        endTime: now + 1000 * 60 * 60 * 2,
        date: now + 1000 * 60 * 60 * 24,
      },
    },
  );

  await flushScheduledFunctions(t);

  return {
    t,
    tHarley,
    tAera,
    makerId,
    serviceId,
    projectId,
    roomId,
    threadId,
  };
}
