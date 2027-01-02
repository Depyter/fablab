import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { applyMessageModerationState } from "../convex/comms/service";
import {
  moderateTextItems,
  validateTextContent,
} from "../convex/content/service/moderation";
import {
  applyModerationTargetState,
  loadModerationTargetState,
  type ModerationTargetType,
} from "../convex/content/service/moderationTargets";
import { applyFileModeration } from "../convex/filesGateway/service";
import {
  assertFileModerationTransition,
  assertModerationTransition,
} from "../convex/lib/moderationState";
import {
  auditActions,
  createOrg,
  insertBooking,
  insertEventType,
  insertFile,
  insertModerationTask,
  storeBlob,
} from "./fixtures";
import { setupUsers, type TestSetup } from "./helper";
import { runModerationAttempt, runModerationTask } from "./moderationHelper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

const RAW_SECRET = "RAW_PROVIDER_BODY_SECRET_DO_NOT_PERSIST";
const RAW_CAUSE = "RAW_PROVIDER_CAUSE_SECRET_DO_NOT_PERSIST";
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
]);
const MOD_ENV = {
  OPENAI_API_KEY: "test-key",
  ALLOW_UNMODERATED_TEXT: undefined,
  ALLOW_UNMODERATED_FILES: undefined,
} as const;

const getTask = (ctx: TestSetup, taskId: Id<"moderationTasks">) =>
  ctx.t.query(internal.content.moderationQueue.getModerationTask, { taskId });
const getRes = (ctx: TestSetup, id: Id<"catalogResources">) =>
  ctx.t.run((c) => c.db.get("catalogResources", id));

async function setupPendingResourceTask(
  ctx: TestSetup,
  orgName: string,
  text: string,
) {
  const organizationId = await createOrg(ctx, orgName);
  const resourceId = await ctx.t.run((c) =>
    c.db.insert("catalogResources", {
      organizationId,
      name: `${orgName} Resource`,
      category: "machine",
      type: "laser",
      description: "fixture",
      status: "available",
      quantityTotal: 1,
      imageFileIds: [],
      moderationStatus: "pending",
    }),
  );
  const taskId = await insertModerationTask(ctx, {
    organizationId,
    targetType: "catalogResource",
    targetId: resourceId,
    texts: [text],
  });
  await ctx.t.run((c) =>
    c.db.patch("catalogResources", resourceId, { moderationTaskId: taskId }),
  );
  return { organizationId, resourceId, taskId };
}

async function insertTargetFixtures(
  ctx: TestSetup,
  organizationId: Id<"organizations">,
): Promise<Record<ModerationTargetType, string>> {
  const { conversationId } = await ctx.tMaker.mutation(
    api.comms.chat.createConversation,
    {
      organizationId,
      title: "Review Fixes Moderation",
    },
  );
  const { threadId } = await ctx.tMaker.mutation(api.comms.chat.createThread, {
    organizationId,
    conversationId,
    title: "Review Fixes Thread",
  });
  const eventType = await insertEventType(ctx, {
    organizationId,
    name: "Transition Event",
    slug: "transition-event",
    description: "fixture",
  });
  const booking = await insertBooking(ctx, {
    organizationId,
    participantProfileId: ctx.makerId,
    title: "Transition Booking",
    description: "fixture",
    notes: "notes",
    totalCents: 0,
  });
  const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
  const fileRecord = await insertFile(ctx, {
    organizationId,
    storageId,
    originalName: "transition.png",
    uploadedBy: ctx.makerId,
  });
  const { catalogResource, catalogMaterial, commsMessage } = await ctx.t.run(
    async (c) => ({
      catalogResource: await c.db.insert("catalogResources", {
        organizationId,
        name: "Transition Resource",
        category: "machine",
        type: "laser",
        description: "fixture",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "clean",
      }),
      catalogMaterial: await c.db.insert("catalogMaterials", {
        organizationId,
        name: "Transition Material",
        category: "Filament",
        unit: "g",
        currentStockMilli: 1000,
        moderationStatus: "clean",
      }),
      commsMessage: await c.db.insert("commsMessages", {
        organizationId,
        conversationId,
        threadId,
        senderKind: "system",
        content: "transition fixture",
        moderationStatus: "clean",
        createdAt: Date.now(),
      }),
    }),
  );
  return {
    eventType,
    catalogResource,
    catalogMaterial,
    booking,
    commsMessage,
    fileRecord,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  openaiMock.create.mockReset();
});

describe("moderation review fixes: provider error sanitization", () => {
  test("moderateTextItems sanitizes raw SDK errors instead of rethrowing them", async () => {
    await withEnv({ OPENAI_API_KEY: "sk-review-secret" }, async () => {
      openaiMock.create.mockRejectedValueOnce(
        Object.assign(new Error(`provider body ${RAW_SECRET}`), {
          status: 503,
          cause: new Error(RAW_CAUSE),
        }),
      );
      const error = (await moderateTextItems(["hello"]).catch(
        (e: unknown) => e,
      )) as Error;
      expect(error).toBeInstanceOf(Error);
      expect(String(error.message)).toBe(
        "OpenAI moderation request failed with status 503",
      );
      expect(String(error.message)).not.toContain(RAW_SECRET);
      expect(error.cause).toBeUndefined();
      expect(String(error.cause)).not.toContain(RAW_CAUSE);
    });
  });

  test("validateTextContent logs only sanitized classification, never raw SDK errors", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    await withEnv(
      { OPENAI_API_KEY: "sk-review-secret", ALLOW_UNMODERATED_TEXT: undefined },
      async () => {
        openaiMock.create.mockRejectedValueOnce(
          Object.assign(new Error(`provider body ${RAW_SECRET}`), {
            status: 400,
            cause: new Error(RAW_CAUSE),
          }),
        );
        await expect(validateTextContent(["hello"])).rejects.toThrow(
          /Text moderation is unavailable/,
        );
      },
    );
    const logged = consoleError.mock.calls.flat().map(String).join(" ");
    expect(logged).toContain(
      "OpenAI moderation request failed with status 400",
    );
    expect(logged).not.toContain(RAW_SECRET);
    expect(logged).not.toContain(RAW_CAUSE);
    expect(logged).not.toContain("provider body");
  });

  test("queue terminal failure stores/audits bounded sanitized errors without raw provider bodies", async () => {
    await withEnv(
      { ...MOD_ENV, OPENAI_API_KEY: "sk-review-secret" },
      async () => {
        const ctx = await setupUsers();
        const { organizationId, resourceId, taskId } =
          await setupPendingResourceTask(
            ctx,
            "Sanitized Queue Org",
            "secret text",
          );
        openaiMock.create.mockRejectedValue(
          Object.assign(new Error(`provider body ${RAW_SECRET}`), {
            status: 429,
            cause: new Error(RAW_CAUSE),
          }),
        );
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const result = await runModerationAttempt(ctx, taskId);
          expect(result).toEqual({
            kind: "failed",
            error: "OpenAI moderation request failed with status 429",
          });
          expect(await getTask(ctx, taskId)).toMatchObject({
            status: "pending",
            attempts: attempt + 1,
            lastError: "OpenAI moderation request failed with status 429",
          });
        }
        const final = await runModerationTask(ctx, taskId);
        expect(final).toMatchObject({
          kind: "failed",
          error: "OpenAI moderation request failed with status 429",
        });
        const task = await getTask(ctx, taskId);
        expect(task).toMatchObject({
          status: "failed",
          attempts: 3,
          lastError: "OpenAI moderation request failed with status 429",
        });
        expect(task?.lastError?.length ?? 0).toBeLessThanOrEqual(500);
        expect(task?.lastError).not.toContain(RAW_SECRET);
        const failureAudit = (await auditActions(ctx, organizationId)).find(
          (row) =>
            row.action === "moderation.failed" && row.targetId === resourceId,
        );
        expect(failureAudit).toBeDefined();
        expect(failureAudit?.details).toContain(
          "error=OpenAI moderation request failed with status 429",
        );
        expect(failureAudit?.details).not.toContain(RAW_SECRET);
        expect(failureAudit?.details).not.toContain(RAW_CAUSE);
        expect(failureAudit?.details?.length ?? 0).toBeLessThanOrEqual(6 + 300);
      },
    );
  });
});

describe("moderation review fixes: transition enforcement across all targets", () => {
  test("strict transition guards enforce legal reopen paths", () => {
    expect(() => assertModerationTransition(undefined, "clean")).not.toThrow();
    expect(() => assertModerationTransition("pending", "clean")).not.toThrow();
    expect(() => assertModerationTransition("clean", "pending")).not.toThrow();
    expect(() => assertModerationTransition("clean", "flagged")).toThrow(
      /Invalid moderation status transition/,
    );
    expect(() => assertModerationTransition("failed", "clean")).toThrow(
      /Invalid moderation status transition/,
    );
    expect(() =>
      assertFileModerationTransition("pending", "skipped"),
    ).not.toThrow();
    expect(() => assertFileModerationTransition("clean", "skipped")).toThrow(
      /Invalid moderation status transition/,
    );
  });

  test("direct internal moderation writers reject flagged -> clean rewrites", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Direct Guard Org");
    const targets = await insertTargetFixtures(ctx, organizationId);
    const fileId = targets.fileRecord as Id<"fileRecords">;
    const messageId = targets.commsMessage as Id<"commsMessages">;
    await ctx.t.run(async (c) => {
      await c.db.patch("fileRecords", fileId, {
        moderationStatus: "flagged",
        status: "flagged",
      });
      await c.db.patch("commsMessages", messageId, {
        moderationStatus: "flagged",
      });
    });

    await expect(
      ctx.t.run((c) => applyFileModeration(c, { fileId, status: "clean" })),
    ).rejects.toThrow(/Invalid moderation status transition/);
    await expect(
      ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
        fileId,
        status: "clean",
      }),
    ).rejects.toThrow(/Invalid moderation status transition/);
    await expect(
      ctx.t.run((c) =>
        applyMessageModerationState(c, {
          messageId,
          moderationStatus: "clean",
        }),
      ),
    ).rejects.toThrow(/Invalid moderation status transition/);
    expect(
      await ctx.t.run((c) => c.db.get("fileRecords", fileId)),
    ).toMatchObject({ moderationStatus: "flagged" });
    expect(
      await ctx.t.run((c) => c.db.get("commsMessages", messageId)),
    ).toMatchObject({ moderationStatus: "flagged" });
  });

  test("direct target updates reject illegal terminal outcome transitions for all six target types", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Transition Review Org");
    const targets = await insertTargetFixtures(ctx, organizationId);
    for (const targetType of Object.keys(targets) as ModerationTargetType[]) {
      const targetId = targets[targetType];
      for (const moderationStatus of ["flagged", "failed"] as const) {
        await expect(
          ctx.t.run((c) =>
            applyModerationTargetState(
              c,
              targetType,
              targetId,
              { moderationStatus, moderationCategory: "illegal" },
              organizationId,
            ),
          ),
          `${targetType} clean->${moderationStatus}`,
        ).rejects.toThrow(/Invalid moderation status transition/);
      }
      expect(
        (
          await ctx.t.run((c) =>
            loadModerationTargetState(c, targetType, targetId, organizationId),
          )
        ).moderationStatus,
        targetType,
      ).toBe("clean");
    }
  });

  test("same-status metadata updates stay idempotent while legal reopen transitions work", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Legal Transition Org");
    const targets = await insertTargetFixtures(ctx, organizationId);
    for (const targetType of Object.keys(targets) as ModerationTargetType[]) {
      const targetId = targets[targetType];
      for (const [moderationStatus, moderationCategory] of [
        ["clean", "ignored"],
        ["pending", undefined],
        ["clean", undefined],
      ] as const) {
        await expect(
          ctx.t.run((c) =>
            applyModerationTargetState(
              c,
              targetType,
              targetId,
              { moderationStatus, moderationCategory },
              organizationId,
            ),
          ),
          `${targetType} ->${moderationStatus}`,
        ).resolves.toBe(true);
      }
    }
  });
});

describe("moderation review fixes: fail-closed completion", () => {
  test("canceled and unexpected skipped outcomes terminal-fail task and target with audit", async () => {
    const ctx = await setupUsers();
    const cases = [
      {
        orgName: "Canceled Moderation Org",
        result: { kind: "canceled" as const },
        expectedError: "Moderation job canceled",
      },
      {
        orgName: "Skipped Moderation Org",
        result: {
          kind: "success" as const,
          returnValue: { kind: "skipped" },
        },
        expectedError: "Moderation task returned malformed result",
      },
    ];
    for (const entry of cases) {
      const { organizationId, resourceId, taskId } =
        await setupPendingResourceTask(
          ctx,
          entry.orgName,
          `${entry.orgName} text`,
        );
      await ctx.t.mutation(
        internal.content.moderationQueue.onModerationComplete,
        {
          workId: "test-work" as never,
          context: { taskId },
          result: entry.result,
        },
      );
      expect(await getTask(ctx, taskId)).toMatchObject({
        status: "failed",
        lastError: entry.expectedError,
      });
      expect(await getRes(ctx, resourceId)).toMatchObject({
        moderationStatus: "failed",
        moderationTaskId: taskId,
      });
      const failureAudit = (await auditActions(ctx, organizationId)).find(
        (row) =>
          row.action === "moderation.failed" && row.targetId === resourceId,
      );
      expect(failureAudit?.details).toContain(entry.expectedError);
    }
  });
});

describe("moderation review fixes: stale worker isolation", () => {
  test("late unapplied verdict marks the task superseded instead of clean or flagged", async () => {
    const ctx = await setupUsers();
    const { resourceId, taskId } = await setupPendingResourceTask(
      ctx,
      "Late Verdict Org",
      "late verdict text",
    );
    await ctx.t.run((c) =>
      c.db.patch("catalogResources", resourceId, {
        moderationStatus: "flagged",
      }),
    );
    await ctx.t.mutation(
      internal.content.moderationQueue.onModerationComplete,
      {
        workId: "test-work" as never,
        context: { taskId },
        result: {
          kind: "success",
          returnValue: { kind: "verdict", flagged: false, categories: "" },
        },
      },
    );
    const task = await getTask(ctx, taskId);
    expect(task).toMatchObject({ status: "superseded", texts: [] });
    expect(task?.lastError).toBeUndefined();
    expect(await getRes(ctx, resourceId)).toMatchObject({
      moderationStatus: "flagged",
    });
  });

  test("completed tasks reject further provider work and stale completion leaves target untouched", async () => {
    await withEnv(MOD_ENV, async () => {
      const ctx = await setupUsers();
      const { resourceId, taskId } = await setupPendingResourceTask(
        ctx,
        "Stale Worker Org",
        "stale text",
      );
      openaiMock.create.mockResolvedValue({
        results: [{ flagged: false, categories: {} }],
      });
      const result = await runModerationTask(ctx, taskId);
      expect(result.kind).toBe("success");
      expect(await getRes(ctx, resourceId)).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: taskId,
      });
      openaiMock.create.mockClear();
      await expect(
        ctx.t.action(internal.content.moderationQueue.runModerationAction, {
          taskId,
        }),
      ).resolves.toEqual({ kind: "stale" });
      expect(openaiMock.create).not.toHaveBeenCalled();
      await ctx.t.mutation(
        internal.content.moderationQueue.onModerationComplete,
        {
          workId: "test-work" as never,
          context: { taskId },
          result: {
            kind: "success",
            returnValue: {
              kind: "verdict",
              flagged: true,
              categories: "hate",
            },
          },
        },
      );
      expect(await getRes(ctx, resourceId)).toMatchObject({
        moderationStatus: "clean",
      });
    });
  });
});
