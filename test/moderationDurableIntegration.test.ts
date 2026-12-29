import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { isFileEligible } from "../convex/filesGateway/moderationPolicy";
import { isModerationVisible } from "../convex/lib/moderationState";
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

function requireRow<T>(row: T | null | undefined, label: string): T {
  if (row === null || row === undefined) {
    throw new Error(`Missing ${label}`);
  }
  return row;
}

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function tasksForTarget(
  ctx: Ctx,
  targetType: Doc<"moderationTasks">["targetType"],
  targetId: string,
): Promise<Array<Doc<"moderationTasks">>> {
  const rows = await ctx.t.run((c) =>
    c.db
      .query("moderationTasks")
      .withIndex("by_target_status", (q) =>
        q.eq("targetType", targetType).eq("targetId", targetId),
      )
      .collect(),
  );
  return rows.sort((a, b) => a._creationTime - b._creationTime);
}

async function scheduledJobNames(ctx: Ctx): Promise<string[]> {
  return await ctx.t.run(async (c) => {
    const jobs = await c.db.system.query("_scheduled_functions").collect();
    return jobs.map((job) => String(job.name));
  });
}

async function storeBlob(ctx: Ctx, bytes: Uint8Array | string, type: string) {
  return await ctx.t.run((c) =>
    c.storage.store(
      new Blob([typeof bytes === "string" ? bytes : bytes.slice().buffer], {
        type,
      }),
    ),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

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

async function createChat(ctx: Ctx, orgName: string) {
  const organizationId = await createOrg(ctx, orgName);
  const { conversationId } = await ctx.tMaker.mutation(
    api.comms.chat.createConversation,
    { organizationId, title: "Durable Moderation Chat" },
  );
  const { threadId } = await ctx.tMaker.mutation(api.comms.chat.createThread, {
    organizationId,
    conversationId,
    title: "Durable Moderation Thread",
  });
  return { organizationId, conversationId, threadId };
}

describe("durable moderation integration: production chat send path", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("sendMessage creates a shared queue task, hides until generic worker cleans it, and purge clears pointer", async () => {
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const { organizationId, conversationId, threadId } = await createChat(
        ctx,
        "Durable Chat Queue Org",
      );
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => moderationResponse([{ flagged: false }]),
        } as Response;
      }) as typeof fetch;

      const sent = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content: "durable chat message",
      });
      const message = requireRow(
        await ctx.t.run((c) => c.db.get("commsMessages", sent.messageId)),
        "sent message",
      );
      const tasks = await tasksForTarget(ctx, "commsMessage", sent.messageId);
      expect(tasks).toHaveLength(1);
      const task = requireRow(tasks[0], "chat moderation task");
      expect(task).toMatchObject({
        organizationId,
        targetType: "commsMessage",
        targetId: sent.messageId,
        texts: ["durable chat message"],
        status: "pending",
        attempts: 0,
      });
      expect(message).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: task._id,
      });
      const jobNames = await scheduledJobNames(ctx);
      expect(
        jobNames.some((name) => name.includes("processModerationTask")),
      ).toBe(true);
      expect(jobNames.some((name) => name.includes("moderateMessage"))).toBe(
        false,
      );

      // Fail-closed DTO: pending content is hidden.
      const hidden = await ctx.tMaker.query(api.comms.chat.listMessages, {
        organizationId,
        threadId,
        limit: 100,
      });
      expect(hidden.find((row) => row._id === sent.messageId)).toMatchObject({
        content: "",
        moderationStatus: "pending",
      });

      await flushScheduledFunctions(ctx.t);
      expect(fetchCalls).toBe(1);
      const cleanMessage = requireRow(
        await ctx.t.run((c) => c.db.get("commsMessages", sent.messageId)),
        "clean message",
      );
      expect(cleanMessage).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: task._id,
      });
      const cleanTask = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task._id,
        }),
        "clean task",
      );
      expect(cleanTask).toMatchObject({
        status: "clean",
        texts: [],
        attempts: 0,
      });
      expect(cleanTask.leaseUntil).toBeUndefined();
      const visible = await ctx.tMaker.query(api.comms.chat.listMessages, {
        organizationId,
        threadId,
        limit: 100,
      });
      expect(visible.find((row) => row._id === sent.messageId)).toMatchObject({
        content: "durable chat message",
        moderationStatus: "clean",
      });

      await new Promise((resolve) => setTimeout(resolve, 5));
      await ctx.t.mutation(
        internal.content.moderationQueue.purgeModerationTasks,
        { maxAgeMs: 0, limit: 100 },
      );
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task._id,
        }),
      ).toBeNull();
      expect(
        (await ctx.t.run((c) => c.db.get("commsMessages", sent.messageId)))
          ?.moderationTaskId,
      ).toBeUndefined();
    });
  });

  test("chat task lease exclusivity, retry backoff, terminal failed, and stale internal action", async () => {
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const { organizationId, conversationId, threadId } = await createChat(
        ctx,
        "Durable Chat Retry Org",
      );
      const sent = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content: "lease managed chat",
      });
      const task = requireRow(
        requireRow(
          await tasksForTarget(ctx, "commsMessage", sent.messageId),
          "chat tasks",
        )[0],
        "chat task",
      );

      // Lease exclusivity and stale lease rejection on the production task.
      const claimNow = Date.now() + 1_000_000;
      const claim = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId: task._id, now: claimNow, leaseMs: 60_000 },
      );
      if (!claim.claimed) throw new Error("expected initial claim");
      expect(
        await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: task._id, now: claimNow + 1_000, leaseMs: 60_000 },
        ),
      ).toEqual({ claimed: false });
      await expect(
        ctx.t.mutation(
          internal.content.moderationQueue.applyModerationTaskResult,
          {
            taskId: task._id,
            flagged: false,
            categories: "",
            leaseUntil: claim.leaseUntil - 1,
          },
        ),
      ).rejects.toThrow(/stale/);

      const beforeFirst = Date.now();
      expect(
        await ctx.t.mutation(
          internal.content.moderationQueue.recordModerationFailure,
          {
            taskId: task._id,
            error: "provider 503",
            leaseUntil: claim.leaseUntil,
          },
        ),
      ).toEqual({ attempts: 1, status: "pending" });
      let taskAfter = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task._id,
        }),
        "task after first failure",
      );
      expect(taskAfter).toMatchObject({
        status: "pending",
        attempts: 1,
      });
      expect(taskAfter.leaseUntil).toBeUndefined();
      expect(taskAfter.nextAttemptAt).toBeGreaterThanOrEqual(
        beforeFirst + 29_000,
      );

      const claim2 = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        {
          taskId: task._id,
          now: taskAfter.nextAttemptAt,
          leaseMs: 60_000,
        },
      );
      if (!claim2.claimed) throw new Error("expected second claim");
      const beforeSecond = Date.now();
      expect(
        await ctx.t.mutation(
          internal.content.moderationQueue.recordModerationFailure,
          {
            taskId: task._id,
            error: "provider 503",
            leaseUntil: claim2.leaseUntil,
          },
        ),
      ).toEqual({ attempts: 2, status: "pending" });
      taskAfter = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task._id,
        }),
        "task after second failure",
      );
      expect(taskAfter).toMatchObject({ status: "pending", attempts: 2 });
      expect(taskAfter.nextAttemptAt).toBeGreaterThanOrEqual(
        beforeSecond + 119_000,
      );

      const claim3 = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        {
          taskId: task._id,
          now: taskAfter.nextAttemptAt,
          leaseMs: 60_000,
        },
      );
      if (!claim3.claimed) throw new Error("expected third claim");
      expect(
        await ctx.t.mutation(
          internal.content.moderationQueue.recordModerationFailure,
          {
            taskId: task._id,
            error: "provider 503",
            leaseUntil: claim3.leaseUntil,
          },
        ),
      ).toEqual({ attempts: 3, status: "failed" });
      const failedTask = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task._id,
        }),
        "failed chat task",
      );
      expect(failedTask).toMatchObject({
        status: "failed",
        attempts: 3,
        texts: [],
      });
      expect(failedTask.leaseUntil).toBeUndefined();
      expect(
        await ctx.t.run((c) => c.db.get("commsMessages", sent.messageId)),
      ).toMatchObject({
        moderationStatus: "failed",
        moderationTaskId: task._id,
      });
      const failedList = await ctx.tMaker.query(api.comms.chat.listMessages, {
        organizationId,
        threadId,
        limit: 100,
      });
      expect(
        failedList.find((row) => row._id === sent.messageId),
      ).toMatchObject({
        content: "",
        moderationStatus: "failed",
      });

      // Stale internal action after a manual verdict must not overwrite it.
      const manualSent = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content: "manually flagged",
      });
      const manualTask = requireRow(
        requireRow(
          await tasksForTarget(ctx, "commsMessage", manualSent.messageId),
          "manual chat tasks",
        )[0],
        "manual chat task",
      );
      await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
        messageId: manualSent.messageId,
        status: "flagged",
        category: "violence",
      });
      let staleFetchCalls = 0;
      globalThis.fetch = (async () => {
        staleFetchCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => moderationResponse([{ flagged: false }]),
        } as Response;
      }) as typeof fetch;
      await expect(
        ctx.t.action(internal.content.moderationQueue.processModerationTask, {
          taskId: manualTask._id,
        }),
      ).resolves.toMatchObject({
        processed: true,
        status: "clean",
        applied: false,
      });
      expect(staleFetchCalls).toBe(1);
      expect(
        await ctx.t.run((c) => c.db.get("commsMessages", manualSent.messageId)),
      ).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "violence",
      });
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: manualTask._id,
        }),
      ).toMatchObject({ status: "clean", texts: [] });
    });
  });

  test("recordModerationFailure schedules retries from the injected now clock", async () => {
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const { organizationId, conversationId, threadId } = await createChat(
        ctx,
        "Durable Moderation Clock Org",
      );
      const sent = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content: "clock-injected moderation task",
      });
      const task = requireRow(
        requireRow(
          await tasksForTarget(ctx, "commsMessage", sent.messageId),
          "clock chat tasks",
        )[0],
        "clock chat task",
      );
      const claimNow = 1_800_000_000_000;
      const claim = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId: task._id, now: claimNow, leaseMs: 60_000 },
      );
      if (!claim.claimed) throw new Error("expected clock claim");
      const failureNow = claimNow + 5_000;
      await expect(
        ctx.t.mutation(
          internal.content.moderationQueue.recordModerationFailure,
          {
            taskId: task._id,
            error: "provider 503",
            leaseUntil: claim.leaseUntil,
            now: failureNow,
          },
        ),
      ).resolves.toEqual({ attempts: 1, status: "pending" });
      const after = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task._id,
        }),
        "clock task after failure",
      );
      // First retry delay is 30s from the injected failure clock, not wall time.
      expect(after.nextAttemptAt).toBe(failureNow + 30_000);
    });
  });

  test("ALLOW_UNMODERATED_TEXT bypass marks clean directly; missing key stays fail-closed without queued work", async () => {
    const ctx = await setupUsers();
    const { organizationId, conversationId, threadId } = await createChat(
      ctx,
      "Durable Chat Bypass Org",
    );

    await withEnv(
      { ALLOW_UNMODERATED_TEXT: "true", OPENAI_API_KEY: undefined },
      async () => {
        const sent = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
          organizationId,
          conversationId,
          threadId,
          content: "bypass chat",
        });
        const row = await ctx.t.run((c) =>
          c.db.get("commsMessages", sent.messageId),
        );
        expect(row?.moderationStatus).toBe("clean");
        expect(row?.moderationTaskId).toBeUndefined();
        expect(
          await tasksForTarget(ctx, "commsMessage", sent.messageId),
        ).toHaveLength(0);
        const jobs = await scheduledJobNames(ctx);
        expect(
          jobs.some((name) => name.includes("processModerationTask")),
        ).toBe(false);
        const listed = await ctx.tMaker.query(api.comms.chat.listMessages, {
          organizationId,
          threadId,
          limit: 100,
        });
        expect(listed.find((m) => m._id === sent.messageId)?.content).toBe(
          "bypass chat",
        );
      },
    );

    await withEnv(
      { ALLOW_UNMODERATED_TEXT: undefined, OPENAI_API_KEY: undefined },
      async () => {
        const sent = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
          organizationId,
          conversationId,
          threadId,
          content: "no key chat",
        });
        const row = await ctx.t.run((c) =>
          c.db.get("commsMessages", sent.messageId),
        );
        expect(row?.moderationStatus).toBe("failed");
        expect(row?.moderationTaskId).toBeUndefined();
        expect(isModerationVisible(row?.moderationStatus)).toBe(false);
        expect(
          await tasksForTarget(ctx, "commsMessage", sent.messageId),
        ).toHaveLength(0);
        const listed = await ctx.tMaker.query(api.comms.chat.listMessages, {
          organizationId,
          threadId,
          limit: 100,
        });
        expect(listed.find((m) => m._id === sent.messageId)).toMatchObject({
          content: "",
          moderationStatus: "failed",
        });
      },
    );
  });
});

describe("durable moderation integration: production file upload path", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  test("trackUpload creates a durable fileRecord task, hidden until dedicated worker cleans it, and purge clears pointer", async () => {
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Durable File Queue Org");
      const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
      openaiMock.create.mockResolvedValue(
        moderationResponse([
          { flagged: false },
          { flagged: false, categories: { violence: false } },
        ]),
      );
      const tracked = await ctx.tMaker.action(
        api.filesGateway.files.trackUpload,
        {
          originalName: "durable.png",
          upload: storageId,
          size: PNG_BYTES.length,
          type: "image/png",
        },
      );
      const fileId = tracked.fileId as Id<"fileRecords">;
      const record = requireRow(
        await ctx.t.run((c) => c.db.get("fileRecords", fileId)),
        "uploaded file",
      );
      const tasks = await tasksForTarget(ctx, "fileRecord", fileId);
      expect(tasks).toHaveLength(1);
      const task = requireRow(tasks[0], "file moderation task");
      expect(task).toMatchObject({
        organizationId: record.organizationId,
        targetType: "fileRecord",
        targetId: fileId,
        texts: [],
        status: "pending",
        attempts: 0,
      });
      expect(record).toMatchObject({
        organizationId,
        moderationStatus: "pending",
        moderationTaskId: task._id,
      });
      expect(isFileEligible(record)).toBe(false);
      expect(
        (await scheduledJobNames(ctx)).some((name) =>
          name.includes("moderateFileRecord"),
        ),
      ).toBe(true);

      await expect(
        ctx.tMaker.query(api.filesGateway.files.getFileUrl, { fileId }),
      ).rejects.toThrow(/moderation incomplete/);
      const pendingStatuses = await ctx.tMaker.query(
        api.filesGateway.files.getFileStatuses,
        { fileIds: [fileId] },
      );
      expect(pendingStatuses).toEqual([
        expect.objectContaining({
          fileId,
          moderationStatus: "pending",
          eligible: false,
        }),
      ]);

      await flushScheduledFunctions(ctx.t);
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      const cleanRecord = requireRow(
        await ctx.t.run((c) => c.db.get("fileRecords", fileId)),
        "clean file",
      );
      expect(cleanRecord).toMatchObject({
        moderationStatus: "clean",
        mimeType: "image/png",
        moderationTaskId: task._id,
      });
      expect(cleanRecord?.moderatedAt).toBeTypeOf("number");
      const cleanFileTask = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task._id,
        }),
        "clean file task",
      );
      expect(cleanFileTask).toMatchObject({
        status: "clean",
        texts: [],
        attempts: 0,
      });
      expect(cleanFileTask.leaseUntil).toBeUndefined();
      expect(isFileEligible(cleanRecord)).toBe(true);
      await expect(
        ctx.tMaker.query(api.filesGateway.files.getFileUrl, { fileId }),
      ).resolves.toEqual(expect.any(String));
      const audits = await ctx.t.run((c) =>
        c.db
          .query("auditEvents")
          .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
          .collect(),
      );
      expect(
        audits.some(
          (row) =>
            row.action === "files.moderationClean" && row.targetId === fileId,
        ),
      ).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, 5));
      await ctx.t.mutation(
        internal.content.moderationQueue.purgeModerationTasks,
        { maxAgeMs: 0, limit: 100 },
      );
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task._id,
        }),
      ).toBeNull();
      expect(
        (await ctx.t.run((c) => c.db.get("fileRecords", fileId)))
          ?.moderationTaskId,
      ).toBeUndefined();
    });
  });

  test("file worker retries with backoff, dead-letters after max attempts, and reclaims expired leases", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Durable File Retry Org");
      const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
      const tracked = await ctx.tMaker.action(
        api.filesGateway.files.trackUpload,
        {
          originalName: "retry.png",
          upload: storageId,
          size: PNG_BYTES.length,
          type: "image/png",
        },
      );
      const fileId = tracked.fileId as Id<"fileRecords">;
      const task = requireRow(
        requireRow(
          await tasksForTarget(ctx, "fileRecord", fileId),
          "retry file tasks",
        )[0],
        "retry file task",
      );
      openaiMock.create.mockRejectedValue(new Error("provider 503"));

      // The upload's immediate scheduled worker runs the first attempt.
      const beforeFirst = Date.now();
      await flushScheduledFunctions(ctx.t);
      let taskAfter = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task._id,
        }),
        "task after first failure",
      );
      expect(taskAfter).toMatchObject({
        status: "pending",
        attempts: 1,
        lastError: "OpenAI moderation request failed",
      });
      expect(taskAfter.leaseUntil).toBeUndefined();
      expect(taskAfter.nextAttemptAt).toBeGreaterThanOrEqual(
        beforeFirst + 29_000,
      );
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", fileId)),
      ).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: task._id,
      });

      // Simulate retry time elapsed without waiting: second failure retries.
      await ctx.t.run((c) =>
        c.db.patch("moderationTasks", task._id, {
          nextAttemptAt: Date.now() - 1,
        }),
      );
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId,
        taskId: task._id,
      });
      taskAfter = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task._id,
        }),
        "task after second failure",
      );
      expect(taskAfter).toMatchObject({
        status: "pending",
        attempts: 2,
      });
      expect(taskAfter.leaseUntil).toBeUndefined();

      await ctx.t.run((c) =>
        c.db.patch("moderationTasks", task._id, {
          nextAttemptAt: Date.now() - 1,
        }),
      );
      const retryJobsBefore = (await scheduledJobNames(ctx)).filter((name) =>
        name.includes("moderateFileRecord"),
      ).length;
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId,
        taskId: task._id,
      });
      expect(openaiMock.create).toHaveBeenCalledTimes(3);
      const deadFileTask = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task._id,
        }),
        "dead file task",
      );
      expect(deadFileTask).toMatchObject({
        status: "failed",
        attempts: 3,
        categories: "moderation-unavailable",
        texts: [],
      });
      expect(deadFileTask.leaseUntil).toBeUndefined();
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", fileId)),
      ).toMatchObject({
        moderationStatus: "failed",
        moderationCategories: "moderation-unavailable",
        moderationTaskId: task._id,
        status: "pending",
      });
      const retryJobsAfter = (await scheduledJobNames(ctx)).filter((name) =>
        name.includes("moderateFileRecord"),
      ).length;
      expect(retryJobsAfter).toBe(retryJobsBefore);
      const audits = await ctx.t.run((c) =>
        c.db
          .query("auditEvents")
          .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
          .collect(),
      );
      expect(
        audits.some(
          (row) =>
            row.action === "files.moderationFailed" && row.targetId === fileId,
        ),
      ).toBe(true);
      expect(
        audits.some(
          (row) =>
            row.action === "moderation.failed" && row.targetId === fileId,
        ),
      ).toBe(true);

      // Active lease blocks duplicate claims and rejects stale lease tokens;
      // an expired lease is reclaimed by the upload's scheduled worker and
      // processed cleanly.
      openaiMock.create.mockReset();
      openaiMock.create.mockResolvedValue(
        moderationResponse([
          { flagged: false },
          { flagged: false, categories: { violence: false } },
        ]),
      );
      const storageId2 = await storeBlob(ctx, PNG_BYTES, "image/png");
      const tracked2 = await ctx.tMaker.action(
        api.filesGateway.files.trackUpload,
        {
          originalName: "reclaim.png",
          upload: storageId2,
          size: PNG_BYTES.length,
          type: "image/png",
        },
      );
      const fileId2 = tracked2.fileId as Id<"fileRecords">;
      const task2 = requireRow(
        requireRow(
          await tasksForTarget(ctx, "fileRecord", fileId2),
          "reclaim file tasks",
        )[0],
        "reclaim file task",
      );
      const claimNow = Date.now();
      const shortClaim = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId: task2._id, now: claimNow, leaseMs: 1 },
      );
      if (!shortClaim.claimed) throw new Error("expected short claim");
      expect(
        await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: task2._id, now: claimNow, leaseMs: 60_000 },
        ),
      ).toEqual({ claimed: false });
      await expect(
        ctx.t.mutation(
          internal.content.moderationQueue.applyModerationTaskResult,
          {
            taskId: task2._id,
            flagged: false,
            categories: "",
            leaseUntil: shortClaim.leaseUntil - 1,
            mimeType: "image/png",
          },
        ),
      ).rejects.toThrow(/stale/);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId: fileId2,
        taskId: task2._id,
      });
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", fileId2)),
      ).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: task2._id,
      });
      const cleanReclaimedTask = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task2._id,
        }),
        "clean reclaimed task",
      );
      expect(cleanReclaimedTask.status).toBe("clean");
      expect(cleanReclaimedTask.leaseUntil).toBeUndefined();
    });
  });

  test("file permanent failures terminal-fail immediately; stale manual verdicts abandon tasks; untagged uploads queue with optional org", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Durable File Policy Org");
      const mismatchStorage = await storeBlob(
        ctx,
        "plain text disguised as png",
        "image/png",
      );
      const mismatchTracked = await ctx.tMaker.action(
        api.filesGateway.files.trackUpload,
        {
          originalName: "mismatch.png",
          upload: mismatchStorage,
          size: 30,
          type: "image/png",
        },
      );
      const mismatchId = mismatchTracked.fileId as Id<"fileRecords">;
      const mismatchTask = requireRow(
        requireRow(
          await tasksForTarget(ctx, "fileRecord", mismatchId),
          "mismatch tasks",
        )[0],
        "mismatch task",
      );
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId: mismatchId,
        taskId: mismatchTask._id,
      });
      expect(openaiMock.create).not.toHaveBeenCalled();
      const mismatchTaskAfter = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: mismatchTask._id,
        }),
        "mismatch task after",
      );
      expect(mismatchTaskAfter).toMatchObject({
        status: "failed",
        attempts: 1,
        categories: "mime-mismatch",
        texts: [],
      });
      expect(mismatchTaskAfter.leaseUntil).toBeUndefined();
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", mismatchId)),
      ).toMatchObject({
        moderationStatus: "failed",
        moderationCategories: "mime-mismatch",
        moderationTaskId: mismatchTask._id,
        status: "pending",
      });

      // Stale internal task after a manual staff verdict is abandoned without
      // overwriting the verdict and clears its target pointer.
      const staleStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
      const staleTracked = await ctx.tMaker.action(
        api.filesGateway.files.trackUpload,
        {
          originalName: "stale.png",
          upload: staleStorage,
          size: PNG_BYTES.length,
          type: "image/png",
        },
      );
      const staleId = staleTracked.fileId as Id<"fileRecords">;
      const staleTask = requireRow(
        requireRow(
          await tasksForTarget(ctx, "fileRecord", staleId),
          "stale tasks",
        )[0],
        "stale task",
      );
      await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
        fileId: staleId,
        status: "flagged",
        categories: "violence",
      });
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId: staleId,
        taskId: staleTask._id,
      });
      expect(openaiMock.create).not.toHaveBeenCalled();
      const staleTaskAfter = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: staleTask._id,
        }),
        "stale task after",
      );
      expect(staleTaskAfter).toMatchObject({
        status: "superseded",
        texts: [],
      });
      expect(staleTaskAfter.leaseUntil).toBeUndefined();
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", staleId)),
      ).toMatchObject({
        moderationStatus: "flagged",
        moderationCategories: "violence",
      });
      expect(
        (await ctx.t.run((c) => c.db.get("fileRecords", staleId)))
          ?.moderationTaskId,
      ).toBeUndefined();

      // Untagged upload (no organizationId) still gets a real durable task row
      // with omitted organizationId and runs through the shared state machine.
      const untaggedStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
      const untagged = await ctx.tHarley.action(
        api.filesGateway.files.trackUpload,
        {
          originalName: "untagged.png",
          upload: untaggedStorage,
          size: PNG_BYTES.length,
          type: "image/png",
        },
      );
      const untaggedId = untagged.fileId as Id<"fileRecords">;
      const untaggedRecord = requireRow(
        await ctx.t.run((c) => c.db.get("fileRecords", untaggedId)),
        "untagged file",
      );
      expect(untaggedRecord.organizationId).toBeUndefined();
      const untaggedTask = requireRow(
        requireRow(
          await tasksForTarget(ctx, "fileRecord", untaggedId),
          "untagged tasks",
        )[0],
        "untagged task",
      );
      expect(untaggedTask.organizationId).toBeUndefined();
      expect(untaggedRecord.moderationTaskId).toBe(untaggedTask._id);
      expect(organizationId).toBeDefined();
      openaiMock.create.mockResolvedValue(
        moderationResponse([
          { flagged: false },
          { flagged: false, categories: { violence: false } },
        ]),
      );
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId: untaggedId,
        taskId: untaggedTask._id,
      });
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", untaggedId)),
      ).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: untaggedTask._id,
      });
      const cleanUntaggedTask = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: untaggedTask._id,
        }),
        "clean untagged task",
      );
      expect(cleanUntaggedTask.status).toBe("clean");
      expect(cleanUntaggedTask.leaseUntil).toBeUndefined();
    });
  });

  test("missing provider key preserves skipped behavior on upload and on an already-queued task", async () => {
    const ctx = await setupUsers();
    await createOrg(ctx, "Durable File Skip Org");
    await withEnv(
      { OPENAI_API_KEY: undefined, ALLOW_UNMODERATED_FILES: undefined },
      async () => {
        const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
        const tracked = await ctx.tMaker.action(
          api.filesGateway.files.trackUpload,
          {
            originalName: "skipped.png",
            upload: storageId,
            size: PNG_BYTES.length,
            type: "image/png",
          },
        );
        const fileId = tracked.fileId as Id<"fileRecords">;
        const record = requireRow(
          await ctx.t.run((c) => c.db.get("fileRecords", fileId)),
          "skipped upload",
        );
        expect(record.moderationStatus).toBe("skipped");
        expect(record.moderationTaskId).toBeUndefined();
        expect(await tasksForTarget(ctx, "fileRecord", fileId)).toHaveLength(0);
        expect(
          (await scheduledJobNames(ctx)).some((name) =>
            name.includes("moderateFileRecord"),
          ),
        ).toBe(false);
        expect(isFileEligible(record)).toBe(false);
      },
    );

    // Queued while a key existed, then processed without one: task settles
    // skipped (not clean/failed) and the file stays ineligible.
    await withEnv(DURABLE_ENV, async () => {
      const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
      const tracked = await ctx.tMaker.action(
        api.filesGateway.files.trackUpload,
        {
          originalName: "queued-skip.png",
          upload: storageId,
          size: PNG_BYTES.length,
          type: "image/png",
        },
      );
      const fileId = tracked.fileId as Id<"fileRecords">;
      const task = requireRow(
        requireRow(
          await tasksForTarget(ctx, "fileRecord", fileId),
          "queued skip tasks",
        )[0],
        "queued skip task",
      );
      await withEnv({ OPENAI_API_KEY: undefined }, async () => {
        await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
          fileId,
          taskId: task._id,
        });
      });
      const skippedTask = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: task._id,
        }),
        "skipped task",
      );
      expect(skippedTask).toMatchObject({
        status: "skipped",
        texts: [],
      });
      expect(skippedTask.leaseUntil).toBeUndefined();
      const record = requireRow(
        await ctx.t.run((c) => c.db.get("fileRecords", fileId)),
        "queued skipped file",
      );
      expect(record).toMatchObject({
        moderationStatus: "skipped",
        moderationTaskId: task._id,
      });
      expect(isFileEligible(record)).toBe(false);
    });
  });

  test("processModerationTask dispatches fileRecord tasks to the dedicated pipeline, never generic text moderation", async () => {
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Durable File Dispatch Org");
      const storageId = await storeBlob(
        ctx,
        "plain text disguised as png",
        "image/png",
      );
      const fileId = await ctx.t.run((c) =>
        c.db.insert("fileRecords", {
          organizationId,
          storageId,
          originalName: "dispatched.png",
          mimeType: "image/png",
          status: "pending",
          moderationStatus: "pending",
          uploadedBy: ctx.makerId,
        }),
      );
      const taskId = await ctx.t.run((c) =>
        c.db.insert("moderationTasks", {
          organizationId,
          targetType: "fileRecord",
          targetId: fileId,
          texts: [],
          status: "pending",
          attempts: 0,
          nextAttemptAt: Date.now(),
        }),
      );
      await ctx.t.run((c) =>
        c.db.patch("fileRecords", fileId, { moderationTaskId: taskId }),
      );
      await expect(
        ctx.t.action(internal.content.moderationQueue.processModerationTask, {
          taskId,
        }),
      ).resolves.toMatchObject({
        processed: true,
        status: "failed",
      });
      expect(openaiMock.create).not.toHaveBeenCalled();
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId,
        }),
      ).toMatchObject({
        status: "failed",
        categories: "mime-mismatch",
        texts: [],
      });
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", fileId)),
      ).toMatchObject({
        moderationStatus: "failed",
        moderationCategories: "mime-mismatch",
      });
    });
  });
});
