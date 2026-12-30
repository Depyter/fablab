import { beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  blobExists,
  createOrg,
  getFile,
  type InsertModerationTaskArgs,
  insertFile,
  insertModerationTask,
  moderationResponse,
  storeBlob,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));
type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type OrgId = Id<"organizations">;
type FileId = Id<"fileRecords">;
type TaskId = Id<"moderationTasks">;
const MODERATION_OFF = {
  ALLOW_UNMODERATED_TEXT: undefined,
  ALLOW_UNMODERATED_FILES: undefined,
} as const;
const DURABLE_ENV = { ...MODERATION_OFF, OPENAI_API_KEY: "test-key" } as const;
const NO_KEY_ENV = { ...MODERATION_OFF, OPENAI_API_KEY: undefined } as const;
const CLEAN_RESPONSE = moderationResponse([
  { flagged: false },
  { flagged: false, categories: { violence: false } },
]);
const durableTest = (
  name: string,
  orgName: string,
  fn: (ctx: Ctx, org: OrgId) => Promise<void>,
) =>
  test(name, () =>
    withEnv(DURABLE_ENV, async () => {
      const ctx = await setupUsers();
      await fn(ctx, await createOrg(ctx, orgName));
    }),
  );
const retry = (ctx: Ctx, org: OrgId, fileId: FileId) =>
  ctx.tMaker.mutation(api.filesGateway.admin.retryFileModeration, {
    organizationId: org,
    fileId,
  });
const task = (ctx: Ctx, taskId: TaskId) =>
  ctx.t.query(internal.content.moderationQueue.getModerationTask, { taskId });
const taskRow = (ctx: Ctx, taskId: TaskId) =>
  ctx.t.run((c) => c.db.get("moderationTasks", taskId));
const fileRow = (ctx: Ctx, fileId: FileId) => getFile(ctx.t, fileId);
const expectFile = async (
  ctx: Ctx,
  fileId: FileId,
  expected: Record<string, unknown>,
) => expect(await fileRow(ctx, fileId)).toMatchObject(expected);
type FileTaskExtra = Partial<
  Omit<
    InsertModerationTaskArgs,
    "organizationId" | "targetType" | "targetId" | "texts"
  >
>;
const fileTask = (
  ctx: Ctx,
  org: OrgId,
  fileId: FileId,
  extra: FileTaskExtra = {},
) =>
  insertModerationTask(ctx.t, {
    organizationId: org,
    targetType: "fileRecord",
    targetId: fileId,
    texts: [],
    ...extra,
  });
async function tasksForTarget(
  ctx: Ctx,
  fileId: FileId,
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
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function firstOrThrow<T>(items: Array<T>, label: string): T {
  const item = items[0];
  if (!item) throw new Error(label);
  return item;
}
async function scheduledFileWorkerArgs(ctx: Ctx) {
  return await ctx.t.run(async (c) => {
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    const jobs = await c.db.system.query("_scheduled_functions").collect();
    return jobs
      .filter((j) => String(j.name).includes("moderateFileRecord"))
      .map((j) => {
        const args = "args" in j && Array.isArray(j.args) ? j.args : [];
        const raw = args[0];
        const r = typeof raw === "object" && raw !== null ? raw : {};
        const rec = r as Record<string, unknown>;
        return { fileId: str(rec.fileId), taskId: str(rec.taskId) };
      });
  });
}
type RetryFileExtra = { moderationCategories?: string; moderatedAt?: number };
async function insertRetryFile(
  ctx: Ctx,
  org: OrgId,
  originalName: string,
  moderationStatus: "failed" | "pending" | "skipped",
  extra: RetryFileExtra = {},
) {
  const storageId = await storeBlob(ctx.t);
  const fileId = await insertFile(ctx.t, {
    organizationId: org,
    storageId,
    originalName,
    mimeType: "image/png",
    status: "pending",
    moderationStatus,
    uploadedBy: ctx.makerId,
    ...(extra.moderationCategories !== undefined
      ? { moderationCategories: extra.moderationCategories }
      : {}),
    ...(extra.moderatedAt !== undefined
      ? { moderatedAt: extra.moderatedAt }
      : {}),
  });
  return { storageId, fileId };
}
async function expectSuperseded(ctx: Ctx, fileId: FileId, oldTaskId: TaskId) {
  const tasks = await tasksForTarget(ctx, fileId);
  expect(tasks).toHaveLength(2);
  const oldTask = tasks.find((t) => t._id === oldTaskId);
  const newTask = tasks.find((t) => t._id !== oldTaskId);
  if (!newTask) throw new Error("missing retry task");
  expect(oldTask).toMatchObject({ status: "superseded", texts: [] });
  expect(oldTask?.leaseUntil).toBeUndefined();
  return { oldTask, newTask };
}
async function finishClean(ctx: Ctx, fileId: FileId, taskId: TaskId) {
  openaiMock.create.mockResolvedValue(CLEAN_RESPONSE);
  await flushScheduledFunctions(ctx.t);
  await expectFile(ctx, fileId, {
    moderationStatus: "clean",
    moderationTaskId: taskId,
  });
}
describe("retryFileModeration durable task state machine", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });
  durableTest(
    "retry supersedes old failed task, creates durable pointer/task, and worker completes it",
    "Retry Durable Org",
    async (ctx, org) => {
      const { fileId } = await insertRetryFile(
        ctx,
        org,
        "retry-durable.png",
        "failed",
        {
          moderationCategories: "moderation-unavailable",
          moderatedAt: Date.now() - 1_000,
        },
      );
      const oldTaskId = await fileTask(ctx, org, fileId, {
        status: "failed",
        attempts: 3,
        nextAttemptAt: 0,
        categories: "moderation-unavailable",
        lastError: "old provider failure",
      });
      await ctx.t.run((c) =>
        c.db.patch("fileRecords", fileId, { moderationTaskId: oldTaskId }),
      );
      expect(await retry(ctx, org, fileId)).toEqual({
        fileId,
        scheduled: true,
      });
      const { oldTask, newTask } = await expectSuperseded(
        ctx,
        fileId,
        oldTaskId,
      );
      expect(oldTask?.lastError).toBeUndefined();
      expect(newTask).toMatchObject({
        organizationId: org,
        targetType: "fileRecord",
        targetId: fileId,
        texts: [],
        status: "pending",
        attempts: 0,
      });
      const record = await fileRow(ctx, fileId);
      expect(record).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: newTask._id,
      });
      expect(record?.moderatedAt).toBeUndefined();
      expect(record?.moderationCategories).toBeUndefined();
      const workerArgs = await scheduledFileWorkerArgs(ctx);
      expect(workerArgs).toHaveLength(1);
      expect(workerArgs[0]).toEqual({ fileId, taskId: newTask._id });
      await finishClean(ctx, fileId, newTask._id);
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      expect(await task(ctx, newTask._id)).toMatchObject({
        status: "clean",
        texts: [],
      });
      expect(await task(ctx, oldTaskId)).toMatchObject({
        status: "superseded",
        texts: [],
      });
    },
  );
  durableTest(
    "retry rejects an active task lease, then supersedes the pending task once the lease expires",
    "Retry Lease Org",
    async (ctx, org) => {
      const { fileId } = await insertRetryFile(
        ctx,
        org,
        "leased.png",
        "pending",
      );
      const taskId = await fileTask(ctx, org, fileId, {
        attempts: 0,
        nextAttemptAt: 0,
      });
      await ctx.t.run((c) =>
        c.db.patch("fileRecords", fileId, { moderationTaskId: taskId }),
      );
      const claim = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId, now: Date.now(), leaseMs: 60_000 },
      );
      expect(claim.claimed).toBe(true);
      await expect(retry(ctx, org, fileId)).rejects.toThrow(
        /currently leased/i,
      );
      await expectFile(ctx, fileId, {
        moderationStatus: "pending",
        moderationTaskId: taskId,
      });
      const rejectedTasks = await tasksForTarget(ctx, fileId);
      expect(rejectedTasks).toHaveLength(1);
      expect(rejectedTasks[0]).toMatchObject({ status: "pending" });
      await ctx.t.run((c) =>
        c.db.patch("moderationTasks", taskId, { leaseUntil: Date.now() - 1 }),
      );
      await expect(retry(ctx, org, fileId)).resolves.toEqual({
        fileId,
        scheduled: true,
      });
      const { newTask } = await expectSuperseded(ctx, fileId, taskId);
      expect(newTask).toMatchObject({ status: "pending", attempts: 0 });
      await expectFile(ctx, fileId, {
        moderationStatus: "pending",
        moderationTaskId: newTask._id,
      });
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId,
        taskId,
      });
      expect(openaiMock.create).not.toHaveBeenCalled();
      expect(await taskRow(ctx, taskId)).toMatchObject({
        status: "superseded",
      });
      expect(await taskRow(ctx, newTask._id)).toMatchObject({
        status: "pending",
      });
      await finishClean(ctx, fileId, newTask._id);
    },
  );
  durableTest(
    "stale legacy retry without taskId cannot overwrite a durable retry task",
    "Retry Legacy Race Org",
    async (ctx, org) => {
      const { fileId, storageId } = await insertRetryFile(
        ctx,
        org,
        "legacy-race.png",
        "pending",
      );
      const gate = deferred();
      const started = deferred();
      openaiMock.create.mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
        return moderationResponse([
          { flagged: true, categories: { violence: true } },
          { flagged: true, categories: { violence: true } },
        ]);
      });
      const legacyRun = ctx.t.action(
        internal.filesGateway.files.moderateFileRecord,
        { fileId },
      );
      await started.promise;
      await expect(retry(ctx, org, fileId)).resolves.toEqual({
        fileId,
        scheduled: true,
      });
      const tasks = await tasksForTarget(ctx, fileId);
      expect(tasks).toHaveLength(1);
      const durableTask = firstOrThrow(tasks, "missing durable retry task");
      expect(durableTask).toMatchObject({
        organizationId: org,
        targetType: "fileRecord",
        targetId: fileId,
        status: "pending",
      });
      await expectFile(ctx, fileId, {
        moderationStatus: "pending",
        moderationTaskId: durableTask._id,
      });
      gate.resolve();
      await legacyRun;
      const record = await fileRow(ctx, fileId);
      expect(record).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: durableTask._id,
      });
      expect(record?.moderatedAt).toBeUndefined();
      expect(record?.moderationCategories).toBeUndefined();
      expect(await blobExists(ctx.t, storageId)).toBe(true);
      expect(await taskRow(ctx, durableTask._id)).toMatchObject({
        status: "pending",
      });
      await finishClean(ctx, fileId, durableTask._id);
      expect(await blobExists(ctx.t, storageId)).toBe(true);
    },
  );
  test("retry without a provider key enqueues a durable task whose worker settles skipped", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Retry No Key Org");
    const { fileId } = await insertRetryFile(ctx, org, "no-key.png", "skipped");
    await withEnv(NO_KEY_ENV, async () => {
      await expect(retry(ctx, org, fileId)).resolves.toEqual({
        fileId,
        scheduled: true,
      });
      const tasks = await tasksForTarget(ctx, fileId);
      expect(tasks).toHaveLength(1);
      const durableTask = firstOrThrow(tasks, "missing no-key retry task");
      await expectFile(ctx, fileId, {
        moderationStatus: "pending",
        moderationTaskId: durableTask._id,
      });
      await flushScheduledFunctions(ctx.t);
      expect(openaiMock.create).not.toHaveBeenCalled();
      expect(await task(ctx, durableTask._id)).toMatchObject({
        status: "skipped",
        texts: [],
      });
      await expectFile(ctx, fileId, {
        moderationStatus: "skipped",
        moderationTaskId: durableTask._id,
      });
    });
  });
});
