import { beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  blobExists,
  createOrg,
  getFile,
  insertFile,
  insertModerationTask,
  moderationResponse,
  storeBlob,
} from "./fixtures";
import { setupUsers } from "./helper";
import { runModerationTask } from "./moderationHelper";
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
const fileRow = (ctx: Ctx, fileId: FileId) => getFile(ctx.t, fileId);
const expectFile = async (
  ctx: Ctx,
  fileId: FileId,
  expected: Record<string, unknown>,
) => expect(await fileRow(ctx, fileId)).toMatchObject(expected);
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
function firstOrThrow<T>(items: Array<T>, label: string): T {
  const item = items[0];
  if (!item) throw new Error(label);
  return item;
}
async function insertRetryFile(
  ctx: Ctx,
  org: OrgId,
  originalName: string,
  moderationStatus: "failed" | "pending" | "skipped",
  extra: { moderationCategories?: string; moderatedAt?: number } = {},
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
async function expectSuperseded(
  ctx: Ctx,
  fileId: FileId,
  oldTaskId: TaskId,
  status: "failed" | "pending" = "failed",
) {
  const tasks = await tasksForTarget(ctx, fileId);
  expect(tasks).toHaveLength(2);
  const oldTask = tasks.find((t) => t._id === oldTaskId);
  const newTask = tasks.find((t) => t._id !== oldTaskId);
  if (!newTask) throw new Error("missing retry task");
  expect(oldTask).toMatchObject({ status: "superseded", texts: [] });
  expect(oldTask?.leaseUntil).toBeUndefined();
  expect(oldTask?.status).not.toBe(status);
  return { oldTask, newTask };
}
async function finishClean(ctx: Ctx, fileId: FileId, taskId: TaskId) {
  openaiMock.create.mockResolvedValue(CLEAN_RESPONSE);
  await runModerationTask(ctx, taskId);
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
      const oldTaskId = await insertModerationTask(ctx.t, {
        organizationId: org,
        targetType: "fileRecord",
        targetId: fileId,
        texts: [],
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
    "retry supersedes a pending task and stale old-task work cannot apply",
    "Retry Pending Org",
    async (ctx, org) => {
      const { fileId } = await insertRetryFile(
        ctx,
        org,
        "pending-supersede.png",
        "pending",
      );
      const oldTaskId = await insertModerationTask(ctx.t, {
        organizationId: org,
        targetType: "fileRecord",
        targetId: fileId,
        texts: [],
        status: "pending",
        attempts: 0,
        nextAttemptAt: 0,
      });
      await ctx.t.run((c) =>
        c.db.patch("fileRecords", fileId, { moderationTaskId: oldTaskId }),
      );
      await expect(retry(ctx, org, fileId)).resolves.toEqual({
        fileId,
        scheduled: true,
      });
      const { newTask } = await expectSuperseded(
        ctx,
        fileId,
        oldTaskId,
        "pending",
      );
      expect(newTask).toMatchObject({ status: "pending", attempts: 0 });
      await expectFile(ctx, fileId, {
        moderationStatus: "pending",
        moderationTaskId: newTask._id,
      });
      await expect(runModerationTask(ctx, oldTaskId)).resolves.toMatchObject({
        kind: "success",
        returnValue: { kind: "stale" },
      });
      expect(openaiMock.create).not.toHaveBeenCalled();
      expect(await task(ctx, oldTaskId)).toMatchObject({
        status: "superseded",
      });
      expect(await task(ctx, newTask._id)).toMatchObject({
        status: "pending",
      });
      await finishClean(ctx, fileId, newTask._id);
    },
  );

  durableTest(
    "an old in-flight task completion cannot overwrite the newer retry task",
    "Retry Race Org",
    async (ctx, org) => {
      const { fileId, storageId } = await insertRetryFile(
        ctx,
        org,
        "race.png",
        "pending",
      );
      const oldTaskId = await insertModerationTask(ctx.t, {
        organizationId: org,
        targetType: "fileRecord",
        targetId: fileId,
        texts: [],
        status: "pending",
        attempts: 0,
        nextAttemptAt: 0,
      });
      await ctx.t.run((c) =>
        c.db.patch("fileRecords", fileId, { moderationTaskId: oldTaskId }),
      );
      await retry(ctx, org, fileId);
      const tasks = await tasksForTarget(ctx, fileId);
      expect(tasks).toHaveLength(2);
      const durableTask = firstOrThrow(
        tasks.filter((t) => t._id !== oldTaskId),
        "missing durable retry task",
      );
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
      openaiMock.create.mockResolvedValue(
        moderationResponse([
          { flagged: true, categories: { violence: true } },
          { flagged: true, categories: { violence: true } },
        ]),
      );
      await runModerationTask(ctx, durableTask._id);
      const record = await fileRow(ctx, fileId);
      expect(record).toMatchObject({
        moderationStatus: "flagged",
        moderationTaskId: durableTask._id,
      });
      expect(record?.moderatedAt).toBeTypeOf("number");
      expect(record?.moderationCategories).toContain("violent content");
      expect(await blobExists(ctx.t, storageId)).toBe(false);
      expect(await task(ctx, durableTask._id)).toMatchObject({
        status: "flagged",
        texts: [],
      });
      await expect(runModerationTask(ctx, oldTaskId)).resolves.toMatchObject({
        kind: "success",
        returnValue: { kind: "stale" },
      });
      expect(await task(ctx, oldTaskId)).toMatchObject({
        status: "superseded",
      });
      expect(await fileRow(ctx, fileId)).toMatchObject({
        moderationStatus: "flagged",
        moderationTaskId: durableTask._id,
      });
    },
  );

  durableTest(
    "a superseded file task does not read storage or call the provider",
    "Superseded File Action Org",
    async (ctx, org) => {
      const { fileId, storageId } = await insertRetryFile(
        ctx,
        org,
        "superseded-action.png",
        "pending",
      );
      const oldTaskId = await insertModerationTask(ctx.t, {
        organizationId: org,
        targetType: "fileRecord",
        targetId: fileId,
        texts: [],
        status: "pending",
        attempts: 0,
      });
      const newerTaskId = await insertModerationTask(ctx.t, {
        organizationId: org,
        targetType: "fileRecord",
        targetId: fileId,
        texts: [],
        status: "pending",
        attempts: 0,
      });
      await ctx.t.run((c) =>
        c.db.patch("fileRecords", fileId, { moderationTaskId: newerTaskId }),
      );
      await ctx.t.run((c) => c.storage.delete(storageId));
      await expect(runModerationTask(ctx, oldTaskId)).resolves.toMatchObject({
        kind: "success",
        returnValue: { kind: "stale" },
      });
      expect(openaiMock.create).not.toHaveBeenCalled();
      expect(await task(ctx, oldTaskId)).toMatchObject({
        status: "superseded",
        texts: [],
      });
      await expectFile(ctx, fileId, {
        moderationStatus: "pending",
        moderationTaskId: newerTaskId,
      });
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
      const result = await runModerationTask(ctx, durableTask._id);
      expect(result).toMatchObject({
        kind: "success",
        returnValue: { kind: "skipped" },
      });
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
