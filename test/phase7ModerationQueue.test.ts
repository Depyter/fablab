import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { moderateTextItems } from "../convex/content/moderation";
import { normalizeModerationTexts } from "../convex/content/moderationQueue";
import { loadModerationTargetState } from "../convex/content/service/moderationTargets";
import {
  auditActions,
  createEventType,
  createOrg,
  HOUR_MS,
  insertModerationTask,
  moderationResponse,
  nextMonday9am,
  setupOrg,
} from "./fixtures";
import { setupUsers, type TestActor, type TestSetup } from "./helper";
import { runModerationAttempt } from "./moderationHelper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

type TargetType = Doc<"moderationTasks">["targetType"];
type OrgId = Id<"organizations">;
type TaskId = Id<"moderationTasks">;
type EventId = Id<"eventTypes">;
type ResId = Id<"catalogResources">;
type MatId = Id<"catalogMaterials">;
type ModTable =
  "eventTypes" | "catalogResources" | "catalogMaterials" | "bookings";

const Q_ENV = {
  OPENAI_API_KEY: "test-key",
  ALLOW_UNMODERATED_FILES: undefined,
  ALLOW_UNMODERATED_TEXT: undefined,
} as const;
const withQueueOrg = (
  name: string,
  fn: (ctx: TestSetup, org: OrgId) => Promise<void>,
) =>
  withEnv(Q_ENV, async () => {
    const ctx = await setupUsers();
    await fn(ctx, await setupOrg(ctx, name));
  });

const dbGet = <T extends ModTable>(ctx: TestSetup, table: T, id: Id<T>) =>
  ctx.t.run((c) => c.db.get(table, id));
const expDoc = async <T extends ModTable>(
  ctx: TestSetup,
  table: T,
  id: Id<T>,
  match: Record<string, unknown>,
) => {
  const doc = await dbGet(ctx, table, id);
  expect(doc).toMatchObject(match);
  return doc;
};

const tasksFor = async (t: TestSetup["t"], type: TargetType, id: string) =>
  (
    await t.run((c) =>
      c.db
        .query("moderationTasks")
        .withIndex("by_target_status", (q) =>
          q.eq("targetType", type).eq("targetId", id),
        )
        .collect(),
    )
  ).sort((a, b) => a._creationTime - b._creationTime);

function reqRow<T>(row: T | undefined, label: string): T {
  if (!row) throw new Error(`Missing ${label}`);
  return row;
}
const firstTask = async (
  ctx: TestSetup,
  type: TargetType,
  id: string,
  label = "task",
) => reqRow((await tasksFor(ctx.t, type, id))[0], label);
const pendTask = async (
  ctx: TestSetup,
  type: TargetType,
  id: string,
  label = "pending task",
) =>
  reqRow(
    (await tasksFor(ctx.t, type, id)).find((t) => t.status === "pending"),
    label,
  );

const makeEvent = (
  ctx: TestSetup,
  org: OrgId,
  ov: Partial<{
    name: string;
    slug: string;
    description: string;
    priceBookId: Id<"priceBooks">;
  }> = {},
) =>
  createEventType(ctx, org, {
    name: ov.name ?? "Moderated Workshop",
    slug: ov.slug ?? "moderated-workshop",
    description: ov.description ?? "Make pots",
    category: "Craft",
    tags: ["clay", "wheel"],
    requirements: ["apron", "towel"],
    ...(ov.priceBookId ? { priceBookId: ov.priceBookId } : {}),
  });

const makeRes = async (
  ctx: TestSetup,
  org: OrgId,
  ov: Partial<{
    name: string;
    description: string;
    category: string;
    type: string;
  }> = {},
) =>
  (
    await ctx.tMaker.mutation(api.catalog.resources.createResource, {
      organizationId: org,
      name: ov.name ?? "Moderated Resource",
      category: ov.category ?? "machine",
      type: ov.type ?? "laser",
      description: ov.description ?? "desc",
      quantityTotal: 1,
    })
  ).resourceId;

const makeMat = async (
  ctx: TestSetup,
  org: OrgId,
  ov: Partial<{
    name: string;
    category: string;
    unit: string;
    color: string;
  }> = {},
) =>
  (
    await ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
      organizationId: org,
      name: ov.name ?? "Moderated Material",
      category: ov.category ?? "Filament",
      unit: ov.unit ?? "g",
      initialStockMilli: 1000,
      ...(ov.color ? { color: ov.color } : {}),
    })
  ).materialId;

const updEv = (
  ctx: TestSetup,
  org: OrgId,
  id: EventId,
  p: { description?: string; capacity?: number },
) =>
  ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
    organizationId: org,
    eventTypeId: id,
    ...p,
  });
const updRes = (
  ctx: TestSetup,
  org: OrgId,
  id: ResId,
  p: { name?: string; description?: string; status?: "maintenance" },
) =>
  ctx.tMaker.mutation(api.catalog.resources.updateResource, {
    organizationId: org,
    resourceId: id,
    ...p,
  });
const updMat = (
  ctx: TestSetup,
  org: OrgId,
  id: MatId,
  p: { name?: string; color?: string; unitPriceCents?: number },
) =>
  ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
    organizationId: org,
    materialId: id,
    ...p,
  });

const getEv = (a: TestActor, org: OrgId, id: EventId) =>
  a.query(api.events.eventTypes.getEventType, {
    organizationId: org,
    eventTypeId: id,
  });
const listEv = (a: TestActor, org: OrgId) =>
  a.query(api.events.eventTypes.listEventTypes, { organizationId: org });
const getRes = (a: TestActor, org: OrgId, id: ResId) =>
  a.query(api.catalog.resources.getResource, {
    organizationId: org,
    resourceId: id,
  });
const listRes = (a: TestActor, org: OrgId) =>
  a.query(api.catalog.resources.listResources, { organizationId: org });
const getMat = (a: TestActor, org: OrgId, id: MatId) =>
  a.query(api.catalog.materials.getMaterial, {
    organizationId: org,
    materialId: id,
  });
const listMat = (a: TestActor, org: OrgId) =>
  a.query(api.catalog.materials.listMaterials, { organizationId: org });
const retryMod = (a: TestActor, org: OrgId, type: TargetType, id: string) =>
  a.mutation(api.content.moderationQueue.retryTargetModeration, {
    organizationId: org,
    targetType: type,
    targetId: id,
  });
const getTask = (ctx: TestSetup, id: TaskId) =>
  ctx.t.query(internal.content.moderationQueue.getModerationTask, {
    taskId: id,
  });
const patchDue = (ctx: TestSetup, id: TaskId) =>
  ctx.t.run((c) => c.db.patch("moderationTasks", id, { nextAttemptAt: 0 }));
const runTask = async (ctx: TestSetup, id: TaskId) => {
  const attempt = await runModerationAttempt(ctx, id);
  if (attempt.kind === "failed") {
    return {
      processed: false,
      status: "pending" as const,
      error: attempt.error,
    };
  }
  const value = attempt.returnValue as {
    kind?: string;
    flagged?: boolean;
    bypassed?: boolean;
    mimeType?: string;
  };
  await ctx.t.mutation(internal.content.moderationQueue.onModerationComplete, {
    workId: "test-work" as never,
    context: { taskId: id },
    result: { kind: "success", returnValue: attempt.returnValue },
  });
  if (value.kind === "verdict") {
    const task = await getTask(ctx, id);
    return {
      processed: true,
      status: task?.status ?? (value.flagged ? "flagged" : "clean"),
      flagged: value.flagged,
      applied: true,
    };
  }
  if (value.kind === "skipped") {
    return {
      processed: true,
      status: "skipped",
      flagged: false,
      applied: true,
    };
  }
  return {
    processed: false,
    status: "skipped",
    flagged: false,
    applied: false,
  };
};
const listPub = (ctx: TestSetup) =>
  ctx.t.query(api.publishing.discovery.listPublicEventTypes, {});
const getPub = (ctx: TestSetup, slug: string) =>
  ctx.t.query(api.publishing.discovery.getPublicEventType, { slug });
const getIcal = (ctx: TestSetup, slug: string) =>
  ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
    eventTypeSlug: slug,
  });
const findAudit = async (
  ctx: TestSetup,
  org: OrgId,
  action: string,
  targetId: string,
  targetType?: string,
) =>
  (await auditActions(ctx.t, org)).find(
    (r) =>
      r.action === action &&
      r.targetId === targetId &&
      (!targetType || r.targetType === targetType),
  );

const applyTaskResult = async (
  ctx: TestSetup,
  taskId: TaskId,
  flagged: boolean,
  categories = "",
) => {
  const task = await ctx.t.run((c) => c.db.get("moderationTasks", taskId));
  if (task?.status !== "pending") return { applied: false };
  const target = await ctx.t.run((c) =>
    loadModerationTargetState(
      c,
      task.targetType,
      task.targetId,
      task.organizationId,
    ),
  );
  const applied =
    target.exists &&
    target.moderationTaskId === taskId &&
    target.moderationStatus === "pending";
  await ctx.t.mutation(internal.content.moderationQueue.onModerationComplete, {
    workId: "test-work" as never,
    context: { taskId },
    result: {
      kind: "success",
      returnValue: { kind: "verdict", flagged, categories },
    },
  });
  return { applied };
};
const applyClean = async (ctx: TestSetup, taskId: TaskId) =>
  expect(await applyTaskResult(ctx, taskId, false)).toEqual({ applied: true });
async function recordFailure(ctx: TestSetup, taskId: TaskId, error: string) {
  const res = await ctx.t.mutation(
    internal.content.moderationQueue.recordModerationAttemptFailure,
    { taskId, error },
  );
  const task = await ctx.t.run((c) => c.db.get("moderationTasks", taskId));
  if (!task) return { attempts: res.attempts, status: "failed" };
  if (task.status === "pending" && res.attempts >= 3) {
    await ctx.t.mutation(
      internal.content.moderationQueue.onModerationComplete,
      {
        workId: "test-work" as never,
        context: { taskId },
        result: { kind: "failed", error },
      },
    );
    return { attempts: res.attempts, status: "failed" };
  }
  return { attempts: res.attempts, status: task.status };
}
async function failThree(ctx: TestSetup, taskId: TaskId, prefix = "fail") {
  await recordFailure(ctx, taskId, `${prefix} 1`);
  await recordFailure(ctx, taskId, `${prefix} 2`);
  return await recordFailure(ctx, taskId, `${prefix} 3`);
}

function omitProps(
  obj: unknown,
  fields: ReadonlyArray<string> = [
    "moderationStatus",
    "moderationCategory",
    "moderationTaskId",
  ],
) {
  for (const field of fields) expect(obj).not.toHaveProperty(field);
}

async function expectPublicHidden(ctx: TestSetup, slug: string) {
  expect(await listPub(ctx)).toEqual([]);
  expect(await getPub(ctx, slug)).toBeNull();
  await expect(getIcal(ctx, slug)).rejects.toThrow(/not found/);
}

describe("Phase 7 queued server-side text moderation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    openaiMock.create.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  test("event type lifecycle: pending hidden, clean/flagged gating, supersede, stale guard", async () => {
    await withQueueOrg("Moderation Queue Lab", async (ctx, org) => {
      const evId = await makeEvent(ctx, org);
      const targetId = evId as string;

      let tasks = await tasksFor(ctx.t, "eventType", targetId);
      expect(tasks).toHaveLength(1);
      const first = reqRow(tasks[0], "first moderation task");
      expect(first).toMatchObject({
        organizationId: org,
        targetType: "eventType",
        targetId,
        texts: [
          "Moderated Workshop",
          "Make pots",
          "apron\ntowel",
          "clay wheel",
          "Craft",
        ],
        status: "pending",
        attempts: 0,
      });
      expect(first.nextAttemptAt).toBeUndefined();
      expect(
        (
          await expDoc(ctx, "eventTypes", evId, {
            moderationStatus: "pending",
            moderationTaskId: first._id,
          })
        )?.moderationCategory,
      ).toBeUndefined();

      await expectPublicHidden(ctx, "moderated-workshop");
      expect(
        await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
          eventTypeSlug: "moderated-workshop",
        }),
      ).toEqual([]);

      const adminEv = await getEv(ctx.tMaker, org, evId);
      expect(adminEv).toMatchObject({ moderationStatus: "pending" });
      omitProps(adminEv, ["imagesStorageIds", "sampleStorageIds"]);
      omitProps(
        await ctx.tMaker.query(api.events.eventTypes.getEventTypeBySlug, {
          organizationId: org,
          slug: "moderated-workshop",
        }),
        ["imagesStorageIds", "sampleStorageIds"],
      );
      const adminList = await listEv(ctx.tMaker, org);
      expect(adminList).toHaveLength(1);
      expect(adminList[0]).toMatchObject({ moderationStatus: "pending" });
      omitProps(adminList[0], ["imagesStorageIds", "sampleStorageIds"]);

      await updEv(ctx, org, evId, { description: "Make bowls" });
      tasks = await tasksFor(ctx.t, "eventType", targetId);
      expect(tasks).toHaveLength(2);
      expect(
        reqRow(
          tasks.find((t) => t._id === first._id),
          "superseded task",
        ),
      ).toMatchObject({ status: "superseded", texts: [] });
      const second = reqRow(
        tasks.find((t) => t._id !== first._id),
        "second moderation task",
      );
      expect(second.status).toBe("pending");
      expect(second.texts[1]).toBe("Make bowls");
      await expDoc(ctx, "eventTypes", evId, {
        moderationStatus: "pending",
        moderationTaskId: second._id,
      });

      await applyClean(ctx, second._id);
      const cleanTask = await getTask(ctx, second._id);
      expect(cleanTask).toMatchObject({
        status: "clean",
        texts: [],
        attempts: 0,
      });
      expect(cleanTask?.leaseUntil).toBeUndefined();
      expect(cleanTask?.lastError).toBeUndefined();
      expect(
        (
          await expDoc(ctx, "eventTypes", evId, {
            moderationStatus: "clean",
            moderationTaskId: second._id,
          })
        )?.moderationCategory,
      ).toBeUndefined();
      expect((await listPub(ctx)).map((r) => r.slug)).toEqual([
        "moderated-workshop",
      ]);
      expect(await getPub(ctx, "moderated-workshop")).not.toBeNull();
      expect((await getIcal(ctx, "moderated-workshop")).filename).toBe(
        "moderation-queue-lab-moderated-workshop.ics",
      );

      await updEv(ctx, org, evId, { description: "Make vases" });
      tasks = await tasksFor(ctx.t, "eventType", targetId);
      expect(tasks).toHaveLength(3);
      expect(
        reqRow(
          tasks.find((t) => t._id === second._id),
          "old clean task",
        ).status,
      ).toBe("clean");
      const third = reqRow(
        tasks.find((t) => t._id !== first._id && t._id !== second._id),
        "third moderation task",
      );
      expect(third.status).toBe("pending");
      await expDoc(ctx, "eventTypes", evId, {
        moderationStatus: "pending",
        moderationTaskId: third._id,
      });

      expect(await applyTaskResult(ctx, third._id, true, "violence")).toEqual({
        applied: true,
      });
      expect(await getTask(ctx, third._id)).toMatchObject({
        status: "flagged",
        categories: "violence",
        texts: [],
      });
      await expDoc(ctx, "eventTypes", evId, {
        moderationStatus: "flagged",
        moderationCategory: "violence",
        moderationTaskId: third._id,
      });
      await expectPublicHidden(ctx, "moderated-workshop");
      expect(
        await findAudit(ctx, org, "moderation.flagged", targetId, "eventType"),
      ).toMatchObject({ details: "categories=violence" });

      const staleId = await insertModerationTask(ctx, {
        organizationId: org,
        targetType: "eventType",
        targetId,
        texts: ["stale"],
        nextAttemptAt: Date.now(),
      });
      expect(await applyTaskResult(ctx, staleId, false, "")).toEqual({
        applied: false,
      });
      await expDoc(ctx, "eventTypes", evId, {
        moderationStatus: "flagged",
        moderationCategory: "violence",
        moderationTaskId: third._id,
      });
    });
  });

  test("linked resources and materials are hidden publicly until clean and re-hidden when flagged", async () => {
    await withQueueOrg("Catalog Moderation Lab", async (ctx, org) => {
      const evId = await makeEvent(ctx, org, {
        name: "Linked Workshop",
        slug: "linked-workshop",
      });
      await applyClean(
        ctx,
        (await firstTask(ctx, "eventType", evId, "event task"))._id,
      );

      const resId = await makeRes(ctx, org, {
        name: "Laser Cutter",
        description: "40W cutter",
      });
      const resTasks = await tasksFor(ctx.t, "catalogResource", resId);
      expect(resTasks).toHaveLength(1);
      const resTask = reqRow(resTasks[0], "resource task");
      expect(resTask).toMatchObject({
        targetType: "catalogResource",
        targetId: resId,
        texts: ["Laser Cutter", "40W cutter", "machine", "laser"],
        status: "pending",
      });
      await expDoc(ctx, "catalogResources", resId, {
        moderationStatus: "pending",
        moderationTaskId: resTask._id,
      });

      const matId = await makeMat(ctx, org, {
        name: "PLA Blue",
        color: "blue",
      });
      const matTasks = await tasksFor(ctx.t, "catalogMaterial", matId);
      expect(matTasks).toHaveLength(1);
      const matTask = reqRow(matTasks[0], "material task");
      expect(matTask).toMatchObject({
        targetType: "catalogMaterial",
        targetId: matId,
        texts: ["PLA Blue", "Filament", "g", "blue"],
        status: "pending",
      });
      await expDoc(ctx, "catalogMaterials", matId, {
        moderationStatus: "pending",
        moderationTaskId: matTask._id,
      });

      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
        organizationId: org,
        eventTypeId: evId,
        resourceIds: [resId],
      });
      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
        organizationId: org,
        eventTypeId: evId,
        materialIds: [matId],
      });

      const pubBefore = await getPub(ctx, "linked-workshop");
      expect(pubBefore?.resources).toEqual([]);
      expect(pubBefore?.materials).toEqual([]);

      await applyClean(ctx, resTask._id);
      const pubResClean = await getPub(ctx, "linked-workshop");
      expect(pubResClean?.resources.map((r) => r._id)).toEqual([resId]);
      expect(pubResClean?.materials).toEqual([]);

      await applyClean(ctx, matTask._id);
      expect(
        (await getPub(ctx, "linked-workshop"))?.materials.map((m) => m._id),
      ).toEqual([matId]);

      await updRes(ctx, org, resId, { name: "Laser Cutter Pro" });
      const nextResTask = await pendTask(
        ctx,
        "catalogResource",
        resId,
        "pending updated resource task",
      );
      expect(nextResTask.texts[0]).toBe("Laser Cutter Pro");
      expect((await getPub(ctx, "linked-workshop"))?.resources).toEqual([]);
      await applyTaskResult(ctx, nextResTask._id, true, "violence");
      expect((await getPub(ctx, "linked-workshop"))?.resources).toEqual([]);
      await expDoc(ctx, "catalogResources", resId, {
        moderationStatus: "flagged",
        moderationCategory: "violence",
      });

      await updMat(ctx, org, matId, { name: "PLA Red" });
      const nextMatTask = await pendTask(
        ctx,
        "catalogMaterial",
        matId,
        "pending updated material task",
      );
      expect(nextMatTask.texts[0]).toBe("PLA Red");
      expect((await getPub(ctx, "linked-workshop"))?.materials).toEqual([]);
      await applyTaskResult(ctx, nextMatTask._id, true, "hate");
      expect((await getPub(ctx, "linked-workshop"))?.materials).toEqual([]);
      await expDoc(ctx, "catalogMaterials", matId, {
        moderationStatus: "flagged",
        moderationCategory: "hate",
      });

      expect(await getRes(ctx.tMaker, org, resId)).not.toHaveProperty(
        "imageFileIds",
      );
      expect(await getMat(ctx.tMaker, org, matId)).not.toHaveProperty(
        "imageFileId",
      );
    });
  });

  test("booking create/update moderation lifecycle with flagged audit", async () => {
    await withQueueOrg("Booking Moderation Lab", async (ctx, org) => {
      const formResponses = JSON.stringify({ notes: "extra details" });
      const { bookingId } = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId: org,
          kind: "resource_booking",
          title: "Booking title",
          description: "Booking description",
          notes: "Booking notes",
          formResponses,
          lines: [],
        },
      );
      const targetId = bookingId as string;
      let tasks = await tasksFor(ctx.t, "booking", targetId);
      expect(tasks).toHaveLength(1);
      const first = reqRow(tasks[0], "booking task");
      expect(first).toMatchObject({
        organizationId: org,
        targetType: "booking",
        targetId,
        texts: [
          "Booking title",
          "Booking description",
          "Booking notes",
          formResponses,
        ],
        status: "pending",
      });
      await expDoc(ctx, "bookings", bookingId, {
        moderationStatus: "pending",
        moderationTaskId: first._id,
      });

      await applyClean(ctx, first._id);
      await expDoc(ctx, "bookings", bookingId, {
        moderationStatus: "clean",
        moderationTaskId: first._id,
      });

      await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId: org,
        bookingId,
        notes: "Updated booking notes",
      });
      tasks = await tasksFor(ctx.t, "booking", targetId);
      expect(tasks).toHaveLength(2);
      expect(
        reqRow(
          tasks.find((t) => t._id === first._id),
          "old clean booking task",
        ).status,
      ).toBe("clean");
      const second = reqRow(
        tasks.find((t) => t._id !== first._id),
        "second booking task",
      );
      expect(second).toMatchObject({
        status: "pending",
        texts: [
          "Booking title",
          "Booking description",
          "Updated booking notes",
          formResponses,
        ],
      });
      await expDoc(ctx, "bookings", bookingId, {
        moderationStatus: "pending",
        moderationTaskId: second._id,
      });

      expect(
        await applyTaskResult(ctx, second._id, true, "harassment"),
      ).toEqual({ applied: true });
      await expDoc(ctx, "bookings", bookingId, {
        moderationStatus: "flagged",
        moderationCategory: "harassment",
        moderationTaskId: second._id,
      });
      expect(
        await findAudit(ctx, org, "moderation.flagged", targetId, "booking"),
      ).toMatchObject({ details: "categories=harassment" });
    });
  });

  test("failure retries increment attempts and terminal failure marks target failed with audit", async () => {
    await withQueueOrg("Failure Moderation Lab", async (ctx, org) => {
      const resId = await makeRes(ctx, org, {
        name: "Retry Resource",
        description: "Retry",
      });
      const task = await firstTask(
        ctx,
        "catalogResource",
        resId,
        "resource task",
      );
      expect(await getTask(ctx, task._id)).toMatchObject({
        _id: task._id,
        status: "pending",
      });
      expect(await recordFailure(ctx, task._id, "first failure")).toEqual({
        attempts: 1,
        status: "pending",
      });
      const after1 = await getTask(ctx, task._id);
      expect(after1).toMatchObject({
        attempts: 1,
        status: "pending",
        lastError: "first failure",
      });
      expect(after1?.leaseUntil).toBeUndefined();
      expect(await recordFailure(ctx, task._id, "second failure")).toEqual({
        attempts: 2,
        status: "pending",
      });
      const after2 = await getTask(ctx, task._id);
      expect(after2).toMatchObject({
        attempts: 2,
        status: "pending",
        lastError: "second failure",
      });
      expect(after2?.leaseUntil).toBeUndefined();
      expect(await recordFailure(ctx, task._id, `${"e".repeat(608)}`)).toEqual({
        attempts: 3,
        status: "failed",
      });
      const after3 = await getTask(ctx, task._id);
      expect(after3).toMatchObject({
        attempts: 3,
        status: "failed",
        texts: [],
      });
      expect(after3?.lastError).toHaveLength(500);
      expect(after3?.leaseUntil).toBeUndefined();
      expect(await recordFailure(ctx, task._id, "ignored")).toEqual({
        attempts: 3,
        status: "failed",
      });
      const target = await expDoc(ctx, "catalogResources", resId, {
        moderationStatus: "failed",
        moderationTaskId: task._id,
      });
      expect(target?.moderationCategory).toBeUndefined();
      const failureAudit = await findAudit(
        ctx,
        org,
        "moderation.failed",
        resId,
        "catalogResource",
      );
      expect(failureAudit).toBeDefined();
      expect(failureAudit?.details?.startsWith("error=")).toBe(true);
      expect(failureAudit?.details?.length).toBe(6 + 300);
      expect(failureAudit?.details).not.toContain("Retry Resource");
    });
  });

  test("without an OpenAI key moderation queues fail-closed (pending hidden) and worker records failure", async () => {
    await withEnv({ ...Q_ENV, OPENAI_API_KEY: undefined }, async () => {
      const ctx = await setupUsers();
      const org = await setupOrg(ctx, "No Key Moderation Lab");
      const evId = await makeEvent(ctx, org, {
        name: "Unmoderated Workshop",
        slug: "unmoderated-workshop",
      });
      const tasks = await tasksFor(ctx.t, "eventType", evId);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).toMatchObject({ status: "pending" });
      await expDoc(ctx, "eventTypes", evId, {
        moderationStatus: "pending",
        moderationTaskId: tasks[0]?._id,
      });
      expect(await listPub(ctx)).toEqual([]);
      expect(await getPub(ctx, "unmoderated-workshop")).toBeNull();

      const task = reqRow(tasks[0], "task");
      expect(await runModerationAttempt(ctx, task._id)).toEqual({
        kind: "failed",
        error: "OPENAI_API_KEY is not configured",
      });
      expect(await getTask(ctx, task._id)).toMatchObject({
        status: "pending",
        attempts: 1,
        lastError: "OPENAI_API_KEY is not configured",
      });
      await expDoc(ctx, "eventTypes", evId, { moderationStatus: "pending" });
    });
  });

  test("ALLOW_UNMODERATED_TEXT=true is the only text bypass; ALLOW_UNMODERATED_FILES does not bypass text", async () => {
    await withEnv({ ...Q_ENV, ALLOW_UNMODERATED_FILES: "true" }, async () => {
      const ctx = await setupUsers();
      const org = await setupOrg(ctx, "File Flag Moderation Lab");
      const evId = await makeEvent(ctx, org, {
        name: "File Flag Workshop",
        slug: "file-flag-workshop",
      });
      expect(await tasksFor(ctx.t, "eventType", evId)).toHaveLength(1);
      await expDoc(ctx, "eventTypes", evId, { moderationStatus: "pending" });
      expect(await listPub(ctx)).toEqual([]);
    });

    await withEnv({ ...Q_ENV, ALLOW_UNMODERATED_TEXT: "true" }, async () => {
      const ctx = await setupUsers();
      const org = await setupOrg(ctx, "Bypass Moderation Lab");
      const evId = await makeEvent(ctx, org, {
        name: "Bypassed Workshop",
        slug: "bypassed-workshop",
      });
      expect(await tasksFor(ctx.t, "eventType", evId)).toEqual([]);
      const doc = await expDoc(ctx, "eventTypes", evId, {
        moderationStatus: "clean",
      });
      expect(doc?.moderationTaskId).toBeUndefined();
      expect((await listPub(ctx)).map((r) => r.slug)).toEqual([
        "bypassed-workshop",
      ]);
    });
  });

  test("queue text bounds fail closed and content mutations reject oversized fields", async () => {
    expect(() =>
      normalizeModerationTexts(Array.from({ length: 21 }, () => "x")),
    ).toThrow(/at most 20/);
    expect(() => normalizeModerationTexts(["x".repeat(10_001)])).toThrow(
      /at most 10000/,
    );
    expect(() =>
      normalizeModerationTexts([
        ...Array.from({ length: 5 }, () => "x".repeat(10_000)),
        "x",
      ]),
    ).toThrow(/at most 50000 characters in total/);
    expect(
      normalizeModerationTexts(["x".repeat(10_000), "  ", " ok "]),
    ).toEqual(["x".repeat(10_000), "ok"]);

    await withQueueOrg("Bounds Moderation Lab", async (ctx, org) => {
      const badEventCases: Array<
        [
          {
            name: string;
            slug: string;
            description: string;
            category?: string;
            tags?: string[];
            requirements?: string[];
          },
          RegExp,
        ]
      > = [
        [
          { name: "n".repeat(201), slug: "too-long-name", description: "ok" },
          /name must be at most 200/,
        ],
        [
          {
            name: "Long Desc",
            slug: "too-long-desc",
            description: "d".repeat(5001),
          },
          /description must be at most 5000/,
        ],
        [
          {
            name: "Long Cat",
            slug: "too-long-cat",
            description: "ok",
            category: "c".repeat(101),
          },
          /category must be at most 100/,
        ],
        [
          {
            name: "Too Many Tags",
            slug: "too-many-tags",
            description: "ok",
            tags: Array.from({ length: 21 }, (_, i) => `tag${i}`),
          },
          /tags must contain at most 20/,
        ],
        [
          {
            name: "Long Tag",
            slug: "long-tag",
            description: "ok",
            tags: ["t".repeat(51)],
          },
          /each tag must be at most 50/,
        ],
        [
          {
            name: "Too Many Requirements",
            slug: "too-many-requirements",
            description: "ok",
            requirements: Array.from({ length: 21 }, (_, i) => `req${i}`),
          },
          /requirements must contain at most 20/,
        ],
        [
          {
            name: "Long Requirement",
            slug: "long-requirement",
            description: "ok",
            requirements: ["r".repeat(501)],
          },
          /each requirement must be at most 500/,
        ],
      ];
      for (const [extra, pat] of badEventCases) {
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
            organizationId: org,
            timeZone: "Asia/Manila",
            durationMinutes: 60,
            capacity: 5,
            ...extra,
          }),
        ).rejects.toThrow(pat);
      }

      const evId = await createEventType(ctx, org, {
        name: "N".repeat(200),
        slug: "max-bound-event",
        description: "D".repeat(5000),
      });
      const evTasks = await tasksFor(ctx.t, "eventType", evId);
      expect(evTasks[0]?.texts[0]).toHaveLength(200);
      expect(evTasks[0]?.texts[1]).toHaveLength(5000);

      for (const [ov, pat] of [
        [{ name: "n".repeat(201) }, /name must be at most 200/],
        [
          { name: "ok", category: "c".repeat(101) },
          /category must be at most 100/,
        ],
        [{ name: "ok", type: "t".repeat(101) }, /type must be at most 100/],
        [
          { name: "ok", description: "d".repeat(5001) },
          /description must be at most 5000/,
        ],
      ] as const) {
        await expect(makeRes(ctx, org, ov)).rejects.toThrow(pat);
      }

      for (const [ov, pat] of [
        [{ name: "n".repeat(201) }, /name must be at most 200/],
        [
          { name: "ok", category: "c".repeat(101) },
          /category must be at most 100/,
        ],
        [{ name: "ok", unit: "u".repeat(51) }, /unit must be at most 50/],
        [{ name: "ok", color: "c".repeat(101) }, /color must be at most 100/],
      ] as const) {
        await expect(makeMat(ctx, org, ov)).rejects.toThrow(pat);
      }

      const baseB = {
        organizationId: org,
        kind: "resource_booking" as const,
        description: "ok",
        lines: [],
      };
      for (const [ov, pat] of [
        [{ title: "t".repeat(201) }, /title must be at most 200/],
        [
          { title: "ok", description: "d".repeat(5001) },
          /description must be at most 5000/,
        ],
        [
          { title: "ok", notes: "n".repeat(5001) },
          /notes must be at most 5000/,
        ],
        [
          { title: "ok", formResponses: "f".repeat(10_001) },
          /formResponses must be at most 10000/,
        ],
      ] as const) {
        await expect(
          ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
            ...baseB,
            ...ov,
          }),
        ).rejects.toThrow(pat);
      }

      await expect(
        ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
          organizationId: org,
          eventTypeId: evId,
          name: "n".repeat(201),
          description: "ok",
          notes: "ok",
          fulfillmentMode: "self-service",
          material: "provide-own",
          pricing: "Default",
          booking: {
            startTime: nextMonday9am(),
            endTime: nextMonday9am() + HOUR_MS,
          },
        }),
      ).rejects.toThrow(/name must be at most 200/);

      const { bookingId } = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        { ...baseB, title: "Editable" },
      );
      for (const [ov, pat] of [
        [{ title: "t".repeat(201) }, /title must be at most 200/],
        [{ description: "d".repeat(5001) }, /description must be at most 5000/],
        [{ notes: "n".repeat(5001) }, /notes must be at most 5000/],
        [
          { formResponses: "f".repeat(10_001) },
          /formResponses must be at most 10000/,
        ],
      ] as const) {
        await expect(
          ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
            organizationId: org,
            bookingId,
            ...ov,
          }),
        ).rejects.toThrow(pat);
      }
    });
  });

  test("non-pending tasks return stale from the worker without calling the provider", async () => {
    await withQueueOrg("Stale Task Moderation Lab", async (ctx, org) => {
      const resId = await makeRes(ctx, org, {
        name: "Stale Task Resource",
        description: "stale test",
      });
      const task = await firstTask(ctx, "catalogResource", resId, "stale task");
      await ctx.t.run((c) =>
        c.db.patch("moderationTasks", task._id, {
          status: "superseded",
          texts: [],
        }),
      );
      expect(await runModerationAttempt(ctx, task._id)).toEqual({
        kind: "success",
        returnValue: { kind: "stale" },
      });
      expect(openaiMock.create).not.toHaveBeenCalled();
      expect(await getTask(ctx, task._id)).toMatchObject({
        status: "superseded",
        texts: [],
      });
      expect(
        await ctx.t.run((c) => c.db.get("catalogResources", resId)),
      ).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: task._id,
      });
    });
  });

  test("supersede is bounded to pending+50 failed tasks and clears texts", async () => {
    await withQueueOrg("Supersede Moderation Lab", async (ctx, org) => {
      const resId = await makeRes(ctx, org, {
        name: "Supersede Resource",
        description: "first",
      });
      const pending = await firstTask(
        ctx,
        "catalogResource",
        resId,
        "initial pending task",
      );
      await ctx.t.run(async (c) => {
        for (let i = 0; i < 55; i++) {
          await c.db.insert("moderationTasks", {
            organizationId: org,
            targetType: "catalogResource",
            targetId: resId,
            texts: [`failed ${i}`],
            status: "failed",
            attempts: 3,
            nextAttemptAt: Date.now(),
          });
        }
      });

      await updRes(ctx, org, resId, { description: "second" });
      const tasks = await tasksFor(ctx.t, "catalogResource", resId);
      expect(
        reqRow(
          tasks.find((t) => t._id === pending._id),
          "old pending task",
        ),
      ).toMatchObject({ status: "superseded", texts: [] });
      expect(
        tasks.filter((t) => t.status === "superseded" && t.texts.length === 0)
          .length,
      ).toBe(51);
      expect(tasks.filter((t) => t.status === "failed")).toHaveLength(5);
      expect(tasks.filter((t) => t.status === "pending")).toHaveLength(1);
    });
  });

  test("purgeModerationTasks deletes only old terminal tasks", async () => {
    await withQueueOrg("Purge Moderation Lab", async (ctx, org) => {
      for (const status of [
        "clean",
        "flagged",
        "failed",
        "superseded",
        "pending",
      ] as const) {
        await insertModerationTask(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: `target-${status}`,
          status,
          attempts: status === "failed" ? 3 : 0,
          nextAttemptAt: Date.now(),
        });
      }
      vi.advanceTimersByTime(5);
      expect(
        await ctx.t.mutation(
          internal.content.moderationQueue.purgeModerationTasks,
          { maxAgeMs: 0, limit: 100 },
        ),
      ).toEqual({ deleted: 4 });
      const remaining = await ctx.t.run((c) =>
        c.db.query("moderationTasks").collect(),
      );
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.status).toBe("pending");
      expect(
        await ctx.t.mutation(
          internal.content.moderationQueue.purgeModerationTasks,
          { maxAgeMs: 60_000, limit: 100 },
        ),
      ).toEqual({ deleted: 0 });
    });
  });

  test("retryTargetModeration enforces staff/org/state, rebuilds texts, schedules and audits", async () => {
    await withQueueOrg("Retry Moderation Lab", async (ctx, org) => {
      const otherOrg = await createOrg(ctx, "Retry Other Org");
      const resId = await makeRes(ctx, org, {
        name: "Retry Resource",
        description: "Retry",
      });
      const task = await firstTask(ctx, "catalogResource", resId, "retry task");
      expect(await failThree(ctx, task._id, "boom")).toEqual({
        attempts: 3,
        status: "failed",
      });

      await expDoc(ctx, "catalogResources", resId, {
        moderationStatus: "failed",
      });
      expect(await listRes(ctx.tHarley, org)).toEqual([]);
      await expect(getRes(ctx.tHarley, org, resId)).rejects.toThrow(
        /not available/,
      );
      await expect(
        retryMod(ctx.tHarley, org, "catalogResource", resId),
      ).rejects.toThrow(/insufficient-role/);

      const otherResId = await makeRes(ctx, otherOrg, {
        name: "Other Resource",
        description: "Other",
      });
      await expect(
        retryMod(ctx.tMaker, org, "catalogResource", otherResId),
      ).rejects.toThrow(/not found in this organization/);

      await ctx.t.run((c) =>
        c.db.patch("catalogResources", resId, {
          description: "Updated after failure",
        }),
      );
      expect(await retryMod(ctx.tMaker, org, "catalogResource", resId)).toEqual(
        { taskId: task._id },
      );
      const retriedTask = await getTask(ctx, task._id);
      expect(retriedTask).toMatchObject({
        status: "pending",
        attempts: 0,
        texts: ["Retry Resource", "Updated after failure", "machine", "laser"],
      });
      expect(retriedTask?.leaseUntil).toBeUndefined();
      expect(retriedTask?.lastError).toBeUndefined();
      expect(retriedTask?.categories).toBeUndefined();
      expect(
        (
          await expDoc(ctx, "catalogResources", resId, {
            moderationStatus: "pending",
            moderationTaskId: task._id,
          })
        )?.moderationCategory,
      ).toBeUndefined();
      expect(
        await findAudit(
          ctx,
          org,
          "moderation.retried",
          resId,
          "catalogResource",
        ),
      ).toBeDefined();

      await applyClean(ctx, task._id);
      await expect(
        retryMod(ctx.tMaker, org, "catalogResource", resId),
      ).rejects.toThrow(/pending or failed/);
    });
  });

  test("only text changes enqueue; bypass reconciles pending/flagged targets on text edits", async () => {
    await withQueueOrg("Changed Text Lab", async (ctx, org) => {
      const evId = await makeEvent(ctx, org, {
        name: "Changed Event",
        slug: "changed-event",
      });
      const resId = await makeRes(ctx, org, {
        name: "Changed Resource",
        description: "first",
      });
      const matId = await makeMat(ctx, org, { name: "Changed Material" });
      const { bookingId } = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId: org,
          kind: "resource_booking",
          title: "Changed Booking",
          description: "first",
          lines: [],
        },
      );

      const assertTaskCounts = async (expected: number) => {
        for (const [type, id] of [
          ["eventType", evId],
          ["catalogResource", resId],
          ["catalogMaterial", matId],
          ["booking", bookingId],
        ] as const) {
          expect(await tasksFor(ctx.t, type, id)).toHaveLength(expected);
        }
      };
      await assertTaskCounts(1);

      await updEv(ctx, org, evId, { capacity: 6 });
      await updRes(ctx, org, resId, { status: "maintenance" });
      await updMat(ctx, org, matId, { unitPriceCents: 500 });
      await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId: org,
        bookingId,
        materialMode: "buy-from-lab",
      });
      await assertTaskCounts(1);

      await updEv(ctx, org, evId, { description: "changed" });
      await updRes(ctx, org, resId, { description: "changed" });
      await updMat(ctx, org, matId, { name: "Changed Material 2" });
      await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId: org,
        bookingId,
        notes: "changed",
      });
      await assertTaskCounts(2);

      await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, async () => {
        await updRes(ctx, org, resId, { description: "bypassed edit" });
        const resTasks = await tasksFor(ctx.t, "catalogResource", resId);
        expect(resTasks).toHaveLength(2);
        expect(resTasks.find((t) => t.status === "pending")).toBeUndefined();
        expect(resTasks.find((t) => t.status === "superseded")?.texts).toEqual(
          [],
        );
        const cleanRes = await expDoc(ctx, "catalogResources", resId, {
          moderationStatus: "clean",
        });
        expect(cleanRes?.moderationTaskId).toBeUndefined();
        expect(cleanRes?.moderationCategory).toBeUndefined();

        await applyTaskResult(
          ctx,
          (
            await pendTask(
              ctx,
              "catalogMaterial",
              matId,
              "pending material task",
            )
          )._id,
          true,
          "hate",
        );
        await expDoc(ctx, "catalogMaterials", matId, {
          moderationStatus: "flagged",
        });
        await updMat(ctx, org, matId, { color: "green" });
        const cleanMat = await expDoc(ctx, "catalogMaterials", matId, {
          moderationStatus: "clean",
        });
        expect(cleanMat?.moderationCategory).toBeUndefined();
        expect(cleanMat?.moderationTaskId).toBeUndefined();
      });
    });
  });

  test("pending/flagged/failed moderation is enforced on reads and writes across events, calendar and bookings", async () => {
    await withQueueOrg("Enforcement Lab", async (ctx, org) => {
      const start = nextMonday9am();
      const end = start + HOUR_MS;
      const { priceBookId } = await ctx.tMaker.mutation(
        api.catalog.priceBooks.createPriceBook,
        { organizationId: org, name: "Enforcement Flat", currency: "PHP" },
      );
      await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId: org,
        priceBookId,
        itemId: "ticket",
        kind: "flat",
        amountCents: 10_000,
      });
      const resId = await makeRes(ctx, org, {
        name: "Enforcement Room",
        category: "room",
        type: "space",
        description: "room",
      });
      const evId = await makeEvent(ctx, org, {
        name: "Enforcement Workshop",
        slug: "enforcement-workshop",
        priceBookId,
      });
      const { occurrenceId, eventSeriesId } = await ctx.tMaker.mutation(
        api.events.occurrences.createOccurrence,
        {
          organizationId: org,
          eventTypeId: evId,
          startsAt: start,
          endsAt: end,
          resourceIds: [resId],
        },
      );

      const listUpcoming = (a: TestActor) =>
        a.query(api.events.occurrences.listUpcomingOccurrences, {
          organizationId: org,
        });
      const listWorkshops = (a: TestActor) =>
        a.query(api.events.workshopEvents.listWorkshopEvents, {
          organizationId: org,
          status: "all",
        });
      const calFrame = (a: TestActor) =>
        a.query(api.calendar.booking.getCalendarFrame, { organizationId: org });
      const expectMemberHidden = async () => {
        expect(await listEv(ctx.tHarley, org)).toEqual([]);
        await expect(getEv(ctx.tHarley, org, evId)).rejects.toThrow(
          /not available/,
        );
        expect(await listUpcoming(ctx.tHarley)).toEqual([]);
        await expect(
          ctx.tHarley.query(api.events.occurrences.listOccurrencesBySeries, {
            organizationId: org,
            seriesId: eventSeriesId,
          }),
        ).rejects.toThrow(/not visible/);
        const workshop = await listWorkshops(ctx.tHarley);
        expect(workshop.upcoming).toEqual([]);
        expect(workshop.past).toEqual([]);
      };

      await expectMemberHidden();
      expect((await calFrame(ctx.tHarley)).services).toEqual([]);
      expect(
        (await calFrame(ctx.tMaker)).services.map((s) => s.name),
      ).toContain("Enforcement Workshop");
      expect((await listEv(ctx.tMaker, org))[0]).toMatchObject({
        moderationStatus: "pending",
      });
      expect((await listUpcoming(ctx.tMaker)).map((o) => o._id)).toContain(
        occurrenceId,
      );
      expect(
        (await listWorkshops(ctx.tMaker)).upcoming.map((e) => e.serviceId),
      ).toContain(evId);

      const blockedEventBooking = (actor: TestActor, title: string) =>
        actor.mutation(api.bookings.bookings.createBooking, {
          organizationId: org,
          kind: "event",
          eventTypeId: evId,
          occurrenceId,
          title,
          description: "x",
          lines: [{ itemId: "ticket", startsAt: start, endsAt: end }],
        });
      for (const op of [
        () => blockedEventBooking(ctx.tHarley, "Blocked booking"),
        () =>
          ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
            organizationId: org,
            eventTypeId: evId,
            name: "Blocked service",
            description: "x",
            notes: "x",
            fulfillmentMode: "self-service",
            material: "provide-own",
            pricing: "Default",
            booking: { startTime: start, endTime: end },
          }),
        () =>
          ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
            organizationId: org,
            occurrenceId,
          }),
        () => blockedEventBooking(ctx.tMaker, "Staff blocked booking"),
      ]) {
        await expect(op()).rejects.toThrow(/Event type is not available/);
      }

      await applyClean(
        ctx,
        (await firstTask(ctx, "eventType", evId, "event task"))._id,
      );
      const memberList = await listEv(ctx.tHarley, org);
      expect(memberList.map((e) => e._id)).toContain(evId);
      omitProps(memberList[0]);
      omitProps(await getEv(ctx.tHarley, org, evId));
      expect(await getEv(ctx.tMaker, org, evId)).toMatchObject({
        moderationStatus: "clean",
      });
      expect((await listUpcoming(ctx.tHarley)).map((o) => o._id)).toContain(
        occurrenceId,
      );

      const booking = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId: org,
          kind: "event",
          eventTypeId: evId,
          occurrenceId,
          title: "Enforcement Booking",
          description: "x",
          lines: [
            {
              itemId: "ticket",
              startsAt: start,
              endsAt: end,
              resourceId: resId,
            },
          ],
        },
      );
      omitProps(
        await ctx.tHarley.query(api.bookings.bookings.getBooking, {
          organizationId: org,
          bookingId: booking.bookingId,
        }),
      );
      expect(
        await ctx.tMaker.query(api.bookings.bookings.getBooking, {
          organizationId: org,
          bookingId: booking.bookingId,
        }),
      ).toMatchObject({ moderationStatus: "pending" });
      const memberBookingList = await ctx.tHarley.query(
        api.bookings.bookings.listBookings,
        { organizationId: org },
      );
      expect(memberBookingList).toHaveLength(1);
      omitProps(memberBookingList[0], ["moderationStatus", "moderationTaskId"]);
      expect(
        (
          await ctx.tMaker.query(api.bookings.bookings.listBookings, {
            organizationId: org,
          })
        ).find((b) => b._id === booking.bookingId),
      ).toMatchObject({
        moderationStatus: "pending",
      });

      await updEv(ctx, org, evId, { description: "Needs review again" });
      await expectMemberHidden();
      const calendarRange = {
        organizationId: org,
        startTime: start - HOUR_MS,
        endTime: end + HOUR_MS,
      };
      for (const tab of ["services", "resources"] as const) {
        expect(
          await ctx.tHarley.query(api.calendar.booking.getCalendarBookings, {
            ...calendarRange,
            tab,
          }),
        ).toEqual({ items: [], truncated: false });
        const staffRes = await ctx.tMaker.query(
          api.calendar.booking.getCalendarBookings,
          { ...calendarRange, tab },
        );
        expect(staffRes.truncated).toBe(false);
        expect(
          staffRes.items.some((i) => i.projectId === booking.bookingId),
        ).toBe(true);
      }

      await applyTaskResult(
        ctx,
        (await pendTask(ctx, "eventType", evId, "pending retest task"))._id,
        true,
        "violence",
      );
      expect(await getEv(ctx.tMaker, org, evId)).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "violence",
      });
      await expect(getEv(ctx.tHarley, org, evId)).rejects.toThrow(
        /not available/,
      );
      const registrations = await ctx.t.run((c) =>
        c.db
          .query("registrations")
          .withIndex("by_occurrence_status", (q) =>
            q.eq("occurrenceId", occurrenceId),
          )
          .collect(),
      );
      const registration = reqRow(
        registrations.find((r) => r.status !== "cancelled"),
        "booking registration",
      );
      await expect(
        ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
          organizationId: org,
          registrationId: registration._id,
          targetProfileId: ctx.makerId,
        }),
      ).rejects.toThrow(/Event type is not available/);

      await updEv(ctx, org, evId, { description: "Fail moderation" });
      await failThree(
        ctx,
        (await pendTask(ctx, "eventType", evId, "failure test task"))._id,
      );
      expect(await getEv(ctx.tMaker, org, evId)).toMatchObject({
        moderationStatus: "failed",
      });
      expect(await listEv(ctx.tHarley, org)).toEqual([]);
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId: org,
          occurrenceId,
        }),
      ).rejects.toThrow(/Event type is not available/);
    });
  });

  test("catalog reads hide pending/flagged/failed for non-staff and strip moderation fields for clean content", async () => {
    await withQueueOrg("Catalog Enforcement Lab", async (ctx, org) => {
      const resId = await makeRes(ctx, org);
      const matId = await makeMat(ctx, org);

      expect(await listRes(ctx.tHarley, org)).toEqual([]);
      await expect(getRes(ctx.tHarley, org, resId)).rejects.toThrow(
        /not available/,
      );
      expect((await listRes(ctx.tMaker, org))[0]).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: expect.any(String),
      });
      expect(await listMat(ctx.tHarley, org)).toEqual([]);
      await expect(getMat(ctx.tHarley, org, matId)).rejects.toThrow(
        /not available/,
      );
      expect((await listMat(ctx.tMaker, org))[0]).toMatchObject({
        moderationStatus: "pending",
      });

      await applyClean(
        ctx,
        (await firstTask(ctx, "catalogResource", resId, "resource task"))._id,
      );
      const memberRes = await listRes(ctx.tHarley, org);
      expect(memberRes.map((r) => r._id)).toContain(resId);
      omitProps(memberRes[0]);
      omitProps(await getRes(ctx.tHarley, org, resId), [
        "moderationStatus",
        "moderationTaskId",
      ]);
      expect(await getRes(ctx.tMaker, org, resId)).toMatchObject({
        moderationStatus: "clean",
      });

      await applyClean(
        ctx,
        (await firstTask(ctx, "catalogMaterial", matId, "material task"))._id,
      );
      const memberMat = await listMat(ctx.tHarley, org);
      expect(memberMat.map((m) => m._id)).toContain(matId);
      omitProps(memberMat[0]);
      omitProps(await getMat(ctx.tHarley, org, matId), ["moderationStatus"]);
      expect(await getMat(ctx.tMaker, org, matId)).toMatchObject({
        moderationStatus: "clean",
      });

      const failedMatId = await makeMat(ctx, org, { name: "Failed Material" });
      await failThree(
        ctx,
        (
          await firstTask(
            ctx,
            "catalogMaterial",
            failedMatId,
            "failed material task",
          )
        )._id,
        "e",
      );
      expect((await listMat(ctx.tHarley, org)).map((m) => m._id)).not.toContain(
        failedMatId,
      );
      await expect(getMat(ctx.tHarley, org, failedMatId)).rejects.toThrow(
        /not available/,
      );
      expect(await getMat(ctx.tMaker, org, failedMatId)).toMatchObject({
        moderationStatus: "failed",
      });
    });
  });

  test("worker honors ALLOW_UNMODERATED_TEXT after enqueue without a provider call", async () => {
    await withEnv({ ...Q_ENV, OPENAI_API_KEY: undefined }, async () => {
      const ctx = await setupUsers();
      const org = await setupOrg(ctx, "Bypass Worker Lab");
      const evId = await makeEvent(ctx, org, {
        name: "Queued Then Bypassed",
        slug: "queued-then-bypassed",
      });
      const task = await firstTask(ctx, "eventType", evId, "queued task");
      expect(task.status).toBe("pending");
      await patchDue(ctx, task._id);

      const result = await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, () =>
        runTask(ctx, task._id),
      );
      expect(result).toMatchObject({
        processed: true,
        status: "clean",
        flagged: false,
        applied: true,
      });
      expect(openaiMock.create).not.toHaveBeenCalled();
      const taskAfter = await getTask(ctx, task._id);
      expect(taskAfter).toMatchObject({
        status: "clean",
        texts: [],
        attempts: 0,
      });
      expect(taskAfter?.leaseUntil).toBeUndefined();
      await expDoc(ctx, "eventTypes", evId, { moderationStatus: "clean" });
      expect(
        await findAudit(ctx, org, "moderation.bypassed", evId),
      ).toBeDefined();
    });
  });

  test("retry applies bypass clean/clear without provider; mocked provider flag still flags worker", async () => {
    await withQueueOrg("Retry Bypass Lab", async (ctx, org) => {
      const resId = await makeRes(ctx, org, {
        name: "Bypassed Retry",
        description: "retry bypass",
      });
      const task = await firstTask(
        ctx,
        "catalogResource",
        resId,
        "failed task",
      );
      await failThree(ctx, task._id, "e");

      const retried = await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, () =>
        retryMod(ctx.tMaker, org, "catalogResource", resId),
      );
      expect(retried).toEqual({ taskId: null, bypassed: true });
      expect(openaiMock.create).not.toHaveBeenCalled();
      const target = await expDoc(ctx, "catalogResources", resId, {
        moderationStatus: "clean",
      });
      expect(target?.moderationTaskId).toBeUndefined();
      expect(target?.moderationCategory).toBeUndefined();
      const tasksAfter = await tasksFor(ctx.t, "catalogResource", resId);
      expect(tasksAfter.filter((t) => t.status === "pending")).toEqual([]);
      expect(tasksAfter.find((t) => t._id === task._id)?.status).toBe(
        "superseded",
      );
      expect(
        (await findAudit(ctx, org, "moderation.retried", resId))?.details,
      ).toContain("ALLOW_UNMODERATED_TEXT");
    });

    await withQueueOrg("Provider Flag Lab", async (ctx, org) => {
      const resId = await makeRes(ctx, org, {
        name: "Provider Flagged",
        description: "flag me",
      });
      const task = await firstTask(
        ctx,
        "catalogResource",
        resId,
        "provider task",
      );
      await patchDue(ctx, task._id);
      openaiMock.create.mockResolvedValue(
        moderationResponse(
          task.texts.map((_, index) =>
            index === 0
              ? { flagged: true, categories: { hate: true } }
              : { flagged: false },
          ),
        ),
      );
      expect(await runTask(ctx, task._id)).toMatchObject({
        processed: true,
        status: "flagged",
        flagged: true,
        applied: true,
      });
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      await expDoc(ctx, "catalogResources", resId, {
        moderationStatus: "flagged",
        moderationCategory: "hateful content",
      });
      expect(
        (await findAudit(ctx, org, "moderation.flagged", resId))?.details,
      ).toBe("categories=hateful content");
    });
  });

  test("provider cardinality and malformed results fail closed in moderateTextItems, preflight and worker", async () => {
    await withQueueOrg("Cardinality Lab", async (ctx, org) => {
      for (const [response, texts, pat] of [
        [{ results: [] }, ["alpha", "beta"], /incomplete/],
        [
          { results: [{ flagged: false, categories: {} }] },
          ["alpha", "beta"],
          /incomplete/,
        ],
        [
          {
            results: [
              { flagged: false, categories: {} },
              { flagged: "yes", categories: {} },
            ],
          },
          ["alpha", "beta"],
          /malformed/,
        ],
        [undefined, ["alpha"], /incomplete|non-array/],
      ] as const) {
        openaiMock.create.mockResolvedValueOnce(response);
        await expect(moderateTextItems([...texts])).rejects.toThrow(pat);
      }

      for (const response of [
        { results: [] },
        { results: [{ flagged: false, categories: {} }] },
        {
          results: [
            { flagged: false, categories: {} },
            { flagged: "no", categories: {} },
          ],
        },
      ]) {
        openaiMock.create.mockResolvedValueOnce(response);
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            organizationId: org,
            texts: ["hello", "world"],
          }),
        ).rejects.toThrow(/Text moderation is unavailable/);
      }

      const resId = await makeRes(ctx, org, {
        name: "Partial Worker",
        description: "x",
      });
      const task = await firstTask(
        ctx,
        "catalogResource",
        resId,
        "cardinality task",
      );
      await patchDue(ctx, task._id);
      openaiMock.create.mockResolvedValueOnce({
        results: [{ flagged: false, categories: {} }],
      });
      expect(await runTask(ctx, task._id)).toMatchObject({
        processed: false,
        status: "pending",
      });
      const taskAfter = await getTask(ctx, task._id);
      expect(taskAfter).toMatchObject({ status: "pending", attempts: 1 });
      expect(taskAfter?.lastError).toMatch(/incomplete/);
      await expDoc(ctx, "catalogResources", resId, {
        moderationStatus: "pending",
      });
    });
  });

  test("purge clears dangling target moderationTaskId and retry creates a fresh task after retention", async () => {
    await withQueueOrg("Purge Retry Lab", async (ctx, org) => {
      const resId = await makeRes(ctx, org, {
        name: "Purge Retry Resource",
        description: "desc",
      });
      const task = await firstTask(
        ctx,
        "catalogResource",
        resId,
        "initial task",
      );
      await failThree(ctx, task._id, "boom");
      await expDoc(ctx, "catalogResources", resId, {
        moderationStatus: "failed",
        moderationTaskId: task._id,
      });

      vi.advanceTimersByTime(5);
      expect(
        await ctx.t.mutation(
          internal.content.moderationQueue.purgeModerationTasks,
          { maxAgeMs: 0, limit: 100 },
        ),
      ).toEqual({ deleted: 1 });
      expect(
        (
          await expDoc(ctx, "catalogResources", resId, {
            moderationStatus: "failed",
          })
        )?.moderationTaskId,
      ).toBeUndefined();

      const retried = await retryMod(ctx.tMaker, org, "catalogResource", resId);
      expect(retried.taskId).toBeTruthy();
      expect(retried.taskId).not.toBe(task._id);
      if (!retried.taskId) throw new Error("fresh task id missing");
      const freshTaskId = retried.taskId as TaskId;
      const freshTask = await getTask(ctx, freshTaskId);
      expect(freshTask).toMatchObject({
        status: "pending",
        attempts: 0,
        texts: ["Purge Retry Resource", "desc", "machine", "laser"],
      });
      expect(freshTask?.leaseUntil).toBeUndefined();
      const tasksAfter = await tasksFor(ctx.t, "catalogResource", resId);
      expect(tasksAfter).toHaveLength(1);
      expect(tasksAfter[0]?._id).toBe(freshTaskId);
      await expDoc(ctx, "catalogResources", resId, {
        moderationStatus: "pending",
        moderationTaskId: freshTaskId,
      });
      expect(
        await findAudit(ctx, org, "moderation.retried", resId),
      ).toBeDefined();

      await applyClean(ctx, freshTaskId);
      await expDoc(ctx, "catalogResources", resId, {
        moderationStatus: "clean",
      });
    });
  });

  test("retryTargetModeration supersedes a pending task and enforces its rate-limit bucket", async () => {
    await withQueueOrg("Retry Supersede Lab", async (ctx, org) => {
      const resId = await makeRes(ctx, org, {
        name: "Pending Retry Resource",
        description: "pending retry",
      });
      const oldTask = await firstTask(
        ctx,
        "catalogResource",
        resId,
        "pending retry task",
      );
      const retried = await retryMod(ctx.tMaker, org, "catalogResource", resId);
      expect(retried.taskId).toBeTruthy();
      expect(retried.taskId).not.toBe(oldTask._id);
      expect(await getTask(ctx, oldTask._id)).toMatchObject({
        status: "superseded",
        texts: [],
      });
      const newTaskId = retried.taskId ?? oldTask._id;
      expect(await getTask(ctx, newTaskId)).toMatchObject({
        status: "pending",
        attempts: 0,
      });
    });

    await withQueueOrg("Retry Rate Limit Lab", async (ctx, org) => {
      const resId = await makeRes(ctx, org, {
        name: "Rate Limited Retry",
        description: "limit",
      });
      const task = await firstTask(ctx, "catalogResource", resId, "rate task");
      let firstRetriedId = task._id;
      for (let i = 0; i < 5; i++) {
        const result = await retryMod(
          ctx.tMaker,
          org,
          "catalogResource",
          resId,
        );
        expect(result.taskId).toBeTruthy();
        if (i === 0 && result.taskId) firstRetriedId = result.taskId;
      }
      expect(firstRetriedId).toBeTruthy();
      await expect(
        retryMod(ctx.tMaker, org, "catalogResource", resId),
      ).rejects.toThrow(/RateLimited|rate limit/i);
    });
  });

  test("booking clean completion wakes moderation-deferred outbox events", async () => {
    await withQueueOrg("Wake Booking Lab", async (ctx, org) => {
      const bookingId = await ctx.t.run((c) =>
        c.db.insert("bookings", {
          organizationId: org,
          kind: "service_job",
          participantProfileId: ctx.harleyId,
          title: "Wake Booking",
          description: "fixture",
          notes: "",
          status: "pending",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
          moderationStatus: "pending",
        }),
      );
      const eventId = await ctx.t.run((c) =>
        c.db.insert("domainEvents", {
          organizationId: org,
          aggregateType: "booking",
          aggregateId: bookingId,
          eventType: "booking.created",
          payload: "{}",
          consumedAt: 0,
          attempts: 1,
          nextAttemptAt: Date.now() + 60_000,
          lastError:
            "Booking moderation pending: deferring booking-derived effects until moderation resolves",
          lane: "effect",
          sequence: 1,
        }),
      );
      const taskId = await insertModerationTask(ctx.t, {
        organizationId: org,
        targetType: "booking",
        targetId: bookingId,
        texts: ["Wake Booking"],
      });
      await ctx.t.run((c) =>
        c.db.patch("bookings", bookingId, { moderationTaskId: taskId }),
      );
      await applyClean(ctx, taskId);
      const event = await ctx.t.run((c) => c.db.get("domainEvents", eventId));
      expect(event).toMatchObject({
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        lane: "effect",
      });
      expect(event?.lastError).toBeUndefined();
      const scheduled = await ctx.t.run((c) =>
        c.db.system.query("_scheduled_functions").collect(),
      );
      expect(
        scheduled.some((j) => String(j.name).includes("processDomainEvents")),
      ).toBe(true);
    });
  });

  test("retryTargetModeration bypass wakes booking moderation-deferred outbox events", async () => {
    await withQueueOrg("Retry Bypass Wake Lab", async (ctx, org) => {
      const bookingId = await ctx.t.run((c) =>
        c.db.insert("bookings", {
          organizationId: org,
          kind: "service_job",
          participantProfileId: ctx.harleyId,
          title: "Retry Bypass Booking",
          description: "fixture",
          notes: "",
          status: "pending",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
          moderationStatus: "failed",
        }),
      );
      const eventId = await ctx.t.run((c) =>
        c.db.insert("domainEvents", {
          organizationId: org,
          aggregateType: "booking",
          aggregateId: bookingId,
          eventType: "booking.created",
          payload: "{}",
          consumedAt: 0,
          attempts: 1,
          nextAttemptAt: Date.now() + 60_000,
          lastError:
            "Booking moderation pending: deferring booking-derived effects until moderation resolves",
          lane: "effect",
          sequence: 1,
        }),
      );
      const result = await withEnv(
        { ...Q_ENV, ALLOW_UNMODERATED_TEXT: "true" },
        () => retryMod(ctx.tMaker, org, "booking", bookingId),
      );
      expect(result).toEqual({ taskId: null, bypassed: true });
      const booking = await dbGet(ctx, "bookings", bookingId);
      expect(booking).toMatchObject({ moderationStatus: "clean" });
      expect(booking?.moderationTaskId).toBeUndefined();
      const event = await ctx.t.run((c) => c.db.get("domainEvents", eventId));
      expect(event).toMatchObject({
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        lane: "effect",
      });
      expect(event?.lastError).toBeUndefined();
      const scheduled = await ctx.t.run((c) =>
        c.db.system.query("_scheduled_functions").collect(),
      );
      expect(
        scheduled.some((j) => String(j.name).includes("processDomainEvents")),
      ).toBe(true);
    });
  });
});
