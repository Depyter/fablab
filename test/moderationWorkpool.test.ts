import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { moderationWorkpool } from "../convex/content/service/moderationWorkpool";
import { createOrg, moderationResponse } from "./fixtures";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

const QUEUE_ENV = {
  OPENAI_API_KEY: "test-key",
  ALLOW_UNMODERATED_TEXT: undefined,
  ALLOW_UNMODERATED_FILES: undefined,
} as const;

afterEach(async () => {
  moderationWorkpool.options.maxParallelism = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  openaiMock.create.mockReset();
});

describe("moderation Workpool integration", () => {
  test("enqueued moderation runs through the Workpool loop and completes clean", async () => {
    await withEnv(QUEUE_ENV, async () => {
      moderationWorkpool.options.maxParallelism = 5;
      const ctx = await setupUsers();
      const org = await createOrg(ctx, "Workpool Clean Org");
      openaiMock.create.mockImplementation(
        async (request: { input: unknown[] }) =>
          moderationResponse(request.input.map(() => ({ flagged: false }))),
      );
      vi.useFakeTimers();

      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId: org,
          name: "Workpool Resource",
          category: "machine",
          type: "laser",
          description: "workpool clean",
          quantityTotal: 1,
        },
      );
      await ctx.t.finishAllScheduledFunctions(vi.runAllTimers);

      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      expect(
        await ctx.t.run((c) => c.db.get("catalogResources", resourceId)),
      ).toMatchObject({ moderationStatus: "clean" });
      const task = await ctx.t.run((c) =>
        c.db
          .query("moderationTasks")
          .withIndex("by_target_status", (q) =>
            q.eq("targetType", "catalogResource").eq("targetId", resourceId),
          )
          .first(),
      );
      expect(task).toMatchObject({ status: "clean", texts: [], attempts: 0 });
    });
  });

  test("Workpool retries transient failures and dead-letters permanent failures", async () => {
    await withEnv(QUEUE_ENV, async () => {
      moderationWorkpool.options.maxParallelism = 5;
      const ctx = await setupUsers();
      const org = await createOrg(ctx, "Workpool Retry Org");
      openaiMock.create.mockRejectedValue(
        Object.assign(new Error("provider busy"), { status: 503 }),
      );
      vi.useFakeTimers();

      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId: org,
          name: "Workpool Retry Resource",
          category: "machine",
          type: "laser",
          description: "workpool retry",
          quantityTotal: 1,
        },
      );
      await ctx.t.finishAllScheduledFunctions(vi.runAllTimers);

      expect(openaiMock.create).toHaveBeenCalledTimes(3);
      expect(
        await ctx.t.run((c) => c.db.get("catalogResources", resourceId)),
      ).toMatchObject({ moderationStatus: "failed" });
      const task = await ctx.t.run((c) =>
        c.db
          .query("moderationTasks")
          .withIndex("by_target_status", (q) =>
            q.eq("targetType", "catalogResource").eq("targetId", resourceId),
          )
          .first(),
      );
      expect(task).toMatchObject({
        status: "failed",
        attempts: 3,
        texts: [],
        lastError: "OpenAI moderation request failed with status 503",
      });
    });
  });

  test("permanent provider errors skip retries", async () => {
    await withEnv(QUEUE_ENV, async () => {
      moderationWorkpool.options.maxParallelism = 5;
      const ctx = await setupUsers();
      const org = await createOrg(ctx, "Workpool Permanent Org");
      openaiMock.create.mockRejectedValue(
        Object.assign(new Error("bad request"), { status: 400 }),
      );
      vi.useFakeTimers();

      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId: org,
          name: "Workpool Permanent Resource",
          category: "machine",
          type: "laser",
          description: "workpool permanent",
          quantityTotal: 1,
        },
      );
      await ctx.t.finishAllScheduledFunctions(vi.runAllTimers);

      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      expect(
        await ctx.t.run((c) => c.db.get("catalogResources", resourceId)),
      ).toMatchObject({ moderationStatus: "failed" });
      const task = await ctx.t.run((c) =>
        c.db
          .query("moderationTasks")
          .withIndex("by_target_status", (q) =>
            q.eq("targetType", "catalogResource").eq("targetId", resourceId),
          )
          .first(),
      );
      expect(task).toMatchObject({
        status: "failed",
        attempts: 1,
        lastError: "OpenAI moderation request failed with status 400",
      });
    });
  });
});
