import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  enqueueTargetModeration,
  gatherTargetTexts,
} from "../convex/content/service/moderationQueue";
import {
  getModerationTargetAdapter,
  getModerationTargetStateMachine,
  isModerationTargetVisible,
  MODERATION_TARGET_ADAPTERS,
  MODERATION_TARGET_TYPES,
} from "../convex/content/service/moderationTargets";
import {
  isFileEligible,
  moderationBypassEnabled,
} from "../convex/filesGateway/moderationPolicy";
import {
  FILE_MODERATION_RETRY_BASE_MS,
  FILE_MODERATION_RETRY_MAX_MS,
  fileModerationRetryAt,
  isFileModerationVisible,
  isModerationVisible,
  type ModerationStatus,
} from "../convex/lib/moderationState";
import schema from "../convex/schema";
import { createOrg, insertFile, storeBlob } from "./fixtures";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

const QUEUE_ENV = {
  OPENAI_API_KEY: "test-key",
  ALLOW_UNMODERATED_TEXT: undefined,
  ALLOW_UNMODERATED_FILES: undefined,
} as const;

describe("moderation unification: schema, registry, and single visibility gate", () => {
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

  test("registry exposes all six target adapters with pooled clean-only visibility", async () => {
    expect([...MODERATION_TARGET_TYPES]).toEqual([
      "eventType",
      "catalogResource",
      "catalogMaterial",
      "booking",
      "commsMessage",
      "fileRecord",
    ]);
    expect(Object.keys(MODERATION_TARGET_ADAPTERS).sort()).toEqual(
      [...MODERATION_TARGET_TYPES].sort(),
    );

    await withEnv({ ALLOW_UNMODERATED_FILES: undefined }, () => {
      for (const targetType of MODERATION_TARGET_TYPES) {
        const adapter = getModerationTargetAdapter(targetType);
        expect(adapter.moderationTargetType).toBe(targetType);
        expect(getModerationTargetStateMachine(targetType)).toBe(adapter);
        expect(adapter.supportsGenericTextQueue).toBe(
          targetType !== "fileRecord",
        );
        for (const method of [
          "loadState",
          "gatherTexts",
          "applyState",
          "clearTaskReference",
          "visibilityGate",
        ] as const) {
          expect(typeof adapter[method]).toBe("function");
        }
        expect(adapter.visibilityGate("clean")).toBe(true);
        expect(isModerationTargetVisible(targetType, "clean")).toBe(true);
        for (const status of [
          undefined,
          "pending",
          "flagged",
          "failed",
          "skipped",
        ]) {
          expect(adapter.visibilityGate(status)).toBe(false);
          expect(isModerationTargetVisible(targetType, status)).toBe(false);
        }
      }
    });

    expect(moderationBypassEnabled()).toBe(false);
    expect(isFileModerationVisible("skipped")).toBe(false);
    expect(isModerationVisible("skipped")).toBe(false);
    expect(isModerationVisible(undefined)).toBe(false);
    await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, () => {
      expect(moderationBypassEnabled()).toBe(true);
      expect(isModerationTargetVisible("fileRecord", "skipped")).toBe(true);
      expect(
        getModerationTargetAdapter("fileRecord").visibilityGate("skipped"),
      ).toBe(true);
      expect(isModerationTargetVisible("fileRecord", "clean")).toBe(true);
      for (const hidden of [undefined, "pending", "flagged", "failed"]) {
        expect(isModerationTargetVisible("fileRecord", hidden)).toBe(false);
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
  test("queue owns pending/clean pointers, leases, failure retry, DTO hiding, and cleanup", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Unified Comms Org");
      const { conversationId } = await ctx.tMaker.mutation(
        api.comms.chat.createConversation,
        { organizationId, title: "Unified Moderation" },
      );
      const { threadId } = await ctx.tMaker.mutation(
        api.comms.chat.createThread,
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
        ctx.tMaker.query(api.comms.chat.listMessages, {
          organizationId,
          threadId,
          limit: 100,
        });
      const getMsg = (id: Id<"commsMessages">) =>
        ctx.t.run((c) => c.db.get("commsMessages", id));
      const claimTask = async (taskId: Id<"moderationTasks">, now: number) => {
        const claim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId, now, leaseMs: 60_000 },
        );
        if (!claim.claimed) throw new Error("expected claim");
        return claim.leaseUntil;
      };
      const applyClean = (taskId: Id<"moderationTasks">, leaseUntil: number) =>
        ctx.t.mutation(
          internal.content.moderationQueue.applyModerationTaskResult,
          { taskId, flagged: false, categories: "", leaseUntil },
        );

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
        await ctx.t.run((c) => gatherTargetTexts(c, "commsMessage", messageId)),
      ).toEqual(["queue text"]);
      expect((await listMsgs()).find((m) => m._id === messageId)).toMatchObject(
        { content: "", moderationStatus: "pending" },
      );

      const claimNow = Date.now() + 1_000_000;
      const leaseUntil = await claimTask(taskId, claimNow);
      expect(leaseUntil).toBe(claimNow + 60_000);
      expect(
        (
          await ctx.t.mutation(
            internal.content.moderationQueue.claimModerationTask,
            { taskId, now: claimNow + 1_000, leaseMs: 60_000 },
          )
        ).claimed,
      ).toBe(false);
      await expect(applyClean(taskId, leaseUntil - 1)).rejects.toThrow(/stale/);
      await expect(applyClean(taskId, leaseUntil)).resolves.toEqual({
        applied: true,
      });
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
      for (const [idx, offset, label, status] of [
        [1, 1_000_000, "first failure", "pending"],
        [2, 3_000_000, "second failure", "pending"],
        [3, 10_000_000, "third failure", "failed"],
      ] as const) {
        const lease = await claimTask(retryTaskId, Date.now() + offset);
        expect(
          await ctx.t.mutation(
            internal.content.moderationQueue.recordModerationFailure,
            { taskId: retryTaskId, error: label, leaseUntil: lease },
          ),
        ).toEqual({ attempts: idx, status });
      }
      expect(await getMsg(retryMsgId)).toMatchObject({
        moderationStatus: "failed",
        moderationTaskId: retryTaskId,
      });
      listed = await listMsgs();
      expect(listed.find((m) => m._id === retryMsgId)).toMatchObject({
        content: "",
        moderationStatus: "failed",
      });

      expect(
        await ctx.tMaker.mutation(
          api.content.moderationQueue.retryTargetModeration,
          { organizationId, targetType: "commsMessage", targetId: retryMsgId },
        ),
      ).toEqual({ taskId: retryTaskId });
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: retryTaskId,
        }),
      ).toMatchObject({
        status: "pending",
        attempts: 0,
        texts: ["retry chat"],
      });
      expect(await getMsg(retryMsgId)).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: retryTaskId,
      });
      await applyClean(
        retryTaskId,
        await claimTask(retryTaskId, Date.now() + 20_000_000),
      );
      expect(await getMsg(retryMsgId)).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: retryTaskId,
      });

      expect(
        await ctx.t.run((c) =>
          getModerationTargetAdapter("commsMessage").clearTaskReference(
            c,
            retryMsgId,
            retryTaskId,
          ),
        ),
      ).toBe(true);
      expect((await getMsg(retryMsgId))?.moderationTaskId).toBeUndefined();
      expect(
        await ctx.t.run((c) =>
          getModerationTargetAdapter("commsMessage").clearTaskReference(
            c,
            retryMsgId,
            retryTaskId,
          ),
        ),
      ).toBe(false);
    });
  });
});

describe("moderation unification: fileRecord fail-closed adapter and shared pipeline", () => {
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
      const adapter = getModerationTargetAdapter("fileRecord");
      const loaded = await ctx.t.run((c) =>
        adapter.loadState(c, fileId, organizationId),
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
        ctx.t.run((c) => gatherTargetTexts(c, "fileRecord", fileId)),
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
          adapter.applyState(
            c,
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
        await ctx.t.run((c) => adapter.clearTaskReference(c, fileId, taskId)),
      ).toBe(true);
      expect(
        (await ctx.t.run((c) => c.db.get("fileRecords", fileId)))
          ?.moderationTaskId,
      ).toBeUndefined();
      expect(
        await ctx.t.run((c) => adapter.clearTaskReference(c, fileId, taskId)),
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
        expect(adapter.visibilityGate("skipped")).toBe(true);
      });
      for (const status of ["failed", "pending", "flagged"] as const) {
        expect(
          isFileEligible({ status: "claimed", moderationStatus: status }),
        ).toBe(false);
        expect(adapter.visibilityGate(status)).toBe(false);
      }
      expect(
        isFileEligible({ status: "flagged", moderationStatus: "clean" }),
      ).toBe(false);

      expect(fileModerationRetryAt(10_000, 0) - 10_000).toBe(
        FILE_MODERATION_RETRY_BASE_MS,
      );
      expect(fileModerationRetryAt(10_000, 1) - 10_000).toBe(60_000);
      expect(fileModerationRetryAt(10_000, 100) - 10_000).toBe(
        FILE_MODERATION_RETRY_MAX_MS,
      );
      expect(() => fileModerationRetryAt(-1, 0)).toThrow(/now/);
      expect(() => fileModerationRetryAt(1, -1)).toThrow(/attempt/);
    });
  });
});
