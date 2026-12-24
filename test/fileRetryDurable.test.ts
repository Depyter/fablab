import { beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({
  create: vi.fn(),
}));

vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const DURABLE_ENV = {
  OPENAI_API_KEY: "test-key",
  ALLOW_UNMODERATED_TEXT: undefined,
  ALLOW_UNMODERATED_FILES: undefined,
} as const;

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
]);

function moderationResponse(
  entries: Array<{
    flagged: boolean;
    categories?: Record<string, boolean>;
  }>,
) {
  return {
    results: entries.map((entry) => ({
      flagged: entry.flagged,
      categories: entry.categories ?? {},
    })),
  };
}

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function storeBlob(ctx: Ctx, bytes: Uint8Array, type: string) {
  return await ctx.t.run((c) =>
    c.storage.store(
      new Blob([bytes.slice().buffer], {
        type,
      }),
    ),
  );
}

async function tasksForTarget(
  ctx: Ctx,
  fileId: Id<"fileRecords">,
): Promise<Array<Doc<"moderationTasks">>> {
  const rows = await ctx.t.run((c) =>
    c.db
      .query("moderationTasks")
      .withIndex("by_target_status", (q) =>
        q.eq("targetType", "fileRecord").eq("targetId", fileId),
      )
      .collect(),
  );
  return rows.sort((a, b) => a._creationTime - b._creationTime);
}

async function getFile(ctx: Ctx, fileId: Id<"fileRecords">) {
  return await ctx.t.run((c) => c.db.get("fileRecords", fileId));
}

async function blobExists(ctx: Ctx, storageId: Id<"_storage">) {
  return await ctx.t.run(
    async (c) => (await c.storage.get(storageId)) !== null,
  );
}

async function scheduledFileWorkerArgs(ctx: Ctx): Promise<
  Array<{
    fileId?: string;
    taskId?: string;
  }>
> {
  return await ctx.t.run(async (c) => {
    const jobs = await c.db.system.query("_scheduled_functions").collect();
    return jobs
      .filter((job) => String(job.name).includes("moderateFileRecord"))
      .map((job) => {
        const args = (
          job as unknown as { args?: Array<Record<string, unknown>> }
        ).args;
        return {
          fileId:
            typeof args?.[0]?.fileId === "string" ? args[0].fileId : undefined,
          taskId:
            typeof args?.[0]?.taskId === "string" ? args[0].taskId : undefined,
        };
      });
  });
}

describe("retryFileModeration durable task state machine", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  test("retry supersedes old failed task, creates durable pointer/task, and worker completes it", async () => {
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Retry Durable Org");
      const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
      const { fileId, oldTaskId } = await ctx.t.run(async (c) => {
        const fileId = await c.db.insert("fileRecords", {
          organizationId,
          storageId,
          originalName: "retry-durable.png",
          mimeType: "image/png",
          status: "pending",
          moderationStatus: "failed",
          moderationCategories: "moderation-unavailable",
          moderatedAt: Date.now() - 1_000,
          uploadedBy: ctx.makerId,
        });
        const oldTaskId = await c.db.insert("moderationTasks", {
          organizationId,
          targetType: "fileRecord",
          targetId: fileId,
          texts: [],
          status: "failed",
          attempts: 3,
          nextAttemptAt: 0,
          categories: "moderation-unavailable",
          lastError: "old provider failure",
        });
        await c.db.patch("fileRecords", fileId, {
          moderationTaskId: oldTaskId,
        });
        return { fileId, oldTaskId };
      });

      const result = await ctx.tMaker.mutation(
        api.filesGateway.admin.retryFileModeration,
        { organizationId, fileId },
      );
      expect(result).toEqual({ fileId, scheduled: true });

      const tasks = await tasksForTarget(ctx, fileId);
      expect(tasks).toHaveLength(2);
      const oldTask = tasks.find((task) => task._id === oldTaskId);
      const newTask = tasks.find((task) => task._id !== oldTaskId);
      expect(oldTask).toMatchObject({
        status: "superseded",
        texts: [],
      });
      expect(oldTask?.leaseUntil).toBeUndefined();
      expect(oldTask?.lastError).toBeUndefined();
      expect(newTask).toMatchObject({
        organizationId,
        targetType: "fileRecord",
        targetId: fileId,
        texts: [],
        status: "pending",
        attempts: 0,
      });
      if (!newTask) throw new Error("missing retry task");

      const recordAfterRetry = await getFile(ctx, fileId);
      expect(recordAfterRetry).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: newTask._id,
      });
      expect(recordAfterRetry?.moderatedAt).toBeUndefined();
      expect(recordAfterRetry?.moderationCategories).toBeUndefined();

      const workerArgs = await scheduledFileWorkerArgs(ctx);
      expect(workerArgs).toHaveLength(1);
      expect(workerArgs[0]).toEqual({
        fileId,
        taskId: newTask._id,
      });

      openaiMock.create.mockResolvedValue(
        moderationResponse([
          { flagged: false },
          { flagged: false, categories: { violence: false } },
        ]),
      );
      await flushScheduledFunctions(ctx.t);
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      expect(await getFile(ctx, fileId)).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: newTask._id,
      });
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: newTask._id,
        }),
      ).toMatchObject({ status: "clean", texts: [] });
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: oldTaskId,
        }),
      ).toMatchObject({ status: "superseded", texts: [] });
    });
  });

  test("retry rejects an active task lease, then supersedes the pending task once the lease expires", async () => {
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Retry Lease Org");
      const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
      const { fileId, taskId } = await ctx.t.run(async (c) => {
        const fileId = await c.db.insert("fileRecords", {
          organizationId,
          storageId,
          originalName: "leased.png",
          mimeType: "image/png",
          status: "pending",
          moderationStatus: "pending",
          uploadedBy: ctx.makerId,
        });
        const taskId = await c.db.insert("moderationTasks", {
          organizationId,
          targetType: "fileRecord",
          targetId: fileId,
          texts: [],
          status: "pending",
          attempts: 0,
          nextAttemptAt: 0,
        });
        await c.db.patch("fileRecords", fileId, { moderationTaskId: taskId });
        return { fileId, taskId };
      });

      const claim = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        {
          taskId,
          now: Date.now(),
          leaseMs: 60_000,
        },
      );
      expect(claim.claimed).toBe(true);

      await expect(
        ctx.tMaker.mutation(api.filesGateway.admin.retryFileModeration, {
          organizationId,
          fileId,
        }),
      ).rejects.toThrow(/currently leased/i);
      expect(await getFile(ctx, fileId)).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: taskId,
      });
      const rejectedTasks = await tasksForTarget(ctx, fileId);
      expect(rejectedTasks).toHaveLength(1);
      expect(rejectedTasks[0]).toMatchObject({ status: "pending" });

      // Expire the lease: retry supersedes the old pending task and creates a
      // fresh durable task with a new pointer.
      await ctx.t.run((c) =>
        c.db.patch("moderationTasks", taskId, { leaseUntil: Date.now() - 1 }),
      );
      await expect(
        ctx.tMaker.mutation(api.filesGateway.admin.retryFileModeration, {
          organizationId,
          fileId,
        }),
      ).resolves.toEqual({ fileId, scheduled: true });

      const tasksAfterRetry = await tasksForTarget(ctx, fileId);
      expect(tasksAfterRetry).toHaveLength(2);
      const oldTask = tasksAfterRetry.find((task) => task._id === taskId);
      const newTask = tasksAfterRetry.find((task) => task._id !== taskId);
      if (!newTask) throw new Error("missing replacement task");
      expect(oldTask).toMatchObject({ status: "superseded", texts: [] });
      expect(oldTask?.leaseUntil).toBeUndefined();
      expect(newTask).toMatchObject({ status: "pending", attempts: 0 });
      expect(await getFile(ctx, fileId)).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: newTask._id,
      });

      // A stale worker for the superseded task cannot claim or call provider.
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId,
        taskId,
      });
      expect(openaiMock.create).not.toHaveBeenCalled();
      expect(
        await ctx.t.run((c) => c.db.get("moderationTasks", taskId)),
      ).toMatchObject({ status: "superseded" });
      expect(
        await ctx.t.run((c) => c.db.get("moderationTasks", newTask._id)),
      ).toMatchObject({ status: "pending" });

      openaiMock.create.mockResolvedValue(
        moderationResponse([
          { flagged: false },
          { flagged: false, categories: { violence: false } },
        ]),
      );
      await flushScheduledFunctions(ctx.t);
      expect(await getFile(ctx, fileId)).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: newTask._id,
      });
    });
  });

  test("stale legacy retry without taskId cannot overwrite a durable retry task", async () => {
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Retry Legacy Race Org");
      const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
      const fileId = await ctx.t.run((c) =>
        c.db.insert("fileRecords", {
          organizationId,
          storageId,
          originalName: "legacy-race.png",
          mimeType: "image/png",
          status: "pending",
          moderationStatus: "pending",
          uploadedBy: ctx.makerId,
        }),
      );

      let releaseProvider!: () => void;
      let markProviderStarted!: () => void;
      const providerGate = new Promise<void>((resolve) => {
        releaseProvider = resolve;
      });
      const providerStarted = new Promise<void>((resolve) => {
        markProviderStarted = resolve;
      });
      openaiMock.create.mockImplementationOnce(async () => {
        markProviderStarted();
        await providerGate;
        return moderationResponse([
          { flagged: true, categories: { violence: true } },
          { flagged: true, categories: { violence: true } },
        ]);
      });

      const legacyRun = ctx.t.action(
        internal.filesGateway.files.moderateFileRecord,
        { fileId },
      );
      await providerStarted;

      // While the legacy attempt is in flight, staff retry creates the
      // durable task and pointer.
      await expect(
        ctx.tMaker.mutation(api.filesGateway.admin.retryFileModeration, {
          organizationId,
          fileId,
        }),
      ).resolves.toEqual({ fileId, scheduled: true });
      const tasks = await tasksForTarget(ctx, fileId);
      expect(tasks).toHaveLength(1);
      const durableTask = tasks[0];
      if (!durableTask) throw new Error("missing durable retry task");
      expect(durableTask).toMatchObject({
        organizationId,
        targetType: "fileRecord",
        targetId: fileId,
        status: "pending",
      });
      expect(await getFile(ctx, fileId)).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: durableTask._id,
      });

      // Let the legacy attempt finish with a flagged verdict; it must not
      // overwrite the pending durable task or delete the blob.
      releaseProvider();
      await legacyRun;
      const recordAfterLegacy = await getFile(ctx, fileId);
      expect(recordAfterLegacy).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: durableTask._id,
      });
      expect(recordAfterLegacy?.moderatedAt).toBeUndefined();
      expect(recordAfterLegacy?.moderationCategories).toBeUndefined();
      expect(await blobExists(ctx, storageId)).toBe(true);
      expect(
        await ctx.t.run((c) => c.db.get("moderationTasks", durableTask._id)),
      ).toMatchObject({ status: "pending" });

      openaiMock.create.mockResolvedValue(
        moderationResponse([
          { flagged: false },
          { flagged: false, categories: { violence: false } },
        ]),
      );
      await flushScheduledFunctions(ctx.t);
      expect(await getFile(ctx, fileId)).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: durableTask._id,
      });
      expect(await blobExists(ctx, storageId)).toBe(true);
    });
  });

  test("retry without a provider key enqueues a durable task whose worker settles skipped", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Retry No Key Org");
    const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
    const fileId = await ctx.t.run((c) =>
      c.db.insert("fileRecords", {
        organizationId,
        storageId,
        originalName: "no-key.png",
        mimeType: "image/png",
        status: "pending",
        moderationStatus: "skipped",
        uploadedBy: ctx.makerId,
      }),
    );

    await withEnv(
      {
        OPENAI_API_KEY: undefined,
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        await expect(
          ctx.tMaker.mutation(api.filesGateway.admin.retryFileModeration, {
            organizationId,
            fileId,
          }),
        ).resolves.toEqual({ fileId, scheduled: true });
        const tasks = await tasksForTarget(ctx, fileId);
        expect(tasks).toHaveLength(1);
        const task = tasks[0];
        if (!task) throw new Error("missing no-key retry task");
        expect(await getFile(ctx, fileId)).toMatchObject({
          moderationStatus: "pending",
          moderationTaskId: task._id,
        });

        await flushScheduledFunctions(ctx.t);
        expect(openaiMock.create).not.toHaveBeenCalled();
        expect(
          await ctx.t.query(
            internal.content.moderationQueue.getModerationTask,
            { taskId: task._id },
          ),
        ).toMatchObject({ status: "skipped", texts: [] });
        expect(await getFile(ctx, fileId)).toMatchObject({
          moderationStatus: "skipped",
          moderationTaskId: task._id,
        });
      },
    );
  });
});
