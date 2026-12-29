import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { moderateTextItems } from "../convex/content/moderation";
import { normalizeModerationTexts } from "../convex/content/moderationQueue";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { setupUsers } from "./helper";

const openaiMock = vi.hoisted(() => ({
  create: vi.fn(),
}));

vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

const HOUR = 3_600_000;
const DAY = 86_400_000;

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type ModerationTargetType = Doc<"moderationTasks">["targetType"];

function restoreEnv(
  name: "OPENAI_API_KEY" | "ALLOW_UNMODERATED_FILES" | "ALLOW_UNMODERATED_TEXT",
  previous: string | undefined,
): void {
  if (previous === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = previous;
  }
}

async function withEnv(
  env: {
    OPENAI_API_KEY: string | undefined;
    ALLOW_UNMODERATED_FILES: string | undefined;
    ALLOW_UNMODERATED_TEXT: string | undefined;
  },
  fn: () => Promise<void>,
): Promise<void> {
  const previousKey = process.env.OPENAI_API_KEY;
  const previousAllowFiles = process.env.ALLOW_UNMODERATED_FILES;
  const previousAllowText = process.env.ALLOW_UNMODERATED_TEXT;
  try {
    if (env.OPENAI_API_KEY === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = env.OPENAI_API_KEY;
    }
    if (env.ALLOW_UNMODERATED_FILES === undefined) {
      delete process.env.ALLOW_UNMODERATED_FILES;
    } else {
      process.env.ALLOW_UNMODERATED_FILES = env.ALLOW_UNMODERATED_FILES;
    }
    if (env.ALLOW_UNMODERATED_TEXT === undefined) {
      delete process.env.ALLOW_UNMODERATED_TEXT;
    } else {
      process.env.ALLOW_UNMODERATED_TEXT = env.ALLOW_UNMODERATED_TEXT;
    }
    await fn();
  } finally {
    restoreEnv("OPENAI_API_KEY", previousKey);
    restoreEnv("ALLOW_UNMODERATED_FILES", previousAllowFiles);
    restoreEnv("ALLOW_UNMODERATED_TEXT", previousAllowText);
  }
}

const QUEUE_ENV = {
  OPENAI_API_KEY: "test-key",
  ALLOW_UNMODERATED_FILES: undefined,
  ALLOW_UNMODERATED_TEXT: undefined,
} as const;

async function createOrg(
  ctx: Ctx,
  name = "Moderation Queue Lab",
): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function setupOrg(
  ctx: Ctx,
  name = "Moderation Queue Lab",
): Promise<Id<"organizations">> {
  const organizationId = await createOrg(ctx, name);
  const { invitationId } = await ctx.tMaker.mutation(
    api.identity.memberships.inviteMember,
    {
      organizationId,
      email: "delivered+harley@resend.dev",
      role: "member",
    },
  );
  await ctx.tHarley.mutation(api.identity.memberships.acceptInvitation, {
    invitationId,
  });
  return organizationId;
}

async function moderationTasksFor(
  t: Ctx["t"],
  targetType: ModerationTargetType,
  targetId: string,
): Promise<Array<Doc<"moderationTasks">>> {
  const rows = await t.run(async (ctx) => {
    return await ctx.db
      .query("moderationTasks")
      .withIndex("by_target_status", (q) =>
        q.eq("targetType", targetType).eq("targetId", targetId),
      )
      .collect();
  });
  return rows.sort((a, b) => a._creationTime - b._creationTime);
}

function requireRow<T>(row: T | undefined, label: string): T {
  if (!row) throw new Error(`Missing ${label}`);
  return row;
}

async function auditActions(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
): Promise<
  Array<{
    action: string;
    targetType: string;
    targetId: string;
    details?: string;
  }>
> {
  return await t.run(async (ctx) => {
    const rows = await ctx.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect();
    return rows.map((row) => ({
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      details: row.details,
    }));
  });
}

async function createEventType(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  overrides: Partial<{
    name: string;
    slug: string;
    description: string;
    priceBookId: Id<"priceBooks">;
  }> = {},
): Promise<Id<"eventTypes">> {
  const created = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: overrides.name ?? "Moderated Workshop",
      slug: overrides.slug ?? "moderated-workshop",
      description: overrides.description ?? "Make pots",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      category: "Craft",
      tags: ["clay", "wheel"],
      requirements: ["apron", "towel"],
      ...(overrides.priceBookId ? { priceBookId: overrides.priceBookId } : {}),
    },
  );
  return created.eventTypeId;
}

async function claimTask(
  ctx: Ctx,
  taskId: Id<"moderationTasks">,
  now = Date.now() + 1_000_000,
  leaseMs = 60_000,
): Promise<number> {
  const claimed = await ctx.t.mutation(
    internal.content.moderationQueue.claimModerationTask,
    { taskId, now, leaseMs },
  );
  expect(claimed.claimed).toBe(true);
  if (!claimed.claimed) throw new Error("Moderation task was not claimed");
  return claimed.leaseUntil;
}

async function applyTaskResult(
  ctx: Ctx,
  taskId: Id<"moderationTasks">,
  flagged: boolean,
  categories = "",
): Promise<{ applied: boolean }> {
  const leaseUntil = await claimTask(ctx, taskId);
  return await ctx.t.mutation(
    internal.content.moderationQueue.applyModerationTaskResult,
    { taskId, flagged, categories, leaseUntil },
  );
}

async function applyClean(
  ctx: Ctx,
  taskId: Id<"moderationTasks">,
): Promise<void> {
  const result = await applyTaskResult(ctx, taskId, false);
  expect(result).toEqual({ applied: true });
}

async function recordFailure(
  ctx: Ctx,
  taskId: Id<"moderationTasks">,
  error: string,
  now = Date.now() + 1_000_000,
): Promise<{ attempts: number; status: Doc<"moderationTasks">["status"] }> {
  const leaseUntil = await claimTask(ctx, taskId, now);
  return await ctx.t.mutation(
    internal.content.moderationQueue.recordModerationFailure,
    { taskId, error, leaseUntil },
  );
}

describe("Phase 7 queued server-side text moderation", () => {
  // Keep scheduled immediate workers pending instead of racing real timers
  // (and accidentally calling the real provider in tests).
  beforeEach(() => {
    vi.useFakeTimers();
    openaiMock.create.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("event type lifecycle: pending hidden, clean/flagged gating, supersede, stale guard", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx);
      const eventTypeId = await createEventType(ctx, organizationId);
      const targetId = eventTypeId as string;

      let tasks = await moderationTasksFor(ctx.t, "eventType", targetId);
      expect(tasks).toHaveLength(1);
      const firstTask = requireRow(tasks[0], "first moderation task");
      expect(firstTask).toMatchObject({
        organizationId,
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
      expect(firstTask.nextAttemptAt).toBeTypeOf("number");

      const pendingDoc = await ctx.t.run((c) =>
        c.db.get("eventTypes", eventTypeId),
      );
      expect(pendingDoc).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: firstTask._id,
      });
      expect(pendingDoc?.moderationCategory).toBeUndefined();

      // Public discovery hides pending targets while admin queries still see them.
      expect(
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {}),
      ).toEqual([]);
      expect(
        await ctx.t.query(api.publishing.discovery.getPublicEventType, {
          slug: "moderated-workshop",
        }),
      ).toBeNull();
      expect(
        await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
          eventTypeSlug: "moderated-workshop",
        }),
      ).toEqual([]);
      await expect(
        ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
          eventTypeSlug: "moderated-workshop",
        }),
      ).rejects.toThrow(/not found/);

      const adminEvent = await ctx.tMaker.query(
        api.events.eventTypes.getEventType,
        { organizationId, eventTypeId },
      );
      expect(adminEvent).toMatchObject({ moderationStatus: "pending" });
      expect(adminEvent).not.toHaveProperty("imagesStorageIds");
      expect(adminEvent).not.toHaveProperty("sampleStorageIds");
      const adminBySlug = await ctx.tMaker.query(
        api.events.eventTypes.getEventTypeBySlug,
        { organizationId, slug: "moderated-workshop" },
      );
      expect(adminBySlug).not.toHaveProperty("imagesStorageIds");
      expect(adminBySlug).not.toHaveProperty("sampleStorageIds");
      const adminList = await ctx.tMaker.query(
        api.events.eventTypes.listEventTypes,
        { organizationId },
      );
      expect(adminList).toHaveLength(1);
      expect(adminList[0]).toMatchObject({ moderationStatus: "pending" });
      expect(adminList[0]).not.toHaveProperty("imagesStorageIds");
      expect(adminList[0]).not.toHaveProperty("sampleStorageIds");

      // Updating while pending supersedes the old pending task and clears texts.
      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        description: "Make bowls",
      });
      tasks = await moderationTasksFor(ctx.t, "eventType", targetId);
      expect(tasks).toHaveLength(2);
      const supersededFirst = requireRow(
        tasks.find((task) => task._id === firstTask._id),
        "superseded task",
      );
      expect(supersededFirst.status).toBe("superseded");
      expect(supersededFirst.texts).toEqual([]);
      const secondTask = requireRow(
        tasks.find((task) => task._id !== firstTask._id),
        "second moderation task",
      );
      expect(secondTask.status).toBe("pending");
      expect(secondTask.texts[1]).toBe("Make bowls");
      const secondPendingDoc = await ctx.t.run((c) =>
        c.db.get("eventTypes", eventTypeId),
      );
      expect(secondPendingDoc).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: secondTask._id,
      });

      // Applying clean result publishes it and clears task text/lease state.
      await applyClean(ctx, secondTask._id);
      const cleanTask = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId: secondTask._id },
      );
      expect(cleanTask).toMatchObject({
        status: "clean",
        texts: [],
        attempts: 0,
      });
      expect(cleanTask?.leaseUntil).toBeUndefined();
      expect(cleanTask?.lastError).toBeUndefined();
      const cleanDoc = await ctx.t.run((c) =>
        c.db.get("eventTypes", eventTypeId),
      );
      expect(cleanDoc).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: secondTask._id,
      });
      expect(cleanDoc?.moderationCategory).toBeUndefined();
      const publicList = await ctx.t.query(
        api.publishing.discovery.listPublicEventTypes,
        {},
      );
      expect(publicList.map((row) => row.slug)).toEqual(["moderated-workshop"]);
      expect(
        await ctx.t.query(api.publishing.discovery.getPublicEventType, {
          slug: "moderated-workshop",
        }),
      ).not.toBeNull();
      const ical = await ctx.t.query(
        api.publishing.discovery.getPublicEventIcal,
        { eventTypeSlug: "moderated-workshop" },
      );
      expect(ical.filename).toBe("moderation-queue-lab-moderated-workshop.ics");

      // Updating after clean creates a new pending task and leaves the clean one untouched.
      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        description: "Make vases",
      });
      tasks = await moderationTasksFor(ctx.t, "eventType", targetId);
      expect(tasks).toHaveLength(3);
      expect(
        requireRow(
          tasks.find((task) => task._id === secondTask._id),
          "old clean task",
        ).status,
      ).toBe("clean");
      const thirdTask = requireRow(
        tasks.find(
          (task) => task._id !== firstTask._id && task._id !== secondTask._id,
        ),
        "third moderation task",
      );
      expect(thirdTask.status).toBe("pending");
      const thirdPendingDoc = await ctx.t.run((c) =>
        c.db.get("eventTypes", eventTypeId),
      );
      expect(thirdPendingDoc).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: thirdTask._id,
      });

      // Flagged result hides the target and writes an audit row with categories only.
      const flaggedResult = await applyTaskResult(
        ctx,
        thirdTask._id,
        true,
        "violence",
      );
      expect(flaggedResult).toEqual({ applied: true });
      const flaggedTask = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId: thirdTask._id },
      );
      expect(flaggedTask).toMatchObject({
        status: "flagged",
        categories: "violence",
        texts: [],
      });
      const flaggedDoc = await ctx.t.run((c) =>
        c.db.get("eventTypes", eventTypeId),
      );
      expect(flaggedDoc).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "violence",
        moderationTaskId: thirdTask._id,
      });
      expect(
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {}),
      ).toEqual([]);
      expect(
        await ctx.t.query(api.publishing.discovery.getPublicEventType, {
          slug: "moderated-workshop",
        }),
      ).toBeNull();
      await expect(
        ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
          eventTypeSlug: "moderated-workshop",
        }),
      ).rejects.toThrow(/not found/);
      const audits = await auditActions(ctx.t, organizationId);
      expect(
        audits.find(
          (row) =>
            row.action === "moderation.flagged" &&
            row.targetType === "eventType" &&
            row.targetId === targetId,
        ),
      ).toMatchObject({ details: "categories=violence" });

      // Stale pending task result must not overwrite a newer target state.
      const staleTaskId = await ctx.t.run(async (c) => {
        return await c.db.insert("moderationTasks", {
          organizationId,
          targetType: "eventType",
          targetId,
          texts: ["stale"],
          status: "pending",
          attempts: 0,
          nextAttemptAt: Date.now(),
        });
      });
      const staleResult = await applyTaskResult(ctx, staleTaskId, false, "");
      expect(staleResult).toEqual({ applied: false });
      const afterStale = await ctx.t.run((c) =>
        c.db.get("eventTypes", eventTypeId),
      );
      expect(afterStale).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "violence",
        moderationTaskId: thirdTask._id,
      });
    });
  });

  test("linked resources and materials are hidden publicly until clean and re-hidden when flagged", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Catalog Moderation Lab");
      const eventTypeId = await createEventType(ctx, organizationId, {
        name: "Linked Workshop",
        slug: "linked-workshop",
      });
      const eventTasks = await moderationTasksFor(
        ctx.t,
        "eventType",
        eventTypeId,
      );
      const eventTask = requireRow(eventTasks[0], "event task");
      await applyClean(ctx, eventTask._id);

      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Laser Cutter",
          category: "machine",
          type: "laser",
          description: "40W cutter",
          quantityTotal: 1,
        },
      );
      const resourceTasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      expect(resourceTasks).toHaveLength(1);
      const resourceTask = requireRow(resourceTasks[0], "resource task");
      expect(resourceTask).toMatchObject({
        targetType: "catalogResource",
        targetId: resourceId,
        texts: ["Laser Cutter", "40W cutter", "machine", "laser"],
        status: "pending",
      });
      const pendingResource = await ctx.t.run((c) =>
        c.db.get("catalogResources", resourceId),
      );
      expect(pendingResource).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: resourceTask._id,
      });

      const { materialId } = await ctx.tMaker.mutation(
        api.catalog.materials.createMaterial,
        {
          organizationId,
          name: "PLA Blue",
          category: "Filament",
          unit: "g",
          initialStockMilli: 1000,
          color: "blue",
        },
      );
      const materialTasks = await moderationTasksFor(
        ctx.t,
        "catalogMaterial",
        materialId,
      );
      expect(materialTasks).toHaveLength(1);
      const materialTask = requireRow(materialTasks[0], "material task");
      expect(materialTask).toMatchObject({
        targetType: "catalogMaterial",
        targetId: materialId,
        texts: ["PLA Blue", "Filament", "g", "blue"],
        status: "pending",
      });
      const pendingMaterial = await ctx.t.run((c) =>
        c.db.get("catalogMaterials", materialId),
      );
      expect(pendingMaterial).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: materialTask._id,
      });

      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
        organizationId,
        eventTypeId,
        resourceIds: [resourceId],
      });
      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
        organizationId,
        eventTypeId,
        materialIds: [materialId],
      });

      const publicBefore = await ctx.t.query(
        api.publishing.discovery.getPublicEventType,
        { slug: "linked-workshop" },
      );
      expect(publicBefore?.resources).toEqual([]);
      expect(publicBefore?.materials).toEqual([]);

      await applyClean(ctx, resourceTask._id);
      const publicResourceClean = await ctx.t.query(
        api.publishing.discovery.getPublicEventType,
        { slug: "linked-workshop" },
      );
      expect(publicResourceClean?.resources.map((row) => row._id)).toEqual([
        resourceId,
      ]);
      expect(publicResourceClean?.materials).toEqual([]);

      await applyClean(ctx, materialTask._id);
      const publicMaterialClean = await ctx.t.query(
        api.publishing.discovery.getPublicEventType,
        { slug: "linked-workshop" },
      );
      expect(publicMaterialClean?.materials.map((row) => row._id)).toEqual([
        materialId,
      ]);

      // Updating catalog free text resubmits; flagged stays hidden.
      await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        name: "Laser Cutter Pro",
      });
      const updatedResourceTasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      const nextResourceTask = requireRow(
        updatedResourceTasks.find((task) => task.status === "pending"),
        "pending updated resource task",
      );
      expect(nextResourceTask.texts[0]).toBe("Laser Cutter Pro");
      const publicResourcePending = await ctx.t.query(
        api.publishing.discovery.getPublicEventType,
        { slug: "linked-workshop" },
      );
      expect(publicResourcePending?.resources).toEqual([]);
      await applyTaskResult(ctx, nextResourceTask._id, true, "violence");
      const publicResourceFlagged = await ctx.t.query(
        api.publishing.discovery.getPublicEventType,
        { slug: "linked-workshop" },
      );
      expect(publicResourceFlagged?.resources).toEqual([]);
      const flaggedResource = await ctx.t.run((c) =>
        c.db.get("catalogResources", resourceId),
      );
      expect(flaggedResource).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "violence",
      });

      await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
        organizationId,
        materialId,
        name: "PLA Red",
      });
      const updatedMaterialTasks = await moderationTasksFor(
        ctx.t,
        "catalogMaterial",
        materialId,
      );
      const nextMaterialTask = requireRow(
        updatedMaterialTasks.find((task) => task.status === "pending"),
        "pending updated material task",
      );
      expect(nextMaterialTask.texts[0]).toBe("PLA Red");
      const publicMaterialPending = await ctx.t.query(
        api.publishing.discovery.getPublicEventType,
        { slug: "linked-workshop" },
      );
      expect(publicMaterialPending?.materials).toEqual([]);
      await applyTaskResult(ctx, nextMaterialTask._id, true, "hate");
      const publicMaterialFlagged = await ctx.t.query(
        api.publishing.discovery.getPublicEventType,
        { slug: "linked-workshop" },
      );
      expect(publicMaterialFlagged?.materials).toEqual([]);
      const flaggedMaterial = await ctx.t.run((c) =>
        c.db.get("catalogMaterials", materialId),
      );
      expect(flaggedMaterial).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "hate",
      });

      // Owned DTOs do not expose raw storage identifiers.
      const resourceDto = await ctx.tMaker.query(
        api.catalog.resources.getResource,
        { organizationId, resourceId },
      );
      expect(resourceDto).not.toHaveProperty("imageFileIds");
      const materialDto = await ctx.tMaker.query(
        api.catalog.materials.getMaterial,
        { organizationId, materialId },
      );
      expect(materialDto).not.toHaveProperty("imageFileId");
    });
  });

  test("booking create/update moderation lifecycle with flagged audit", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Booking Moderation Lab");
      const formResponses = JSON.stringify({ notes: "extra details" });
      const { bookingId } = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId,
          kind: "resource_booking",
          title: "Booking title",
          description: "Booking description",
          notes: "Booking notes",
          formResponses,
          lines: [],
        },
      );
      const targetId = bookingId as string;
      let tasks = await moderationTasksFor(ctx.t, "booking", targetId);
      expect(tasks).toHaveLength(1);
      const firstTask = requireRow(tasks[0], "booking task");
      expect(firstTask).toMatchObject({
        organizationId,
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
      const pendingBooking = await ctx.t.run((c) =>
        c.db.get("bookings", bookingId),
      );
      expect(pendingBooking).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: firstTask._id,
      });

      await applyClean(ctx, firstTask._id);
      const cleanBooking = await ctx.t.run((c) =>
        c.db.get("bookings", bookingId),
      );
      expect(cleanBooking).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: firstTask._id,
      });

      await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId,
        bookingId,
        notes: "Updated booking notes",
      });
      tasks = await moderationTasksFor(ctx.t, "booking", targetId);
      expect(tasks).toHaveLength(2);
      expect(
        requireRow(
          tasks.find((task) => task._id === firstTask._id),
          "old clean booking task",
        ).status,
      ).toBe("clean");
      const secondTask = requireRow(
        tasks.find((task) => task._id !== firstTask._id),
        "second booking task",
      );
      expect(secondTask).toMatchObject({ status: "pending" });
      expect(secondTask.texts).toEqual([
        "Booking title",
        "Booking description",
        "Updated booking notes",
        formResponses,
      ]);
      const updatedBooking = await ctx.t.run((c) =>
        c.db.get("bookings", bookingId),
      );
      expect(updatedBooking).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: secondTask._id,
      });

      const flagged = await applyTaskResult(
        ctx,
        secondTask._id,
        true,
        "harassment",
      );
      expect(flagged).toEqual({ applied: true });
      const flaggedBooking = await ctx.t.run((c) =>
        c.db.get("bookings", bookingId),
      );
      expect(flaggedBooking).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "harassment",
        moderationTaskId: secondTask._id,
      });
      const audits = await auditActions(ctx.t, organizationId);
      expect(
        audits.find(
          (row) =>
            row.action === "moderation.flagged" &&
            row.targetType === "booking" &&
            row.targetId === targetId,
        ),
      ).toMatchObject({ details: "categories=harassment" });
    });
  });

  test("failure retries increment attempts with backoff and terminal failure marks target failed with audit", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Failure Moderation Lab");
      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Retry Resource",
          category: "machine",
          type: "laser",
          description: "Retry",
          quantityTotal: 1,
        },
      );
      const tasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      const task = requireRow(tasks[0], "resource task");
      const loaded = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId: task._id },
      );
      expect(loaded).toMatchObject({ _id: task._id, status: "pending" });

      const due = await ctx.t.query(
        internal.content.moderationQueue.getDueModerationTasks,
        { now: Date.now() + 1000 },
      );
      expect(due.map((row) => row._id)).toContain(task._id);

      const beforeFirst = Date.now();
      const first = await recordFailure(ctx, task._id, "first failure");
      expect(first).toEqual({ attempts: 1, status: "pending" });
      const afterFirst = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId: task._id },
      );
      expect(afterFirst).toMatchObject({
        attempts: 1,
        status: "pending",
        lastError: "first failure",
      });
      expect(afterFirst?.leaseUntil).toBeUndefined();
      expect(afterFirst?.nextAttemptAt).toBeGreaterThanOrEqual(
        beforeFirst + 30_000,
      );

      const beforeSecond = Date.now();
      const second = await recordFailure(ctx, task._id, "second failure");
      expect(second).toEqual({ attempts: 2, status: "pending" });
      const afterSecond = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId: task._id },
      );
      expect(afterSecond).toMatchObject({
        attempts: 2,
        status: "pending",
        lastError: "second failure",
      });
      expect(afterSecond?.leaseUntil).toBeUndefined();
      expect(afterSecond?.nextAttemptAt).toBeGreaterThanOrEqual(
        beforeSecond + 120_000,
      );

      const longError = "e".repeat(600);
      const third = await recordFailure(ctx, task._id, longError);
      expect(third).toEqual({ attempts: 3, status: "failed" });
      const afterThird = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId: task._id },
      );
      expect(afterThird).toMatchObject({
        attempts: 3,
        status: "failed",
        texts: [],
      });
      expect(afterThird?.lastError).toHaveLength(500);
      expect(afterThird?.leaseUntil).toBeUndefined();

      // Non-pending task is ignored (and requires no lease).
      const extra = await ctx.t.mutation(
        internal.content.moderationQueue.recordModerationFailure,
        { taskId: task._id, error: "ignored", leaseUntil: 0 },
      );
      expect(extra).toEqual({ attempts: 3, status: "failed" });

      // Failed tasks are not returned as due.
      const dueAfter = await ctx.t.query(
        internal.content.moderationQueue.getDueModerationTasks,
        { now: Date.now() + 1_000_000 },
      );
      expect(dueAfter.map((row) => row._id)).not.toContain(task._id);

      // Target is marked failed (hidden) and audited with truncated error only.
      const target = await ctx.t.run((c) =>
        c.db.get("catalogResources", resourceId),
      );
      expect(target).toMatchObject({
        moderationStatus: "failed",
        moderationTaskId: task._id,
      });
      expect(target?.moderationCategory).toBeUndefined();
      const audits = await auditActions(ctx.t, organizationId);
      const failureAudit = audits.find(
        (row) =>
          row.action === "moderation.failed" &&
          row.targetType === "catalogResource" &&
          row.targetId === resourceId,
      );
      expect(failureAudit).toBeDefined();
      expect(failureAudit?.details?.startsWith("error=")).toBe(true);
      expect(failureAudit?.details?.length).toBe(6 + 300);
      expect(failureAudit?.details).not.toContain("Retry Resource");
    });
  });

  test("without an OpenAI key moderation queues fail-closed (pending hidden) and worker records failure", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: undefined,
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const organizationId = await setupOrg(ctx, "No Key Moderation Lab");
        const eventTypeId = await createEventType(ctx, organizationId, {
          name: "Unmoderated Workshop",
          slug: "unmoderated-workshop",
        });
        const tasks = await moderationTasksFor(ctx.t, "eventType", eventTypeId);
        expect(tasks).toHaveLength(1);
        expect(tasks[0]).toMatchObject({ status: "pending" });
        const doc = await ctx.t.run((c) => c.db.get("eventTypes", eventTypeId));
        expect(doc).toMatchObject({
          moderationStatus: "pending",
          moderationTaskId: tasks[0]?._id,
        });
        expect(
          await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {}),
        ).toEqual([]);
        expect(
          await ctx.t.query(api.publishing.discovery.getPublicEventType, {
            slug: "unmoderated-workshop",
          }),
        ).toBeNull();

        // Worker fails closed without network: missing key is a retryable
        // failure, not a clean result.
        const task = requireRow(tasks[0], "task");
        await ctx.t.run((c) =>
          c.db.patch("moderationTasks", task._id, {
            nextAttemptAt: Date.now() - 1000,
          }),
        );
        const result = await ctx.t.action(
          internal.content.moderationQueue.processDueModerationTasks,
          { now: Date.now() + 1000 },
        );
        expect(result).toEqual({ processed: 0, skipped: 0, errors: 1 });
        const taskAfter = await ctx.t.query(
          internal.content.moderationQueue.getModerationTask,
          { taskId: task._id },
        );
        expect(taskAfter).toMatchObject({
          status: "pending",
          attempts: 1,
          lastError: "OPENAI_API_KEY is not configured",
        });
        const targetAfter = await ctx.t.run((c) =>
          c.db.get("eventTypes", eventTypeId),
        );
        expect(targetAfter?.moderationStatus).toBe("pending");
      },
    );
  });

  test("ALLOW_UNMODERATED_TEXT=true is the only text bypass; ALLOW_UNMODERATED_FILES does not bypass text", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: "true",
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const organizationId = await setupOrg(ctx, "File Flag Moderation Lab");
        const eventTypeId = await createEventType(ctx, organizationId, {
          name: "File Flag Workshop",
          slug: "file-flag-workshop",
        });
        const tasks = await moderationTasksFor(ctx.t, "eventType", eventTypeId);
        expect(tasks).toHaveLength(1);
        const doc = await ctx.t.run((c) => c.db.get("eventTypes", eventTypeId));
        expect(doc).toMatchObject({ moderationStatus: "pending" });
        expect(
          await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {}),
        ).toEqual([]);
      },
    );

    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: "true",
      },
      async () => {
        const ctx = await setupUsers();
        const organizationId = await setupOrg(ctx, "Bypass Moderation Lab");
        const eventTypeId = await createEventType(ctx, organizationId, {
          name: "Bypassed Workshop",
          slug: "bypassed-workshop",
        });
        const tasks = await moderationTasksFor(ctx.t, "eventType", eventTypeId);
        expect(tasks).toEqual([]);
        const doc = await ctx.t.run((c) => c.db.get("eventTypes", eventTypeId));
        expect(doc).toMatchObject({ moderationStatus: "clean" });
        expect(doc?.moderationTaskId).toBeUndefined();
        const publicList = await ctx.t.query(
          api.publishing.discovery.listPublicEventTypes,
          {},
        );
        expect(publicList.map((row) => row.slug)).toEqual([
          "bypassed-workshop",
        ]);
      },
    );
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
        "x".repeat(10_000),
        "x".repeat(10_000),
        "x".repeat(10_000),
        "x".repeat(10_000),
        "x".repeat(10_000),
        "x",
      ]),
    ).toThrow(/at most 50000 characters in total/);
    expect(
      normalizeModerationTexts(["x".repeat(10_000), "  ", " ok "]),
    ).toEqual(["x".repeat(10_000), "ok"]);

    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Bounds Moderation Lab");

      const baseEvent = {
        organizationId,
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      };
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...baseEvent,
          name: "n".repeat(201),
          slug: "too-long-name",
          description: "ok",
        }),
      ).rejects.toThrow(/name must be at most 200/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...baseEvent,
          name: "Long Desc",
          slug: "too-long-desc",
          description: "d".repeat(5001),
        }),
      ).rejects.toThrow(/description must be at most 5000/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...baseEvent,
          name: "Long Cat",
          slug: "too-long-cat",
          description: "ok",
          category: "c".repeat(101),
        }),
      ).rejects.toThrow(/category must be at most 100/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...baseEvent,
          name: "Too Many Tags",
          slug: "too-many-tags",
          description: "ok",
          tags: Array.from({ length: 21 }, (_, i) => `tag${i}`),
        }),
      ).rejects.toThrow(/tags must contain at most 20/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...baseEvent,
          name: "Long Tag",
          slug: "long-tag",
          description: "ok",
          tags: ["t".repeat(51)],
        }),
      ).rejects.toThrow(/each tag must be at most 50/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...baseEvent,
          name: "Too Many Requirements",
          slug: "too-many-requirements",
          description: "ok",
          requirements: Array.from({ length: 21 }, (_, i) => `req${i}`),
        }),
      ).rejects.toThrow(/requirements must contain at most 20/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...baseEvent,
          name: "Long Requirement",
          slug: "long-requirement",
          description: "ok",
          requirements: ["r".repeat(501)],
        }),
      ).rejects.toThrow(/each requirement must be at most 500/);

      // Valid max-bound text is stored and queued untruncated.
      const maxName = "N".repeat(200);
      const maxDescription = "D".repeat(5000);
      const { eventTypeId } = await ctx.tMaker.mutation(
        api.events.eventTypes.createEventType,
        {
          ...baseEvent,
          name: maxName,
          slug: "max-bound-event",
          description: maxDescription,
        },
      );
      const eventTasks = await moderationTasksFor(
        ctx.t,
        "eventType",
        eventTypeId,
      );
      expect(eventTasks[0]?.texts[0]).toHaveLength(200);
      expect(eventTasks[0]?.texts[1]).toHaveLength(5000);

      const baseResource = {
        organizationId,
        category: "machine",
        type: "laser",
        description: "ok",
        quantityTotal: 1,
      };
      await expect(
        ctx.tMaker.mutation(api.catalog.resources.createResource, {
          ...baseResource,
          name: "n".repeat(201),
        }),
      ).rejects.toThrow(/name must be at most 200/);
      await expect(
        ctx.tMaker.mutation(api.catalog.resources.createResource, {
          ...baseResource,
          name: "ok",
          category: "c".repeat(101),
        }),
      ).rejects.toThrow(/category must be at most 100/);
      await expect(
        ctx.tMaker.mutation(api.catalog.resources.createResource, {
          ...baseResource,
          name: "ok",
          type: "t".repeat(101),
        }),
      ).rejects.toThrow(/type must be at most 100/);
      await expect(
        ctx.tMaker.mutation(api.catalog.resources.createResource, {
          ...baseResource,
          name: "ok",
          description: "d".repeat(5001),
        }),
      ).rejects.toThrow(/description must be at most 5000/);

      const baseMaterial = {
        organizationId,
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      };
      await expect(
        ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
          ...baseMaterial,
          name: "n".repeat(201),
        }),
      ).rejects.toThrow(/name must be at most 200/);
      await expect(
        ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
          ...baseMaterial,
          name: "ok",
          category: "c".repeat(101),
        }),
      ).rejects.toThrow(/category must be at most 100/);
      await expect(
        ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
          ...baseMaterial,
          name: "ok",
          unit: "u".repeat(51),
        }),
      ).rejects.toThrow(/unit must be at most 50/);
      await expect(
        ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
          ...baseMaterial,
          name: "ok",
          color: "c".repeat(101),
        }),
      ).rejects.toThrow(/color must be at most 100/);

      const baseBooking = {
        organizationId,
        kind: "resource_booking" as const,
        description: "ok",
        lines: [],
      };
      await expect(
        ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
          ...baseBooking,
          title: "t".repeat(201),
        }),
      ).rejects.toThrow(/title must be at most 200/);
      await expect(
        ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
          ...baseBooking,
          title: "ok",
          description: "d".repeat(5001),
        }),
      ).rejects.toThrow(/description must be at most 5000/);
      await expect(
        ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
          ...baseBooking,
          title: "ok",
          notes: "n".repeat(5001),
        }),
      ).rejects.toThrow(/notes must be at most 5000/);
      await expect(
        ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
          ...baseBooking,
          title: "ok",
          formResponses: "f".repeat(10_001),
        }),
      ).rejects.toThrow(/formResponses must be at most 10000/);

      await expect(
        ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
          organizationId,
          eventTypeId,
          name: "n".repeat(201),
          description: "ok",
          notes: "ok",
          fulfillmentMode: "self-service",
          material: "provide-own",
          pricing: "Default",
          booking: {
            startTime: nextMonday9am(),
            endTime: nextMonday9am() + HOUR,
          },
        }),
      ).rejects.toThrow(/name must be at most 200/);

      const { bookingId } = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        { ...baseBooking, title: "Editable" },
      );
      await expect(
        ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
          organizationId,
          bookingId,
          title: "t".repeat(201),
        }),
      ).rejects.toThrow(/title must be at most 200/);
      await expect(
        ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
          organizationId,
          bookingId,
          description: "d".repeat(5001),
        }),
      ).rejects.toThrow(/description must be at most 5000/);
      await expect(
        ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
          organizationId,
          bookingId,
          notes: "n".repeat(5001),
        }),
      ).rejects.toThrow(/notes must be at most 5000/);
      await expect(
        ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
          organizationId,
          bookingId,
          formResponses: "f".repeat(10_001),
        }),
      ).rejects.toThrow(/formResponses must be at most 10000/);
    });
  });

  test("lease claim prevents duplicate execution and stale leases are rejected", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Lease Moderation Lab");
      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Lease Resource",
          category: "machine",
          type: "laser",
          description: "lease test",
          quantityTotal: 1,
        },
      );
      const tasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      const task = requireRow(tasks[0], "lease task");

      const now = Date.now() + 10_000;
      const first = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId: task._id, now, leaseMs: 60_000 },
      );
      expect(first.claimed).toBe(true);
      if (!first.claimed) throw new Error("first claim failed");
      expect(first.leaseUntil).toBe(now + 60_000);
      expect(first.task.leaseUntil).toBe(first.leaseUntil);

      const duplicate = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId: task._id, now: now + 1000, leaseMs: 60_000 },
      );
      expect(duplicate.claimed).toBe(false);

      const notYetExpired = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId: task._id, now: first.leaseUntil - 1, leaseMs: 60_000 },
      );
      expect(notYetExpired.claimed).toBe(false);

      const reclaimed = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId: task._id, now: first.leaseUntil, leaseMs: 60_000 },
      );
      expect(reclaimed.claimed).toBe(true);
      if (!reclaimed.claimed) throw new Error("reclaim failed");

      await expect(
        ctx.t.mutation(
          internal.content.moderationQueue.applyModerationTaskResult,
          {
            taskId: task._id,
            flagged: false,
            categories: "",
            leaseUntil: first.leaseUntil,
          },
        ),
      ).rejects.toThrow(/stale/);
      await expect(
        ctx.t.mutation(
          internal.content.moderationQueue.recordModerationFailure,
          {
            taskId: task._id,
            error: "stale failure",
            leaseUntil: first.leaseUntil,
          },
        ),
      ).rejects.toThrow(/stale/);

      const applied = await ctx.t.mutation(
        internal.content.moderationQueue.applyModerationTaskResult,
        {
          taskId: task._id,
          flagged: false,
          categories: "",
          leaseUntil: reclaimed.leaseUntil,
        },
      );
      expect(applied).toEqual({ applied: true });
      const taskAfter = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId: task._id },
      );
      expect(taskAfter).toMatchObject({
        status: "clean",
        texts: [],
        attempts: 0,
      });
      expect(taskAfter?.leaseUntil).toBeUndefined();
      expect(taskAfter?.lastError).toBeUndefined();
    });
  });

  test("supersede is bounded to pending+50 failed tasks and clears texts", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Supersede Moderation Lab");
      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Supersede Resource",
          category: "machine",
          type: "laser",
          description: "first",
          quantityTotal: 1,
        },
      );
      const targetId = resourceId as string;
      const initialTasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        targetId,
      );
      const pendingTask = requireRow(initialTasks[0], "initial pending task");
      await ctx.t.run(async (c) => {
        for (let i = 0; i < 55; i++) {
          await c.db.insert("moderationTasks", {
            organizationId,
            targetType: "catalogResource",
            targetId,
            texts: [`failed ${i}`],
            status: "failed",
            attempts: 3,
            nextAttemptAt: Date.now(),
          });
        }
      });

      await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        description: "second",
      });
      const tasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        targetId,
      );
      const oldPending = requireRow(
        tasks.find((t) => t._id === pendingTask._id),
        "old pending task",
      );
      expect(oldPending.status).toBe("superseded");
      expect(oldPending.texts).toEqual([]);
      const supersededFailed = tasks.filter(
        (t) => t.status === "superseded" && t.texts.length === 0,
      );
      expect(supersededFailed.length).toBe(51);
      expect(tasks.filter((t) => t.status === "failed")).toHaveLength(5);
      expect(tasks.filter((t) => t.status === "pending")).toHaveLength(1);
    });
  });

  test("purgeModerationTasks deletes only old terminal tasks", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Purge Moderation Lab");
      await ctx.t.run(async (c) => {
        for (const status of [
          "clean",
          "flagged",
          "failed",
          "superseded",
          "pending",
        ] as const) {
          await c.db.insert("moderationTasks", {
            organizationId,
            targetType: "catalogResource",
            targetId: `target-${status}`,
            texts: [],
            status,
            attempts: status === "failed" ? 3 : 0,
            nextAttemptAt: Date.now(),
          });
        }
      });
      vi.advanceTimersByTime(5);
      const purged = await ctx.t.mutation(
        internal.content.moderationQueue.purgeModerationTasks,
        { maxAgeMs: 0, limit: 100 },
      );
      expect(purged).toEqual({ deleted: 4 });
      const remaining = await ctx.t.run((c) =>
        c.db.query("moderationTasks").collect(),
      );
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.status).toBe("pending");
      const purgedFresh = await ctx.t.mutation(
        internal.content.moderationQueue.purgeModerationTasks,
        { maxAgeMs: 60_000, limit: 100 },
      );
      expect(purgedFresh).toEqual({ deleted: 0 });
    });
  });

  test("retryTargetModeration enforces staff/org/state, rebuilds texts, schedules and audits", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Retry Moderation Lab");
      const otherOrg = await createOrg(ctx, "Retry Other Org");
      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Retry Resource",
          category: "machine",
          type: "laser",
          description: "Retry",
          quantityTotal: 1,
        },
      );
      const tasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      const task = requireRow(tasks[0], "retry task");
      await recordFailure(ctx, task._id, "boom 1");
      await recordFailure(ctx, task._id, "boom 2");
      const terminal = await recordFailure(ctx, task._id, "boom 3");
      expect(terminal).toEqual({ attempts: 3, status: "failed" });

      const failedTarget = await ctx.t.run((c) =>
        c.db.get("catalogResources", resourceId),
      );
      expect(failedTarget).toMatchObject({ moderationStatus: "failed" });
      expect(
        await ctx.tHarley.query(api.catalog.resources.listResources, {
          organizationId,
        }),
      ).toEqual([]);
      await expect(
        ctx.tHarley.query(api.catalog.resources.getResource, {
          organizationId,
          resourceId,
        }),
      ).rejects.toThrow(/not available/);

      // Non-staff cannot retry.
      await expect(
        ctx.tHarley.mutation(
          api.content.moderationQueue.retryTargetModeration,
          {
            organizationId,
            targetType: "catalogResource",
            targetId: resourceId,
          },
        ),
      ).rejects.toThrow(/insufficient-role/);

      // Cross-org target is rejected.
      const { resourceId: otherResourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId: otherOrg,
          name: "Other Resource",
          category: "machine",
          type: "laser",
          description: "Other",
          quantityTotal: 1,
        },
      );
      await expect(
        ctx.tMaker.mutation(api.content.moderationQueue.retryTargetModeration, {
          organizationId,
          targetType: "catalogResource",
          targetId: otherResourceId,
        }),
      ).rejects.toThrow(/not found in this organization/);

      // Rebuild texts from current target contents.
      await ctx.t.run((c) =>
        c.db.patch("catalogResources", resourceId, {
          description: "Updated after failure",
        }),
      );
      const retried = await ctx.tMaker.mutation(
        api.content.moderationQueue.retryTargetModeration,
        { organizationId, targetType: "catalogResource", targetId: resourceId },
      );
      expect(retried).toEqual({ taskId: task._id });
      const retriedTask = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId: task._id },
      );
      expect(retriedTask).toMatchObject({
        status: "pending",
        attempts: 0,
        texts: ["Retry Resource", "Updated after failure", "machine", "laser"],
      });
      expect(retriedTask?.leaseUntil).toBeUndefined();
      expect(retriedTask?.lastError).toBeUndefined();
      expect(retriedTask?.categories).toBeUndefined();
      const retriedTarget = await ctx.t.run((c) =>
        c.db.get("catalogResources", resourceId),
      );
      expect(retriedTarget).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: task._id,
      });
      expect(retriedTarget?.moderationCategory).toBeUndefined();
      const audits = await auditActions(ctx.t, organizationId);
      expect(
        audits.find(
          (row) =>
            row.action === "moderation.retried" &&
            row.targetType === "catalogResource" &&
            row.targetId === resourceId,
        ),
      ).toBeDefined();

      await applyClean(ctx, task._id);
      await expect(
        ctx.tMaker.mutation(api.content.moderationQueue.retryTargetModeration, {
          organizationId,
          targetType: "catalogResource",
          targetId: resourceId,
        }),
      ).rejects.toThrow(/pending or failed/);
    });
  });

  test("only text changes enqueue; bypass reconciles pending/flagged targets on text edits", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Changed Text Lab");
      const eventTypeId = await createEventType(ctx, organizationId, {
        name: "Changed Event",
        slug: "changed-event",
      });
      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Changed Resource",
          category: "machine",
          type: "laser",
          description: "first",
          quantityTotal: 1,
        },
      );
      const { materialId } = await ctx.tMaker.mutation(
        api.catalog.materials.createMaterial,
        {
          organizationId,
          name: "Changed Material",
          category: "Filament",
          unit: "g",
          initialStockMilli: 1000,
        },
      );
      const { bookingId } = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId,
          kind: "resource_booking",
          title: "Changed Booking",
          description: "first",
          lines: [],
        },
      );

      const eventTarget = eventTypeId as string;
      const resourceTarget = resourceId as string;
      const materialTarget = materialId as string;
      const bookingTarget = bookingId as string;
      expect(
        await moderationTasksFor(ctx.t, "eventType", eventTarget),
      ).toHaveLength(1);
      expect(
        await moderationTasksFor(ctx.t, "catalogResource", resourceTarget),
      ).toHaveLength(1);
      expect(
        await moderationTasksFor(ctx.t, "catalogMaterial", materialTarget),
      ).toHaveLength(1);
      expect(
        await moderationTasksFor(ctx.t, "booking", bookingTarget),
      ).toHaveLength(1);

      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        capacity: 6,
      });
      await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        status: "maintenance",
      });
      await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
        organizationId,
        materialId,
        unitPriceCents: 500,
      });
      await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId,
        bookingId,
        materialMode: "buy-from-lab",
      });
      expect(
        await moderationTasksFor(ctx.t, "eventType", eventTarget),
      ).toHaveLength(1);
      expect(
        await moderationTasksFor(ctx.t, "catalogResource", resourceTarget),
      ).toHaveLength(1);
      expect(
        await moderationTasksFor(ctx.t, "catalogMaterial", materialTarget),
      ).toHaveLength(1);
      expect(
        await moderationTasksFor(ctx.t, "booking", bookingTarget),
      ).toHaveLength(1);

      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        description: "changed",
      });
      await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        description: "changed",
      });
      await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
        organizationId,
        materialId,
        name: "Changed Material 2",
      });
      await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId,
        bookingId,
        notes: "changed",
      });
      expect(
        await moderationTasksFor(ctx.t, "eventType", eventTarget),
      ).toHaveLength(2);
      expect(
        await moderationTasksFor(ctx.t, "catalogResource", resourceTarget),
      ).toHaveLength(2);
      expect(
        await moderationTasksFor(ctx.t, "catalogMaterial", materialTarget),
      ).toHaveLength(2);
      expect(
        await moderationTasksFor(ctx.t, "booking", bookingTarget),
      ).toHaveLength(2);

      // Bypass reconciles a pending target to clean on a text edit.
      const previousBypass = process.env.ALLOW_UNMODERATED_TEXT;
      process.env.ALLOW_UNMODERATED_TEXT = "true";
      try {
        await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
          organizationId,
          resourceId,
          description: "bypassed edit",
        });
        const resourceTasks = await moderationTasksFor(
          ctx.t,
          "catalogResource",
          resourceTarget,
        );
        expect(resourceTasks).toHaveLength(2);
        expect(
          resourceTasks.find((t) => t.status === "pending"),
        ).toBeUndefined();
        expect(
          resourceTasks.find((t) => t.status === "superseded")?.texts,
        ).toEqual([]);
        const cleanResource = await ctx.t.run((c) =>
          c.db.get("catalogResources", resourceId),
        );
        expect(cleanResource).toMatchObject({ moderationStatus: "clean" });
        expect(cleanResource?.moderationTaskId).toBeUndefined();
        expect(cleanResource?.moderationCategory).toBeUndefined();

        // Flagged target also reconciles on a text edit under bypass.
        const materialTasks = await moderationTasksFor(
          ctx.t,
          "catalogMaterial",
          materialTarget,
        );
        const pendingMaterialTask = requireRow(
          materialTasks.find((t) => t.status === "pending"),
          "pending material task",
        );
        await applyTaskResult(ctx, pendingMaterialTask._id, true, "hate");
        const flaggedMaterial = await ctx.t.run((c) =>
          c.db.get("catalogMaterials", materialId),
        );
        expect(flaggedMaterial).toMatchObject({
          moderationStatus: "flagged",
        });
        await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
          organizationId,
          materialId,
          color: "green",
        });
        const cleanMaterial = await ctx.t.run((c) =>
          c.db.get("catalogMaterials", materialId),
        );
        expect(cleanMaterial).toMatchObject({ moderationStatus: "clean" });
        expect(cleanMaterial?.moderationCategory).toBeUndefined();
        expect(cleanMaterial?.moderationTaskId).toBeUndefined();
      } finally {
        restoreEnv("ALLOW_UNMODERATED_TEXT", previousBypass);
      }
    });
  });

  test("pending/flagged/failed moderation is enforced on reads and writes across events, calendar and bookings", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Enforcement Lab");
      const start = nextMonday9am();
      const end = start + HOUR;

      const { priceBookId } = await ctx.tMaker.mutation(
        api.catalog.priceBooks.createPriceBook,
        { organizationId, name: "Enforcement Flat", currency: "PHP" },
      );
      await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        kind: "flat",
        amountCents: 10_000,
      });
      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Enforcement Room",
          category: "room",
          type: "space",
          description: "room",
          quantityTotal: 1,
        },
      );
      const eventTypeId = await createEventType(ctx, organizationId, {
        name: "Enforcement Workshop",
        slug: "enforcement-workshop",
        priceBookId,
      });
      const { occurrenceId, eventSeriesId } = await ctx.tMaker.mutation(
        api.events.occurrences.createOccurrence,
        {
          organizationId,
          eventTypeId,
          startsAt: start,
          endsAt: end,
          resourceIds: [resourceId],
        },
      );

      // Pending event type: non-staff reads hidden; staff sees all + fields.
      expect(
        await ctx.tHarley.query(api.events.eventTypes.listEventTypes, {
          organizationId,
        }),
      ).toEqual([]);
      await expect(
        ctx.tHarley.query(api.events.eventTypes.getEventType, {
          organizationId,
          eventTypeId,
        }),
      ).rejects.toThrow(/not available/);
      expect(
        await ctx.tHarley.query(
          api.events.occurrences.listUpcomingOccurrences,
          {
            organizationId,
          },
        ),
      ).toEqual([]);
      await expect(
        ctx.tHarley.query(api.events.occurrences.listOccurrencesBySeries, {
          organizationId,
          seriesId: eventSeriesId,
        }),
      ).rejects.toThrow(/not visible/);
      const pendingMemberWorkshop = await ctx.tHarley.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId, status: "all" },
      );
      expect(pendingMemberWorkshop.upcoming).toEqual([]);
      expect(pendingMemberWorkshop.past).toEqual([]);
      const pendingMemberFrame = await ctx.tHarley.query(
        api.calendar.booking.getCalendarFrame,
        { organizationId },
      );
      expect(pendingMemberFrame.services).toEqual([]);
      const pendingStaffFrame = await ctx.tMaker.query(
        api.calendar.booking.getCalendarFrame,
        { organizationId },
      );
      expect(pendingStaffFrame.services.map((s) => s.name)).toContain(
        "Enforcement Workshop",
      );
      const staffEventList = await ctx.tMaker.query(
        api.events.eventTypes.listEventTypes,
        { organizationId },
      );
      expect(staffEventList[0]).toMatchObject({ moderationStatus: "pending" });
      const staffUpcoming = await ctx.tMaker.query(
        api.events.occurrences.listUpcomingOccurrences,
        { organizationId },
      );
      expect(staffUpcoming.map((o) => o._id)).toContain(occurrenceId);
      const staffWorkshop = await ctx.tMaker.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId, status: "all" },
      );
      expect(staffWorkshop.upcoming.map((e) => e.serviceId)).toContain(
        eventTypeId,
      );

      // Writes reject pending event type for all roles.
      await expect(
        ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
          organizationId,
          kind: "event",
          eventTypeId,
          occurrenceId,
          title: "Blocked booking",
          description: "x",
          lines: [{ itemId: "ticket", startsAt: start, endsAt: end }],
        }),
      ).rejects.toThrow(/Event type is not available/);
      await expect(
        ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
          organizationId,
          eventTypeId,
          name: "Blocked service",
          description: "x",
          notes: "x",
          fulfillmentMode: "self-service",
          material: "provide-own",
          pricing: "Default",
          booking: { startTime: start, endTime: end },
        }),
      ).rejects.toThrow(/Event type is not available/);
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId,
        }),
      ).rejects.toThrow(/Event type is not available/);
      await expect(
        ctx.tMaker.mutation(api.bookings.bookings.createBooking, {
          organizationId,
          kind: "event",
          eventTypeId,
          occurrenceId,
          title: "Staff blocked booking",
          description: "x",
          lines: [{ itemId: "ticket", startsAt: start, endsAt: end }],
        }),
      ).rejects.toThrow(/Event type is not available/);

      // Clean event type becomes visible; non-staff DTOs omit moderation fields.
      const eventTasks = await moderationTasksFor(
        ctx.t,
        "eventType",
        eventTypeId,
      );
      await applyClean(ctx, requireRow(eventTasks[0], "event task")._id);
      const memberList = await ctx.tHarley.query(
        api.events.eventTypes.listEventTypes,
        { organizationId },
      );
      expect(memberList.map((e) => e._id)).toContain(eventTypeId);
      expect(memberList[0]).not.toHaveProperty("moderationStatus");
      expect(memberList[0]).not.toHaveProperty("moderationCategory");
      expect(memberList[0]).not.toHaveProperty("moderationTaskId");
      const memberEvent = await ctx.tHarley.query(
        api.events.eventTypes.getEventType,
        { organizationId, eventTypeId },
      );
      expect(memberEvent).not.toHaveProperty("moderationStatus");
      expect(memberEvent).not.toHaveProperty("moderationCategory");
      expect(memberEvent).not.toHaveProperty("moderationTaskId");
      const staffEvent = await ctx.tMaker.query(
        api.events.eventTypes.getEventType,
        { organizationId, eventTypeId },
      );
      expect(staffEvent).toMatchObject({ moderationStatus: "clean" });
      expect(
        (
          await ctx.tHarley.query(
            api.events.occurrences.listUpcomingOccurrences,
            {
              organizationId,
            },
          )
        ).map((o) => o._id),
      ).toContain(occurrenceId);

      // Booking create succeeds while clean; booking reads strip moderation
      // fields for participants but keep them for staff.
      const booking = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId,
          kind: "event",
          eventTypeId,
          occurrenceId,
          title: "Enforcement Booking",
          description: "x",
          lines: [
            {
              itemId: "ticket",
              startsAt: start,
              endsAt: end,
              resourceId,
            },
          ],
        },
      );
      const memberBooking = await ctx.tHarley.query(
        api.bookings.bookings.getBooking,
        { organizationId, bookingId: booking.bookingId },
      );
      expect(memberBooking).not.toHaveProperty("moderationStatus");
      expect(memberBooking).not.toHaveProperty("moderationCategory");
      expect(memberBooking).not.toHaveProperty("moderationTaskId");
      const staffBooking = await ctx.tMaker.query(
        api.bookings.bookings.getBooking,
        { organizationId, bookingId: booking.bookingId },
      );
      expect(staffBooking).toMatchObject({ moderationStatus: "pending" });
      const memberBookingList = await ctx.tHarley.query(
        api.bookings.bookings.listBookings,
        { organizationId },
      );
      expect(memberBookingList).toHaveLength(1);
      expect(memberBookingList[0]).not.toHaveProperty("moderationStatus");
      expect(memberBookingList[0]).not.toHaveProperty("moderationTaskId");
      const staffBookingList = await ctx.tMaker.query(
        api.bookings.bookings.listBookings,
        { organizationId },
      );
      expect(
        staffBookingList.find((b) => b._id === booking.bookingId),
      ).toMatchObject({ moderationStatus: "pending" });

      // Text update re-hides event type; calendar hides bookings/slots for
      // non-staff in both tabs while staff still sees them.
      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        description: "Needs review again",
      });
      expect(
        await ctx.tHarley.query(api.events.eventTypes.listEventTypes, {
          organizationId,
        }),
      ).toEqual([]);
      await expect(
        ctx.tHarley.query(api.events.eventTypes.getEventType, {
          organizationId,
          eventTypeId,
        }),
      ).rejects.toThrow(/not available/);
      expect(
        await ctx.tHarley.query(
          api.events.occurrences.listUpcomingOccurrences,
          {
            organizationId,
          },
        ),
      ).toEqual([]);
      await expect(
        ctx.tHarley.query(api.events.occurrences.listOccurrencesBySeries, {
          organizationId,
          seriesId: eventSeriesId,
        }),
      ).rejects.toThrow(/not visible/);
      const hiddenWorkshop = await ctx.tHarley.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId, status: "all" },
      );
      expect(hiddenWorkshop.upcoming).toEqual([]);
      const calendarRange = {
        organizationId,
        startTime: start - HOUR,
        endTime: end + HOUR,
      };
      expect(
        await ctx.tHarley.query(api.calendar.booking.getCalendarBookings, {
          ...calendarRange,
          tab: "services",
        }),
      ).toEqual({ items: [], truncated: false });
      expect(
        await ctx.tHarley.query(api.calendar.booking.getCalendarBookings, {
          ...calendarRange,
          tab: "resources",
        }),
      ).toEqual({ items: [], truncated: false });
      const staffServiceRes = await ctx.tMaker.query(
        api.calendar.booking.getCalendarBookings,
        { ...calendarRange, tab: "services" },
      );
      expect(staffServiceRes.truncated).toBe(false);
      expect(
        staffServiceRes.items.some((i) => i.projectId === booking.bookingId),
      ).toBe(true);
      const staffResourceRes = await ctx.tMaker.query(
        api.calendar.booking.getCalendarBookings,
        { ...calendarRange, tab: "resources" },
      );
      expect(staffResourceRes.truncated).toBe(false);
      expect(
        staffResourceRes.items.some((i) => i.projectId === booking.bookingId),
      ).toBe(true);

      // Flagged state: registration transfer also rejects.
      const retestTasks = await moderationTasksFor(
        ctx.t,
        "eventType",
        eventTypeId,
      );
      const pendingAgain = requireRow(
        retestTasks.find((t) => t.status === "pending"),
        "pending retest task",
      );
      await applyTaskResult(ctx, pendingAgain._id, true, "violence");
      const flaggedEvent = await ctx.tMaker.query(
        api.events.eventTypes.getEventType,
        { organizationId, eventTypeId },
      );
      expect(flaggedEvent).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "violence",
      });
      await expect(
        ctx.tHarley.query(api.events.eventTypes.getEventType, {
          organizationId,
          eventTypeId,
        }),
      ).rejects.toThrow(/not available/);
      const registrations = await ctx.t.run(async (c) => {
        return await c.db
          .query("registrations")
          .withIndex("by_occurrence_status", (q) =>
            q.eq("occurrenceId", occurrenceId),
          )
          .collect();
      });
      const registration = requireRow(
        registrations.find((r) => r.status !== "cancelled"),
        "booking registration",
      );
      await expect(
        ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
          organizationId,
          registrationId: registration._id,
          targetProfileId: ctx.makerId,
        }),
      ).rejects.toThrow(/Event type is not available/);

      // Failed state (terminal failure) also hides reads and blocks writes.
      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        description: "Fail moderation",
      });
      const failTasks = await moderationTasksFor(
        ctx.t,
        "eventType",
        eventTypeId,
      );
      const failTask = requireRow(
        failTasks.find((t) => t.status === "pending"),
        "failure test task",
      );
      await recordFailure(ctx, failTask._id, "fail 1");
      await recordFailure(ctx, failTask._id, "fail 2");
      await recordFailure(ctx, failTask._id, "fail 3");
      const failedEvent = await ctx.tMaker.query(
        api.events.eventTypes.getEventType,
        { organizationId, eventTypeId },
      );
      expect(failedEvent).toMatchObject({ moderationStatus: "failed" });
      expect(
        await ctx.tHarley.query(api.events.eventTypes.listEventTypes, {
          organizationId,
        }),
      ).toEqual([]);
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId,
        }),
      ).rejects.toThrow(/Event type is not available/);
    });
  });

  test("catalog reads hide pending/flagged/failed for non-staff and strip moderation fields for clean content", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Catalog Enforcement Lab");
      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Moderated Resource",
          category: "machine",
          type: "laser",
          description: "desc",
          quantityTotal: 1,
        },
      );
      const { materialId } = await ctx.tMaker.mutation(
        api.catalog.materials.createMaterial,
        {
          organizationId,
          name: "Moderated Material",
          category: "Filament",
          unit: "g",
          initialStockMilli: 1000,
        },
      );

      // Pending hidden from members, visible to staff with moderation fields.
      expect(
        await ctx.tHarley.query(api.catalog.resources.listResources, {
          organizationId,
        }),
      ).toEqual([]);
      await expect(
        ctx.tHarley.query(api.catalog.resources.getResource, {
          organizationId,
          resourceId,
        }),
      ).rejects.toThrow(/not available/);
      const staffPendingResources = await ctx.tMaker.query(
        api.catalog.resources.listResources,
        { organizationId },
      );
      expect(staffPendingResources[0]).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: expect.any(String),
      });
      expect(
        await ctx.tHarley.query(api.catalog.materials.listMaterials, {
          organizationId,
        }),
      ).toEqual([]);
      await expect(
        ctx.tHarley.query(api.catalog.materials.getMaterial, {
          organizationId,
          materialId,
        }),
      ).rejects.toThrow(/not available/);
      const staffPendingMaterials = await ctx.tMaker.query(
        api.catalog.materials.listMaterials,
        { organizationId },
      );
      expect(staffPendingMaterials[0]).toMatchObject({
        moderationStatus: "pending",
      });

      // Clean visible to members without moderation fields.
      const resourceTasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      await applyClean(ctx, requireRow(resourceTasks[0], "resource task")._id);
      const memberResources = await ctx.tHarley.query(
        api.catalog.resources.listResources,
        { organizationId },
      );
      expect(memberResources.map((r) => r._id)).toContain(resourceId);
      expect(memberResources[0]).not.toHaveProperty("moderationStatus");
      expect(memberResources[0]).not.toHaveProperty("moderationCategory");
      expect(memberResources[0]).not.toHaveProperty("moderationTaskId");
      const memberResource = await ctx.tHarley.query(
        api.catalog.resources.getResource,
        { organizationId, resourceId },
      );
      expect(memberResource).not.toHaveProperty("moderationStatus");
      expect(memberResource).not.toHaveProperty("moderationTaskId");
      const staffResource = await ctx.tMaker.query(
        api.catalog.resources.getResource,
        { organizationId, resourceId },
      );
      expect(staffResource).toMatchObject({ moderationStatus: "clean" });

      const materialTasks = await moderationTasksFor(
        ctx.t,
        "catalogMaterial",
        materialId,
      );
      await applyClean(ctx, requireRow(materialTasks[0], "material task")._id);
      const memberMaterials = await ctx.tHarley.query(
        api.catalog.materials.listMaterials,
        { organizationId },
      );
      expect(memberMaterials.map((m) => m._id)).toContain(materialId);
      expect(memberMaterials[0]).not.toHaveProperty("moderationStatus");
      expect(memberMaterials[0]).not.toHaveProperty("moderationCategory");
      expect(memberMaterials[0]).not.toHaveProperty("moderationTaskId");
      const memberMaterial = await ctx.tHarley.query(
        api.catalog.materials.getMaterial,
        { organizationId, materialId },
      );
      expect(memberMaterial).not.toHaveProperty("moderationStatus");
      const staffMaterial = await ctx.tMaker.query(
        api.catalog.materials.getMaterial,
        { organizationId, materialId },
      );
      expect(staffMaterial).toMatchObject({ moderationStatus: "clean" });

      // Failed material hidden from members, visible to staff.
      const { materialId: failedMaterialId } = await ctx.tMaker.mutation(
        api.catalog.materials.createMaterial,
        {
          organizationId,
          name: "Failed Material",
          category: "Filament",
          unit: "g",
          initialStockMilli: 1000,
        },
      );
      const failedTasks = await moderationTasksFor(
        ctx.t,
        "catalogMaterial",
        failedMaterialId,
      );
      const failedTask = requireRow(failedTasks[0], "failed material task");
      await recordFailure(ctx, failedTask._id, "e1");
      await recordFailure(ctx, failedTask._id, "e2");
      await recordFailure(ctx, failedTask._id, "e3");
      const memberMaterialsAfter = await ctx.tHarley.query(
        api.catalog.materials.listMaterials,
        { organizationId },
      );
      expect(memberMaterialsAfter.map((m) => m._id)).not.toContain(
        failedMaterialId,
      );
      await expect(
        ctx.tHarley.query(api.catalog.materials.getMaterial, {
          organizationId,
          materialId: failedMaterialId,
        }),
      ).rejects.toThrow(/not available/);
      const staffFailed = await ctx.tMaker.query(
        api.catalog.materials.getMaterial,
        { organizationId, materialId: failedMaterialId },
      );
      expect(staffFailed).toMatchObject({ moderationStatus: "failed" });
    });
  });

  test("worker honors ALLOW_UNMODERATED_TEXT after enqueue without a provider call", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: undefined,
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const organizationId = await setupOrg(ctx, "Bypass Worker Lab");
        const eventTypeId = await createEventType(ctx, organizationId, {
          name: "Queued Then Bypassed",
          slug: "queued-then-bypassed",
        });
        const tasks = await moderationTasksFor(ctx.t, "eventType", eventTypeId);
        const task = requireRow(tasks[0], "queued task");
        expect(task.status).toBe("pending");
        await ctx.t.run((c) =>
          c.db.patch("moderationTasks", task._id, {
            nextAttemptAt: Date.now() - 1000,
          }),
        );

        const previous = process.env.ALLOW_UNMODERATED_TEXT;
        process.env.ALLOW_UNMODERATED_TEXT = "true";
        let result: unknown;
        try {
          result = await ctx.t.action(
            internal.content.moderationQueue.processModerationTask,
            { taskId: task._id },
          );
        } finally {
          restoreEnv("ALLOW_UNMODERATED_TEXT", previous);
        }
        expect(result).toMatchObject({
          processed: true,
          status: "clean",
          flagged: false,
          applied: true,
        });
        expect(openaiMock.create).not.toHaveBeenCalled();
        const taskAfter = await ctx.t.query(
          internal.content.moderationQueue.getModerationTask,
          { taskId: task._id },
        );
        expect(taskAfter).toMatchObject({
          status: "clean",
          texts: [],
          attempts: 0,
        });
        expect(taskAfter?.leaseUntil).toBeUndefined();
        const doc = await ctx.t.run((c) => c.db.get("eventTypes", eventTypeId));
        expect(doc).toMatchObject({ moderationStatus: "clean" });
        const audits = await auditActions(ctx.t, organizationId);
        expect(
          audits.find(
            (row) =>
              row.action === "moderation.bypassed" &&
              row.targetId === eventTypeId,
          ),
        ).toBeDefined();
      },
    );
  });

  test("retry applies bypass clean/clear without provider; mocked provider flag still flags worker", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Retry Bypass Lab");
      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Bypassed Retry",
          category: "machine",
          type: "laser",
          description: "retry bypass",
          quantityTotal: 1,
        },
      );
      const tasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      const task = requireRow(tasks[0], "failed task");
      await recordFailure(ctx, task._id, "e1");
      await recordFailure(ctx, task._id, "e2");
      await recordFailure(ctx, task._id, "e3");

      const previous = process.env.ALLOW_UNMODERATED_TEXT;
      process.env.ALLOW_UNMODERATED_TEXT = "true";
      let retried: unknown;
      try {
        retried = await ctx.tMaker.mutation(
          api.content.moderationQueue.retryTargetModeration,
          {
            organizationId,
            targetType: "catalogResource",
            targetId: resourceId,
          },
        );
      } finally {
        restoreEnv("ALLOW_UNMODERATED_TEXT", previous);
      }
      expect(retried).toEqual({ taskId: null, bypassed: true });
      expect(openaiMock.create).not.toHaveBeenCalled();
      const target = await ctx.t.run((c) =>
        c.db.get("catalogResources", resourceId),
      );
      expect(target).toMatchObject({ moderationStatus: "clean" });
      expect(target?.moderationTaskId).toBeUndefined();
      expect(target?.moderationCategory).toBeUndefined();
      const tasksAfter = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      expect(tasksAfter.filter((t) => t.status === "pending")).toEqual([]);
      expect(tasksAfter.find((t) => t._id === task._id)?.status).toBe(
        "superseded",
      );
      const audits = await auditActions(ctx.t, organizationId);
      expect(
        audits.find(
          (row) =>
            row.action === "moderation.retried" &&
            row.targetId === resourceId &&
            row.details?.includes("ALLOW_UNMODERATED_TEXT"),
        ),
      ).toBeDefined();
    });

    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Provider Flag Lab");
      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Provider Flagged",
          category: "machine",
          type: "laser",
          description: "flag me",
          quantityTotal: 1,
        },
      );
      const tasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      const task = requireRow(tasks[0], "provider task");
      await ctx.t.run((c) =>
        c.db.patch("moderationTasks", task._id, {
          nextAttemptAt: Date.now() - 1000,
        }),
      );
      openaiMock.create.mockResolvedValue({
        results: task.texts.map((_, index) => ({
          flagged: index === 0,
          categories: index === 0 ? { hate: true } : {},
        })),
      });
      const result = await ctx.t.action(
        internal.content.moderationQueue.processModerationTask,
        { taskId: task._id },
      );
      expect(result).toMatchObject({
        processed: true,
        status: "flagged",
        flagged: true,
        applied: true,
      });
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      const target = await ctx.t.run((c) =>
        c.db.get("catalogResources", resourceId),
      );
      expect(target).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "hateful content",
      });
      const audits = await auditActions(ctx.t, organizationId);
      expect(
        audits.find(
          (row) =>
            row.action === "moderation.flagged" && row.targetId === resourceId,
        )?.details,
      ).toBe("categories=hateful content");
    });
  });

  test("provider cardinality and malformed results fail closed in moderateTextItems, preflight and worker", async () => {
    await withEnv(QUEUE_ENV, async () => {
      openaiMock.create.mockResolvedValueOnce({ results: [] });
      await expect(moderateTextItems(["alpha", "beta"])).rejects.toThrow(
        /incomplete/,
      );
      openaiMock.create.mockResolvedValueOnce({
        results: [{ flagged: false, categories: {} }],
      });
      await expect(moderateTextItems(["alpha", "beta"])).rejects.toThrow(
        /incomplete/,
      );
      openaiMock.create.mockResolvedValueOnce({
        results: [
          { flagged: false, categories: {} },
          { flagged: "yes", categories: {} },
        ],
      });
      await expect(moderateTextItems(["alpha", "beta"])).rejects.toThrow(
        /malformed/,
      );
      openaiMock.create.mockResolvedValueOnce(undefined);
      await expect(moderateTextItems(["alpha"])).rejects.toThrow(
        /incomplete|non-array/,
      );

      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Cardinality Lab");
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
            organizationId,
            texts: ["hello", "world"],
          }),
        ).rejects.toThrow(/Text moderation is unavailable/);
      }

      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Partial Worker",
          category: "machine",
          type: "laser",
          description: "x",
          quantityTotal: 1,
        },
      );
      const tasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      const task = requireRow(tasks[0], "cardinality task");
      await ctx.t.run((c) =>
        c.db.patch("moderationTasks", task._id, {
          nextAttemptAt: Date.now() - 1000,
        }),
      );
      openaiMock.create.mockResolvedValueOnce({
        results: [{ flagged: false, categories: {} }],
      });
      const result = await ctx.t.action(
        internal.content.moderationQueue.processModerationTask,
        { taskId: task._id },
      );
      expect(result).toMatchObject({ processed: false, status: "pending" });
      const taskAfter = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId: task._id },
      );
      expect(taskAfter).toMatchObject({ status: "pending", attempts: 1 });
      expect(taskAfter?.lastError).toMatch(/incomplete/);
      const target = await ctx.t.run((c) =>
        c.db.get("catalogResources", resourceId),
      );
      expect(target?.moderationStatus).toBe("pending");
    });
  });

  test("purge clears dangling target moderationTaskId and retry creates a fresh task after retention", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Purge Retry Lab");
      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Purge Retry Resource",
          category: "machine",
          type: "laser",
          description: "desc",
          quantityTotal: 1,
        },
      );
      const tasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      const task = requireRow(tasks[0], "initial task");
      await recordFailure(ctx, task._id, "boom 1");
      await recordFailure(ctx, task._id, "boom 2");
      await recordFailure(ctx, task._id, "boom 3");
      const failedTarget = await ctx.t.run((c) =>
        c.db.get("catalogResources", resourceId),
      );
      expect(failedTarget).toMatchObject({
        moderationStatus: "failed",
        moderationTaskId: task._id,
      });

      vi.advanceTimersByTime(5);
      const purged = await ctx.t.mutation(
        internal.content.moderationQueue.purgeModerationTasks,
        { maxAgeMs: 0, limit: 100 },
      );
      expect(purged).toEqual({ deleted: 1 });
      const afterPurge = await ctx.t.run((c) =>
        c.db.get("catalogResources", resourceId),
      );
      expect(afterPurge).toMatchObject({ moderationStatus: "failed" });
      expect(afterPurge?.moderationTaskId).toBeUndefined();

      const retried = await ctx.tMaker.mutation(
        api.content.moderationQueue.retryTargetModeration,
        {
          organizationId,
          targetType: "catalogResource",
          targetId: resourceId,
        },
      );
      expect(retried.taskId).toBeTruthy();
      expect(retried.taskId).not.toBe(task._id);
      if (!retried.taskId) throw new Error("fresh task id missing");
      const freshTaskId = retried.taskId as Id<"moderationTasks">;
      const freshTask = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId: freshTaskId },
      );
      expect(freshTask).toMatchObject({
        status: "pending",
        attempts: 0,
        texts: ["Purge Retry Resource", "desc", "machine", "laser"],
      });
      expect(freshTask?.leaseUntil).toBeUndefined();
      const tasksAfter = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      expect(tasksAfter).toHaveLength(1);
      expect(tasksAfter[0]?._id).toBe(freshTaskId);
      const pendingTarget = await ctx.t.run((c) =>
        c.db.get("catalogResources", resourceId),
      );
      expect(pendingTarget).toMatchObject({
        moderationStatus: "pending",
        moderationTaskId: freshTaskId,
      });
      const audits = await auditActions(ctx.t, organizationId);
      expect(
        audits.find(
          (row) =>
            row.action === "moderation.retried" && row.targetId === resourceId,
        ),
      ).toBeDefined();

      await applyClean(ctx, freshTaskId);
      const cleanTarget = await ctx.t.run((c) =>
        c.db.get("catalogResources", resourceId),
      );
      expect(cleanTarget?.moderationStatus).toBe("clean");
    });
  });

  test("retryTargetModeration rejects active leases, accepts expired leases, and enforces its rate-limit bucket", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Lease Retry Lab");
      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Lease Retry Resource",
          category: "machine",
          type: "laser",
          description: "lease",
          quantityTotal: 1,
        },
      );
      const tasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      const task = requireRow(tasks[0], "lease task");
      await claimTask(ctx, task._id);

      await expect(
        ctx.tMaker.mutation(api.content.moderationQueue.retryTargetModeration, {
          organizationId,
          targetType: "catalogResource",
          targetId: resourceId,
        }),
      ).rejects.toThrow(/leased/i);

      await ctx.t.run((c) =>
        c.db.patch("moderationTasks", task._id, {
          leaseUntil: Date.now() - 1,
        }),
      );
      const retried = await ctx.tMaker.mutation(
        api.content.moderationQueue.retryTargetModeration,
        {
          organizationId,
          targetType: "catalogResource",
          targetId: resourceId,
        },
      );
      expect(retried).toEqual({ taskId: task._id });
      const revived = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId: task._id },
      );
      expect(revived).toMatchObject({ status: "pending", attempts: 0 });
      expect(revived?.leaseUntil).toBeUndefined();
    });

    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await setupOrg(ctx, "Retry Rate Limit Lab");
      const { resourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          organizationId,
          name: "Rate Limited Retry",
          category: "machine",
          type: "laser",
          description: "limit",
          quantityTotal: 1,
        },
      );
      const tasks = await moderationTasksFor(
        ctx.t,
        "catalogResource",
        resourceId,
      );
      const task = requireRow(tasks[0], "rate task");
      for (let i = 0; i < 5; i++) {
        const result = await ctx.tMaker.mutation(
          api.content.moderationQueue.retryTargetModeration,
          {
            organizationId,
            targetType: "catalogResource",
            targetId: resourceId,
          },
        );
        expect(result).toEqual({ taskId: task._id });
      }
      await expect(
        ctx.tMaker.mutation(api.content.moderationQueue.retryTargetModeration, {
          organizationId,
          targetType: "catalogResource",
          targetId: resourceId,
        }),
      ).rejects.toThrow(/RateLimited|rate limit/i);
    });
  });
});
