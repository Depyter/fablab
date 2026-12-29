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
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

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
          targetType: {
            kind?: string;
            members?: Array<{ value?: string }>;
          };
        };
      };
    };
    expect(moderationTasks.validator.fields.targetType.kind).toBe("union");
    expect(
      moderationTasks.validator.fields.targetType.members?.map(
        (member) => member.value,
      ),
    ).toEqual([...MODERATION_TARGET_TYPES]);

    const commsFields = schema.tables.commsMessages as unknown as {
      validator: { fields: Record<string, unknown> };
    };
    const fileFields = schema.tables.fileRecords as unknown as {
      validator: { fields: Record<string, unknown> };
    };
    expect(commsFields.validator.fields).toHaveProperty("moderationTaskId");
    expect(fileFields.validator.fields).toHaveProperty("moderationTaskId");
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
        expect(typeof adapter.loadState).toBe("function");
        expect(typeof adapter.gatherTexts).toBe("function");
        expect(typeof adapter.applyState).toBe("function");
        expect(typeof adapter.clearTaskReference).toBe("function");
        expect(typeof adapter.visibilityGate).toBe("function");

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

    // File-only explicit bypass reuses the same shared gate core.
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
    const moderationStatuses: Array<
      Doc<"fileRecords">["moderationStatus"] | undefined
    > = ["pending", "clean", "flagged", "failed", "skipped", undefined];

    for (const bypass of [undefined, "true"]) {
      await withEnv({ ALLOW_UNMODERATED_FILES: bypass }, () => {
        for (const status of recordStatuses) {
          for (const moderationStatus of moderationStatuses) {
            const record = {
              status,
              moderationStatus:
                moderationStatus as Doc<"fileRecords">["moderationStatus"],
            };
            const expected =
              status !== "flagged" &&
              moderationStatus !== "flagged" &&
              (moderationStatus === "clean" ||
                (moderationStatus === "skipped" && bypass === "true"));
            expect(
              isFileEligible(record),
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
        {
          organizationId,
          conversationId,
          title: "Moderation Thread",
        },
      );
      const insertMessage = async (
        content: string,
        moderationStatus?: ModerationStatus,
      ): Promise<Id<"commsMessages">> =>
        await ctx.t.run((c) =>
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

      // Legacy/undefined and clean DTO visibility parity with the shared gate.
      const legacyId = await insertMessage("legacy hidden");
      const cleanId = await insertMessage("clean visible", "clean");
      let listed = await ctx.tMaker.query(api.comms.chat.listMessages, {
        organizationId,
        threadId,
        limit: 100,
      });
      expect(listed.find((m) => m._id === legacyId)).toMatchObject({
        content: "",
        moderationStatus: null,
      });
      expect(listed.find((m) => m._id === cleanId)?.content).toBe(
        "clean visible",
      );

      const messageId = await insertMessage("queue text", "clean");
      const taskId = await ctx.t.run((c) =>
        enqueueTargetModeration(c, {
          organizationId,
          targetType: "commsMessage",
          targetId: messageId,
          texts: ["queue text"],
        }),
      );
      if (!taskId) throw new Error("expected moderation task");
      const task = requireRow(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId,
        }),
        "comms moderation task",
      );
      expect(task).toMatchObject({
        organizationId,
        targetType: "commsMessage",
        targetId: messageId,
        texts: ["queue text"],
        status: "pending",
        attempts: 0,
      });
      expect(
        await ctx.t.run((c) => c.db.get("commsMessages", messageId)),
      ).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: taskId,
      });
      expect(
        await ctx.t.run((c) => gatherTargetTexts(c, "commsMessage", messageId)),
      ).toEqual(["queue text"]);
      listed = await ctx.tMaker.query(api.comms.chat.listMessages, {
        organizationId,
        threadId,
        limit: 100,
      });
      expect(listed.find((m) => m._id === messageId)).toMatchObject({
        content: "",
        moderationStatus: "pending",
      });

      // Lease claim is exclusive; stale lease results are rejected.
      const claimNow = Date.now() + 1_000_000;
      const firstClaim = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId, now: claimNow, leaseMs: 60_000 },
      );
      if (!firstClaim.claimed) throw new Error("expected first claim");
      expect(firstClaim.leaseUntil).toBe(claimNow + 60_000);
      const duplicateClaim = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId, now: claimNow + 1_000, leaseMs: 60_000 },
      );
      expect(duplicateClaim.claimed).toBe(false);
      await expect(
        ctx.t.mutation(
          internal.content.moderationQueue.applyModerationTaskResult,
          {
            taskId,
            flagged: false,
            categories: "",
            leaseUntil: firstClaim.leaseUntil - 1,
          },
        ),
      ).rejects.toThrow(/stale/);
      await expect(
        ctx.t.mutation(
          internal.content.moderationQueue.applyModerationTaskResult,
          {
            taskId,
            flagged: false,
            categories: "",
            leaseUntil: firstClaim.leaseUntil,
          },
        ),
      ).resolves.toEqual({ applied: true });
      expect(
        await ctx.t.run((c) => c.db.get("commsMessages", messageId)),
      ).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: taskId,
      });
      listed = await ctx.tMaker.query(api.comms.chat.listMessages, {
        organizationId,
        threadId,
        limit: 100,
      });
      expect(listed.find((m) => m._id === messageId)?.content).toBe(
        "queue text",
      );

      // Failure transitions retry with shared backoff then terminal failed.
      const retryMessageId = await insertMessage("retry chat", "clean");
      const retryTaskId = await ctx.t.run((c) =>
        enqueueTargetModeration(c, {
          organizationId,
          targetType: "commsMessage",
          targetId: retryMessageId,
          texts: ["retry chat"],
        }),
      );
      if (!retryTaskId) throw new Error("expected retry task");
      const failOnce = async (
        now: number,
        error: string,
      ): Promise<{ attempts: number; status: string }> => {
        const claim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: retryTaskId, now, leaseMs: 60_000 },
        );
        if (!claim.claimed) throw new Error("expected failure claim");
        return await ctx.t.mutation(
          internal.content.moderationQueue.recordModerationFailure,
          { taskId: retryTaskId, error, leaseUntil: claim.leaseUntil },
        );
      };
      expect(await failOnce(Date.now() + 1_000_000, "first failure")).toEqual({
        attempts: 1,
        status: "pending",
      });
      expect(await failOnce(Date.now() + 3_000_000, "second failure")).toEqual({
        attempts: 2,
        status: "pending",
      });
      expect(await failOnce(Date.now() + 10_000_000, "third failure")).toEqual({
        attempts: 3,
        status: "failed",
      });
      expect(
        await ctx.t.run((c) => c.db.get("commsMessages", retryMessageId)),
      ).toMatchObject({
        moderationStatus: "failed",
        moderationTaskId: retryTaskId,
      });
      listed = await ctx.tMaker.query(api.comms.chat.listMessages, {
        organizationId,
        threadId,
        limit: 100,
      });
      expect(listed.find((m) => m._id === retryMessageId)).toMatchObject({
        content: "",
        moderationStatus: "failed",
      });

      // Staff retry revives the failed task through the shared queue and
      // reopens the chat target to pending with the same pointer.
      const retried = await ctx.tMaker.mutation(
        api.content.moderationQueue.retryTargetModeration,
        {
          organizationId,
          targetType: "commsMessage",
          targetId: retryMessageId,
        },
      );
      expect(retried).toEqual({ taskId: retryTaskId });
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: retryTaskId,
        }),
      ).toMatchObject({
        status: "pending",
        attempts: 0,
        texts: ["retry chat"],
      });
      expect(
        await ctx.t.run((c) => c.db.get("commsMessages", retryMessageId)),
      ).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: retryTaskId,
      });
      const retryClaim = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId: retryTaskId, now: Date.now() + 20_000_000, leaseMs: 60_000 },
      );
      if (!retryClaim.claimed) throw new Error("expected retry claim");
      await ctx.t.mutation(
        internal.content.moderationQueue.applyModerationTaskResult,
        {
          taskId: retryTaskId,
          flagged: false,
          categories: "",
          leaseUntil: retryClaim.leaseUntil,
        },
      );
      expect(
        await ctx.t.run((c) => c.db.get("commsMessages", retryMessageId)),
      ).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: retryTaskId,
      });

      // Shared adapter pointer cleanup is scoped to the matching task id.
      const cleared = await ctx.t.run((c) =>
        getModerationTargetAdapter("commsMessage").clearTaskReference(
          c,
          retryMessageId,
          retryTaskId,
        ),
      );
      expect(cleared).toBe(true);
      expect(
        (await ctx.t.run((c) => c.db.get("commsMessages", retryMessageId)))
          ?.moderationTaskId,
      ).toBeUndefined();
      expect(
        await ctx.t.run((c) =>
          getModerationTargetAdapter("commsMessage").clearTaskReference(
            c,
            retryMessageId,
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
      const insertFile = async (
        moderationStatus: Doc<"fileRecords">["moderationStatus"],
      ): Promise<Id<"fileRecords">> =>
        await ctx.t.run(async (c) => {
          const storageId = await c.storage.store(
            new Blob(["file-bytes"], { type: "image/png" }),
          );
          return await c.db.insert("fileRecords", {
            organizationId,
            storageId,
            originalName: "unified.png",
            mimeType: "image/png",
            status: moderationStatus === "flagged" ? "flagged" : "pending",
            moderationStatus,
            uploadedBy: ctx.makerId,
          });
        });

      const fileId = await insertFile("pending");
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

      await expect(
        ctx.t.run((c) =>
          enqueueTargetModeration(c, {
            organizationId,
            targetType: "fileRecord",
            targetId: fileId,
            texts: ["unified.png"],
          }),
        ),
      ).rejects.toThrow(/do not support generic text moderation/);
      await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, async () => {
        await expect(
          ctx.t.run((c) =>
            enqueueTargetModeration(c, {
              organizationId,
              targetType: "fileRecord",
              targetId: fileId,
              texts: ["unified.png"],
            }),
          ),
        ).rejects.toThrow(/do not support generic text moderation/);
      });
      await expect(
        ctx.t.run((c) => gatherTargetTexts(c, "fileRecord", fileId)),
      ).rejects.toThrow(/do not support generic text moderation/);
      await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, async () => {
        await expect(
          ctx.tMaker.mutation(
            api.content.moderationQueue.retryTargetModeration,
            {
              organizationId,
              targetType: "fileRecord",
              targetId: fileId,
            },
          ),
        ).rejects.toThrow(/do not support generic text moderation/);
      });
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", fileId)),
      ).toMatchObject({ moderationStatus: "pending" });
      expect(
        await ctx.t.run(
          async (c) =>
            (
              await c.db
                .query("moderationTasks")
                .withIndex("by_target_status", (q) =>
                  q
                    .eq("targetType", "fileRecord")
                    .eq("targetId", fileId)
                    .eq("status", "pending"),
                )
                .collect()
            ).length,
        ),
      ).toBe(0);

      // Pointer/status hooks still work through the shared state machine.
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
      ).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: taskId,
      });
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

      const skippedId = await insertFile("skipped");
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

      // File retry timing stays on the shared helper (30s, 60s, capped).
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
