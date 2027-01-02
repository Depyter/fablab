// Adversarial moderation-integrity regressions: direct target adapters reject
// wrong/omitted org context without mutation, retry ignores corrupt preferred
// task pointers, and dummy-data wipe removes skipped/starved tasks + claims
// without touching other orgs.
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id, TableNames } from "../convex/_generated/dataModel";
import {
  applyModerationTargetState,
  gatherTargetTexts,
  loadModerationTargetState,
  MODERATION_TARGET_TYPES,
  type ModerationTargetType,
} from "../convex/content/service/moderationTargets";
import {
  createOrg,
  type InsertModerationTaskArgs,
  insertBooking,
  insertEventType,
  insertFile,
  insertModerationTask,
  storeBlob,
} from "./fixtures";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type OrgId = Id<"organizations">;
const QUEUE_ENV = {
  OPENAI_API_KEY: "test-key",
  ALLOW_UNMODERATED_TEXT: undefined,
  ALLOW_UNMODERATED_FILES: undefined,
} as const;
type TargetFixture = { targetId: string; read: () => Promise<unknown> };
const res = (
  ctx: Ctx,
  org: OrgId,
  name: string,
  moderationStatus: "failed" | "pending",
  moderationTaskId?: Id<"moderationTasks">,
): Promise<Id<"catalogResources">> =>
  ctx.t.run((c) =>
    c.db.insert("catalogResources", {
      organizationId: org,
      name,
      category: "machine",
      type: "laser",
      description: `${name} description`,
      status: "available",
      quantityTotal: 1,
      imageFileIds: [],
      moderationStatus,
      ...(moderationTaskId !== undefined ? { moderationTaskId } : {}),
    }),
  );
type TaskExtra = Partial<
  Omit<InsertModerationTaskArgs, "organizationId" | "targetType" | "targetId">
>;
const task = (
  ctx: Ctx,
  organizationId: OrgId,
  targetId: string,
  extra: TaskExtra = {},
) =>
  insertModerationTask(ctx.t, {
    organizationId,
    targetType: "catalogResource",
    targetId,
    ...extra,
  });
const moderationTaskRow = (ctx: Ctx, id: Id<"moderationTasks">) =>
  ctx.t.run((c) => c.db.get("moderationTasks", id));
const resourceRow = (ctx: Ctx, id: Id<"catalogResources">) =>
  ctx.t.run((c) => c.db.get("catalogResources", id));
const fileClaimRow = (ctx: Ctx, id: Id<"fileClaims">) =>
  ctx.t.run((c) => c.db.get("fileClaims", id));
const fileRecordRow = (ctx: Ctx, fileId: Id<"fileRecords">) =>
  ctx.t.run((c) => c.db.get("fileRecords", fileId));
async function insertPendingTargets(
  ctx: Ctx,
  org: OrgId,
): Promise<Record<ModerationTargetType, TargetFixture>> {
  const { conversationId } = await ctx.tMaker.mutation(
    api.comms.mutations.createConversation,
    { organizationId: org, title: "Adversarial Moderation" },
  );
  const { threadId } = await ctx.tMaker.mutation(
    api.comms.mutations.createThread,
    {
      organizationId: org,
      conversationId,
      title: "Adversarial Thread",
    },
  );
  const eventTypeId = await insertEventType(ctx.t, {
    organizationId: org,
    name: "Adversarial Event",
    slug: "adversarial-event",
    description: "adversarial fixture",
    moderationStatus: "pending",
  });
  const resourceId = await res(ctx, org, "Adversarial Resource", "pending");
  const materialId = await ctx.t.run((c) =>
    c.db.insert("catalogMaterials", {
      organizationId: org,
      name: "Adversarial Material",
      category: "Filament",
      unit: "g",
      currentStockMilli: 1000,
      moderationStatus: "pending",
    }),
  );
  const bookingId = await insertBooking(ctx.t, {
    organizationId: org,
    kind: "service_job",
    participantProfileId: ctx.makerId,
    title: "Adversarial Booking",
    description: "adversarial fixture",
    notes: "notes",
    status: "pending",
    totalCents: 0,
    totalPaidCents: 0,
    stockAllocated: false,
    moderationStatus: "pending",
  });
  const messageId = await ctx.t.run((c) =>
    c.db.insert("commsMessages", {
      organizationId: org,
      conversationId,
      threadId,
      senderKind: "system",
      content: "adversarial fixture",
      moderationStatus: "pending",
      createdAt: Date.now(),
    }),
  );
  const fileStorage = await storeBlob(ctx.t, "adversarial-bytes", "image/png");
  const fileId = await insertFile(ctx.t, {
    organizationId: org,
    storageId: fileStorage,
    originalName: "adversarial.png",
    mimeType: "image/png",
    status: "pending",
    moderationStatus: "pending",
    uploadedBy: ctx.makerId,
  });
  const target = <T extends TableNames>(
    targetId: string,
    table: T,
    id: Id<T>,
  ) => ({
    targetId,
    read: () => ctx.t.run((c) => c.db.get(table, id)),
  });
  return {
    eventType: target(eventTypeId, "eventTypes", eventTypeId),
    catalogResource: target(resourceId, "catalogResources", resourceId),
    catalogMaterial: target(materialId, "catalogMaterials", materialId),
    booking: target(bookingId, "bookings", bookingId),
    commsMessage: target(messageId, "commsMessages", messageId),
    fileRecord: target(fileId, "fileRecords", fileId),
  };
}
describe("adversarial: direct adapter organization enforcement", () => {
  test("wrong-org and omitted-org writes leave every target byte-identical", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Adapter Org A");
    const orgB = await createOrg(ctx, "Adapter Org B");
    const targets = await insertPendingTargets(ctx, orgA);
    for (const targetType of MODERATION_TARGET_TYPES) {
      const fixture = targets[targetType];
      const targetId = fixture.targetId;
      const before = JSON.stringify(await fixture.read());
      expect(before).toContain('"moderationStatus":"pending"');
      const cleanState = {
        moderationStatus: "clean" as const,
        moderationCategory: undefined,
        ...(targetType === "fileRecord" ? { mimeType: "image/png" } : {}),
      };
      const load = (org?: OrgId) =>
        ctx.t.run((c) =>
          loadModerationTargetState(c, targetType, targetId, org),
        );
      const apply = (org?: OrgId) =>
        ctx.t.run((c) =>
          applyModerationTargetState(c, targetType, targetId, cleanState, org),
        );
      const gather = (org?: OrgId) =>
        ctx.t.run((c) => gatherTargetTexts(c, targetType, targetId, org));
      const unchanged = async (label: string) =>
        expect(
          JSON.stringify(await fixture.read()),
          `${targetType} ${label}`,
        ).toBe(before);
      expect(
        await load(orgB),
        `${targetType} wrong-org loadState`,
      ).toMatchObject({ exists: false });
      expect(
        await gather(orgB),
        `${targetType} wrong-org gatherTexts`,
      ).toBeNull();
      expect(await apply(orgB), `${targetType} wrong-org applyState`).toBe(
        false,
      );
      await unchanged("row after wrong-org attempts");
      expect(await apply(), `${targetType} omitted-org applyState`).toBe(false);
      await unchanged("row after omitted-org applyState");
      const loaded = await load();
      expect(loaded).toMatchObject({ exists: false });
      if (targetType === "fileRecord") {
        await expect(gather()).rejects.toThrow(
          /do not support generic text moderation/,
        );
      } else {
        expect(await gather()).toBeNull();
        expect(
          await ctx.t.run((c) =>
            gatherTargetTexts(c, targetType, targetId, orgA),
          ),
        ).not.toBeNull();
      }
      expect(await apply(orgA), `${targetType} correct-org applyState`).toBe(
        true,
      );
      const after = JSON.stringify(await fixture.read());
      expect(after, `${targetType} row after correct-org apply`).toContain(
        '"moderationStatus":"clean"',
      );
      expect(after).not.toBe(before);
    }
  });
});
describe("adversarial: retry ignores corrupt preferred-task pointers", () => {
  test("pointer to another target's task (same org) is not revived or rewritten", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const org = await createOrg(ctx, "Retry Pointer Org");
      const retry = (targetId: Id<"catalogResources">) =>
        ctx.tMaker.mutation(api.content.moderationQueue.retryTargetModeration, {
          organizationId: org,
          targetType: "catalogResource",
          targetId,
        });
      const resourceB = await res(ctx, org, "Foreign Resource", "failed");
      const foreignTaskId = await task(ctx, org, resourceB, {
        status: "failed",
        attempts: 2,
        texts: ["foreign text"],
      });
      await ctx.t.run((c) =>
        c.db.patch("catalogResources", resourceB, {
          moderationTaskId: foreignTaskId,
        }),
      );
      const resourceA = await res(
        ctx,
        org,
        "Own Resource",
        "failed",
        foreignTaskId,
      );
      const ownTaskId = await task(ctx, org, resourceA, {
        status: "failed",
        attempts: 3,
        texts: ["stale own text"],
      });
      const retriedA = await retry(resourceA);
      expect(retriedA.taskId).not.toBeNull();
      expect(retriedA.taskId).not.toBe(foreignTaskId);
      expect(retriedA.taskId).not.toBe(ownTaskId);
      const freshTaskA = retriedA.taskId;
      if (freshTaskA === null) throw new Error("expected fresh task id");
      expect(await moderationTaskRow(ctx, foreignTaskId)).toMatchObject({
        organizationId: org,
        targetType: "catalogResource",
        targetId: resourceB,
        status: "failed",
        attempts: 2,
        texts: ["foreign text"],
      });
      expect(await resourceRow(ctx, resourceB)).toMatchObject({
        moderationStatus: "failed",
        moderationTaskId: foreignTaskId,
      });
      expect(await moderationTaskRow(ctx, ownTaskId)).toMatchObject({
        status: "superseded",
        texts: [],
      });
      expect(await moderationTaskRow(ctx, freshTaskA)).toMatchObject({
        status: "pending",
        attempts: 0,
        texts: ["Own Resource", "Own Resource description", "machine", "laser"],
      });
      expect(await resourceRow(ctx, resourceA)).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: freshTaskA,
      });
      const resourceC = await res(
        ctx,
        org,
        "Orphan Resource",
        "failed",
        foreignTaskId,
      );
      const retriedC = await retry(resourceC);
      expect(retriedC.taskId).not.toBeNull();
      expect(retriedC.taskId).not.toBe(foreignTaskId);
      expect(retriedC.taskId).not.toBe(ownTaskId);
      const freshTaskId = retriedC.taskId;
      if (freshTaskId === null) throw new Error("expected fresh task id");
      expect(await moderationTaskRow(ctx, freshTaskId)).toMatchObject({
        organizationId: org,
        targetType: "catalogResource",
        targetId: resourceC,
        status: "pending",
        attempts: 0,
      });
      expect(await moderationTaskRow(ctx, foreignTaskId)).toMatchObject({
        status: "failed",
        attempts: 2,
        texts: ["foreign text"],
      });
      expect(await resourceRow(ctx, resourceC)).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: freshTaskId,
      });
    });
  });
});
async function insertFileRecord(
  ctx: Ctx,
  org: OrgId | undefined,
  status: Doc<"fileRecords">["status"],
  opts: {
    moderationStatus?: Doc<"fileRecords">["moderationStatus"];
    claimedByType?: string;
    claimedById?: string;
  } = {},
): Promise<Id<"fileRecords">> {
  const storageId = await storeBlob(ctx.t, "reconcile-bytes", "image/png");
  return await insertFile(ctx.t, {
    ...(org !== undefined ? { organizationId: org } : {}),
    storageId,
    originalName: "reconcile.png",
    mimeType: "image/png",
    status,
    moderationStatus: opts.moderationStatus ?? "clean",
    uploadedBy: ctx.makerId,
    ...(opts.claimedByType !== undefined
      ? { claimedByType: opts.claimedByType }
      : {}),
    ...(opts.claimedById !== undefined
      ? { claimedById: opts.claimedById }
      : {}),
  });
}
const claimedFile = (ctx: Ctx, org: OrgId, id: string) =>
  insertFileRecord(ctx, org, "claimed", {
    claimedByType: "booking",
    claimedById: id,
  });
async function claimRowsFor(ctx: Ctx, fileId: Id<"fileRecords">) {
  return await ctx.t.run((c) =>
    c.db
      .query("fileClaims")
      .withIndex("by_file", (q) => q.eq("fileId", fileId))
      .collect(),
  );
}
describe("adversarial: dummy-data wipe completeness", () => {
  test("skipped tasks, starved org tasks, and fileClaims are wiped; other org untouched", async () => {
    await withEnv(
      {
        VITE_ENV: "development",
        ENABLE_DUMMY_SEEDER: "true",
        CONVEX_DEPLOYMENT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const orgA = await createOrg(ctx, "Dummy Wipe Org A");
        const orgB = await createOrg(ctx, "Dummy Wipe Org B");
        const claim = (
          fileId: Id<"fileRecords">,
          claimedById: string,
          org?: OrgId,
          claimedByType = "booking",
        ) =>
          ctx.t.run((c) =>
            c.db.insert("fileClaims", {
              fileId,
              claimedByType,
              claimedById,
              ...(org !== undefined ? { organizationId: org } : {}),
              createdAt: Date.now(),
            }),
          );
        const firstBTask = await task(ctx, orgB, "bulk-b");
        await ctx.t.run(async (c) => {
          for (let index = 1; index < 501; index += 1) {
            await c.db.insert("moderationTasks", {
              organizationId: orgB,
              targetType: "catalogResource",
              targetId: "bulk-b",
              texts: [],
              status: "pending",
              attempts: 0,
              nextAttemptAt: 0,
            });
          }
        });
        await task(ctx, orgA, "starved-a");
        await task(ctx, orgA, "skipped-a", { status: "skipped" });
        await task(ctx, orgB, "skipped-b", { status: "skipped" });
        const fileA = await claimedFile(ctx, orgA, "booking-a");
        const fileB = await claimedFile(ctx, orgB, "booking-b");
        const claimAOrgTagged = await claim(fileA, "booking-a", orgA);
        const claimAUntagged = await claim(
          fileA,
          "res-a",
          undefined,
          "catalogResource",
        );
        const claimB = await claim(fileB, "booking-b", orgB);
        const cleared = await ctx.tMaker.mutation(
          api.admin.dummyData.clearDummyData,
          { organizationId: orgA },
        );
        expect(cleared.deleted.moderationTasks).toBe(2);
        expect(cleared.deleted.fileClaims).toBe(2);
        expect(await fileRecordRow(ctx, fileA)).toBeNull();
        expect(await claimRowsFor(ctx, fileA)).toHaveLength(0);
        expect(await fileClaimRow(ctx, claimAOrgTagged)).toBeNull();
        expect(await fileClaimRow(ctx, claimAUntagged)).toBeNull();
        const tasksAfter = await ctx.t.run((c) =>
          c.db.query("moderationTasks").collect(),
        );
        expect(
          tasksAfter.filter((t) => t.organizationId === orgA),
        ).toHaveLength(0);
        expect(
          tasksAfter.filter((t) => t.organizationId === orgB),
        ).toHaveLength(502);
        expect(await moderationTaskRow(ctx, firstBTask)).not.toBeNull();
        expect(await fileRecordRow(ctx, fileB)).toMatchObject({
          organizationId: orgB,
          status: "claimed",
          claimedById: "booking-b",
        });
        expect(await fileClaimRow(ctx, claimB)).not.toBeNull();
        expect(await claimRowsFor(ctx, fileB)).toHaveLength(1);
      },
    );
  });
});
