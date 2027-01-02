import { beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  enqueueTargetModeration,
  gatherTargetTexts,
} from "../convex/content/service/moderationQueue";
import {
  applyModerationTargetState,
  clearModerationTargetTaskReference,
  loadModerationTargetState,
  MODERATION_TARGET_TYPES,
} from "../convex/content/service/moderationTargets";
import {
  isFileEligible,
  moderationBypassEnabled,
} from "../convex/filesGateway/moderationPolicy";
import {
  isFileModerationVisible,
  isModerationVisible,
  type ModerationStatus,
} from "../convex/lib/moderationState";
import schema from "../convex/schema";
import {
  createOrg,
  insertFile,
  moderationResponse,
  storeBlob,
} from "./fixtures";
import { setupUsers } from "./helper";
import { runModerationAttempt, runModerationTask } from "./moderationHelper";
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

describe("moderation unification: schema, targets, and single visibility gate", () => {
  beforeEach(() => openaiMock.create.mockReset());

  test("schema adds comms/file target types and optional task pointers", () => {
    const moderationTasks = schema.tables.moderationTasks as unknown as {
      validator: {
        fields: {
          targetType: { kind?: string; members?: Array<{ value?: string }> };
        };
      };
    };
    expect(moderationTasks.validator.fields.targetType.kind).toBe("union");
    expect(
      moderationTasks.validator.fields.targetType.members?.map((m) => m.value),
    ).toEqual([...MODERATION_TARGET_TYPES]);

    for (const table of [
      schema.tables.commsMessages,
      schema.tables.fileRecords,
    ]) {
      expect(
        (table as unknown as { validator: { fields: Record<string, unknown> } })
          .validator.fields,
      ).toHaveProperty("moderationTaskId");
    }
  });

  test("all six target types support direct state helpers with clean-only visibility", async () => {
    expect([...MODERATION_TARGET_TYPES]).toEqual([
      "eventType",
      "catalogResource",
      "catalogMaterial",
      "booking",
      "commsMessage",
      "fileRecord",
    ]);
    await withEnv({ ALLOW_UNMODERATED_FILES: undefined }, () => {
      expect(isModerationVisible("clean")).toBe(true);
      for (const status of [
        undefined,
        "pending",
        "flagged",
        "failed",
        "skipped",
      ]) {
        expect(isModerationVisible(status)).toBe(false);
        expect(isFileModerationVisible(status)).toBe(false);
      }
    });
    expect(moderationBypassEnabled()).toBe(false);
    await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, () => {
      expect(moderationBypassEnabled()).toBe(true);
      expect(isFileModerationVisible("skipped", { allowSkipped: true })).toBe(
        true,
      );
      expect(isFileModerationVisible("skipped")).toBe(false);
      expect(isFileModerationVisible("clean", { allowSkipped: true })).toBe(
        true,
      );
      for (const hidden of [undefined, "pending", "flagged", "failed"]) {
        expect(isFileModerationVisible(hidden, { allowSkipped: true })).toBe(
          false,
        );
      }
    });
  });

  test("file eligibility uses the shared gate with skipped bypass and flagged status", async () => {
    const recordStatuses: Array<Doc<"fileRecords">["status"]> = [
      "pending",
      "claimed",
      "flagged",
    ];
    const modStatuses: Array<
      Doc<"fileRecords">["moderationStatus"] | undefined
    > = ["pending", "clean", "flagged", "failed", "skipped", undefined];
    for (const bypass of [undefined, "true"]) {
      await withEnv({ ALLOW_UNMODERATED_FILES: bypass }, () => {
        for (const status of recordStatuses) {
          for (const moderationStatus of modStatuses) {
            const expected =
              status !== "flagged" &&
              moderationStatus !== "flagged" &&
              (moderationStatus === "clean" ||
                (moderationStatus === "skipped" && bypass === "true"));
            expect(
              isFileEligible({
                status,
                moderationStatus:
                  moderationStatus as Doc<"fileRecords">["moderationStatus"],
              }),
              `${status}/${String(moderationStatus)}/${String(bypass)}`,
            ).toBe(expected);
          }
        }
      });
    }
  });
});

describe("moderation unification: commsMessage generic queue integration", () => {
  beforeEach(() => openaiMock.create.mockReset());

  test("queue owns pending/clean pointers, retry, DTO hiding, and cleanup", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Unified Comms Org");
      const { conversationId } = await ctx.tMaker.mutation(
        api.comms.mutations.createConversation,
        { organizationId, title: "Unified Moderation" },
      );
      const { threadId } = await ctx.tMaker.mutation(
        api.comms.mutations.createThread,
        { organizationId, conversationId, title: "Moderation Thread" },
      );
      const insertMsg = (
        content: string,
        moderationStatus?: ModerationStatus,
      ) =>
        ctx.t.run((c) =>
          c.db.insert("commsMessages", {
            organizationId,
            conversationId,
            threadId,
            senderKind: "system",
            content,
            ...(moderationStatus !== undefined ? { moderationStatus } : {}),
            createdAt: Date.now(),
          }),
        );
      const listMsgs = () =>
        ctx.tMaker.query(api.comms.queries.listMessages, {
          organizationId,
          threadId,
          limit: 100,
        });
      const getMsg = (id: Id<"commsMessages">) =>
        ctx.t.run((c) => c.db.get("commsMessages", id));

      const legacyId = await insertMsg("legacy hidden");
      const cleanId = await insertMsg("clean visible", "clean");
      let listed = await listMsgs();
      expect(listed.find((m) => m._id === legacyId)).toMatchObject({
        content: "",
        moderationStatus: null,
      });
      expect(listed.find((m) => m._id === cleanId)?.content).toBe(
        "clean visible",
      );

      const messageId = await insertMsg("queue text", "clean");
      const taskId = await ctx.t.run((c) =>
        enqueueTargetModeration(c, {
          organizationId,
          targetType: "commsMessage",
          targetId: messageId,
          texts: ["queue text"],
        }),
      );
      if (!taskId) throw new Error("expected moderation task");
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId,
        }),
      ).toMatchObject({
        organizationId,
        targetType: "commsMessage",
        targetId: messageId,
        texts: ["queue text"],
        status: "pending",
        attempts: 0,
      });
      expect(await getMsg(messageId)).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: taskId,
      });
      expect(
        await ctx.t.run((c) =>
          gatherTargetTexts(c, "commsMessage", messageId, organizationId),
        ),
      ).toEqual(["queue text"]);
      expect((await listMsgs()).find((m) => m._id === messageId)).toMatchObject(
        { content: "", moderationStatus: "pending" },
      );

      openaiMock.create.mockResolvedValue(
        moderationResponse([{ flagged: false }]),
      );
      const cleanResult = await runModerationTask(ctx, taskId);
      expect(cleanResult.kind).toBe("success");
      expect(await getMsg(messageId)).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: taskId,
      });
      expect((await listMsgs()).find((m) => m._id === messageId)?.content).toBe(
        "queue text",
      );

      const retryMsgId = await insertMsg("retry chat", "clean");
      const retryTaskId = await ctx.t.run((c) =>
        enqueueTargetModeration(c, {
          organizationId,
          targetType: "commsMessage",
          targetId: retryMsgId,
          texts: ["retry chat"],
        }),
      );
      if (!retryTaskId) throw new Error("expected retry task");
      openaiMock.create.mockRejectedValue(
        Object.assign(new Error("provider busy"), { status: 503 }),
      );
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await runModerationAttempt(ctx, retryTaskId);
        expect(result).toEqual({
          kind: "failed",
          error: "OpenAI moderation request failed with status 503",
        });
        expect(
          await ctx.t.query(
            internal.content.moderationQueue.getModerationTask,
            { taskId: retryTaskId },
          ),
        ).toMatchObject({
          status: "pending",
          attempts: 0,
        });
      }
      const failed = await runModerationTask(ctx, retryTaskId);
      expect(failed).toMatchObject({
        kind: "failed",
        error: "OpenAI moderation request failed with status 503",
      });
      expect(await getMsg(retryMsgId)).toMatchObject({
        moderationStatus: "failed",
        moderationTaskId: retryTaskId,
      });
      listed = await listMsgs();
      expect(listed.find((m) => m._id === retryMsgId)).toMatchObject({
        content: "",
        moderationStatus: "failed",
      });

      const retried = await ctx.tMaker.mutation(
        api.content.moderationQueue.retryTargetModeration,
        { organizationId, targetType: "commsMessage", targetId: retryMsgId },
      );
      expect(retried.taskId).toBeTruthy();
      expect(retried.taskId).not.toBe(retryTaskId);
      if (!retried.taskId) throw new Error("expected retried task");
      const freshTaskId = retried.taskId;
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: retryTaskId,
        }),
      ).toMatchObject({ status: "superseded", texts: [] });
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: freshTaskId,
        }),
      ).toMatchObject({
        status: "pending",
        attempts: 0,
        texts: ["retry chat"],
      });
      expect(await getMsg(retryMsgId)).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: freshTaskId,
      });
      openaiMock.create.mockResolvedValue(
        moderationResponse([{ flagged: false }]),
      );
      await runModerationTask(ctx, freshTaskId);
      expect(await getMsg(retryMsgId)).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: freshTaskId,
      });

      expect(
        await ctx.t.run((c) =>
          clearModerationTargetTaskReference(
            c,
            "commsMessage",
            retryMsgId,
            freshTaskId,
          ),
        ),
      ).toBe(true);
      expect((await getMsg(retryMsgId))?.moderationTaskId).toBeUndefined();
      expect(
        await ctx.t.run((c) =>
          clearModerationTargetTaskReference(
            c,
            "commsMessage",
            retryMsgId,
            freshTaskId,
          ),
        ),
      ).toBe(false);
    });
  });
});

describe("moderation unification: fileRecord fail-closed target and shared pipeline", () => {
  test("generic text queue/retry are rejected while state and pointer hooks work", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Unified Files Org");
      const insertFileRec = async (
        moderationStatus: Doc<"fileRecords">["moderationStatus"],
      ) =>
        await insertFile(ctx, {
          organizationId,
          storageId: await storeBlob(ctx, "file-bytes", "image/png"),
          originalName: "unified.png",
          mimeType: "image/png",
          moderationStatus,
          uploadedBy: ctx.makerId,
        });

      const fileId = await insertFileRec("pending");
      const loaded = await ctx.t.run((c) =>
        loadModerationTargetState(c, "fileRecord", fileId, organizationId),
      );
      expect(loaded).toMatchObject({
        exists: true,
        organizationId,
        moderationStatus: "pending",
      });
      expect(loaded.moderationTaskId).toBeUndefined();

      const enqueueFile = () =>
        ctx.t.run((c) =>
          enqueueTargetModeration(c, {
            organizationId,
            targetType: "fileRecord",
            targetId: fileId,
            texts: ["unified.png"],
          }),
        );
      await expect(enqueueFile()).rejects.toThrow(
        /do not support generic text moderation/,
      );
      await expect(
        ctx.t.run((c) =>
          gatherTargetTexts(c, "fileRecord", fileId, organizationId),
        ),
      ).rejects.toThrow(/do not support generic text moderation/);
      await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, async () => {
        await expect(enqueueFile()).rejects.toThrow(
          /do not support generic text moderation/,
        );
        await expect(
          ctx.tMaker.mutation(
            api.content.moderationQueue.retryTargetModeration,
            { organizationId, targetType: "fileRecord", targetId: fileId },
          ),
        ).rejects.toThrow(/do not support generic text moderation/);
      });
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", fileId)),
      ).toMatchObject({ moderationStatus: "pending" });
      expect(
        await ctx.t.run((c) =>
          c.db
            .query("moderationTasks")
            .withIndex("by_target_status", (q) =>
              q
                .eq("targetType", "fileRecord")
                .eq("targetId", fileId)
                .eq("status", "pending"),
            )
            .collect(),
        ),
      ).toHaveLength(0);

      const taskId = await ctx.t.run((c) =>
        c.db.insert("moderationTasks", {
          organizationId,
          targetType: "fileRecord",
          targetId: fileId,
          texts: [],
          status: "pending",
          attempts: 0,
          nextAttemptAt: 0,
        }),
      );
      expect(
        await ctx.t.run((c) =>
          applyModerationTargetState(
            c,
            "fileRecord",
            fileId,
            {
              moderationStatus: "clean",
              moderationCategory: undefined,
              moderationTaskId: taskId,
            },
            organizationId,
          ),
        ),
      ).toBe(true);
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", fileId)),
      ).toMatchObject({ moderationStatus: "clean", moderationTaskId: taskId });
      expect(
        isFileEligible({ status: "pending", moderationStatus: "clean" }),
      ).toBe(true);
      expect(
        await ctx.t.run((c) =>
          clearModerationTargetTaskReference(c, "fileRecord", fileId, taskId),
        ),
      ).toBe(true);
      expect(
        (await ctx.t.run((c) => c.db.get("fileRecords", fileId)))
          ?.moderationTaskId,
      ).toBeUndefined();
      expect(
        await ctx.t.run((c) =>
          clearModerationTargetTaskReference(c, "fileRecord", fileId, taskId),
        ),
      ).toBe(false);

      const skippedId = await insertFileRec("skipped");
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", skippedId)),
      ).toMatchObject({ moderationStatus: "skipped" });
      expect(
        isFileEligible({ status: "claimed", moderationStatus: "skipped" }),
      ).toBe(false);
      await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, () => {
        expect(
          isFileEligible({ status: "claimed", moderationStatus: "skipped" }),
        ).toBe(true);
        expect(isFileModerationVisible("skipped", { allowSkipped: true })).toBe(
          true,
        );
      });
      for (const status of ["failed", "pending", "flagged"] as const) {
        expect(
          isFileEligible({ status: "claimed", moderationStatus: status }),
        ).toBe(false);
        expect(isFileModerationVisible(status, { allowSkipped: true })).toBe(
          false,
        );
      }
      expect(
        isFileEligible({ status: "flagged", moderationStatus: "clean" }),
      ).toBe(false);
    });
  });
});
