import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import {
  applyBookingModerationState,
  clearBookingModerationTaskReference,
  getBookingById,
  listBookingDocsByOccurrence,
  listBookingDocsByOrg,
  listBookingsByOccurrence,
  loadBooking,
} from "../convex/bookings/service/bookingsManage";
import {
  listActiveBookingLinesForResourceWindow,
  listBookingLineDocsByBooking,
  listBookingLineDocsByOrgWindow,
  listBookingLineDocsByResourceWindow,
  listBookingLinesByResourceWindow,
  listBookingMaterialDocsByOrgMaterial,
  listBookingMaterialsByOrgMaterial,
  moveBookingLinesForOccurrenceReschedule,
} from "../convex/bookings/service/lines";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const HOUR = 3_600_000;
const DAY = 86_400_000;

async function insertOrg(
  t: Ctx["t"],
  name: string,
): Promise<Id<"organizations">> {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return await t.run((c) =>
    c.db.insert("organizations", {
      name,
      slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    }),
  );
}

describe("bookings boundary core service APIs", () => {
  test("booking read helpers scope, bound, order, and report truncation", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Booking Boundary A");
    const orgB = await insertOrg(ctx.t, "Booking Boundary B");

    const fixture = await ctx.t.run(async (c) => {
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: orgA,
        name: "Boundary Event",
        slug: "boundary-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 10,
        visibility: "public",
        status: "active",
      });
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId: orgA,
        eventTypeId,
        firstStartTime: Date.now() + 7 * DAY,
        firstEndTime: Date.now() + 7 * DAY + HOUR,
        status: "active",
      });
      const occurrenceId = await c.db.insert("occurrences", {
        organizationId: orgA,
        eventSeriesId,
        eventTypeId,
        startsAt: Date.now() + 7 * DAY,
        endsAt: Date.now() + 7 * DAY + HOUR,
        capacity: 10,
        registeredCount: 0,
        status: "scheduled",
        resourceIds: [],
        materialIds: [],
      });
      const base = {
        organizationId: orgA,
        kind: "event" as const,
        participantProfileId: ctx.harleyId,
        title: "Boundary Booking",
        description: "x",
        notes: "",
        totalCents: 1000,
        totalPaidCents: 0,
        stockAllocated: false,
      };
      const pending1 = await c.db.insert("bookings", {
        ...base,
        status: "pending",
        occurrenceId,
      });
      const pending2 = await c.db.insert("bookings", {
        ...base,
        status: "pending",
        occurrenceId,
      });
      const approved = await c.db.insert("bookings", {
        ...base,
        status: "approved",
      });
      const foreign = await c.db.insert("bookings", {
        ...base,
        organizationId: orgB,
        status: "pending",
        occurrenceId,
      });
      return { occurrenceId, pending1, pending2, approved, foreign };
    });

    const results = await ctx.t.run(async (c) => {
      const raw = await getBookingById(c, fixture.pending1);
      const positionalScoped = await getBookingById(c, fixture.pending1, orgA);
      const objectScoped = await getBookingById(c, {
        bookingId: fixture.foreign,
        organizationId: orgA,
      });
      const pendingAsc = await listBookingDocsByOrg(c, {
        organizationId: orgA,
        status: "pending",
      });
      const allDesc = await listBookingDocsByOrg(c, {
        organizationId: orgA,
        order: "desc",
        limit: 2,
      });
      const allLimited = await listBookingDocsByOrg(c, {
        organizationId: orgA,
        limit: 1,
      });
      const occurrenceScoped = await listBookingDocsByOccurrence(c, {
        occurrenceId: fixture.occurrenceId,
        organizationId: orgA,
      });
      const occurrenceAll = await listBookingsByOccurrence(c, {
        occurrenceId: fixture.occurrenceId,
        limit: 2,
      });
      return {
        raw,
        positionalScoped,
        objectScoped,
        pendingAsc,
        allDesc,
        allLimited,
        occurrenceScoped,
        occurrenceAll,
      };
    });

    expect(results.raw?._id).toBe(fixture.pending1);
    expect(results.positionalScoped?._id).toBe(fixture.pending1);
    expect(results.objectScoped).toBeNull();
    expect(results.pendingAsc.rows.map((row) => row._id).sort()).toEqual(
      [fixture.pending1, fixture.pending2].sort(),
    );
    expect(results.pendingAsc.truncated).toBe(false);
    expect(results.allDesc.rows).toHaveLength(2);
    expect(results.allDesc.truncated).toBe(true);
    expect(results.allLimited.rows).toHaveLength(1);
    expect(results.allLimited.truncated).toBe(true);
    expect(
      results.occurrenceScoped.rows.every((row) => row.organizationId === orgA),
    ).toBe(true);
    expect(results.occurrenceScoped.rows.map((row) => row._id).sort()).toEqual(
      [fixture.pending1, fixture.pending2].sort(),
    );
    expect(results.occurrenceScoped.truncated).toBe(false);
    expect(results.occurrenceAll.rows).toHaveLength(2);
    expect(results.occurrenceAll.truncated).toBe(true);

    await expect(
      ctx.t.run((c) => loadBooking(c, fixture.foreign, orgA)),
    ).rejects.toThrow(/Booking not found in this organization/);
    await expect(
      ctx.t.run((c) =>
        listBookingDocsByOrg(c, { organizationId: orgA, limit: 0 }),
      ),
    ).rejects.toThrow(/limit must be an integer/);
    await expect(
      ctx.t.run((c) =>
        listBookingDocsByOrg(c, { organizationId: orgA, limit: 999999 }),
      ),
    ).rejects.toThrow(/limit must be an integer/);
  });

  test("booking moderation adapters preserve task-reference property semantics and org guards", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Booking Moderation A");
    const orgB = await insertOrg(ctx.t, "Booking Moderation B");

    const inserted = await ctx.t.run(async (c) => {
      const task1 = await c.db.insert("moderationTasks", {
        organizationId: orgA,
        targetType: "booking",
        targetId: "placeholder",
        texts: [],
        status: "pending",
        attempts: 0,
        nextAttemptAt: 0,
      });
      const task2 = await c.db.insert("moderationTasks", {
        organizationId: orgA,
        targetType: "booking",
        targetId: "placeholder",
        texts: [],
        status: "pending",
        attempts: 0,
        nextAttemptAt: 0,
      });
      const bookingId = await c.db.insert("bookings", {
        organizationId: orgA,
        kind: "event",
        participantProfileId: ctx.harleyId,
        title: "Moderated",
        description: "x",
        notes: "",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
        moderationStatus: "pending",
        moderationCategory: "old",
        moderationTaskId: task1,
      });
      return { bookingId, task1, task2 };
    });

    const state = await ctx.t.run(async (c) => {
      const wrongOrg = await applyBookingModerationState(c, {
        bookingId: inserted.bookingId,
        organizationId: orgB,
        moderationStatus: "clean",
      });
      const keepTask = await applyBookingModerationState(c, {
        bookingId: inserted.bookingId,
        moderationStatus: "clean",
      });
      const afterKeep = await c.db.get("bookings", inserted.bookingId);
      const clearTask = await applyBookingModerationState(c, {
        bookingId: inserted.bookingId,
        moderationStatus: "flagged",
        moderationCategory: "spam",
        moderationTaskId: undefined,
      });
      const afterClear = await c.db.get("bookings", inserted.bookingId);
      const wrongTaskClear = await clearBookingModerationTaskReference(c, {
        bookingId: inserted.bookingId,
        moderationTaskId: inserted.task1,
      });
      const wrongOrgClear = await clearBookingModerationTaskReference(c, {
        bookingId: inserted.bookingId,
        moderationTaskId: inserted.task2,
        organizationId: orgB,
      });
      const matchingClear = await clearBookingModerationTaskReference(c, {
        bookingId: inserted.bookingId,
        moderationTaskId: inserted.task2,
      });
      const afterRefClear = await c.db.get("bookings", inserted.bookingId);
      return {
        wrongOrg,
        keepTask,
        afterKeep,
        clearTask,
        afterClear,
        wrongTaskClear,
        wrongOrgClear,
        matchingClear,
        afterRefClear,
      };
    });

    expect(state.wrongOrg).toBe(false);
    expect(state.keepTask).toBe(true);
    expect(state.afterKeep?.moderationStatus).toBe("clean");
    expect(state.afterKeep?.moderationTaskId).toBe(inserted.task1);
    expect(state.clearTask).toBe(true);
    expect(state.afterClear?.moderationStatus).toBe("flagged");
    expect(state.afterClear?.moderationCategory).toBe("spam");
    expect(state.afterClear?.moderationTaskId).toBeUndefined();
    expect(state.wrongTaskClear).toBe(false);
    expect(state.wrongOrgClear).toBe(false);
    expect(state.matchingClear).toBe(false);
    expect(state.afterRefClear?.moderationTaskId).toBeUndefined();

    // Assign task2 then clear via adapter after a direct re-reference fixture.
    await ctx.t.run((c) =>
      c.db.patch("bookings", inserted.bookingId, {
        moderationTaskId: inserted.task2,
      }),
    );
    const cleared = await ctx.t.run((c) =>
      clearBookingModerationTaskReference(c, {
        bookingId: inserted.bookingId,
        moderationTaskId: inserted.task2,
      }),
    );
    expect(cleared).toBe(true);
    const afterCleared = await ctx.t.run((c) =>
      c.db.get("bookings", inserted.bookingId),
    );
    expect(afterCleared?.moderationTaskId).toBeUndefined();
  });

  test("line/material/resource-window helpers bound scans and exclude inactive bookings", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Booking Lines A");
    const orgB = await insertOrg(ctx.t, "Booking Lines B");
    const baseStart = Date.now() + 10 * DAY;
    const baseEnd = baseStart + HOUR;

    const fixture = await ctx.t.run(async (c) => {
      const resourceId = await c.db.insert("catalogResources", {
        organizationId: orgA,
        name: "Boundary Resource",
        category: "room",
        type: "space",
        description: "x",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
      });
      const materialId = await c.db.insert("catalogMaterials", {
        organizationId: orgA,
        name: "Boundary Material",
        category: "Filament",
        unit: "g",
        currentStockMilli: 1000,
      });
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: orgA,
        name: "Line Event",
        slug: "line-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 10,
        visibility: "public",
        status: "active",
      });
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId: orgA,
        eventTypeId,
        firstStartTime: baseStart,
        firstEndTime: baseEnd,
        status: "active",
      });
      const occurrenceId = await c.db.insert("occurrences", {
        organizationId: orgA,
        eventSeriesId,
        eventTypeId,
        startsAt: baseStart,
        endsAt: baseEnd,
        capacity: 10,
        registeredCount: 0,
        status: "scheduled",
        resourceIds: [resourceId],
        materialIds: [],
      });
      const insertBooking = async (
        organizationId: Id<"organizations">,
        status: "approved" | "cancelled" | "rejected",
        useOccurrence: boolean,
      ) =>
        await c.db.insert("bookings", {
          organizationId,
          kind: "event",
          participantProfileId: ctx.harleyId,
          title: "Line Booking",
          description: "x",
          notes: "",
          status,
          totalCents: 1000,
          totalPaidCents: 0,
          stockAllocated: false,
          ...(useOccurrence ? { occurrenceId } : {}),
        });
      const activeBooking = await insertBooking(orgA, "approved", true);
      const cancelledBooking = await insertBooking(orgA, "cancelled", false);
      const rejectedBooking = await insertBooking(orgA, "rejected", false);
      const foreignBooking = await insertBooking(orgB, "approved", false);
      const insertLine = async (args: {
        organizationId: Id<"organizations">;
        bookingId: Id<"bookings">;
        resourceId?: Id<"catalogResources">;
        startsAt: number;
        endsAt: number;
        unitName?: string;
      }) =>
        await c.db.insert("bookingLines", {
          organizationId: args.organizationId,
          bookingId: args.bookingId,
          itemId: "item",
          description: "line",
          startsAt: args.startsAt,
          endsAt: args.endsAt,
          ...(args.resourceId !== undefined
            ? { resourceId: args.resourceId }
            : {}),
          quantity: 1,
          setupFeeCents: 0,
          timeCostCents: 0,
          materialCostCents: 0,
          lineTotalCents: 1000,
          rateCents: 0,
          unitName: args.unitName ?? "unit",
          durationMinutes: 60,
          kind: "flat",
        });
      const activeLine = await insertLine({
        organizationId: orgA,
        bookingId: activeBooking,
        resourceId,
        startsAt: baseStart,
        endsAt: baseEnd,
      });
      const laterLine = await insertLine({
        organizationId: orgA,
        bookingId: activeBooking,
        resourceId,
        startsAt: baseStart + 2 * HOUR,
        endsAt: baseStart + 3 * HOUR,
      });
      const cancelledLine = await insertLine({
        organizationId: orgA,
        bookingId: cancelledBooking,
        resourceId,
        startsAt: baseStart,
        endsAt: baseEnd,
      });
      const rejectedLine = await insertLine({
        organizationId: orgA,
        bookingId: rejectedBooking,
        resourceId,
        startsAt: baseStart,
        endsAt: baseEnd,
      });
      const foreignLine = await insertLine({
        organizationId: orgB,
        bookingId: foreignBooking,
        resourceId,
        startsAt: baseStart,
        endsAt: baseEnd,
      });
      const orphanLine = await insertLine({
        organizationId: orgA,
        bookingId: activeBooking,
        resourceId,
        startsAt: baseStart + 4 * HOUR,
        endsAt: baseStart + 5 * HOUR,
      });
      await c.db.delete("bookings", activeBooking);
      // Recreate the active booking and keep only the intended lines.
      const recreated = await insertBooking(orgA, "approved", true);
      await c.db.patch("bookingLines", activeLine, {
        bookingId: recreated,
      });
      await c.db.patch("bookingLines", laterLine, {
        bookingId: recreated,
      });
      await c.db.insert("bookingMaterials", {
        organizationId: orgA,
        bookingLineId: activeLine,
        materialId,
        quantityMilli: 100,
        unitPriceCents: 10,
        costPerUnitCents: 5,
        lineCostCents: 1,
      });
      await c.db.insert("bookingMaterials", {
        organizationId: orgA,
        bookingLineId: laterLine,
        materialId,
        quantityMilli: 100,
        unitPriceCents: 10,
        costPerUnitCents: 5,
        lineCostCents: 1,
      });
      return {
        resourceId,
        materialId,
        occurrenceId,
        activeBooking: recreated,
        activeLine,
        laterLine,
        cancelledLine,
        rejectedLine,
        foreignLine,
        orphanLine,
      };
    });

    const results = await ctx.t.run(async (c) => {
      const byBooking = await listBookingLineDocsByBooking(c, {
        organizationId: orgA,
        bookingId: fixture.activeBooking,
      });
      const byBookingLimited = await listBookingLineDocsByBooking(c, {
        organizationId: orgA,
        bookingId: fixture.activeBooking,
        limit: 1,
      });
      const byOrgWindow = await listBookingLineDocsByOrgWindow(c, {
        organizationId: orgA,
        rangeStart: baseStart,
        rangeEndExclusive: baseEnd + 1,
        limit: 5,
      });
      const byOrgWindowLimited = await listBookingLineDocsByOrgWindow(c, {
        organizationId: orgA,
        rangeStart: baseStart,
        rangeEndExclusive: baseStart + 3 * HOUR,
        limit: 1,
      });
      const rawResource = await listBookingLineDocsByResourceWindow(c, {
        organizationId: orgA,
        resourceId: fixture.resourceId,
        window: { startTime: baseStart, endTime: baseEnd },
      });
      const aliasResource = await listBookingLinesByResourceWindow(c, {
        organizationId: orgA,
        resourceId: fixture.resourceId,
        limit: 10,
      });
      const activeWindow = await listActiveBookingLinesForResourceWindow(c, {
        organizationId: orgA,
        resourceId: fixture.resourceId,
        window: { startTime: baseStart, endTime: baseEnd },
      });
      const activeExcluding = await listActiveBookingLinesForResourceWindow(c, {
        organizationId: orgA,
        resourceId: fixture.resourceId,
        rangeStart: baseStart,
        rangeEndExclusive: baseStart + 3 * HOUR,
        excludeLineIds: [fixture.activeLine],
      });
      const activeLimited = await listActiveBookingLinesForResourceWindow(c, {
        organizationId: orgA,
        resourceId: fixture.resourceId,
        limit: 1,
      });
      const materials = await listBookingMaterialsByOrgMaterial(c, {
        organizationId: orgA,
        materialId: fixture.materialId,
      });
      const materialsLimited = await listBookingMaterialsByOrgMaterial(c, {
        organizationId: orgA,
        materialId: fixture.materialId,
        limit: 1,
      });
      const materialsAlias = await listBookingMaterialDocsByOrgMaterial(c, {
        organizationId: orgA,
        materialId: fixture.materialId,
      });
      return {
        byBooking,
        byBookingLimited,
        byOrgWindow,
        byOrgWindowLimited,
        rawResource,
        aliasResource,
        activeWindow,
        activeExcluding,
        activeLimited,
        materials,
        materialsLimited,
        materialsAlias,
      };
    });

    expect(results.byBooking.rows.map((line) => line._id).sort()).toEqual(
      [fixture.activeLine, fixture.laterLine].sort(),
    );
    expect(results.byBooking.truncated).toBe(false);
    expect(results.byBookingLimited.rows).toHaveLength(1);
    expect(results.byBookingLimited.truncated).toBe(true);
    expect(results.byOrgWindow.rows.map((line) => line._id).sort()).toEqual(
      [fixture.activeLine, fixture.cancelledLine, fixture.rejectedLine].sort(),
    );
    expect(results.byOrgWindowLimited.rows).toHaveLength(1);
    expect(results.byOrgWindowLimited.truncated).toBe(true);
    expect(results.rawResource.rows.map((line) => line._id).sort()).toEqual(
      [fixture.activeLine, fixture.cancelledLine, fixture.rejectedLine].sort(),
    );
    expect(results.aliasResource.rows.map((line) => line._id).sort()).toEqual(
      [
        fixture.activeLine,
        fixture.laterLine,
        fixture.cancelledLine,
        fixture.rejectedLine,
        fixture.orphanLine,
      ].sort(),
    );
    expect(results.activeWindow.rows.map((line) => line._id)).toEqual([
      fixture.activeLine,
    ]);
    expect(results.activeExcluding.rows.map((line) => line._id)).toEqual([
      fixture.laterLine,
    ]);
    expect(results.activeLimited.rows).toHaveLength(1);
    expect(results.activeLimited.truncated).toBe(true);
    expect(results.materials.rows).toHaveLength(2);
    expect(results.materials.truncated).toBe(false);
    expect(results.materialsLimited.rows).toHaveLength(1);
    expect(results.materialsLimited.truncated).toBe(true);
    expect(results.materialsAlias.rows).toHaveLength(2);

    await expect(
      ctx.t.run((c) =>
        listBookingLineDocsByOrgWindow(c, {
          organizationId: orgA,
          rangeStart: 20,
          rangeEndExclusive: 10,
        }),
      ),
    ).rejects.toThrow(/rangeStart must be before rangeEndExclusive/);
    await expect(
      ctx.t.run((c) =>
        listBookingLineDocsByBooking(c, {
          bookingId: fixture.activeBooking,
          limit: 0,
        }),
      ),
    ).rejects.toThrow(/limit must be an integer/);
  });

  test("occurrence reschedule line moves patch explicit and linked-window flat lines only", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Booking Reschedule A");
    const oldStart = Date.now() + 12 * DAY;
    const oldEnd = oldStart + HOUR;
    const newStart = oldStart + DAY;
    const newEnd = oldEnd + DAY;

    const fixture = await ctx.t.run(async (c) => {
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: orgA,
        name: "Reschedule Event",
        slug: "reschedule-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 10,
        visibility: "public",
        status: "active",
      });
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId: orgA,
        eventTypeId,
        firstStartTime: oldStart,
        firstEndTime: oldEnd,
        status: "active",
      });
      const occurrenceId = await c.db.insert("occurrences", {
        organizationId: orgA,
        eventSeriesId,
        eventTypeId,
        startsAt: oldStart,
        endsAt: oldEnd,
        capacity: 10,
        registeredCount: 0,
        status: "scheduled",
        resourceIds: [],
        materialIds: [],
      });
      const insertBookingWithLine = async (
        status: "approved" | "cancelled",
        unitName: string,
        bookingOccurrenceId: Id<"occurrences"> | null = occurrenceId,
      ) => {
        const bookingId = await c.db.insert("bookings", {
          organizationId: orgA,
          kind: "event",
          eventTypeId,
          ...(bookingOccurrenceId !== null
            ? { occurrenceId: bookingOccurrenceId }
            : {}),
          participantProfileId: ctx.harleyId,
          title: "Reschedule Booking",
          description: "x",
          notes: "",
          status,
          totalCents: 1000,
          totalPaidCents: 0,
          stockAllocated: false,
        });
        const lineId = await c.db.insert("bookingLines", {
          organizationId: orgA,
          bookingId,
          itemId: "item",
          description: "line",
          startsAt: oldStart,
          endsAt: oldEnd,
          quantity: 1,
          setupFeeCents: 0,
          timeCostCents: 0,
          materialCostCents: 0,
          lineTotalCents: 1000,
          rateCents: 0,
          unitName,
          durationMinutes: 60,
          kind: unitName === "unit" ? "flat" : "time",
        });
        return { bookingId, lineId };
      };
      const active = await insertBookingWithLine("approved", "unit");
      const cancelled = await insertBookingWithLine("cancelled", "unit");
      const timeBased = await insertBookingWithLine("approved", "hour", null);
      return { occurrenceId, active, cancelled, timeBased };
    });

    const results = await ctx.t.run(async (c) => {
      const movedByOccurrence = await moveBookingLinesForOccurrenceReschedule(
        c,
        {
          organizationId: orgA,
          occurrenceId: fixture.occurrenceId,
          previousStartsAt: oldStart,
          previousEndsAt: oldEnd,
          startsAt: newStart,
          endsAt: newEnd,
        },
      );
      const activeLine = await c.db.get("bookingLines", fixture.active.lineId);
      const cancelledLine = await c.db.get(
        "bookingLines",
        fixture.cancelled.lineId,
      );
      return { movedByOccurrence, activeLine, cancelledLine };
    });

    expect(results.movedByOccurrence).toEqual({
      movedLineIds: [fixture.active.lineId],
      movedCount: 1,
    });
    expect(results.activeLine?.startsAt).toBe(newStart);
    expect(results.activeLine?.endsAt).toBe(newEnd);
    expect(results.activeLine?.durationMinutes).toBe(60);
    expect(results.cancelledLine?.startsAt).toBe(oldStart);
    expect(results.cancelledLine?.endsAt).toBe(oldEnd);

    await expect(
      ctx.t.run((c) =>
        moveBookingLinesForOccurrenceReschedule(c, {
          organizationId: orgA,
          lineIds: [fixture.timeBased.lineId],
          startsAt: newStart,
          endsAt: newEnd,
        }),
      ),
    ).rejects.toThrow(
      /Cannot reschedule an occurrence with linked time-based bookings/,
    );
    await expect(
      ctx.t.run((c) =>
        moveBookingLinesForOccurrenceReschedule(c, {
          organizationId: orgA,
          lineIds: [fixture.active.lineId],
          startsAt: newEnd,
          endsAt: newStart,
        }),
      ),
    ).rejects.toThrow(/End time must be after start time/);
  });
});
