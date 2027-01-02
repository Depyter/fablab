import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  MAX_BOOKING_CHILD_ROWS,
  MAX_BOOKING_LIST_PAGE_SIZE,
  MAX_PARTICIPANT_BOOKING_SCAN,
} from "../convex/bookings/bookingsManage";
import {
  addMember,
  createOrg,
  HOUR_MS,
  insertBooking,
  insertFile,
  nextMonday9am,
  profileIdBySubject,
  storeBlob,
} from "./fixtures";
import { setupUsers, type TestActor, type TestSetup } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

const MAX_EPOCH_MS = 8_640_000_000_000_000;
type OId = Id<"organizations">;
type BId = Id<"bookings">;
type LId = Id<"bookingLines">;
type MId = Id<"catalogMaterials">;

interface FabShop {
  organizationId: OId;
  harleyId: Id<"userProfile">;
  fabEventTypeId: Id<"eventTypes">;
  materialId: MId;
}

async function setupFabShop(ctx: TestSetup, name: string): Promise<FabShop> {
  const organizationId = await createOrg(ctx, name);
  const harleyId = await profileIdBySubject(ctx.t, "1");
  await addMember(ctx, organizationId, harleyId);
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.mutations.createPriceBook,
    { organizationId, name: "Fab Book", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.mutations.addPriceItem, {
    organizationId,
    priceBookId,
    itemId: "fab",
    kind: "time",
    setupFeeCents: 15_000,
    timeRateCents: 30_000,
    unitName: "hour",
  });
  const { materialId } = await ctx.tMaker.mutation(
    api.catalog.mutations.createMaterial,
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
    api.events.mutations.createEventType,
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

const seedMaterials = (ctx: TestSetup, oId: OId, count: number) =>
  ctx.t.run(async (c) => {
    const ids: MId[] = [];
    for (let i = 0; i < count; i += 1) {
      ids.push(
        await c.db.insert("catalogMaterials", {
          organizationId: oId,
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

const seedFiles = async (ctx: TestSetup, shop: FabShop, count: number) => {
  const storageId = await storeBlob(ctx.t, "x", "image/png");
  const ids: Id<"fileRecords">[] = [];
  for (let i = 0; i < count; i += 1) {
    ids.push(
      await insertFile(ctx.t, {
        organizationId: shop.organizationId,
        storageId,
        originalName: `seed-${i}.png`,
        uploadedBy: shop.harleyId,
      }),
    );
  }
  return ids;
};

const counts = (ctx: TestSetup, oId: OId) =>
  ctx.t.run(async (c) => {
    const bs = await c.db
      .query("bookings")
      .withIndex("by_org_status", (q) => q.eq("organizationId", oId))
      .collect();
    const bIds = new Set(bs.map((b) => b._id));
    const ls = (await c.db.query("bookingLines").collect()).filter((l) =>
      bIds.has(l.bookingId),
    );
    const lIds = new Set(ls.map((l) => l._id));
    return {
      bookings: bs.length,
      lines: ls.length,
      materials: (await c.db.query("bookingMaterials").collect()).filter((m) =>
        lIds.has(m.bookingLineId),
      ).length,
    };
  });

type FabLine = {
  itemId: string;
  startsAt: number;
  endsAt: number;
  materials?: Array<{ materialId: MId; quantityMilli: number }>;
};
const createFab = (
  ctx: TestSetup,
  s: FabShop,
  title: string,
  lines: FabLine[],
) =>
  ctx.tHarley.mutation(api.bookings.mutations.createBooking, {
    organizationId: s.organizationId,
    kind: "service_job",
    eventTypeId: s.fabEventTypeId,
    title,
    description: "x",
    lines,
  });

const getBook = (ctx: TestSetup, s: FabShop, bookingId: BId) =>
  ctx.tHarley.query(api.bookings.queries.getBooking, {
    organizationId: s.organizationId,
    bookingId,
  });
const addLine = (
  ctx: TestSetup,
  s: FabShop,
  bookingId: BId,
  startsAt: number,
  endsAt: number,
  allowPast?: boolean,
) =>
  ctx.tMaker.mutation(api.bookings.mutations.addBookingLine, {
    organizationId: s.organizationId,
    bookingId,
    startsAt,
    endsAt,
    ...(allowPast ? { allowPastBooking: true } : {}),
  });
const lineMats = (ctx: TestSetup, lId: LId) =>
  ctx.t.run((c) =>
    c.db
      .query("bookingMaterials")
      .withIndex("by_line", (q) => q.eq("bookingLineId", lId))
      .collect(),
  );
const expectEmpty = (ctx: TestSetup, oId: OId) =>
  expect(counts(ctx, oId)).resolves.toEqual({
    bookings: 0,
    lines: 0,
    materials: 0,
  });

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
      () => ({ itemId: "fab", startsAt: start, endsAt: start + HOUR_MS }),
    );
    await expect(
      createFab(ctx, shop, "Too many lines", lines1001),
    ).rejects.toThrow(/Booking lines exceeds the maximum of 1000 rows/);
    await expectEmpty(ctx, shop.organizationId);

    const accepted = await createFab(ctx, shop, "Small booking", [
      {
        itemId: "fab",
        startsAt: start,
        endsAt: start + HOUR_MS,
        materials: [{ materialId: shop.materialId, quantityMilli: 1000 }],
      },
      { itemId: "fab", startsAt: start, endsAt: start + HOUR_MS },
    ]);
    await expect(counts(ctx, shop.organizationId)).resolves.toEqual({
      bookings: 1,
      lines: 2,
      materials: 1,
    });
    const detail = await getBook(ctx, shop, accepted.bookingId);
    expect(detail.lines).toHaveLength(2);
    expect(detail.lines[0]?.materials).toHaveLength(1);
  });

  test("createBooking rejects per-line and total material rows over cap and persists nothing", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "Cardinality Materials Lab");
    const start = nextMonday9am();
    const seeded = await seedMaterials(
      ctx,
      shop.organizationId,
      MAX_BOOKING_CHILD_ROWS + 1,
    );
    const asMats = (ids: Array<Id<"catalogMaterials">>) =>
      ids.map((materialId) => ({ materialId, quantityMilli: 1000 }));

    await expect(
      createFab(ctx, shop, "Per-line overflow", [
        {
          itemId: "fab",
          startsAt: start,
          endsAt: start + HOUR_MS,
          materials: asMats(seeded),
        },
      ]),
    ).rejects.toThrow(/Booking line materials exceeds the maximum of 1000/);
    await expectEmpty(ctx, shop.organizationId);

    const half = seeded.slice(0, 501);
    await expect(
      createFab(ctx, shop, "Total overflow", [
        {
          itemId: "fab",
          startsAt: start,
          endsAt: start + HOUR_MS,
          materials: asMats(half),
        },
        {
          itemId: "fab",
          startsAt: start + 2 * HOUR_MS,
          endsAt: start + 3 * HOUR_MS,
          materials: asMats(half),
        },
      ]),
    ).rejects.toThrow(/Booking material rows exceeds the maximum of 1000/);
    await expectEmpty(ctx, shop.organizationId);
  }, 60_000);

  test("createBookingFromService rejects >1000 distinct materialIds/fileIds and persists nothing", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "Cardinality Service Lab");
    const start = nextMonday9am();
    const seededMaterials = await seedMaterials(
      ctx,
      shop.organizationId,
      MAX_BOOKING_CHILD_ROWS + 1,
    );
    const seededFiles = await seedFiles(ctx, shop, MAX_BOOKING_CHILD_ROWS + 1);
    const baseArgs = {
      organizationId: shop.organizationId,
      eventTypeId: shop.fabEventTypeId,
      name: "Oversized service booking",
      description: "x",
      notes: "",
      fulfillmentMode: "self-service" as const,
      material: "buy-from-lab" as const,
      pricing: "",
      booking: { startTime: start, endTime: start + HOUR_MS },
    };

    await expect(
      ctx.tHarley.mutation(api.bookings.mutations.createBookingFromService, {
        ...baseArgs,
        materialIds: seededMaterials,
      }),
    ).rejects.toThrow(/Booking line materials exceeds the maximum of 1000/);
    await expect(
      ctx.tHarley.mutation(api.bookings.mutations.createBookingFromService, {
        ...baseArgs,
        fileIds: seededFiles,
      }),
    ).rejects.toThrow(/Booking files exceeds the maximum of 1000/);
    await expectEmpty(ctx, shop.organizationId);
  }, 60_000);

  test("addBookingLine accepts MAX_EPOCH_MS boundary and rejects MAX+1 / MAX_SAFE_INTEGER; updateBookingLine rejects >MAX", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "Line Timestamp Lab");
    const start = nextMonday9am();
    const created = await createFab(ctx, shop, "Timestamp job", [
      { itemId: "fab", startsAt: start, endsAt: start + HOUR_MS },
    ]);

    const atMax = await addLine(
      ctx,
      shop,
      created.bookingId,
      MAX_EPOCH_MS - HOUR_MS,
      MAX_EPOCH_MS,
    );
    expect(atMax).toMatchObject({
      startsAt: MAX_EPOCH_MS - HOUR_MS,
      endsAt: MAX_EPOCH_MS,
    });

    for (const [endsAt, allowPast] of [
      [MAX_EPOCH_MS + 1, undefined],
      [Number.MAX_SAFE_INTEGER, undefined],
      [-MAX_EPOCH_MS - 1, true],
    ] as const) {
      await expect(
        addLine(
          ctx,
          shop,
          created.bookingId,
          endsAt - HOUR_MS,
          endsAt,
          allowPast,
        ),
      ).rejects.toThrow(/within Date range/);
    }

    await expect(
      ctx.tMaker.mutation(api.bookings.mutations.updateBookingLine, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId: atMax.lineId,
        startsAt: Number.MAX_SAFE_INTEGER - HOUR_MS,
        endsAt: Number.MAX_SAFE_INTEGER,
      }),
    ).rejects.toThrow(/within Date range/);
    await expect(counts(ctx, shop.organizationId)).resolves.toEqual({
      bookings: 1,
      lines: 2,
      materials: 0,
    });
  });

  test("updateBookingLinePricing rejects per-line and whole-booking material caps before writes", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "Pricing Cardinality Lab");
    const start = nextMonday9am();
    const created = await createFab(ctx, shop, "Pricing job", [
      {
        itemId: "fab",
        startsAt: start,
        endsAt: start + HOUR_MS,
        materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
      },
    ]);
    const [firstLine] = await ctx.t.run((c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", created.bookingId))
        .collect(),
    );
    if (!firstLine) throw new Error("first line missing");
    const secondLine = await addLine(
      ctx,
      shop,
      created.bookingId,
      start + 2 * HOUR_MS,
      start + 3 * HOUR_MS,
    );
    const seeded = await seedMaterials(
      ctx,
      shop.organizationId,
      MAX_BOOKING_CHILD_ROWS + 1,
    );
    const updPricing = (lineId: LId, ids: MId[]) =>
      ctx.tMaker.mutation(api.bookings.mutations.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId,
        setupFeeCents: 0,
        rateCents: 30_000,
        unitName: "hour",
        materialsUsed: ids.map((materialId) => ({
          materialId,
          quantityMilli: 1000,
        })),
      });

    await expect(updPricing(firstLine._id, seeded)).rejects.toThrow(
      /Booking line materials exceeds the maximum of 1000/,
    );
    const line1After = await lineMats(ctx, firstLine._id);
    expect(line1After).toHaveLength(1);
    expect(line1After[0]?.materialId).toBe(shop.materialId);

    await expect(
      updPricing(secondLine.lineId, seeded.slice(0, MAX_BOOKING_CHILD_ROWS)),
    ).rejects.toThrow(/Booking material rows exceeds the maximum of 1000/);
    expect(await lineMats(ctx, secondLine.lineId)).toEqual([]);
  }, 60_000);

  test("bookings at and above the child-row cap remain readable with honest truncation", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "At Cap Read Lab");
    const start = nextMonday9am();
    const bookingId = await insertBooking(ctx.t, {
      organizationId: shop.organizationId,
      participantProfileId: shop.harleyId,
      title: "At cap",
      description: "x",
      totalCents: 0,
    });
    const lineBase = {
      organizationId: shop.organizationId,
      bookingId,
      itemId: "fab",
      description: "line",
      startsAt: start,
      endsAt: start + HOUR_MS,
      quantity: 1,
      setupFeeCents: 0,
      timeCostCents: 0,
      materialCostCents: 0,
      lineTotalCents: 0,
      rateCents: 0,
      unitName: "hour",
      durationMinutes: 60,
    };
    const firstLineId = await ctx.t.run(async (c) => {
      let firstId: Id<"bookingLines"> | undefined;
      for (let i = 0; i < MAX_BOOKING_CHILD_ROWS; i += 1) {
        const id = await c.db.insert("bookingLines", lineBase);
        firstId ??= id;
      }
      if (!firstId) throw new Error("no line inserted");
      for (let i = 0; i < MAX_BOOKING_CHILD_ROWS; i += 1) {
        await c.db.insert("bookingMaterials", {
          organizationId: shop.organizationId,
          bookingLineId: firstId,
          materialId: shop.materialId,
          quantityMilli: 1000,
          unitPriceCents: 100,
          lineCostCents: 100,
        });
      }
      return firstId;
    });

    const detail = await getBook(ctx, shop, bookingId);
    expect(detail.lines).toHaveLength(MAX_BOOKING_CHILD_ROWS);
    expect(detail.truncated).toBe(false);
    expect(
      detail.lines.find((l) => l._id === firstLineId)?.materials,
    ).toHaveLength(MAX_BOOKING_CHILD_ROWS);

    await ctx.t.run((c) =>
      c.db.insert("bookingLines", {
        ...lineBase,
        description: "legacy overflow",
      }),
    );
    const overCap = await getBook(ctx, shop, bookingId);
    expect(overCap.lines).toHaveLength(MAX_BOOKING_CHILD_ROWS);
    expect(overCap.truncated).toBe(true);

    const overDetails = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      { organizationId: shop.organizationId, bookingId },
    );
    expect(overDetails.lines).toHaveLength(MAX_BOOKING_CHILD_ROWS);
    expect(overDetails.truncated).toBe(true);
    expect(overDetails.truncation).toMatchObject({
      lines: true,
      materials: false,
    });
  }, 60_000);

  test("non-staff listBookings status filter finds older paid booking behind 201 newer pending rows", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "Participant List Lab");
    const base = {
      organizationId: shop.organizationId,
      kind: "event" as const,
      participantProfileId: shop.harleyId,
      description: "x",
      totalCents: 0,
    };
    const paidId = await insertBooking(ctx.t, {
      ...base,
      title: "Older paid",
      status: "paid",
    });
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 201; i += 1) {
        await c.db.insert("bookings", {
          ...base,
          notes: "",
          totalPaidCents: 0,
          stockAllocated: false,
          moderationStatus: "clean",
          createdAt: Date.now(),
          title: `Newer pending ${i}`,
          status: "pending",
        });
      }
    });

    const listAs = (
      actor: TestActor,
      status?: "paid" | "pending" | "claimed",
    ) =>
      actor.query(api.bookings.queries.listBookings, {
        organizationId: shop.organizationId,
        ...(status ? { status } : {}),
      });

    const paidOnly = await listAs(ctx.tHarley, "paid");
    expect(paidOnly.map((b) => b._id)).toEqual([paidId]);
    expect(paidOnly.every((b) => b.status === "paid")).toBe(true);

    const pendingOnly = await listAs(ctx.tHarley, "pending");
    expect(pendingOnly).toHaveLength(MAX_BOOKING_LIST_PAGE_SIZE);
    expect(pendingOnly.every((b) => b.status === "pending")).toBe(true);
    expect(pendingOnly.some((b) => b._id === paidId)).toBe(false);

    const unfiltered = await listAs(ctx.tHarley);
    expect(unfiltered).toHaveLength(MAX_BOOKING_LIST_PAGE_SIZE);
    expect(unfiltered.some((b) => b._id === paidId)).toBe(false);

    expect(await listAs(ctx.tHarley, "claimed")).toEqual([]);
    expect((await listAs(ctx.tMaker, "paid")).map((b) => b._id)).toEqual([
      paidId,
    ]);
  });

  test("non-staff listBookings status filter succeeds at the exact scan cap and rejects one past", async () => {
    const ctx = await setupUsers();
    const shop = await setupFabShop(ctx, "Participant Cap Lab");
    const base = {
      organizationId: shop.organizationId,
      kind: "event" as const,
      participantProfileId: shop.harleyId,
      description: "x",
      totalCents: 0,
      notes: "",
      totalPaidCents: 0,
      stockAllocated: false,
      moderationStatus: "clean" as const,
      createdAt: Date.now(),
      title: "Cap booking",
      status: "pending" as const,
    };
    for (let start = 0; start < MAX_PARTICIPANT_BOOKING_SCAN; start += 500) {
      await ctx.t.run(async (c) => {
        const end = Math.min(start + 500, MAX_PARTICIPANT_BOOKING_SCAN);
        for (let i = start; i < end; i += 1) {
          await c.db.insert("bookings", base);
        }
      });
    }
    const listClaimed = () =>
      ctx.tHarley.query(api.bookings.queries.listBookings, {
        organizationId: shop.organizationId,
        status: "claimed",
      });
    expect(await listClaimed()).toEqual([]);
    await ctx.t.run((c) => c.db.insert("bookings", base));
    await expect(listClaimed()).rejects.toThrow(
      /Too many participant bookings to filter by status/,
    );
  }, 60_000);
});
