import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { isFileEligible } from "../convex/filesGateway/moderationPolicy";
import { isModerationVisible } from "../convex/lib/moderationState";
import {
  auditActions,
  createOrg,
  getFile,
  moderationResponse,
  storeBlob,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers, type TestActor } from "./helper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({ create: vi.fn() }));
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
  if (row === null || row === undefined) throw new Error(`Missing ${label}`);
  return row;
}

const getTask = (ctx: Ctx, taskId: Id<"moderationTasks">) =>
  ctx.t.query(internal.content.moderationQueue.getModerationTask, { taskId });

const getMsg = (ctx: Ctx, id: Id<"commsMessages">) =>
  ctx.t.run((c) => c.db.get("commsMessages", id));

const tasksForTarget = async (
  ctx: Ctx,
  targetType: Doc<"moderationTasks">["targetType"],
  targetId: string,
) => {
  const rows = await ctx.t.run((c) =>
    c.db
      .query("moderationTasks")
      .withIndex("by_target_status", (q) =>
        q.eq("targetType", targetType).eq("targetId", targetId),
      )
      .collect(),
  );
  return rows.sort((a, b) => a._creationTime - b._creationTime);
};

const firstTask = async (
  ctx: Ctx,
  targetType: Doc<"moderationTasks">["targetType"],
  targetId: string,
  label: string,
) => {
  const tasks = await tasksForTarget(ctx, targetType, targetId);
  expect(tasks).toHaveLength(1);
  return requireRow(tasks[0], label);
};

const scheduledJobNames = (ctx: Ctx) =>
  ctx.t.run(async (c) =>
    (await c.db.system.query("_scheduled_functions").collect()).map((j) =>
      String(j.name),
    ),
  );

const claimTask = (
  ctx: Ctx,
  taskId: Id<"moderationTasks">,
  now: number,
  leaseMs = 60_000,
) =>
  ctx.t.mutation(internal.content.moderationQueue.claimModerationTask, {
    taskId,
    now,
    leaseMs,
  });

const recordFailure = (
  ctx: Ctx,
  taskId: Id<"moderationTasks">,
  error: string,
  leaseUntil: number,
  now?: number,
) =>
  ctx.t.mutation(internal.content.moderationQueue.recordModerationFailure, {
    taskId,
    error,
    leaseUntil,
    ...(now !== undefined ? { now } : {}),
  });

const listMsgs = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  threadId: Id<"commsThreads">,
) =>
  ctx.tMaker.query(api.comms.chat.listMessages, {
    organizationId,
    threadId,
    limit: 100,
  });

const sendMsg = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
  threadId: Id<"commsThreads">,
  content: string,
) =>
  ctx.tMaker.mutation(api.comms.chat.sendMessage, {
    organizationId,
    conversationId,
    threadId,
    content,
  });

const uploadFile = async (
  ctx: Ctx,
  actor: TestActor,
  originalName: string,
  bytes: Uint8Array | string = PNG_BYTES,
  size?: number,
) => {
  const storageId = await storeBlob(ctx.t, bytes, "image/png");
  const tracked = await actor.action(api.filesGateway.files.trackUpload, {
    originalName,
    upload: storageId,
    size: size ?? (typeof bytes === "string" ? bytes.length : bytes.length),
    type: "image/png",
  });
  return { fileId: tracked.fileId as Id<"fileRecords">, storageId };
};

const moderateFile = (
  ctx: Ctx,
  fileId: Id<"fileRecords">,
  taskId: Id<"moderationTasks">,
) =>
  ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
    fileId,
    taskId,
  });

const createChat = async (ctx: Ctx, orgName: string) => {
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
};

const mockCleanOpenAI = () =>
  openaiMock.create.mockResolvedValue(
    moderationResponse([
      { flagged: false },
      { flagged: false, categories: { violence: false } },
    ]),
  );

afterEach(() => {
  vi.restoreAllMocks();
});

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

      const sent = await sendMsg(
        ctx,
        organizationId,
        conversationId,
        threadId,
        "durable chat message",
      );
      const task = await firstTask(
        ctx,
        "commsMessage",
        sent.messageId,
        "chat moderation task",
      );
      expect(task).toMatchObject({
        organizationId,
        targetType: "commsMessage",
        targetId: sent.messageId,
        texts: ["durable chat message"],
        status: "pending",
        attempts: 0,
      });
      expect(
        requireRow(await getMsg(ctx, sent.messageId), "sent message"),
      ).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: task._id,
      });
      const jobNames = await scheduledJobNames(ctx);
      expect(jobNames.some((n) => n.includes("processModerationTask"))).toBe(
        true,
      );
      expect(jobNames.some((n) => n.includes("moderateMessage"))).toBe(false);

      expect(
        (await listMsgs(ctx, organizationId, threadId)).find(
          (r) => r._id === sent.messageId,
        ),
      ).toMatchObject({ content: "", moderationStatus: "pending" });

      await flushScheduledFunctions(ctx.t);
      expect(fetchCalls).toBe(1);
      expect(
        requireRow(await getMsg(ctx, sent.messageId), "clean message"),
      ).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: task._id,
      });
      const cleanTask = requireRow(await getTask(ctx, task._id), "clean task");
      expect(cleanTask).toMatchObject({
        status: "clean",
        texts: [],
        attempts: 0,
      });
      expect(cleanTask.leaseUntil).toBeUndefined();
      expect(
        (await listMsgs(ctx, organizationId, threadId)).find(
          (r) => r._id === sent.messageId,
        ),
      ).toMatchObject({
        content: "durable chat message",
        moderationStatus: "clean",
      });

      await new Promise((resolve) => setTimeout(resolve, 5));
      await ctx.t.mutation(
        internal.content.moderationQueue.purgeModerationTasks,
        { maxAgeMs: 0, limit: 100 },
      );
      expect(await getTask(ctx, task._id)).toBeNull();
      expect(
        (await getMsg(ctx, sent.messageId))?.moderationTaskId,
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
      const sent = await sendMsg(
        ctx,
        organizationId,
        conversationId,
        threadId,
        "lease managed chat",
      );
      const task = await firstTask(
        ctx,
        "commsMessage",
        sent.messageId,
        "chat task",
      );

      const claimNow = Date.now() + 1_000_000;
      const claim = await claimTask(ctx, task._id, claimNow);
      if (!claim.claimed) throw new Error("expected initial claim");
      expect(await claimTask(ctx, task._id, claimNow + 1_000)).toEqual({
        claimed: false,
      });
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

      let activeClaim = claim;
      for (const [idx, minDelay] of [29_000, 119_000].entries()) {
        const before = Date.now();
        expect(
          await recordFailure(
            ctx,
            task._id,
            "provider 503",
            activeClaim.leaseUntil,
          ),
        ).toEqual({ attempts: idx + 1, status: "pending" });
        const after = requireRow(
          await getTask(ctx, task._id),
          `task after failure ${idx + 1}`,
        );
        expect(after).toMatchObject({ status: "pending", attempts: idx + 1 });
        expect(after.leaseUntil).toBeUndefined();
        expect(after.nextAttemptAt).toBeGreaterThanOrEqual(before + minDelay);
        const nextClaim = await claimTask(ctx, task._id, after.nextAttemptAt);
        if (!nextClaim.claimed) throw new Error(`expected claim ${idx + 2}`);
        activeClaim = nextClaim;
      }

      expect(
        await recordFailure(
          ctx,
          task._id,
          "provider 503",
          activeClaim.leaseUntil,
        ),
      ).toEqual({ attempts: 3, status: "failed" });
      const failedTask = requireRow(
        await getTask(ctx, task._id),
        "failed chat task",
      );
      expect(failedTask).toMatchObject({
        status: "failed",
        attempts: 3,
        texts: [],
      });
      expect(failedTask.leaseUntil).toBeUndefined();
      expect(await getMsg(ctx, sent.messageId)).toMatchObject({
        moderationStatus: "failed",
        moderationTaskId: task._id,
      });
      expect(
        (await listMsgs(ctx, organizationId, threadId)).find(
          (r) => r._id === sent.messageId,
        ),
      ).toMatchObject({ content: "", moderationStatus: "failed" });

      const manualSent = await sendMsg(
        ctx,
        organizationId,
        conversationId,
        threadId,
        "manually flagged",
      );
      const manualTask = await firstTask(
        ctx,
        "commsMessage",
        manualSent.messageId,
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
      expect(await getMsg(ctx, manualSent.messageId)).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "violence",
      });
      expect(await getTask(ctx, manualTask._id)).toMatchObject({
        status: "clean",
        texts: [],
      });
    });
  });

  test("recordModerationFailure schedules retries from the injected now clock", async () => {
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const { organizationId, conversationId, threadId } = await createChat(
        ctx,
        "Durable Moderation Clock Org",
      );
      const sent = await sendMsg(
        ctx,
        organizationId,
        conversationId,
        threadId,
        "clock-injected moderation task",
      );
      const task = await firstTask(
        ctx,
        "commsMessage",
        sent.messageId,
        "clock chat task",
      );
      const claimNow = 1_800_000_000_000;
      const claim = await claimTask(ctx, task._id, claimNow);
      if (!claim.claimed) throw new Error("expected clock claim");
      const failureNow = claimNow + 5_000;
      await expect(
        recordFailure(
          ctx,
          task._id,
          "provider 503",
          claim.leaseUntil,
          failureNow,
        ),
      ).resolves.toEqual({ attempts: 1, status: "pending" });
      const after = requireRow(
        await getTask(ctx, task._id),
        "clock task after failure",
      );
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
        const sent = await sendMsg(
          ctx,
          organizationId,
          conversationId,
          threadId,
          "bypass chat",
        );
        const row = await getMsg(ctx, sent.messageId);
        expect(row?.moderationStatus).toBe("clean");
        expect(row?.moderationTaskId).toBeUndefined();
        expect(
          await tasksForTarget(ctx, "commsMessage", sent.messageId),
        ).toHaveLength(0);
        expect(
          (await scheduledJobNames(ctx)).some((n) =>
            n.includes("processModerationTask"),
          ),
        ).toBe(false);
        expect(
          (await listMsgs(ctx, organizationId, threadId)).find(
            (m) => m._id === sent.messageId,
          )?.content,
        ).toBe("bypass chat");
      },
    );

    await withEnv(
      { ALLOW_UNMODERATED_TEXT: undefined, OPENAI_API_KEY: undefined },
      async () => {
        const sent = await sendMsg(
          ctx,
          organizationId,
          conversationId,
          threadId,
          "no key chat",
        );
        const row = await getMsg(ctx, sent.messageId);
        expect(row?.moderationStatus).toBe("failed");
        expect(row?.moderationTaskId).toBeUndefined();
        expect(isModerationVisible(row?.moderationStatus)).toBe(false);
        expect(
          await tasksForTarget(ctx, "commsMessage", sent.messageId),
        ).toHaveLength(0);
        expect(
          (await listMsgs(ctx, organizationId, threadId)).find(
            (m) => m._id === sent.messageId,
          ),
        ).toMatchObject({ content: "", moderationStatus: "failed" });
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
      mockCleanOpenAI();
      const { fileId } = await uploadFile(ctx, ctx.tMaker, "durable.png");
      const record = requireRow(await getFile(ctx.t, fileId), "uploaded file");
      const task = await firstTask(
        ctx,
        "fileRecord",
        fileId,
        "file moderation task",
      );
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
        (await scheduledJobNames(ctx)).some((n) =>
          n.includes("moderateFileRecord"),
        ),
      ).toBe(true);

      await expect(
        ctx.tMaker.query(api.filesGateway.files.getFileUrl, { fileId }),
      ).rejects.toThrow(/moderation incomplete/);
      expect(
        await ctx.tMaker.query(api.filesGateway.files.getFileStatuses, {
          fileIds: [fileId],
        }),
      ).toEqual([
        expect.objectContaining({
          fileId,
          moderationStatus: "pending",
          eligible: false,
        }),
      ]);

      await flushScheduledFunctions(ctx.t);
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      const cleanRecord = requireRow(
        await getFile(ctx.t, fileId),
        "clean file",
      );
      expect(cleanRecord).toMatchObject({
        moderationStatus: "clean",
        mimeType: "image/png",
        moderationTaskId: task._id,
      });
      expect(cleanRecord.moderatedAt).toBeTypeOf("number");
      const cleanFileTask = requireRow(
        await getTask(ctx, task._id),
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
      const audits = await auditActions(ctx.t, organizationId);
      expect(
        audits.some(
          (r) => r.action === "files.moderationClean" && r.targetId === fileId,
        ),
      ).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, 5));
      await ctx.t.mutation(
        internal.content.moderationQueue.purgeModerationTasks,
        { maxAgeMs: 0, limit: 100 },
      );
      expect(await getTask(ctx, task._id)).toBeNull();
      expect((await getFile(ctx.t, fileId))?.moderationTaskId).toBeUndefined();
    });
  });

  test("file worker retries with backoff, dead-letters after max attempts, and reclaims expired leases", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Durable File Retry Org");
      const { fileId } = await uploadFile(ctx, ctx.tMaker, "retry.png");
      const task = await firstTask(
        ctx,
        "fileRecord",
        fileId,
        "retry file task",
      );
      openaiMock.create.mockRejectedValue(new Error("provider 503"));

      const beforeFirst = Date.now();
      await flushScheduledFunctions(ctx.t);
      let taskAfter = requireRow(
        await getTask(ctx, task._id),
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
      expect(await getFile(ctx.t, fileId)).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: task._id,
      });

      await ctx.t.run((c) =>
        c.db.patch("moderationTasks", task._id, {
          nextAttemptAt: Date.now() - 1,
        }),
      );
      await moderateFile(ctx, fileId, task._id);
      taskAfter = requireRow(
        await getTask(ctx, task._id),
        "task after second failure",
      );
      expect(taskAfter).toMatchObject({ status: "pending", attempts: 2 });
      expect(taskAfter.leaseUntil).toBeUndefined();

      await ctx.t.run((c) =>
        c.db.patch("moderationTasks", task._id, {
          nextAttemptAt: Date.now() - 1,
        }),
      );
      const retryJobsBefore = (await scheduledJobNames(ctx)).filter((n) =>
        n.includes("moderateFileRecord"),
      ).length;
      await moderateFile(ctx, fileId, task._id);
      expect(openaiMock.create).toHaveBeenCalledTimes(3);
      const deadFileTask = requireRow(
        await getTask(ctx, task._id),
        "dead file task",
      );
      expect(deadFileTask).toMatchObject({
        status: "failed",
        attempts: 3,
        categories: "moderation-unavailable",
        texts: [],
      });
      expect(deadFileTask.leaseUntil).toBeUndefined();
      expect(await getFile(ctx.t, fileId)).toMatchObject({
        moderationStatus: "failed",
        moderationCategories: "moderation-unavailable",
        moderationTaskId: task._id,
        status: "pending",
      });
      const retryJobsAfter = (await scheduledJobNames(ctx)).filter((n) =>
        n.includes("moderateFileRecord"),
      ).length;
      expect(retryJobsAfter).toBe(retryJobsBefore);
      const audits = await auditActions(ctx.t, organizationId);
      for (const action of ["files.moderationFailed", "moderation.failed"]) {
        expect(
          audits.some((r) => r.action === action && r.targetId === fileId),
        ).toBe(true);
      }

      openaiMock.create.mockReset();
      mockCleanOpenAI();
      const { fileId: fileId2 } = await uploadFile(
        ctx,
        ctx.tMaker,
        "reclaim.png",
      );
      const task2 = await firstTask(
        ctx,
        "fileRecord",
        fileId2,
        "reclaim file task",
      );
      const claimNow = Date.now();
      const shortClaim = await claimTask(ctx, task2._id, claimNow, 1);
      if (!shortClaim.claimed) throw new Error("expected short claim");
      expect(await claimTask(ctx, task2._id, claimNow, 60_000)).toEqual({
        claimed: false,
      });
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
      await moderateFile(ctx, fileId2, task2._id);
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      expect(await getFile(ctx.t, fileId2)).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: task2._id,
      });
      const cleanReclaimedTask = requireRow(
        await getTask(ctx, task2._id),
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
      const { fileId: mismatchId } = await uploadFile(
        ctx,
        ctx.tMaker,
        "mismatch.png",
        "plain text disguised as png",
        30,
      );
      const mismatchTask = await firstTask(
        ctx,
        "fileRecord",
        mismatchId,
        "mismatch task",
      );
      await moderateFile(ctx, mismatchId, mismatchTask._id);
      expect(openaiMock.create).not.toHaveBeenCalled();
      const mismatchTaskAfter = requireRow(
        await getTask(ctx, mismatchTask._id),
        "mismatch task after",
      );
      expect(mismatchTaskAfter).toMatchObject({
        status: "failed",
        attempts: 1,
        categories: "mime-mismatch",
        texts: [],
      });
      expect(mismatchTaskAfter.leaseUntil).toBeUndefined();
      expect(await getFile(ctx.t, mismatchId)).toMatchObject({
        moderationStatus: "failed",
        moderationCategories: "mime-mismatch",
        moderationTaskId: mismatchTask._id,
        status: "pending",
      });

      const { fileId: staleId } = await uploadFile(
        ctx,
        ctx.tMaker,
        "stale.png",
      );
      const staleTask = await firstTask(
        ctx,
        "fileRecord",
        staleId,
        "stale task",
      );
      await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
        fileId: staleId,
        status: "flagged",
        categories: "violence",
      });
      await moderateFile(ctx, staleId, staleTask._id);
      expect(openaiMock.create).not.toHaveBeenCalled();
      const staleTaskAfter = requireRow(
        await getTask(ctx, staleTask._id),
        "stale task after",
      );
      expect(staleTaskAfter).toMatchObject({ status: "superseded", texts: [] });
      expect(staleTaskAfter.leaseUntil).toBeUndefined();
      const staleFile = await getFile(ctx.t, staleId);
      expect(staleFile).toMatchObject({
        moderationStatus: "flagged",
        moderationCategories: "violence",
      });
      expect(staleFile?.moderationTaskId).toBeUndefined();

      const { fileId: untaggedId } = await uploadFile(
        ctx,
        ctx.tHarley,
        "untagged.png",
      );
      const untaggedRecord = requireRow(
        await getFile(ctx.t, untaggedId),
        "untagged file",
      );
      expect(untaggedRecord.organizationId).toBeUndefined();
      const untaggedTask = await firstTask(
        ctx,
        "fileRecord",
        untaggedId,
        "untagged task",
      );
      expect(untaggedTask.organizationId).toBeUndefined();
      expect(untaggedRecord.moderationTaskId).toBe(untaggedTask._id);
      expect(organizationId).toBeDefined();
      mockCleanOpenAI();
      await moderateFile(ctx, untaggedId, untaggedTask._id);
      expect(await getFile(ctx.t, untaggedId)).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: untaggedTask._id,
      });
      const cleanUntaggedTask = requireRow(
        await getTask(ctx, untaggedTask._id),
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
        const { fileId } = await uploadFile(ctx, ctx.tMaker, "skipped.png");
        const record = requireRow(
          await getFile(ctx.t, fileId),
          "skipped upload",
        );
        expect(record.moderationStatus).toBe("skipped");
        expect(record.moderationTaskId).toBeUndefined();
        expect(await tasksForTarget(ctx, "fileRecord", fileId)).toHaveLength(0);
        expect(
          (await scheduledJobNames(ctx)).some((n) =>
            n.includes("moderateFileRecord"),
          ),
        ).toBe(false);
        expect(isFileEligible(record)).toBe(false);
      },
    );

    await withEnv(DURABLE_ENV, async () => {
      const { fileId } = await uploadFile(ctx, ctx.tMaker, "queued-skip.png");
      const task = await firstTask(
        ctx,
        "fileRecord",
        fileId,
        "queued skip task",
      );
      await withEnv({ OPENAI_API_KEY: undefined }, async () => {
        await moderateFile(ctx, fileId, task._id);
      });
      const skippedTask = requireRow(
        await getTask(ctx, task._id),
        "skipped task",
      );
      expect(skippedTask).toMatchObject({ status: "skipped", texts: [] });
      expect(skippedTask.leaseUntil).toBeUndefined();
      const record = requireRow(
        await getFile(ctx.t, fileId),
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
        ctx.t,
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
          nextAttemptAt: Date.now() - 60_000,
        }),
      );
      await ctx.t.run((c) =>
        c.db.patch("fileRecords", fileId, { moderationTaskId: taskId }),
      );
      await expect(
        ctx.t.action(internal.content.moderationQueue.processModerationTask, {
          taskId,
        }),
      ).resolves.toMatchObject({ processed: true, status: "failed" });
      expect(openaiMock.create).not.toHaveBeenCalled();
      expect(await getTask(ctx, taskId)).toMatchObject({
        status: "failed",
        categories: "mime-mismatch",
        texts: [],
      });
      expect(await getFile(ctx.t, fileId)).toMatchObject({
        moderationStatus: "failed",
        moderationCategories: "mime-mismatch",
      });
    });
  });
});
