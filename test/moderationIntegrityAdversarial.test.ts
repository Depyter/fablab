// Adversarial moderation-integrity regressions:
// - direct target-adapter calls with a wrong or omitted organization must
//   never leak or mutate a foreign target (loadState rejects mismatches,
//   gatherTexts returns null, applyState is a byte-identical no-op);
// - staff retry must ignore a corrupt preferred-task pointer that names a
//   failed/pending task owned by a different target in the same org;
// - file-claim reconciliation repairs pending records whose legacy owner
//   fields are stale (no claim rows) in bounded pages, idempotently; and
// - the dev dummy-data wipe removes skipped moderation tasks without
//   starvation behind >500 other-org rows, plus fileClaims for removed
//   files, while leaving other organizations untouched.
import { afterEach, describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  getModerationTargetAdapter,
  MODERATION_TARGET_TYPES,
  type ModerationTargetType,
} from "../convex/content/service/moderationTargets";
import { reconcileFileClaims } from "../convex/filesGateway/claims";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const QUEUE_ENV = {
  OPENAI_API_KEY: "test-key",
  ALLOW_UNMODERATED_TEXT: undefined,
  ALLOW_UNMODERATED_FILES: undefined,
} as const;

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

interface TargetFixture {
  targetId: string;
  read: () => Promise<unknown>;
}

/** One pending target of every type in org A, with raw-row readers. */
async function insertPendingTargets(
  ctx: Ctx,
  organizationId: Id<"organizations">,
): Promise<Record<ModerationTargetType, TargetFixture>> {
  const { conversationId } = await ctx.tMaker.mutation(
    api.comms.chat.createConversation,
    { organizationId, title: "Adversarial Moderation" },
  );
  const { threadId } = await ctx.tMaker.mutation(api.comms.chat.createThread, {
    organizationId,
    conversationId,
    title: "Adversarial Thread",
  });
  const eventTypeId = await ctx.t.run((c) =>
    c.db.insert("eventTypes", {
      organizationId,
      name: "Adversarial Event",
      slug: "adversarial-event",
      description: "adversarial fixture",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: "public",
      status: "active",
      moderationStatus: "pending",
    }),
  );
  const resourceId = await ctx.t.run((c) =>
    c.db.insert("catalogResources", {
      organizationId,
      name: "Adversarial Resource",
      category: "machine",
      type: "laser",
      description: "adversarial fixture",
      status: "available",
      quantityTotal: 1,
      imageFileIds: [],
      moderationStatus: "pending",
    }),
  );
  const materialId = await ctx.t.run((c) =>
    c.db.insert("catalogMaterials", {
      organizationId,
      name: "Adversarial Material",
      category: "Filament",
      unit: "g",
      currentStockMilli: 1000,
      moderationStatus: "pending",
    }),
  );
  const bookingId = await ctx.t.run((c) =>
    c.db.insert("bookings", {
      organizationId,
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
    }),
  );
  const messageId = await ctx.t.run((c) =>
    c.db.insert("commsMessages", {
      organizationId,
      conversationId,
      threadId,
      senderKind: "system",
      content: "adversarial fixture",
      moderationStatus: "pending",
      createdAt: Date.now(),
    }),
  );
  const fileId = await ctx.t.run(async (c) => {
    const storageId = await c.storage.store(
      new Blob(["adversarial-bytes"], { type: "image/png" }),
    );
    return await c.db.insert("fileRecords", {
      organizationId,
      storageId,
      originalName: "adversarial.png",
      mimeType: "image/png",
      status: "pending",
      moderationStatus: "pending",
      uploadedBy: ctx.makerId,
    });
  });
  return {
    eventType: {
      targetId: eventTypeId,
      read: () => ctx.t.run((c) => c.db.get("eventTypes", eventTypeId)),
    },
    catalogResource: {
      targetId: resourceId,
      read: () => ctx.t.run((c) => c.db.get("catalogResources", resourceId)),
    },
    catalogMaterial: {
      targetId: materialId,
      read: () => ctx.t.run((c) => c.db.get("catalogMaterials", materialId)),
    },
    booking: {
      targetId: bookingId,
      read: () => ctx.t.run((c) => c.db.get("bookings", bookingId)),
    },
    commsMessage: {
      targetId: messageId,
      read: () => ctx.t.run((c) => c.db.get("commsMessages", messageId)),
    },
    fileRecord: {
      targetId: fileId,
      read: () => ctx.t.run((c) => c.db.get("fileRecords", fileId)),
    },
  };
}

describe("adversarial: direct adapter organization enforcement", () => {
  test("wrong-org and omitted-org writes leave every target byte-identical", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Adapter Org A");
    const orgB = await createOrg(ctx, "Adapter Org B");
    const targets = await insertPendingTargets(ctx, orgA);

    for (const targetType of MODERATION_TARGET_TYPES) {
      const adapter = getModerationTargetAdapter(targetType);
      const fixture = targets[targetType];
      const targetId = fixture.targetId;
      const before = JSON.stringify(await fixture.read());
      expect(before).toContain('"moderationStatus":"pending"');

      // loadState with a supplied foreign org rejects without leaking the
      // foreign document/state (message keeps the queue error contracts).
      await expect(
        ctx.t.run((c) => adapter.loadState(c, targetId, orgB)),
        `${targetType} wrong-org loadState`,
      ).rejects.toThrow(
        /Moderation target not found in this organization \(organization mismatch\)/,
      );

      // gatherTexts with a supplied foreign org is a null no-op (for
      // fileRecord this precedes the generic-text fail-closed throw).
      expect(
        await ctx.t.run((c) => adapter.gatherTexts(c, targetId, orgB)),
        `${targetType} wrong-org gatherTexts`,
      ).toBeNull();

      // applyState with a supplied foreign org is a false no-op.
      expect(
        await ctx.t.run((c) =>
          adapter.applyState(
            c,
            targetId,
            {
              moderationStatus: "clean",
              moderationCategory: undefined,
              ...(targetType === "fileRecord" ? { mimeType: "image/png" } : {}),
            },
            orgB,
          ),
        ),
        `${targetType} wrong-org applyState`,
      ).toBe(false);
      expect(
        JSON.stringify(await fixture.read()),
        `${targetType} row after wrong-org attempts`,
      ).toBe(before);

      // applyState with an omitted organization fails closed for tagged
      // targets: writes require explicit org context.
      expect(
        await ctx.t.run((c) =>
          adapter.applyState(c, targetId, {
            moderationStatus: "clean",
            moderationCategory: undefined,
            ...(targetType === "fileRecord" ? { mimeType: "image/png" } : {}),
          }),
        ),
        `${targetType} omitted-org applyState`,
      ).toBe(false);
      expect(
        JSON.stringify(await fixture.read()),
        `${targetType} row after omitted-org applyState`,
      ).toBe(before);

      // Legacy unscoped reads still resolve the row and its real org;
      // fileRecord gather keeps its fail-closed generic-text throw.
      const loaded = await ctx.t.run((c) => adapter.loadState(c, targetId));
      expect(loaded).toMatchObject({ exists: true, organizationId: orgA });
      if (targetType === "fileRecord") {
        await expect(
          ctx.t.run((c) => adapter.gatherTexts(c, targetId)),
        ).rejects.toThrow(/do not support generic text moderation/);
      } else {
        const texts = await ctx.t.run((c) => adapter.gatherTexts(c, targetId));
        expect(texts, `${targetType} omitted-org gatherTexts`).not.toBeNull();
        expect(texts?.length).toBeGreaterThan(0);
      }

      // Correct-org write still works (pending -> clean is legal).
      expect(
        await ctx.t.run((c) =>
          adapter.applyState(
            c,
            targetId,
            {
              moderationStatus: "clean",
              moderationCategory: undefined,
              ...(targetType === "fileRecord" ? { mimeType: "image/png" } : {}),
            },
            orgA,
          ),
        ),
        `${targetType} correct-org applyState`,
      ).toBe(true);
      const after = JSON.stringify(await fixture.read());
      expect(after, `${targetType} row after correct-org apply`).toContain(
        '"moderationStatus":"clean"',
      );
      expect(after).not.toBe(before);
    }
  });
});

async function insertResource(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  moderationStatus: "failed" | "pending",
  moderationTaskId?: Id<"moderationTasks">,
): Promise<Id<"catalogResources">> {
  return await ctx.t.run((c) =>
    c.db.insert("catalogResources", {
      organizationId,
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
}

async function insertTask(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    targetId: string;
    status: "failed" | "pending";
    attempts: number;
    texts: string[];
  },
): Promise<Id<"moderationTasks">> {
  return await ctx.t.run((c) =>
    c.db.insert("moderationTasks", {
      organizationId: args.organizationId,
      targetType: "catalogResource",
      targetId: args.targetId,
      texts: args.texts,
      status: args.status,
      attempts: args.attempts,
      nextAttemptAt: 0,
    }),
  );
}

describe("adversarial: retry ignores corrupt preferred-task pointers", () => {
  test("pointer to another target's task (same org) is not revived or rewritten", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const orgA = await createOrg(ctx, "Retry Pointer Org");

      const resourceB = await insertResource(
        ctx,
        orgA,
        "Foreign Resource",
        "failed",
      );
      const foreignTaskId = await insertTask(ctx, {
        organizationId: orgA,
        targetId: resourceB,
        status: "failed",
        attempts: 2,
        texts: ["foreign text"],
      });
      await ctx.t.run((c) =>
        c.db.patch("catalogResources", resourceB, {
          moderationTaskId: foreignTaskId,
        }),
      );

      // Target A: failed, corruptly pointing at B's task, plus its own
      // failed task that the target-scoped fallback must revive instead.
      const resourceA = await insertResource(
        ctx,
        orgA,
        "Own Resource",
        "failed",
        foreignTaskId,
      );
      const ownTaskId = await insertTask(ctx, {
        organizationId: orgA,
        targetId: resourceA,
        status: "failed",
        attempts: 3,
        texts: ["stale own text"],
      });

      const retried = await ctx.tMaker.mutation(
        api.content.moderationQueue.retryTargetModeration,
        {
          organizationId: orgA,
          targetType: "catalogResource",
          targetId: resourceA,
        },
      );
      expect(retried).toEqual({ taskId: ownTaskId });

      // Foreign task and its target are byte-identical.
      expect(
        await ctx.t.run((c) => c.db.get("moderationTasks", foreignTaskId)),
      ).toMatchObject({
        organizationId: orgA,
        targetType: "catalogResource",
        targetId: resourceB,
        status: "failed",
        attempts: 2,
        texts: ["foreign text"],
      });
      expect(
        await ctx.t.run((c) => c.db.get("catalogResources", resourceB)),
      ).toMatchObject({
        moderationStatus: "failed",
        moderationTaskId: foreignTaskId,
      });

      // Own task was revived from A's current texts; A points at it.
      expect(
        await ctx.t.run((c) => c.db.get("moderationTasks", ownTaskId)),
      ).toMatchObject({
        status: "pending",
        attempts: 0,
        texts: ["Own Resource", "Own Resource description", "machine", "laser"],
      });
      expect(
        await ctx.t.run((c) => c.db.get("catalogResources", resourceA)),
      ).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: ownTaskId,
      });

      // Target C: corrupt pointer, no own task at all -> fresh enqueue,
      // foreign task still untouched.
      const resourceC = await insertResource(
        ctx,
        orgA,
        "Orphan Resource",
        "failed",
        foreignTaskId,
      );
      const retriedC = await ctx.tMaker.mutation(
        api.content.moderationQueue.retryTargetModeration,
        {
          organizationId: orgA,
          targetType: "catalogResource",
          targetId: resourceC,
        },
      );
      expect(retriedC.taskId).not.toBeNull();
      expect(retriedC.taskId).not.toBe(foreignTaskId);
      expect(retriedC.taskId).not.toBe(ownTaskId);
      const freshTaskId = retriedC.taskId;
      if (freshTaskId === null) throw new Error("expected fresh task id");
      expect(
        await ctx.t.run((c) => c.db.get("moderationTasks", freshTaskId)),
      ).toMatchObject({
        organizationId: orgA,
        targetType: "catalogResource",
        targetId: resourceC,
        status: "pending",
        attempts: 0,
      });
      expect(
        await ctx.t.run((c) => c.db.get("moderationTasks", foreignTaskId)),
      ).toMatchObject({
        status: "failed",
        attempts: 2,
        texts: ["foreign text"],
      });
      expect(
        await ctx.t.run((c) => c.db.get("catalogResources", resourceC)),
      ).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: freshTaskId,
      });
    });
  });
});

async function insertFileRecord(
  ctx: Ctx,
  args: {
    organizationId?: Id<"organizations">;
    status: Doc<"fileRecords">["status"];
    moderationStatus?: Doc<"fileRecords">["moderationStatus"];
    claimedByType?: string;
    claimedById?: string;
  },
): Promise<Id<"fileRecords">> {
  return await ctx.t.run(async (c) => {
    const storageId = await c.storage.store(
      new Blob(["reconcile-bytes"], { type: "image/png" }),
    );
    return await c.db.insert("fileRecords", {
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      storageId,
      originalName: "reconcile.png",
      mimeType: "image/png",
      status: args.status,
      moderationStatus: args.moderationStatus ?? "clean",
      uploadedBy: ctx.makerId,
      ...(args.claimedByType !== undefined
        ? { claimedByType: args.claimedByType }
        : {}),
      ...(args.claimedById !== undefined
        ? { claimedById: args.claimedById }
        : {}),
    });
  });
}

async function claimRowsFor(
  ctx: Ctx,
  fileId: Id<"fileRecords">,
): Promise<Array<Doc<"fileClaims">>> {
  return await ctx.t.run((c) =>
    c.db
      .query("fileClaims")
      .withIndex("by_file", (q) => q.eq("fileId", fileId))
      .collect(),
  );
}

describe("adversarial: reconcile repairs pending stale claim projections", () => {
  test("pending + stale owner fields + no claim rows are cleared in bounded pages, idempotently", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Reconcile Pending Org A");
    const orgB = await createOrg(ctx, "Reconcile Pending Org B");

    const staleA1 = await insertFileRecord(ctx, {
      organizationId: orgA,
      status: "pending",
      claimedByType: "booking",
      claimedById: "stale-a1",
    });
    const staleA2 = await insertFileRecord(ctx, {
      organizationId: orgA,
      status: "pending",
      claimedByType: "catalogResource",
      claimedById: "stale-a2",
    });
    const staleA3 = await insertFileRecord(ctx, {
      organizationId: orgA,
      status: "pending",
      claimedByType: "booking",
      claimedById: "stale-a3",
    });
    const cleanPending = await insertFileRecord(ctx, {
      organizationId: orgA,
      status: "pending",
    });
    const flaggedPending = await insertFileRecord(ctx, {
      organizationId: orgA,
      status: "pending",
      moderationStatus: "flagged",
      claimedByType: "booking",
      claimedById: "stale-flagged",
    });
    const staleB = await insertFileRecord(ctx, {
      organizationId: orgB,
      status: "pending",
      claimedByType: "booking",
      claimedById: "stale-b1",
    });

    // Org-scoped, one row per page: walks claimed (empty) then pending
    // scans via nextCursor and repairs exactly the three stale A records.
    let cursor: string | undefined;
    let totalUpdated = 0;
    let pages = 0;
    for (;;) {
      const page = await ctx.t.run((c) =>
        reconcileFileClaims(c, {
          organizationId: orgA,
          limit: 1,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      );
      totalUpdated += page.recordsUpdated;
      expect(page.adopted).toBe(0);
      pages += 1;
      cursor = page.nextCursor;
      if (!page.truncated) break;
      if (pages > 20) throw new Error("reconcile pagination did not terminate");
    }
    expect(totalUpdated).toBe(3);
    expect(cursor).toBeUndefined();

    for (const fileId of [staleA1, staleA2, staleA3]) {
      const record = await ctx.t.run((c) => c.db.get("fileRecords", fileId));
      expect(record).toMatchObject({ status: "pending" });
      expect(record?.claimedByType).toBeUndefined();
      expect(record?.claimedById).toBeUndefined();
      // Repair never resurrects a claim row for a pending record.
      expect(await claimRowsFor(ctx, fileId)).toHaveLength(0);
    }
    // Untouched: clean pending record, flagged record (never mutated),
    // and the other org's stale record under an A-scoped run.
    expect(
      await ctx.t.run((c) => c.db.get("fileRecords", cleanPending)),
    ).toMatchObject({ status: "pending" });
    expect(
      await ctx.t.run((c) => c.db.get("fileRecords", flaggedPending)),
    ).toMatchObject({
      status: "pending",
      moderationStatus: "flagged",
      claimedByType: "booking",
      claimedById: "stale-flagged",
    });
    expect(
      await ctx.t.run((c) => c.db.get("fileRecords", staleB)),
    ).toMatchObject({
      status: "pending",
      claimedByType: "booking",
      claimedById: "stale-b1",
    });

    // Idempotent second scoped run, then an unscoped run repairs only B.
    const again = await ctx.t.run((c) =>
      reconcileFileClaims(c, { organizationId: orgA }),
    );
    expect(again).toMatchObject({
      adopted: 0,
      removedOrphaned: 0,
      removedDeadEntities: 0,
      removedInvalid: 0,
      deduped: 0,
      recordsUpdated: 0,
    });
    const unscoped = await ctx.t.run((c) => reconcileFileClaims(c, {}));
    expect(unscoped.recordsUpdated).toBe(1);
    expect(
      await ctx.t.run((c) => c.db.get("fileRecords", staleB)),
    ).toMatchObject({ status: "pending" });
    expect(
      (await ctx.t.run((c) => c.db.get("fileRecords", staleB)))?.claimedById,
    ).toBeUndefined();
    const unscopedAgain = await ctx.t.run((c) => reconcileFileClaims(c, {}));
    expect(unscopedAgain).toMatchObject({
      adopted: 0,
      recordsUpdated: 0,
    });
  });
});

// --- Dummy-data wipe -------------------------------------------------------

type EnvKey = "VITE_ENV" | "ENABLE_DUMMY_SEEDER" | "CONVEX_DEPLOYMENT";
const savedEnv = new Map<EnvKey, string | undefined>();

function setEnv(key: EnvKey, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
});

async function insertModerationTask(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    status: Doc<"moderationTasks">["status"];
    targetId: string;
  },
): Promise<Id<"moderationTasks">> {
  return await ctx.t.run((c) =>
    c.db.insert("moderationTasks", {
      organizationId: args.organizationId,
      targetType: "catalogResource",
      targetId: args.targetId,
      texts: [],
      status: args.status,
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );
}

describe("adversarial: dummy-data wipe completeness", () => {
  test("skipped tasks, starved org tasks, and fileClaims are wiped; other org untouched", async () => {
    const ctx = await setupUsers();
    setEnv("VITE_ENV", "development");
    setEnv("ENABLE_DUMMY_SEEDER", "true");
    setEnv("CONVEX_DEPLOYMENT", undefined);
    const orgA = await createOrg(ctx, "Dummy Wipe Org A");
    const orgB = await createOrg(ctx, "Dummy Wipe Org B");

    // 501 other-org pending tasks inserted BEFORE org A's pending task:
    // a single take(500) by_status page filtered by org would starve A.
    const firstBTask = await insertModerationTask(ctx, {
      organizationId: orgB,
      status: "pending",
      targetId: "bulk-b",
    });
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
    await insertModerationTask(ctx, {
      organizationId: orgA,
      status: "pending",
      targetId: "starved-a",
    });
    await insertModerationTask(ctx, {
      organizationId: orgA,
      status: "skipped",
      targetId: "skipped-a",
    });
    await insertModerationTask(ctx, {
      organizationId: orgB,
      status: "skipped",
      targetId: "skipped-b",
    });

    const fileA = await insertFileRecord(ctx, {
      organizationId: orgA,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "booking-a",
    });
    const fileB = await insertFileRecord(ctx, {
      organizationId: orgB,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "booking-b",
    });
    const claimAOrgTagged = await ctx.t.run((c) =>
      c.db.insert("fileClaims", {
        fileId: fileA,
        organizationId: orgA,
        claimedByType: "booking",
        claimedById: "booking-a",
        createdAt: Date.now(),
      }),
    );
    const claimAUntagged = await ctx.t.run((c) =>
      c.db.insert("fileClaims", {
        fileId: fileA,
        claimedByType: "catalogResource",
        claimedById: "res-a",
        createdAt: Date.now(),
      }),
    );
    const claimB = await ctx.t.run((c) =>
      c.db.insert("fileClaims", {
        fileId: fileB,
        organizationId: orgB,
        claimedByType: "booking",
        claimedById: "booking-b",
        createdAt: Date.now(),
      }),
    );

    const cleared = await ctx.tMaker.mutation(
      api.admin.dummyData.clearDummyData,
      { organizationId: orgA },
    );
    expect(cleared.deleted.moderationTasks).toBe(2);
    expect(cleared.deleted.fileClaims).toBe(2);

    // Org A rows gone: pending (after 501 B rows), skipped, file, claims.
    expect(await ctx.t.run((c) => c.db.get("fileRecords", fileA))).toBeNull();
    expect(await claimRowsFor(ctx, fileA)).toHaveLength(0);
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", claimAOrgTagged)),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", claimAUntagged)),
    ).toBeNull();
    const tasksAfter = await ctx.t.run((c) =>
      c.db.query("moderationTasks").collect(),
    );
    expect(
      tasksAfter.filter((task) => task.organizationId === orgA),
    ).toHaveLength(0);
    // Org B untouched: all 502 tasks (501 pending + 1 skipped), file, claim.
    expect(
      tasksAfter.filter((task) => task.organizationId === orgB),
    ).toHaveLength(502);
    expect(
      await ctx.t.run((c) => c.db.get("moderationTasks", firstBTask)),
    ).not.toBeNull();
    expect(
      await ctx.t.run((c) => c.db.get("fileRecords", fileB)),
    ).toMatchObject({
      organizationId: orgB,
      status: "claimed",
      claimedById: "booking-b",
    });
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", claimB)),
    ).not.toBeNull();
    expect(await claimRowsFor(ctx, fileB)).toHaveLength(1);
  });
});
