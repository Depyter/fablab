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
import { setupUsers, type TestActor } from "./helper";
import { runModerationAttempt, runModerationTask } from "./moderationHelper";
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
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  test("sendMessage creates a shared queue task, hides until worker cleans it, and purge clears pointer", async () => {
    await withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      const { organizationId, conversationId, threadId } = await createChat(
        ctx,
        "Durable Chat Queue Org",
      );
      openaiMock.create.mockResolvedValue(
        moderationResponse([{ flagged: false }]),
      );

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
      expect(
        (await listMsgs(ctx, organizationId, threadId)).find(
          (r) => r._id === sent.messageId,
        ),
      ).toMatchObject({ content: "", moderationStatus: "pending" });

      const completed = await runModerationTask(ctx, task._id);
      expect(completed.kind).toBe("success");
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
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

  test("retry attempts terminal-fail after three failures and stale manual moderation wins", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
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

      openaiMock.create.mockRejectedValue(
        Object.assign(new Error("provider busy"), { status: 503 }),
      );
      for (const idx of [1, 2]) {
        const result = await runModerationAttempt(ctx, task._id);
        expect(result).toEqual({
          kind: "failed",
          error: "OpenAI moderation request failed with status 503",
        });
        expect(await getTask(ctx, task._id)).toMatchObject({
          status: "pending",
          attempts: idx,
          lastError: "OpenAI moderation request failed with status 503",
        });
      }
      const terminal = await runModerationTask(ctx, task._id);
      expect(terminal).toMatchObject({
        kind: "failed",
        error: "OpenAI moderation request failed with status 503",
      });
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
      openaiMock.create.mockResolvedValue(
        moderationResponse([{ flagged: false }]),
      );
      await expect(
        runModerationTask(ctx, manualTask._id),
      ).resolves.toMatchObject({ kind: "success" });
      expect(await getMsg(ctx, manualSent.messageId)).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "violence",
      });
      expect(await getTask(ctx, manualTask._id)).toMatchObject({
        status: "superseded",
        texts: [],
      });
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

  test("trackUpload creates a durable fileRecord task, hidden until worker cleans it, and purge clears pointer", async () => {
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

      await runModerationTask(ctx, task._id);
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

  test("file worker retries failures, terminal-fails at max attempts, and records audits", async () => {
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
      openaiMock.create.mockRejectedValue(
        Object.assign(new Error("provider 503"), { status: 503 }),
      );

      for (const idx of [1, 2]) {
        const result = await runModerationAttempt(ctx, task._id);
        expect(result).toEqual({
          kind: "failed",
          error: "OpenAI moderation request failed with status 503",
        });
        const taskAfter = requireRow(
          await getTask(ctx, task._id),
          `task after failure ${idx}`,
        );
        expect(taskAfter).toMatchObject({
          status: "pending",
          attempts: idx,
          categories: "moderation-unavailable",
          lastError: "OpenAI moderation request failed with status 503",
        });
        expect(await getFile(ctx.t, fileId)).toMatchObject({
          moderationStatus: "pending",
          moderationTaskId: task._id,
        });
      }

      const terminal = await runModerationTask(ctx, task._id);
      expect(terminal).toMatchObject({ kind: "failed" });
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
      const audits = await auditActions(ctx.t, organizationId);
      for (const action of ["files.moderationFailed", "moderation.failed"]) {
        expect(
          audits.some((r) => r.action === action && r.targetId === fileId),
        ).toBe(true);
      }
    });
  });

  test("file permanent failures terminal-fail immediately; stale manual verdicts supersede tasks; untagged uploads queue", async () => {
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
      await runModerationTask(ctx, mismatchTask._id);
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
      await runModerationTask(ctx, staleTask._id);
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
      await runModerationTask(ctx, untaggedTask._id);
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
        const result = await runModerationTask(ctx, task._id);
        expect(result).toMatchObject({
          kind: "success",
          returnValue: { kind: "skipped" },
        });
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

  test("fileRecord tasks use the dedicated file pipeline, never generic text moderation", async () => {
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
      await runModerationTask(ctx, taskId);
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
