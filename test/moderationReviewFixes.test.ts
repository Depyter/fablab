import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  moderateTextItems,
  validateTextContent,
} from "../convex/content/service/moderation";
import {
  getModerationTargetAdapter,
  type ModerationTargetType,
} from "../convex/content/service/moderationTargets";
import {
  assertFileModerationAdapterTransition,
  assertModerationAdapterTransition,
  FILE_MODERATION_ADAPTER_TRANSITIONS,
  MODERATION_ADAPTER_TRANSITIONS,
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

const claimTask = async (
  ctx: TestSetup,
  taskId: Id<"moderationTasks">,
  now: number,
  leaseMs: number,
) => {
  const claim = await ctx.t.mutation(
    internal.content.moderationQueue.claimModerationTask,
    { taskId, now, leaseMs },
  );
  if (!claim.claimed) throw new Error("expected claim");
  return claim.leaseUntil;
};
const applyTask = (
  ctx: TestSetup,
  taskId: Id<"moderationTasks">,
  leaseUntil: number,
  now?: number,
) =>
  ctx.t.mutation(internal.content.moderationQueue.applyModerationTaskResult, {
    taskId,
    flagged: false,
    categories: "",
    leaseUntil,
    ...(now !== undefined ? { now } : {}),
  });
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
        for (let attempt = 0; attempt < 3; attempt += 1) {
          await ctx.t.run((c) =>
            c.db.patch("moderationTasks", taskId, {
              nextAttemptAt: Date.now() - 1,
            }),
          );
          const result = await ctx.t.action(
            internal.content.moderationQueue.processModerationTask,
            { taskId },
          );
          expect(result.error).toBe(
            "OpenAI moderation request failed with status 429",
          );
          expect(result.error).not.toContain(RAW_SECRET);
        }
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
  test("adapter transition matrices document strict legal reopen paths", () => {
    expect(MODERATION_ADAPTER_TRANSITIONS).toEqual({
      pending: ["clean", "flagged", "failed"],
      clean: ["pending"],
      flagged: ["pending"],
      failed: ["pending"],
    });
    expect(FILE_MODERATION_ADAPTER_TRANSITIONS).toEqual({
      pending: ["clean", "flagged", "failed", "skipped"],
      clean: ["pending"],
      flagged: ["pending"],
      failed: ["pending"],
      skipped: ["pending"],
    });
    expect(() =>
      assertModerationAdapterTransition(undefined, "clean"),
    ).not.toThrow();
    expect(() =>
      assertModerationAdapterTransition("pending", "clean"),
    ).not.toThrow();
    expect(() => assertModerationAdapterTransition("clean", "flagged")).toThrow(
      /Invalid moderation status transition/,
    );
    expect(() =>
      assertFileModerationAdapterTransition("pending", "skipped"),
    ).not.toThrow();
    expect(() =>
      assertFileModerationAdapterTransition("clean", "skipped"),
    ).toThrow(/Invalid moderation status transition/);
  });

  test("adapter applyState rejects illegal terminal outcome transitions for all six target types", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Transition Review Org");
    const targets = await insertTargetFixtures(ctx, organizationId);
    for (const targetType of Object.keys(targets) as ModerationTargetType[]) {
      const adapter = getModerationTargetAdapter(targetType);
      const targetId = targets[targetType];
      for (const moderationStatus of ["flagged", "failed"] as const) {
        await expect(
          ctx.t.run((c) =>
            adapter.applyState(
              c,
              targetId,
              { moderationStatus, moderationCategory: "illegal" },
              organizationId,
            ),
          ),
          `${targetType} clean->${moderationStatus}`,
        ).rejects.toThrow(/Invalid moderation status transition/);
      }
      expect(
        (await ctx.t.run((c) => adapter.loadState(c, targetId, organizationId)))
          .moderationStatus,
        targetType,
      ).toBe("clean");
    }
  });

  test("same-status metadata updates stay idempotent while legal reopen transitions work", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Legal Transition Org");
    const targets = await insertTargetFixtures(ctx, organizationId);
    for (const targetType of Object.keys(targets) as ModerationTargetType[]) {
      const adapter = getModerationTargetAdapter(targetType);
      const targetId = targets[targetType];
      for (const [moderationStatus, moderationCategory] of [
        ["clean", "ignored"],
        ["pending", undefined],
        ["clean", undefined],
      ] as const) {
        await expect(
          ctx.t.run((c) =>
            adapter.applyState(
              c,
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

describe("moderation review fixes: lease expiry enforcement", () => {
  test("expired-but-unreclaimed lease rejects result and failure without applying", async () => {
    await withEnv(MOD_ENV, async () => {
      const ctx = await setupUsers();
      const { resourceId, taskId } = await setupPendingResourceTask(
        ctx,
        "Expired Lease Org",
        "lease text",
      );
      const expiredLeaseUntil = await claimTask(
        ctx,
        taskId,
        Date.now() - 10_000,
        1_000,
      );
      expect(expiredLeaseUntil).toBeLessThan(Date.now());
      await expect(applyTask(ctx, taskId, expiredLeaseUntil)).rejects.toThrow(
        /expired/i,
      );
      await expect(
        ctx.t.mutation(
          internal.content.moderationQueue.recordModerationFailure,
          {
            taskId,
            error: "late failure",
            leaseUntil: expiredLeaseUntil,
          },
        ),
      ).rejects.toThrow(/expired/i);
      expect(await getTask(ctx, taskId)).toMatchObject({
        status: "pending",
        attempts: 0,
        leaseUntil: expiredLeaseUntil,
      });
      expect(await getRes(ctx, resourceId)).toMatchObject({
        moderationStatus: "pending",
      });

      const freshLeaseUntil = await claimTask(ctx, taskId, Date.now(), 60_000);
      await expect(applyTask(ctx, taskId, freshLeaseUntil)).resolves.toEqual({
        applied: true,
      });
      expect(await getRes(ctx, resourceId)).toMatchObject({
        moderationStatus: "clean",
      });
    });
  });

  test("lease mutation now parameter is validated", async () => {
    await withEnv(MOD_ENV, async () => {
      const ctx = await setupUsers();
      const { taskId } = await setupPendingResourceTask(
        ctx,
        "Lease Now Org",
        "now text",
      );
      const leaseUntil = await claimTask(ctx, taskId, Date.now(), 60_000);
      await expect(
        applyTask(ctx, taskId, leaseUntil, Number.NaN),
      ).rejects.toThrow(/now must be a finite timestamp/);
    });
  });
});
