import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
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
import { DAY_MS, HOUR_MS, insertOrg } from "./fixtures";
import { setupUsers } from "./helper";

type DbCtx = Parameters<typeof getBookingById>[0];
type MutCtx = Parameters<typeof applyBookingModerationState>[0];

const ids = <T extends { _id: string }>(res: { rows: T[] }) =>
  res.rows.map((r) => r._id).sort();

async function seedOcc(
  c: MutCtx,
  org: Id<"organizations">,
  name: string,
  slug: string,
  startsAt: number,
  endsAt: number,
  resourceIds: Array<Id<"catalogResources">> = [],
) {
  const eventTypeId = await c.db.insert("eventTypes", {
    organizationId: org,
    name,
    slug,
    description: "x",
    timeZone: "Asia/Manila",
    durationMinutes: 60,
    capacity: 10,
    visibility: "public",
    status: "active",
  });
  const eventSeriesId = await c.db.insert("eventSeries", {
    organizationId: org,
    eventTypeId,
    firstStartTime: startsAt,
    firstEndTime: endsAt,
    status: "active",
  });
  const occurrenceId = await c.db.insert("occurrences", {
    organizationId: org,
    eventSeriesId,
    eventTypeId,
    startsAt,
    endsAt,
    capacity: 10,
    registeredCount: 0,
    status: "scheduled",
    resourceIds,
    materialIds: [],
  });
  return { eventTypeId, occurrenceId };
}

const mkBooking = (
  c: MutCtx,
  org: Id<"organizations">,
  participantProfileId: Id<"userProfile">,
  overrides: Partial<Omit<Doc<"bookings">, "_id" | "_creationTime">> = {},
) =>
  c.db.insert("bookings", {
    organizationId: org,
    kind: "event",
    participantProfileId,
    title: "Boundary Booking",
    description: "x",
    notes: "",
    status: "pending",
    totalCents: 1000,
    totalPaidCents: 0,
    stockAllocated: false,
    ...overrides,
  });

const mkLine = (
  c: MutCtx,
  org: Id<"organizations">,
  bookingId: Id<"bookings">,
  startsAt: number,
  endsAt: number,
  extra: { resourceId?: Id<"catalogResources">; unitName?: string } = {},
) =>
  c.db.insert("bookingLines", {
    organizationId: org,
    bookingId,
    itemId: "item",
    description: "line",
    startsAt,
    endsAt,
    ...(extra.resourceId !== undefined ? { resourceId: extra.resourceId } : {}),
    quantity: 1,
    setupFeeCents: 0,
    timeCostCents: 0,
    materialCostCents: 0,
    lineTotalCents: 1000,
    rateCents: 0,
    unitName: extra.unitName ?? "unit",
    durationMinutes: 60,
    kind: (extra.unitName ?? "unit") === "unit" ? "flat" : "time",
  });

describe("bookings boundary core service APIs", () => {
  test("booking read helpers scope, bound, order, and report truncation", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Booking Boundary A");
    const orgB = await insertOrg(ctx, "Booking Boundary B");
    const start = Date.now() + 7 * DAY_MS;

    const fx = await ctx.t.run(async (c) => {
      const { occurrenceId: occId } = await seedOcc(
        c,
        orgA,
        "Boundary Event",
        "boundary-event",
        start,
        start + HOUR_MS,
      );
      const p1 = await mkBooking(c, orgA, ctx.harleyId, {
        occurrenceId: occId,
      });
      const p2 = await mkBooking(c, orgA, ctx.harleyId, {
        occurrenceId: occId,
      });
      const approved = await mkBooking(c, orgA, ctx.harleyId, {
        status: "approved",
      });
      const foreign = await mkBooking(c, orgB, ctx.harleyId, {
        occurrenceId: occId,
      });
      return { occId, p1, p2, approved, foreign };
    });

    const oA = { organizationId: orgA };
    const res = await ctx.t.run(async (c) => ({
      raw: await getBookingById(c, fx.p1),
      pos: await getBookingById(c, fx.p1, orgA),
      obj: await getBookingById(c, { bookingId: fx.foreign, ...oA }),
      pendingAsc: await listBookingDocsByOrg(c, { ...oA, status: "pending" }),
      allDesc: await listBookingDocsByOrg(c, {
        ...oA,
        order: "desc",
        limit: 2,
      }),
      allLim: await listBookingDocsByOrg(c, { ...oA, limit: 1 }),
      occScoped: await listBookingDocsByOccurrence(c, {
        occurrenceId: fx.occId,
        ...oA,
      }),
      occAll: await listBookingsByOccurrence(c, {
        occurrenceId: fx.occId,
        limit: 2,
      }),
    }));

    expect(res.raw?._id).toBe(fx.p1);
    expect(res.pos?._id).toBe(fx.p1);
    expect(res.obj).toBeNull();
    expect(ids(res.pendingAsc)).toEqual([fx.p1, fx.p2].sort());
    expect(res.pendingAsc.truncated).toBe(false);
    expect(res.allDesc.rows).toHaveLength(2);
    expect(res.allDesc.truncated).toBe(true);
    expect(res.allLim.rows).toHaveLength(1);
    expect(res.allLim.truncated).toBe(true);
    expect(res.occScoped.rows.every((r) => r.organizationId === orgA)).toBe(
      true,
    );
    expect(ids(res.occScoped)).toEqual([fx.p1, fx.p2].sort());
    expect(res.occScoped.truncated).toBe(false);
    expect(res.occAll.rows).toHaveLength(2);
    expect(res.occAll.truncated).toBe(true);

    const failRun = (fn: (c: DbCtx) => Promise<unknown>, rx: RegExp) =>
      expect(ctx.t.run(fn)).rejects.toThrow(rx);
    await failRun(
      (c) => loadBooking(c, fx.foreign, orgA),
      /Booking not found in this organization/,
    );
    for (const limit of [0, 999999]) {
      await failRun(
        (c) => listBookingDocsByOrg(c, { ...oA, limit }),
        /limit must be an integer/,
      );
    }
  });

  test("booking moderation adapters preserve task-reference property semantics and org guards", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Booking Moderation A");
    const orgB = await insertOrg(ctx, "Booking Moderation B");

    const { bId, t1, t2 } = await ctx.t.run(async (c) => {
      const mkTask = () =>
        c.db.insert("moderationTasks", {
          organizationId: orgA,
          targetType: "booking",
          targetId: "placeholder",
          texts: [],
          status: "pending",
          attempts: 0,
          nextAttemptAt: 0,
        });
      const t1 = await mkTask();
      const t2 = await mkTask();
      const bId = await mkBooking(c, orgA, ctx.harleyId, {
        title: "Moderated",
        totalCents: 0,
        moderationStatus: "pending",
        moderationCategory: "old",
        moderationTaskId: t1,
      });
      return { bId, t1, t2 };
    });

    const apply = (
      c: MutCtx,
      args: Omit<
        Parameters<typeof applyBookingModerationState>[1],
        "bookingId"
      >,
    ) => applyBookingModerationState(c, { bookingId: bId, ...args });
    const clear = (
      c: MutCtx,
      moderationTaskId: Id<"moderationTasks">,
      organizationId?: Id<"organizations">,
    ) =>
      clearBookingModerationTaskReference(c, {
        bookingId: bId,
        moderationTaskId,
        ...(organizationId ? { organizationId } : {}),
      });

    const state = await ctx.t.run(async (c) => {
      const wrongOrg = await apply(c, {
        organizationId: orgB,
        moderationStatus: "clean",
      });
      const keepTask = await apply(c, { moderationStatus: "clean" });
      const afterKeep = await c.db.get("bookings", bId);
      const clearTask = await apply(c, {
        moderationStatus: "flagged",
        moderationCategory: "spam",
        moderationTaskId: undefined,
      });
      const afterClear = await c.db.get("bookings", bId);
      const wrongTaskClear = await clear(c, t1);
      const wrongOrgClear = await clear(c, t2, orgB);
      const matchingClear = await clear(c, t2);
      const afterRefClear = await c.db.get("bookings", bId);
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
    expect(state.afterKeep).toMatchObject({
      moderationStatus: "clean",
      moderationTaskId: t1,
    });
    expect(state.clearTask).toBe(true);
    expect(state.afterClear).toMatchObject({
      moderationStatus: "flagged",
      moderationCategory: "spam",
    });
    expect(state.afterClear?.moderationTaskId).toBeUndefined();
    expect(state.wrongTaskClear).toBe(false);
    expect(state.wrongOrgClear).toBe(false);
    expect(state.matchingClear).toBe(false);
    expect(state.afterRefClear?.moderationTaskId).toBeUndefined();

    await ctx.t.run((c) =>
      c.db.patch("bookings", bId, { moderationTaskId: t2 }),
    );
    expect(await ctx.t.run((c) => clear(c, t2))).toBe(true);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bId)))?.moderationTaskId,
    ).toBeUndefined();
  });

  test("line/material/resource-window helpers bound scans and exclude inactive bookings", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Booking Lines A");
    const orgB = await insertOrg(ctx, "Booking Lines B");
    const baseStart = Date.now() + 10 * DAY_MS;
    const baseEnd = baseStart + HOUR_MS;

    const fx = await ctx.t.run(async (c) => {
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
      const { occurrenceId } = await seedOcc(
        c,
        orgA,
        "Line Event",
        "line-event",
        baseStart,
        baseEnd,
        [resourceId],
      );
      const b = (
        org: Id<"organizations">,
        status: "approved" | "cancelled" | "rejected",
        occ?: Id<"occurrences">,
      ) =>
        mkBooking(c, org, ctx.harleyId, {
          title: "Line Booking",
          status,
          ...(occ ? { occurrenceId: occ } : {}),
        });
      const activeB = await b(orgA, "approved", occurrenceId);
      const cancelB = await b(orgA, "cancelled");
      const rejectB = await b(orgA, "rejected");
      const foreignB = await b(orgB, "approved");

      const ln = (
        org: Id<"organizations">,
        bookingId: Id<"bookings">,
        s: number,
        e: number,
      ) => mkLine(c, org, bookingId, s, e, { resourceId });
      const activeLine = await ln(orgA, activeB, baseStart, baseEnd);
      const laterLine = await ln(
        orgA,
        activeB,
        baseStart + 2 * HOUR_MS,
        baseStart + 3 * HOUR_MS,
      );
      const cancelledLine = await ln(orgA, cancelB, baseStart, baseEnd);
      const rejectedLine = await ln(orgA, rejectB, baseStart, baseEnd);
      const foreignLine = await ln(orgB, foreignB, baseStart, baseEnd);
      const orphanLine = await ln(
        orgA,
        activeB,
        baseStart + 4 * HOUR_MS,
        baseStart + 5 * HOUR_MS,
      );
      await c.db.delete("bookings", activeB);
      const recreated = await b(orgA, "approved", occurrenceId);
      for (const lid of [activeLine, laterLine]) {
        await c.db.patch("bookingLines", lid, { bookingId: recreated });
        await c.db.insert("bookingMaterials", {
          organizationId: orgA,
          bookingLineId: lid,
          materialId,
          quantityMilli: 100,
          unitPriceCents: 10,
          costPerUnitCents: 5,
          lineCostCents: 1,
        });
      }
      return {
        resourceId,
        materialId,
        activeB: recreated,
        activeLine,
        laterLine,
        cancelledLine,
        rejectedLine,
        foreignLine,
        orphanLine,
      };
    });

    const o = { organizationId: orgA };
    const r = { ...o, resourceId: fx.resourceId };
    const m = { ...o, materialId: fx.materialId };
    const res = await ctx.t.run(async (c) => ({
      byB: await listBookingLineDocsByBooking(c, {
        ...o,
        bookingId: fx.activeB,
      }),
      byBLim: await listBookingLineDocsByBooking(c, {
        ...o,
        bookingId: fx.activeB,
        limit: 1,
      }),
      orgWin: await listBookingLineDocsByOrgWindow(c, {
        ...o,
        rangeStart: baseStart,
        rangeEndExclusive: baseEnd + 1,
        limit: 5,
      }),
      orgWinLim: await listBookingLineDocsByOrgWindow(c, {
        ...o,
        rangeStart: baseStart,
        rangeEndExclusive: baseStart + 3 * HOUR_MS,
        limit: 1,
      }),
      rawRes: await listBookingLineDocsByResourceWindow(c, {
        ...r,
        window: { startTime: baseStart, endTime: baseEnd },
      }),
      aliasRes: await listBookingLinesByResourceWindow(c, { ...r, limit: 10 }),
      activeWin: await listActiveBookingLinesForResourceWindow(c, {
        ...r,
        window: { startTime: baseStart, endTime: baseEnd },
      }),
      activeExcl: await listActiveBookingLinesForResourceWindow(c, {
        ...r,
        rangeStart: baseStart,
        rangeEndExclusive: baseStart + 3 * HOUR_MS,
        excludeLineIds: [fx.activeLine],
      }),
      activeLim: await listActiveBookingLinesForResourceWindow(c, {
        ...r,
        limit: 1,
      }),
      mats: await listBookingMaterialsByOrgMaterial(c, m),
      matsLim: await listBookingMaterialsByOrgMaterial(c, { ...m, limit: 1 }),
      matsAlias: await listBookingMaterialDocsByOrgMaterial(c, m),
    }));

    for (const [actual, expected, truncated] of [
      [res.byB, [fx.activeLine, fx.laterLine], false],
      [
        res.orgWin,
        [fx.activeLine, fx.cancelledLine, fx.rejectedLine],
        undefined,
      ],
      [
        res.rawRes,
        [fx.activeLine, fx.cancelledLine, fx.rejectedLine],
        undefined,
      ],
      [
        res.aliasRes,
        [
          fx.activeLine,
          fx.laterLine,
          fx.cancelledLine,
          fx.rejectedLine,
          fx.orphanLine,
        ],
        undefined,
      ],
      [res.activeWin, [fx.activeLine], undefined],
      [res.activeExcl, [fx.laterLine], undefined],
    ] as const) {
      expect(ids(actual)).toEqual([...expected].sort());
      if (truncated !== undefined) expect(actual.truncated).toBe(truncated);
    }
    for (const [actual, len, truncated] of [
      [res.byBLim, 1, true],
      [res.orgWinLim, 1, true],
      [res.activeLim, 1, true],
      [res.mats, 2, false],
      [res.matsLim, 1, true],
      [res.matsAlias, 2, undefined],
    ] as const) {
      expect(actual.rows).toHaveLength(len);
      if (truncated !== undefined) expect(actual.truncated).toBe(truncated);
    }

    for (const [fn, rx] of [
      [
        (c: DbCtx) =>
          listBookingLineDocsByOrgWindow(c, {
            ...o,
            rangeStart: 20,
            rangeEndExclusive: 10,
          }),
        /rangeStart must be before rangeEndExclusive/,
      ],
      [
        (c: DbCtx) =>
          listBookingLineDocsByBooking(c, { bookingId: fx.activeB, limit: 0 }),
        /limit must be an integer/,
      ],
    ] as const) {
      await expect(ctx.t.run(fn)).rejects.toThrow(rx);
    }
  });

  test("occurrence reschedule line moves patch explicit and linked-window flat lines only", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Booking Reschedule A");
    const oldStart = Date.now() + 12 * DAY_MS;
    const oldEnd = oldStart + HOUR_MS;
    const newStart = oldStart + DAY_MS;
    const newEnd = oldEnd + DAY_MS;

    const fx = await ctx.t.run(async (c) => {
      const { eventTypeId, occurrenceId } = await seedOcc(
        c,
        orgA,
        "Reschedule Event",
        "reschedule-event",
        oldStart,
        oldEnd,
      );
      const mk = async (
        status: "approved" | "cancelled",
        unitName: string,
        occ: Id<"occurrences"> | null = occurrenceId,
      ) => {
        const bookingId = await mkBooking(c, orgA, ctx.harleyId, {
          eventTypeId,
          title: "Reschedule Booking",
          status,
          ...(occ ? { occurrenceId: occ } : {}),
        });
        const lineId = await mkLine(c, orgA, bookingId, oldStart, oldEnd, {
          unitName,
        });
        return { bookingId, lineId };
      };
      return {
        occurrenceId,
        active: await mk("approved", "unit"),
        cancelled: await mk("cancelled", "unit"),
        timeBased: await mk("approved", "hour", null),
      };
    });

    const res = await ctx.t.run(async (c) => ({
      moved: await moveBookingLinesForOccurrenceReschedule(c, {
        organizationId: orgA,
        occurrenceId: fx.occurrenceId,
        previousStartsAt: oldStart,
        previousEndsAt: oldEnd,
        startsAt: newStart,
        endsAt: newEnd,
      }),
      activeLine: await c.db.get("bookingLines", fx.active.lineId),
      cancelledLine: await c.db.get("bookingLines", fx.cancelled.lineId),
    }));

    expect(res.moved).toEqual({
      movedLineIds: [fx.active.lineId],
      movedCount: 1,
    });
    expect(res.activeLine).toMatchObject({
      startsAt: newStart,
      endsAt: newEnd,
      durationMinutes: 60,
    });
    expect(res.cancelledLine).toMatchObject({
      startsAt: oldStart,
      endsAt: oldEnd,
    });

    for (const [lineIds, s, e, rx] of [
      [
        [fx.timeBased.lineId],
        newStart,
        newEnd,
        /Cannot reschedule an occurrence with linked time-based bookings/,
      ],
      [
        [fx.active.lineId],
        newEnd,
        newStart,
        /End time must be after start time/,
      ],
    ] as const) {
      await expect(
        ctx.t.run((c) =>
          moveBookingLinesForOccurrenceReschedule(c, {
            organizationId: orgA,
            lineIds: [...lineIds],
            startsAt: s,
            endsAt: e,
          }),
        ),
      ).rejects.toThrow(rx);
    }
  });
});
