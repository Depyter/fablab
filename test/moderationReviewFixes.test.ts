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
import { setupUsers } from "./helper";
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

const RAW_SECRET = "RAW_PROVIDER_BODY_SECRET_DO_NOT_PERSIST";
const RAW_CAUSE = "RAW_PROVIDER_CAUSE_SECRET_DO_NOT_PERSIST";
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
]);

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function storeBlob(
  ctx: Ctx,
  bytes: Uint8Array,
  type: string,
): Promise<Id<"_storage">> {
  return await ctx.t.run((c) =>
    c.storage.store(new Blob([bytes.slice().buffer], { type }) as Blob),
  );
}

async function insertTargetFixtures(
  ctx: Ctx,
  organizationId: Id<"organizations">,
): Promise<Record<ModerationTargetType, string>> {
  const { conversationId } = await ctx.tMaker.mutation(
    api.comms.chat.createConversation,
    { organizationId, title: "Review Fixes Moderation" },
  );
  const { threadId } = await ctx.tMaker.mutation(api.comms.chat.createThread, {
    organizationId,
    conversationId,
    title: "Review Fixes Thread",
  });
  const eventTypeId = await ctx.t.run((c) =>
    c.db.insert("eventTypes", {
      organizationId,
      name: "Transition Event",
      slug: "transition-event",
      description: "transition fixture",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: "public",
      status: "active",
      moderationStatus: "clean",
    }),
  );
  const resourceId = await ctx.t.run((c) =>
    c.db.insert("catalogResources", {
      organizationId,
      name: "Transition Resource",
      category: "machine",
      type: "laser",
      description: "transition fixture",
      status: "available",
      quantityTotal: 1,
      imageFileIds: [],
      moderationStatus: "clean",
    }),
  );
  const materialId = await ctx.t.run((c) =>
    c.db.insert("catalogMaterials", {
      organizationId,
      name: "Transition Material",
      category: "Filament",
      unit: "g",
      currentStockMilli: 1000,
      moderationStatus: "clean",
    }),
  );
  const bookingId = await ctx.t.run((c) =>
    c.db.insert("bookings", {
      organizationId,
      kind: "service_job",
      participantProfileId: ctx.makerId,
      title: "Transition Booking",
      description: "transition fixture",
      notes: "notes",
      status: "pending",
      totalCents: 0,
      totalPaidCents: 0,
      stockAllocated: false,
      moderationStatus: "clean",
    }),
  );
  const messageId = await ctx.t.run((c) =>
    c.db.insert("commsMessages", {
      organizationId,
      conversationId,
      threadId,
      senderKind: "system",
      content: "transition fixture",
      moderationStatus: "clean",
      createdAt: Date.now(),
    }),
  );
  const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
  const fileId = await ctx.t.run((c) =>
    c.db.insert("fileRecords", {
      organizationId,
      storageId,
      originalName: "transition.png",
      mimeType: "image/png",
      status: "pending",
      moderationStatus: "clean",
      uploadedBy: ctx.makerId,
    }),
  );
  return {
    eventType: eventTypeId,
    catalogResource: resourceId,
    catalogMaterial: materialId,
    booking: bookingId,
    commsMessage: messageId,
    fileRecord: fileId,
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
      const error = await moderateTextItems(["hello"]).catch(
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(Error);
      expect(String((error as Error).message)).toBe(
        "OpenAI moderation request failed with status 503",
      );
      expect(String((error as Error).message)).not.toContain(RAW_SECRET);
      expect((error as Error).cause).toBeUndefined();
      expect(String((error as Error).cause)).not.toContain(RAW_CAUSE);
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
    const logged = consoleError.mock.calls
      .flat()
      .map((part) => String(part))
      .join(" ");
    expect(logged).toContain(
      "OpenAI moderation request failed with status 400",
    );
    expect(logged).not.toContain(RAW_SECRET);
    expect(logged).not.toContain(RAW_CAUSE);
    expect(logged).not.toContain("provider body");
  });

  test("queue terminal failure stores/audits bounded sanitized errors without raw provider bodies", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "sk-review-secret",
        ALLOW_UNMODERATED_TEXT: undefined,
        ALLOW_UNMODERATED_FILES: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const organizationId = await createOrg(ctx, "Sanitized Queue Org");
        const resourceId = await ctx.t.run((c) =>
          c.db.insert("catalogResources", {
            organizationId,
            name: "Sanitized Resource",
            category: "machine",
            type: "laser",
            description: "fixture",
            status: "available",
            quantityTotal: 1,
            imageFileIds: [],
            moderationStatus: "pending",
          }),
        );
        const taskId = await ctx.t.run((c) =>
          c.db.insert("moderationTasks", {
            organizationId,
            targetType: "catalogResource",
            targetId: resourceId,
            texts: ["secret text"],
            status: "pending",
            attempts: 0,
            nextAttemptAt: 0,
          }),
        );
        await ctx.t.run((c) =>
          c.db.patch("catalogResources", resourceId, {
            moderationTaskId: taskId,
          }),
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
        const task = await ctx.t.query(
          internal.content.moderationQueue.getModerationTask,
          { taskId },
        );
        expect(task).toMatchObject({
          status: "failed",
          attempts: 3,
          lastError: "OpenAI moderation request failed with status 429",
        });
        expect(task?.lastError?.length ?? 0).toBeLessThanOrEqual(500);
        expect(task?.lastError).not.toContain(RAW_SECRET);
        const audits = await ctx.t.run((c) =>
          c.db
            .query("auditEvents")
            .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
            .collect(),
        );
        const failureAudit = audits.find(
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
      for (const illegalStatus of ["flagged", "failed"] as const) {
        await expect(
          ctx.t.run((c) =>
            adapter.applyState(
              c,
              targetId,
              {
                moderationStatus: illegalStatus,
                moderationCategory: "illegal",
              },
              organizationId,
            ),
          ),
          `${targetType} clean->${illegalStatus}`,
        ).rejects.toThrow(/Invalid moderation status transition/);
      }
      const state = await ctx.t.run((c) =>
        adapter.loadState(c, targetId, organizationId),
      );
      expect(state.moderationStatus, targetType).toBe("clean");
    }
  });

  test("same-status metadata updates stay idempotent while legal reopen transitions work", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Legal Transition Org");
    const targets = await insertTargetFixtures(ctx, organizationId);
    for (const targetType of Object.keys(targets) as ModerationTargetType[]) {
      const adapter = getModerationTargetAdapter(targetType);
      const targetId = targets[targetType];
      await expect(
        ctx.t.run((c) =>
          adapter.applyState(
            c,
            targetId,
            { moderationStatus: "clean", moderationCategory: "ignored" },
            organizationId,
          ),
        ),
        `${targetType} clean->clean`,
      ).resolves.toBe(true);
      await expect(
        ctx.t.run((c) =>
          adapter.applyState(
            c,
            targetId,
            { moderationStatus: "pending", moderationCategory: undefined },
            organizationId,
          ),
        ),
        `${targetType} clean->pending`,
      ).resolves.toBe(true);
      await expect(
        ctx.t.run((c) =>
          adapter.applyState(
            c,
            targetId,
            { moderationStatus: "clean", moderationCategory: undefined },
            organizationId,
          ),
        ),
        `${targetType} pending->clean`,
      ).resolves.toBe(true);
    }
  });
});

describe("moderation review fixes: lease expiry enforcement", () => {
  test("expired-but-unreclaimed lease rejects result and failure without applying", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_TEXT: undefined,
        ALLOW_UNMODERATED_FILES: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const organizationId = await createOrg(ctx, "Expired Lease Org");
        const resourceId = await ctx.t.run((c) =>
          c.db.insert("catalogResources", {
            organizationId,
            name: "Expired Lease Resource",
            category: "machine",
            type: "laser",
            description: "fixture",
            status: "available",
            quantityTotal: 1,
            imageFileIds: [],
            moderationStatus: "pending",
          }),
        );
        const taskId = await ctx.t.run((c) =>
          c.db.insert("moderationTasks", {
            organizationId,
            targetType: "catalogResource",
            targetId: resourceId,
            texts: ["lease text"],
            status: "pending",
            attempts: 0,
            nextAttemptAt: 0,
          }),
        );
        await ctx.t.run((c) =>
          c.db.patch("catalogResources", resourceId, {
            moderationTaskId: taskId,
          }),
        );
        const expiredClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId, now: Date.now() - 10_000, leaseMs: 1_000 },
        );
        if (!expiredClaim.claimed) throw new Error("expected claim");
        expect(expiredClaim.leaseUntil).toBeLessThan(Date.now());
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.applyModerationTaskResult,
            {
              taskId,
              flagged: false,
              categories: "",
              leaseUntil: expiredClaim.leaseUntil,
            },
          ),
        ).rejects.toThrow(/expired/i);
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.recordModerationFailure,
            {
              taskId,
              error: "late failure",
              leaseUntil: expiredClaim.leaseUntil,
            },
          ),
        ).rejects.toThrow(/expired/i);
        // No partial result/failure was applied; lease still needs reclaim.
        const after = await ctx.t.query(
          internal.content.moderationQueue.getModerationTask,
          { taskId },
        );
        expect(after).toMatchObject({
          status: "pending",
          attempts: 0,
          leaseUntil: expiredClaim.leaseUntil,
        });
        expect(
          await ctx.t.run((c) => c.db.get("catalogResources", resourceId)),
        ).toMatchObject({ moderationStatus: "pending" });

        const freshClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId, now: Date.now(), leaseMs: 60_000 },
        );
        if (!freshClaim.claimed) throw new Error("expected reclaim");
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.applyModerationTaskResult,
            {
              taskId,
              flagged: false,
              categories: "",
              leaseUntil: freshClaim.leaseUntil,
            },
          ),
        ).resolves.toEqual({ applied: true });
        expect(
          await ctx.t.run((c) => c.db.get("catalogResources", resourceId)),
        ).toMatchObject({ moderationStatus: "clean" });
      },
    );
  });

  test("lease mutation now parameter is validated", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_TEXT: undefined,
        ALLOW_UNMODERATED_FILES: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const organizationId = await createOrg(ctx, "Lease Now Org");
        const resourceId = await ctx.t.run((c) =>
          c.db.insert("catalogResources", {
            organizationId,
            name: "Now Resource",
            category: "machine",
            type: "laser",
            description: "fixture",
            status: "available",
            quantityTotal: 1,
            imageFileIds: [],
            moderationStatus: "pending",
          }),
        );
        const taskId = await ctx.t.run((c) =>
          c.db.insert("moderationTasks", {
            organizationId,
            targetType: "catalogResource",
            targetId: resourceId,
            texts: ["now text"],
            status: "pending",
            attempts: 0,
            nextAttemptAt: 0,
          }),
        );
        const claim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId, now: Date.now(), leaseMs: 60_000 },
        );
        if (!claim.claimed) throw new Error("expected claim");
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.applyModerationTaskResult,
            {
              taskId,
              flagged: false,
              categories: "",
              leaseUntil: claim.leaseUntil,
              now: Number.NaN,
            },
          ),
        ).rejects.toThrow(/now must be a finite timestamp/);
      },
    );
  });
});
