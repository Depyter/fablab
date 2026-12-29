import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  MAX_BOOKING_CHILD_ROWS,
  MAX_BOOKING_LIST_PAGE_SIZE,
  MAX_PARTICIPANT_BOOKING_SCAN,
} from "../convex/bookings/service/bookingsManage";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { resolveTestSubject, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Booking fixtures create benign content; moderation is covered elsewhere.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;
const MAX_EPOCH_MS = 8_640_000_000_000_000;

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function profileIdBySubject(
  t: Ctx["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const id = await t.run(async (ctx) => {
    const profile = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(t, subject)),
      )
      .first();
    return profile?._id;
  });
  if (!id) throw new Error(`no profile for subject ${subject}`);
  return id;
}

interface FabShop {
  organizationId: Id<"organizations">;
  harleyId: Id<"userProfile">;
  fabEventTypeId: Id<"eventTypes">;
  materialId: Id<"catalogMaterials">;
}

/** Minimal priced (time/fab) shop with Harley as an active member. */
async function setupFabShop(ctx: Ctx, name: string): Promise<FabShop> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  const organizationId = created.organizationId as Id<"organizations">;
  const harleyId = await profileIdBySubject(ctx.t, "1");
  await ctx.t.run(async (c) => {
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: harleyId,
      role: "member",
      status: "active",
    });
  });
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: "Fab Book", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId,
    itemId: "fab",
    kind: "time",
    setupFeeCents: 15_000,
    timeRateCents: 30_000,
    unitName: "hour",
  });
  const { materialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId,
      name: "PLA Blue",
      category: "Filament",
      unit: "g",
      initialStockMilli: 10_000_000,
      unitPriceCents: 200,
      costPerUnitCents: 100,
    },
  );
  const { eventTypeId: fabEventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Fab Service",
      slug: "fab-cardinality",
      description: "Fabrication",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId,
    },
  );
  return { organizationId, harleyId, fabEventTypeId, materialId };
}

async function seedMaterialIds(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  count: number,
): Promise<Array<Id<"catalogMaterials">>> {
  return await ctx.t.run(async (c) => {
    const ids: Array<Id<"catalogMaterials">> = [];
    for (let i = 0; i < count; i += 1) {
      ids.push(
        await c.db.insert("catalogMaterials", {
          organizationId,
          name: `Seed Material ${i}`,
          category: "Filament",
          unit: "g",
          currentStockMilli: 100_000,
          unitPriceCents: 100,
          costPerUnitCents: 50,
        }),
      );
    }
    return ids;
  });
}

async function seedFileIds(
  ctx: Ctx,
  shop: FabShop,
  count: number,
): Promise<Array<Id<"fileRecords">>> {
  return await ctx.t.run(async (c) => {
    const storageId = await c.storage.store(
      new Blob(["x"], { type: "image/png" }),
    );
    const ids: Array<Id<"fileRecords">> = [];
    for (let i = 0; i < count; i += 1) {
      ids.push(
        await c.db.insert("fileRecords", {
          organizationId: shop.organizationId,
          storageId,
          originalName: `seed-${i}.png`,
          mimeType: "image/png",
          status: "pending",
          moderationStatus: "clean",
          uploadedBy: shop.harleyId,
        }),
      );
    }
    return ids;
  });
}

async function countOrgBookingsAndLines(
  ctx: Ctx,
  organizationId: Id<"organizations">,
): Promise<{ bookings: number; lines: number; materials: number }> {
  return await ctx.t.run(async (c) => {
    const bookings = await c.db
      .query("bookings")
      .withIndex("by_org_status", (q) => q.eq("organizationId", organizationId))
      .collect();
    const bookingIds = new Set(bookings.map((b) => b._id));
    const allLines = await c.db.query("bookingLines").collect();
    const lines = allLines.filter((l) => bookingIds.has(l.bookingId));
    const lineIds = new Set(lines.map((l) => l._id));
    const allMaterials = await c.db.query("bookingMaterials").collect();
    return {
      bookings: bookings.length,
      lines: lines.length,
      materials: allMaterials.filter((m) => lineIds.has(m.bookingLineId))
        .length,
    };
  });
}

describe("booking creation cardinality, line timestamps, participant list scan", () => {
  test("caps are the documented constants", () => {
    expect(MAX_BOOKING_CHILD_ROWS).toBe(1000);
    expect(MAX_BOOKING_LIST_PAGE_SIZE).toBe(200);
    expect(MAX_PARTICIPANT_BOOKING_SCAN).toBe(10_000);
  });

  test("createBooking rejects 1001 lines and persists nothing; smaller accepted booking persists and reads back", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "Cardinality Lines Lab");
    const start = nextMonday9am();

    const lines1001 = Array.from(
      { length: MAX_BOOKING_CHILD_ROWS + 1 },
      () => ({ itemId: "fab", startsAt: start, endsAt: start + HOUR }),
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Too many lines",
        description: "x",
        lines: lines1001,
      }),
    ).rejects.toThrow(/Booking lines exceeds the maximum of 1000 rows/);
    await expect(
      countOrgBookingsAndLines(ctx, shop.organizationId),
    ).resolves.toEqual({ bookings: 0, lines: 0, materials: 0 });

    const accepted = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Small booking",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            materials: [{ materialId: shop.materialId, quantityMilli: 1000 }],
          },
          { itemId: "fab", startsAt: start, endsAt: start + HOUR },
        ],
      },
    );
    await expect(
      countOrgBookingsAndLines(ctx, shop.organizationId),
    ).resolves.toEqual({ bookings: 1, lines: 2, materials: 1 });
    const detail = await ctx.tHarley.query(api.bookings.bookings.getBooking, {
      organizationId: shop.organizationId,
      bookingId: accepted.bookingId,
    });
    expect(detail.lines).toHaveLength(2);
    expect(detail.lines[0]?.materials).toHaveLength(1);
  });

  test("createBooking rejects per-line and total material rows over cap and persists nothing", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "Cardinality Materials Lab");
    const start = nextMonday9am();
    const seeded = await seedMaterialIds(
      ctx,
      shop.organizationId,
      MAX_BOOKING_CHILD_ROWS + 1,
    );
    const asMaterials = (ids: Array<Id<"catalogMaterials">>) =>
      ids.map((materialId) => ({ materialId, quantityMilli: 1000 }));

    // Per-line: 1001 distinct materials on one line.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Per-line overflow",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            materials: asMaterials(seeded),
          },
        ],
      }),
    ).rejects.toThrow(/Booking line materials exceeds the maximum of 1000/);
    await expect(
      countOrgBookingsAndLines(ctx, shop.organizationId),
    ).resolves.toEqual({ bookings: 0, lines: 0, materials: 0 });

    // Total: 501 distinct materials on each of two lines (per-line within
    // cap, whole-booking total 1002 over cap).
    const half = seeded.slice(0, 501);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Total overflow",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            materials: asMaterials(half),
          },
          {
            itemId: "fab",
            startsAt: start + 2 * HOUR,
            endsAt: start + 3 * HOUR,
            materials: asMaterials(half),
          },
        ],
      }),
    ).rejects.toThrow(/Booking material rows exceeds the maximum of 1000/);
    await expect(
      countOrgBookingsAndLines(ctx, shop.organizationId),
    ).resolves.toEqual({ bookings: 0, lines: 0, materials: 0 });
  }, 60_000);

  test("createBookingFromService rejects >1000 distinct materialIds/fileIds and persists nothing", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "Cardinality Service Lab");
    const start = nextMonday9am();
    const seededMaterials = await seedMaterialIds(
      ctx,
      shop.organizationId,
      MAX_BOOKING_CHILD_ROWS + 1,
    );
    const seededFiles = await seedFileIds(
      ctx,
      shop,
      MAX_BOOKING_CHILD_ROWS + 1,
    );
    const baseArgs = {
      organizationId: shop.organizationId,
      eventTypeId: shop.fabEventTypeId,
      name: "Oversized service booking",
      description: "x",
      notes: "",
      fulfillmentMode: "self-service" as const,
      material: "buy-from-lab" as const,
      pricing: "",
      booking: { startTime: start, endTime: start + HOUR },
    };

    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        ...baseArgs,
        materialIds: seededMaterials,
      }),
    ).rejects.toThrow(/Booking line materials exceeds the maximum of 1000/);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        ...baseArgs,
        fileIds: seededFiles,
      }),
    ).rejects.toThrow(/Booking files exceeds the maximum of 1000/);
    await expect(
      countOrgBookingsAndLines(ctx, shop.organizationId),
    ).resolves.toEqual({ bookings: 0, lines: 0, materials: 0 });
  }, 60_000);

  test("addBookingLine accepts MAX_EPOCH_MS boundary and rejects MAX+1 / MAX_SAFE_INTEGER; updateBookingLine rejects >MAX", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "Line Timestamp Lab");
    const start = nextMonday9am();
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Timestamp job",
        description: "x",
        lines: [{ itemId: "fab", startsAt: start, endsAt: start + HOUR }],
      },
    );

    // Boundary: endsAt exactly at MAX_EPOCH_MS is within Date range.
    const atMax = await ctx.tMaker.mutation(api.bookings.lines.addBookingLine, {
      organizationId: shop.organizationId,
      bookingId: created.bookingId,
      startsAt: MAX_EPOCH_MS - HOUR,
      endsAt: MAX_EPOCH_MS,
    });
    expect(atMax.startsAt).toBe(MAX_EPOCH_MS - HOUR);
    expect(atMax.endsAt).toBe(MAX_EPOCH_MS);

    await expect(
      ctx.tMaker.mutation(api.bookings.lines.addBookingLine, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        startsAt: MAX_EPOCH_MS + 1 - HOUR,
        endsAt: MAX_EPOCH_MS + 1,
      }),
    ).rejects.toThrow(/within Date range/);
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.addBookingLine, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        startsAt: Number.MAX_SAFE_INTEGER - HOUR,
        endsAt: Number.MAX_SAFE_INTEGER,
      }),
    ).rejects.toThrow(/within Date range/);
    // Negative overflow is rejected by absolute value as well.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.addBookingLine, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        startsAt: -MAX_EPOCH_MS - 1 - HOUR,
        endsAt: -MAX_EPOCH_MS - 1,
        allowPastBooking: true,
      }),
    ).rejects.toThrow(/within Date range/);

    // Window updates go through the same guard.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLine, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId: atMax.lineId,
        startsAt: Number.MAX_SAFE_INTEGER - HOUR,
        endsAt: Number.MAX_SAFE_INTEGER,
      }),
    ).rejects.toThrow(/within Date range/);

    await expect(
      countOrgBookingsAndLines(ctx, shop.organizationId),
    ).resolves.toEqual({ bookings: 1, lines: 2, materials: 0 });
  });

  test("updateBookingLinePricing rejects per-line and whole-booking material caps before writes", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "Pricing Cardinality Lab");
    const start = nextMonday9am();
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Pricing job",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
          },
        ],
      },
    );
    const [firstLine] = await ctx.t.run(async (c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", created.bookingId))
        .collect(),
    );
    if (!firstLine) throw new Error("first line missing");
    const secondLine = await ctx.tMaker.mutation(
      api.bookings.lines.addBookingLine,
      {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        startsAt: start + 2 * HOUR,
        endsAt: start + 3 * HOUR,
      },
    );
    const seeded = await seedMaterialIds(
      ctx,
      shop.organizationId,
      MAX_BOOKING_CHILD_ROWS + 1,
    );
    const asMaterialsUsed = (ids: Array<Id<"catalogMaterials">>) =>
      ids.map((materialId) => ({ materialId, quantityMilli: 1000 }));

    // Per-line: 1001 distinct materials on line 1.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId: firstLine._id,
        setupFeeCents: 0,
        rateCents: 30_000,
        unitName: "hour",
        materialsUsed: asMaterialsUsed(seeded),
      }),
    ).rejects.toThrow(/Booking line materials exceeds the maximum of 1000/);
    // Original material row on line 1 is untouched (no delete happened).
    const line1MaterialsAfterPerLineReject = await ctx.t.run(async (c) =>
      c.db
        .query("bookingMaterials")
        .withIndex("by_line", (q) => q.eq("bookingLineId", firstLine._id))
        .collect(),
    );
    expect(line1MaterialsAfterPerLineReject).toHaveLength(1);
    expect(line1MaterialsAfterPerLineReject[0]?.materialId).toBe(
      shop.materialId,
    );

    // Whole-booking: exactly 1000 distinct on line 2 (per-line at cap) plus
    // line 1's existing row pushes the booking total to 1001.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId: secondLine.lineId,
        setupFeeCents: 0,
        rateCents: 30_000,
        unitName: "hour",
        materialsUsed: asMaterialsUsed(seeded.slice(0, MAX_BOOKING_CHILD_ROWS)),
      }),
    ).rejects.toThrow(/Booking material rows exceeds the maximum of 1000/);
    const line2MaterialsAfterTotalReject = await ctx.t.run(async (c) =>
      c.db
        .query("bookingMaterials")
        .withIndex("by_line", (q) => q.eq("bookingLineId", secondLine.lineId))
        .collect(),
    );
    expect(line2MaterialsAfterTotalReject).toEqual([]);
  }, 60_000);

  test("bookings at and above the child-row cap remain readable with honest truncation", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "At Cap Read Lab");
    const start = nextMonday9am();
    const fixture = await ctx.t.run(async (c) => {
      const bookingId = await c.db.insert("bookings", {
        organizationId: shop.organizationId,
        kind: "service_job",
        participantProfileId: shop.harleyId,
        title: "At cap",
        description: "x",
        notes: "",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
      });
      const lineBase = {
        organizationId: shop.organizationId,
        bookingId,
        itemId: "fab",
        description: "line",
        startsAt: start,
        endsAt: start + HOUR,
        quantity: 1,
        setupFeeCents: 0,
        timeCostCents: 0,
        materialCostCents: 0,
        lineTotalCents: 0,
        rateCents: 0,
        unitName: "hour",
        durationMinutes: 60,
      };
      let firstLineId: Id<"bookingLines"> | undefined;
      for (let i = 0; i < MAX_BOOKING_CHILD_ROWS; i += 1) {
        const lineId = await c.db.insert("bookingLines", lineBase);
        firstLineId ??= lineId;
      }
      if (!firstLineId) throw new Error("no line inserted");
      for (let i = 0; i < MAX_BOOKING_CHILD_ROWS; i += 1) {
        await c.db.insert("bookingMaterials", {
          organizationId: shop.organizationId,
          bookingLineId: firstLineId,
          materialId: shop.materialId,
          quantityMilli: 1000,
          unitPriceCents: 100,
          lineCostCents: 100,
        });
      }
      return { bookingId, firstLineId };
    });

    const detail = await ctx.tHarley.query(api.bookings.bookings.getBooking, {
      organizationId: shop.organizationId,
      bookingId: fixture.bookingId,
    });
    expect(detail.lines).toHaveLength(MAX_BOOKING_CHILD_ROWS);
    expect(detail.truncated).toBe(false);
    const firstLine = detail.lines.find(
      (line) => line._id === fixture.firstLineId,
    );
    expect(firstLine?.materials).toHaveLength(MAX_BOOKING_CHILD_ROWS);

    // A legacy 1001st line never crashes getBooking or getBookingDetails;
    // both return bounded 1000 rows with honest truncated=true.
    await ctx.t.run((c) =>
      c.db.insert("bookingLines", {
        organizationId: shop.organizationId,
        bookingId: fixture.bookingId,
        itemId: "fab",
        description: "legacy overflow",
        startsAt: start,
        endsAt: start + HOUR,
        quantity: 1,
        setupFeeCents: 0,
        timeCostCents: 0,
        materialCostCents: 0,
        lineTotalCents: 0,
        rateCents: 0,
        unitName: "hour",
        durationMinutes: 60,
      }),
    );
    const overCapBooking = await ctx.tHarley.query(
      api.bookings.bookings.getBooking,
      {
        organizationId: shop.organizationId,
        bookingId: fixture.bookingId,
      },
    );
    expect(overCapBooking.lines).toHaveLength(MAX_BOOKING_CHILD_ROWS);
    expect(overCapBooking.truncated).toBe(true);

    const overCapDetails = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      {
        organizationId: shop.organizationId,
        bookingId: fixture.bookingId,
      },
    );
    expect(overCapDetails.lines).toHaveLength(MAX_BOOKING_CHILD_ROWS);
    expect(overCapDetails.truncated).toBe(true);
    expect(overCapDetails.truncation.lines).toBe(true);
    expect(overCapDetails.truncation.materials).toBe(false);
  }, 60_000);

  test("non-staff listBookings status filter finds older paid booking behind 201 newer pending rows", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "Participant List Lab");
    const base = {
      organizationId: shop.organizationId,
      kind: "event" as const,
      participantProfileId: shop.harleyId,
      description: "x",
      notes: "",
      totalCents: 0,
      totalPaidCents: 0,
      stockAllocated: false,
    };
    const paidId = await ctx.t.run((c) =>
      c.db.insert("bookings", {
        ...base,
        title: "Older paid",
        status: "paid",
      }),
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 201; i += 1) {
        await c.db.insert("bookings", {
          ...base,
          title: `Newer pending ${i}`,
          status: "pending",
        });
      }
    });

    const paidOnly = await ctx.tHarley.query(
      api.bookings.bookings.listBookings,
      { organizationId: shop.organizationId, status: "paid" },
    );
    expect(paidOnly.map((b) => b._id)).toEqual([paidId]);
    expect(paidOnly.every((b) => b.status === "paid")).toBe(true);

    const pendingOnly = await ctx.tHarley.query(
      api.bookings.bookings.listBookings,
      { organizationId: shop.organizationId, status: "pending" },
    );
    expect(pendingOnly).toHaveLength(MAX_BOOKING_LIST_PAGE_SIZE);
    expect(pendingOnly.every((b) => b.status === "pending")).toBe(true);
    expect(pendingOnly.some((b) => b._id === paidId)).toBe(false);

    const unfiltered = await ctx.tHarley.query(
      api.bookings.bookings.listBookings,
      { organizationId: shop.organizationId },
    );
    expect(unfiltered).toHaveLength(MAX_BOOKING_LIST_PAGE_SIZE);
    expect(unfiltered.some((b) => b._id === paidId)).toBe(false);

    const noMatches = await ctx.tHarley.query(
      api.bookings.bookings.listBookings,
      { organizationId: shop.organizationId, status: "claimed" },
    );
    expect(noMatches).toEqual([]);

    // Staff path is unchanged and still resolves the paid bucket directly.
    const staffPaid = await ctx.tMaker.query(
      api.bookings.bookings.listBookings,
      { organizationId: shop.organizationId, status: "paid" },
    );
    expect(staffPaid.map((b) => b._id)).toEqual([paidId]);
  });
});
