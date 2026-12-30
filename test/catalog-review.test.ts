import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { applyStockDelta } from "../convex/catalog/materials";
import { toKernelBook } from "../convex/catalog/priceBooks";
import { listMaterialDocsPage } from "../convex/catalog/service/materials";
import { listResourceDocsPage } from "../convex/catalog/service/resources";
import { MAX_DATE_MS } from "../convex/lib/invariants";
import {
  decodeLegacyCursorTimeFields,
  decodeTimeIdCursor,
  encodeCursorTimeFields,
} from "../convex/lib/pagination";
import {
  addMember,
  auditActions,
  createEventType,
  createExtraUser,
  createOrg,
  DAY_MS,
  HOUR_MS,
  insertCleanFile,
  nextMonday9am,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests, withEnv } from "./testEnv";

enableUnmoderatedTextForTests();

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type PriceBookItemInput = {
  itemId: string;
  variantName?: string;
  kind: "flat" | "time";
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: "minute" | "hour" | "day";
};

async function makePriceBook(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  items: PriceBookItemInput[],
) {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBookWithItem,
    { organizationId, name, currency: "PHP", items },
  );
  return priceBookId;
}

async function makeOccurrence(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  startsAt: number,
  extra: { endsAt?: number; resourceIds?: Id<"catalogResources">[] } = {},
) {
  const { occurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId,
      eventTypeId,
      startsAt,
      endsAt: extra.endsAt ?? startsAt + HOUR_MS,
      ...(extra.resourceIds ? { resourceIds: extra.resourceIds } : {}),
    },
  );
  return occurrenceId;
}

async function makeMaterial(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  overrides: {
    initialStockMilli?: number;
    imageFileId?: Id<"fileRecords">;
  } = {},
) {
  const { materialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId,
      name,
      category: "Filament",
      unit: "g",
      initialStockMilli: overrides.initialStockMilli ?? 1000,
      ...(overrides.imageFileId ? { imageFileId: overrides.imageFileId } : {}),
    },
  );
  return materialId;
}

async function makeResource(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  overrides: {
    quantityTotal?: number;
    imageFileIds?: Id<"fileRecords">[];
  } = {},
) {
  const { resourceId } = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId,
      name,
      category: "room",
      type: "space",
      description: "x",
      quantityTotal: overrides.quantityTotal ?? 1,
      ...(overrides.imageFileIds
        ? { imageFileIds: overrides.imageFileIds }
        : {}),
    },
  );
  return resourceId;
}

describe("Catalog review: price books", () => {
  test("variant unitName is carried through toKernelBook, quote, and public DTO (60x fix)", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Price Unit Lab");
    const priceBookId = await makePriceBook(ctx, organizationId, "Time Units", [
      {
        itemId: "fab",
        kind: "time",
        setupFeeCents: 1000,
        timeRateCents: 6000,
        unitName: "hour",
      },
      {
        itemId: "fab",
        variantName: "Minute",
        kind: "time",
        setupFeeCents: 500,
        timeRateCents: 100,
        unitName: "minute",
      },
    ]);

    const variantQuote = await ctx.tMaker.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId,
      selections: [{ itemId: "fab", variant: "Minute", durationMinutes: 120 }],
    });
    expect(variantQuote.lines[0]).toMatchObject({
      itemId: "fab",
      variant: "Minute",
      baseFeeCents: 500,
      timeCostCents: 12_000,
      lineTotalCents: 12_500,
    });
    expect(variantQuote.totalCents).toBe(12_500);

    const baseQuote = await ctx.tMaker.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId,
      selections: [{ itemId: "fab", durationMinutes: 120 }],
    });
    expect(baseQuote.lines[0]).toMatchObject({
      baseFeeCents: 1000,
      timeCostCents: 12_000,
      lineTotalCents: 13_000,
    });

    const stored = await ctx.t.run(async (c) => ({
      book: await c.db.get("priceBooks", priceBookId),
      rows: await c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
        .collect(),
    }));
    if (!stored.book) throw new Error("book missing");
    const kernel = toKernelBook(stored.book, stored.rows);
    const item = kernel.items[0];
    expect(item).toMatchObject({ kind: "time", unitName: "hour" });
    if (item?.kind !== "time") throw new Error("expected time item");
    expect(item.variants?.[0]).toMatchObject({
      name: "Minute",
      unitName: "minute",
    });

    await createEventType(ctx, {
      organizationId,
      name: "Time Unit Service",
      priceBookId,
    });
    const dto = (
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {})
    ).find((row) => row.slug === "time-unit-service");
    if (!dto) throw new Error("public DTO missing");
    expect(dto.pricing).toMatchObject({
      primaryItemId: "fab",
      kind: "FABRICATION",
      unitName: "hour",
      variants: [
        {
          name: "Minute",
          setupFeeCents: 500,
          timeRateCents: 100,
          unitName: "minute",
        },
      ],
    });
    expect(dto.pricing?.items[0]).toMatchObject({
      itemId: "fab",
      kind: "FABRICATION",
      base: { setupFeeCents: 1000, timeRateCents: 6000, unitName: "hour" },
      variants: [
        {
          name: "Minute",
          setupFeeCents: 500,
          timeRateCents: 100,
          unitName: "minute",
        },
      ],
    });
  });

  test("toKernelBook rejects missing/inconsistent stored fields instead of defaulting", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Kernel Strict Lab");
    const flatBookId = await makePriceBook(ctx, organizationId, "Flat", [
      { itemId: "ticket", kind: "flat", amountCents: 10_000 },
      {
        itemId: "ticket",
        variantName: "Student",
        kind: "flat",
        amountCents: 8_000,
      },
    ]);
    const timeBookId = await makePriceBook(ctx, organizationId, "Time", [
      {
        itemId: "fab",
        kind: "time",
        setupFeeCents: 1000,
        timeRateCents: 6000,
        unitName: "hour",
      },
    ]);
    const docs = await ctx.t.run(async (c) => ({
      flatBook: await c.db.get("priceBooks", flatBookId),
      flatRows: await c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", flatBookId))
        .collect(),
      timeBook: await c.db.get("priceBooks", timeBookId),
      timeRows: await c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", timeBookId))
        .collect(),
    }));
    const { flatBook, flatRows, timeBook, timeRows } = docs;
    const flatBase = flatRows.find((r) => r.variantName === undefined);
    const flatVariant = flatRows.find((r) => r.variantName !== undefined);
    const timeBase = timeRows[0];
    if (!flatBook || !timeBook || !flatBase || !flatVariant || !timeBase) {
      throw new Error("fixture missing");
    }

    const cases: Array<[Doc<"priceBooks">, Doc<"priceItems">[], RegExp]> = [
      [flatBook, [{ ...flatBase, amountCents: undefined }], /amountCents/],
      [flatBook, [{ ...flatVariant }], /no base row/],
      [
        flatBook,
        [{ ...flatBase, _id: "duplicate-base" as Id<"priceItems"> }, flatBase],
        /multiple base rows/,
      ],
      [flatBook, [{ ...flatBase, kind: "time" }], /amountCents/],
      [flatBook, [flatBase, { ...flatVariant, kind: "time" }], /kind/],
      [timeBook, [{ ...timeBase, setupFeeCents: undefined }], /setupFeeCents/],
      [timeBook, [{ ...timeBase, timeRateCents: undefined }], /timeRateCents/],
      [timeBook, [{ ...timeBase, unitName: undefined }], /unitName/],
      [timeBook, [{ ...timeBase, unitName: "week" as "hour" }], /unitName/],
      [timeBook, [{ ...timeBase, kind: "week" as "time" }], /kind/],
      [timeBook, [{ ...timeBase, amountCents: 5 }], /amountCents/],
    ];
    for (const [book, rows, pattern] of cases) {
      expect(() => toKernelBook(book, rows)).toThrow(pattern);
    }

    const corruptBookId = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Corrupt", currency: "PHP" },
    );
    await ctx.t.run((c) =>
      c.db.insert("priceItems", {
        priceBookId: corruptBookId.priceBookId,
        itemId: "missing-amount",
        kind: "flat",
      }),
    );
    await expect(
      ctx.tMaker.query(api.catalog.priceBooks.quote, {
        organizationId,
        priceBookId: corruptBookId.priceBookId,
        selections: [{ itemId: "missing-amount" }],
      }),
    ).rejects.toThrow(/amountCents/);
  });

  test("canonical primary base item uses creation order and matches booking pricing", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Primary Rule Lab");
    await addMember(ctx, organizationId, ctx.harleyId, "member");

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Multi Base", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "zeta",
      kind: "flat",
      amountCents: 12_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "alpha",
      kind: "flat",
      amountCents: 8_000,
    });
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Multi Base Service",
      priceBookId,
    });

    const dto = (
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {})
    ).find((row) => row.slug === "multi-base-service");
    if (!dto) throw new Error("public DTO missing");
    expect(dto.pricing).toMatchObject({
      primaryItemId: "zeta",
      kind: "WORKSHOP",
      amountCents: 12_000,
    });
    expect(dto.pricing?.items.map((item) => item.itemId)).toEqual([
      "alpha",
      "zeta",
    ]);

    const quote = await ctx.tMaker.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId,
      selections: [{ itemId: "zeta" }],
    });
    expect(quote.totalCents).toBe(dto.pricing?.amountCents);

    const start = nextMonday9am();
    const occurrenceId = await makeOccurrence(
      ctx,
      organizationId,
      eventTypeId,
      start,
    );
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId,
        eventTypeId,
        name: "Multi Base Booking",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "Default",
        occurrenceId,
        booking: { startTime: start, endTime: start + HOUR_MS },
      },
    );
    expect(booking.totalCents).toBe(12_000);
    expect(booking.totalCents).toBe(dto.pricing?.amountCents);

    const detail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { slug: "multi-base-service" },
    );
    expect(detail?.pricing?.primaryItemId).toBe("zeta");
    expect(detail?.pricing?.amountCents).toBe(12_000);
    expect(detail?.kind).toBe("WORKSHOP");
  });

  test("archivePriceBook rejects referenced books; archived books stop advertising active pricing", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Archive Guard Lab");
    const referencedBookId = await makePriceBook(
      ctx,
      organizationId,
      "Referenced",
      [{ itemId: "ticket", kind: "flat", amountCents: 1000 }],
    );
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Referenced Event",
      priceBookId: referencedBookId,
    });
    const archive = (priceBookId: Id<"priceBooks">) =>
      ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
        organizationId,
        priceBookId,
      });

    await expect(archive(referencedBookId)).rejects.toThrow(
      /referenced by an event type/,
    );
    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId,
    });
    await expect(archive(referencedBookId)).rejects.toThrow(
      /referenced by an event type/,
    );

    await ctx.t.run((c) =>
      c.db.patch("eventTypes", eventTypeId, { priceBookId: undefined }),
    );
    await archive(referencedBookId);
    await expect(
      ctx.tMaker.query(api.catalog.priceBooks.quote, {
        organizationId,
        priceBookId: referencedBookId,
        selections: [{ itemId: "ticket" }],
      }),
    ).rejects.toThrow(/archived/);

    const freeBookId = await makePriceBook(ctx, organizationId, "Free", [
      { itemId: "ticket", kind: "flat", amountCents: 500 },
    ]);
    await archive(freeBookId);

    const archivedLinkedBookId = await makePriceBook(
      ctx,
      organizationId,
      "Archived Linked",
      [{ itemId: "ticket", kind: "flat", amountCents: 2000 }],
    );
    await createEventType(ctx, {
      organizationId,
      name: "Archived Priced Event",
      priceBookId: archivedLinkedBookId,
    });
    await ctx.t.run((c) =>
      c.db.patch("priceBooks", archivedLinkedBookId, { status: "archived" }),
    );
    const archivedEvent = (
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {})
    ).find((row) => row.slug === "archived-priced-event");
    if (!archivedEvent) throw new Error("archived priced event missing");
    expect(archivedEvent).toMatchObject({
      kind: null,
      pricing: null,
      status: "Unavailable",
    });
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        slug: "archived-priced-event",
      }),
    ).toMatchObject({ kind: null, pricing: null, status: "Unavailable" });
  });

  test("quote commercial terms allow platform-admin org members and staff, deny plain members", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Commercial Terms Lab");
    await addMember(ctx, organizationId, ctx.aeraId, "member");
    await addMember(ctx, organizationId, ctx.harleyId, "member");
    const staff = await createExtraUser(
      ctx,
      "catalog-terms-staff",
      "Terms Staff",
      "terms-staff@example.test",
      { privileges: [] },
    );
    await addMember(ctx, organizationId, staff.id, "staff");

    const priceBookId = await makePriceBook(ctx, organizationId, "Terms", [
      { itemId: "ticket", kind: "flat", amountCents: 10_000 },
    ]);
    const otherOrg = await createOrg(ctx, "Commercial Terms Other");

    expect(
      (
        await ctx.tAera.query(api.catalog.priceBooks.quote, {
          organizationId,
          priceBookId,
          selections: [
            {
              itemId: "ticket",
              materials: [{ unitPriceCents: 1000, quantityMilli: 1000 }],
            },
          ],
          discountBp: 1000,
          taxRateBp: 1000,
          coupons: [{ code: "SAVE", kind: "fixed", amountCents: 500 }],
        })
      ).totalCents,
    ).toBe(10_395);
    expect(
      (
        await staff.t.query(api.catalog.priceBooks.quote, {
          organizationId,
          priceBookId,
          selections: [{ itemId: "ticket" }],
          discountBp: 1000,
        })
      ).totalCents,
    ).toBe(9_000);
    await expect(
      ctx.tHarley.query(api.catalog.priceBooks.quote, {
        organizationId,
        priceBookId,
        selections: [{ itemId: "ticket" }],
        discountBp: 1000,
      }),
    ).rejects.toThrow(/staff/);
    expect(
      (
        await ctx.tHarley.query(api.catalog.priceBooks.quote, {
          organizationId,
          priceBookId,
          selections: [{ itemId: "ticket" }],
        })
      ).totalCents,
    ).toBe(10_000);
    await expect(
      ctx.tAera.query(api.catalog.priceBooks.quote, {
        organizationId: otherOrg,
        priceBookId,
        selections: [{ itemId: "ticket" }],
        discountBp: 1000,
      }),
    ).rejects.toThrow(/Not a member/);
  });
});

describe("Catalog review: resources and materials", () => {
  test("updateResource blocks lowering quantityTotal or going unavailable/maintenance under committed usage", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Resource Usage Lab");
    await addMember(ctx, organizationId, ctx.harleyId, "member");

    const priceBookId = await makePriceBook(
      ctx,
      organizationId,
      "Resource Time",
      [
        {
          itemId: "fab",
          kind: "time",
          setupFeeCents: 0,
          timeRateCents: 1000,
          unitName: "hour",
        },
      ],
    );
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Resource Fab",
      priceBookId,
    });
    const resourceId = await makeResource(ctx, organizationId, "Pooled Room", {
      quantityTotal: 3,
    });
    const start = nextMonday9am();
    const occurrenceId = await makeOccurrence(
      ctx,
      organizationId,
      eventTypeId,
      start,
      { resourceIds: [resourceId] },
    );
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Resource Use",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + 2 * HOUR_MS,
            resourceId,
            quantity: 2,
          },
        ],
      },
    );

    const update = (patch: {
      quantityTotal?: number;
      status?: "available" | "maintenance" | "unavailable";
    }) =>
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        ...patch,
      });

    for (const patch of [
      { quantityTotal: 1 },
      { quantityTotal: 2 },
      { status: "maintenance" as const },
      { status: "unavailable" as const },
    ]) {
      await expect(update(patch)).rejects.toThrow(/committed usage/);
    }

    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId,
    });
    await update({ quantityTotal: 2 });
    for (const patch of [
      { quantityTotal: 1 },
      { status: "maintenance" as const },
    ]) {
      await expect(update(patch)).rejects.toThrow(/committed usage/);
    }

    await ctx.t.run((c) =>
      c.db.patch("bookings", booking.bookingId, { status: "cancelled" }),
    );
    await update({ quantityTotal: 1 });
    await update({ status: "maintenance" });
    await flushScheduledFunctions(ctx.t);
  });

  test("ongoing scheduled occurrences block status transitions and resource deletion", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Ongoing Resource Lab");
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Ongoing Event",
    });
    const resourceId = await makeResource(ctx, organizationId, "Ongoing Room", {
      quantityTotal: 2,
    });
    const now = Date.now();
    const occurrenceId = await makeOccurrence(
      ctx,
      organizationId,
      eventTypeId,
      now - 30 * 60_000,
      { endsAt: now + 30 * 60_000, resourceIds: [resourceId] },
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        status: "unavailable",
      }),
    ).rejects.toThrow(/committed usage/);
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId,
      }),
    ).rejects.toThrow(/upcoming occurrences/);

    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId,
    });
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId,
      status: "unavailable",
    });
    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId,
    });
  });

  test("resource/material images reject non-image MIME and release claims on replace/delete", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Image Lifecycle Lab");
    const pdf = await insertCleanFile(ctx.t, ctx.makerId, "spec.pdf", {
      mimeType: "application/pdf",
      organizationId,
    });
    const [r1, r2, m1, m2] = await Promise.all([
      insertCleanFile(ctx.t, ctx.makerId, "r1.png", { organizationId }),
      insertCleanFile(ctx.t, ctx.makerId, "r2.png", { organizationId }),
      insertCleanFile(ctx.t, ctx.makerId, "m1.png", { organizationId }),
      insertCleanFile(ctx.t, ctx.makerId, "m2.png", { organizationId }),
    ]);
    const fileDoc = (fileId: Id<"fileRecords">) =>
      ctx.t.run((c) => c.db.get("fileRecords", fileId));

    await expect(
      makeResource(ctx, organizationId, "Image Room", {
        imageFileIds: [pdf.fileId],
      }),
    ).rejects.toThrow(/image/);
    expect(
      await ctx.tMaker.query(api.catalog.resources.listResources, {
        organizationId,
      }),
    ).toEqual([]);
    const pdfAfterRes = await fileDoc(pdf.fileId);
    expect(pdfAfterRes).toMatchObject({ status: "pending" });
    expect(pdfAfterRes?.claimedById).toBeUndefined();

    await expect(
      makeMaterial(ctx, organizationId, "PDF Material", {
        imageFileId: pdf.fileId,
      }),
    ).rejects.toThrow(/image/);
    expect(
      await ctx.tMaker.query(api.catalog.materials.listMaterials, {
        organizationId,
      }),
    ).toEqual([]);
    expect((await fileDoc(pdf.fileId))?.status).toBe("pending");

    const resource1 = await makeResource(ctx, organizationId, "Image Room 1", {
      imageFileIds: [r1.fileId],
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
        organizationId,
        resourceId: resource1,
        imageFileIds: [pdf.fileId],
      }),
    ).rejects.toThrow(/image/);
    expect(await fileDoc(r1.fileId)).toMatchObject({
      status: "claimed",
      claimedById: resource1,
    });
    await ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
      organizationId,
      resourceId: resource1,
      imageFileIds: [r2.fileId],
    });
    const r1Released = await fileDoc(r1.fileId);
    expect(r1Released).toMatchObject({ status: "pending" });
    expect(r1Released?.claimedByType).toBeUndefined();
    expect(r1Released?.claimedById).toBeUndefined();
    expect(await fileDoc(r2.fileId)).toMatchObject({
      status: "claimed",
      claimedById: resource1,
    });

    const resource2 = await makeResource(ctx, organizationId, "Image Room 2", {
      imageFileIds: [r1.fileId],
    });
    expect(await fileDoc(r1.fileId)).toMatchObject({
      status: "claimed",
      claimedById: resource2,
    });

    await ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
      organizationId,
      resourceId: resource1,
      imageFileIds: [],
    });
    expect(await fileDoc(r2.fileId)).toMatchObject({ status: "pending" });
    expect(
      await makeResource(ctx, organizationId, "Image Room 3", {
        imageFileIds: [r2.fileId],
      }),
    ).toBeTruthy();

    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId: resource2,
    });
    const r1AfterDelete = await fileDoc(r1.fileId);
    expect(r1AfterDelete).toMatchObject({ status: "pending" });
    expect(r1AfterDelete?.claimedByType).toBeUndefined();
    expect(
      await makeResource(ctx, organizationId, "Image Room 4", {
        imageFileIds: [r1.fileId],
      }),
    ).toBeTruthy();

    const material1 = await makeMaterial(
      ctx,
      organizationId,
      "Image Material 1",
      {
        imageFileId: m1.fileId,
      },
    );
    expect(await fileDoc(m1.fileId)).toMatchObject({
      status: "claimed",
      claimedById: material1,
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
        organizationId,
        materialId: material1,
        imageFileId: pdf.fileId,
      }),
    ).rejects.toThrow(/image/);
    expect(await fileDoc(m1.fileId)).toMatchObject({
      status: "claimed",
      claimedById: material1,
    });
    await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
      organizationId,
      materialId: material1,
      imageFileId: m2.fileId,
    });
    expect(await fileDoc(m1.fileId)).toMatchObject({ status: "pending" });
    expect(await fileDoc(m2.fileId)).toMatchObject({
      status: "claimed",
      claimedById: material1,
    });
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId: material1,
    });
    expect(await fileDoc(m2.fileId)).toMatchObject({ status: "pending" });
    expect(
      await makeMaterial(ctx, organizationId, "Image Material 2", {
        imageFileId: m2.fileId,
      }),
    ).toBeTruthy();
  });

  test("deleteMaterial ignores zero-quantity booking material rows and blocks positive ones", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Zero Qty Delete Lab");
    await addMember(ctx, organizationId, ctx.harleyId, "member");
    const start = nextMonday9am();

    const flatBookId = await makePriceBook(ctx, organizationId, "Flat Delete", [
      { itemId: "ticket", kind: "flat", amountCents: 5000 },
    ]);
    const flatTypeId = await createEventType(ctx, {
      organizationId,
      name: "Flat Delete Event",
      priceBookId: flatBookId,
    });
    const occurrenceId = await makeOccurrence(
      ctx,
      organizationId,
      flatTypeId,
      start,
    );
    const zeroMaterial = await makeMaterial(
      ctx,
      organizationId,
      "Zero Material",
    );
    await ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
      organizationId,
      eventTypeId: flatTypeId,
      name: "Zero Qty Booking",
      description: "x",
      notes: "",
      fulfillmentMode: "self-service",
      material: "buy-from-lab",
      materialIds: [zeroMaterial],
      pricing: "Default",
      occurrenceId,
      booking: { startTime: start, endTime: start + HOUR_MS },
    });
    const zeroRows = await ctx.t.run((c) =>
      c.db
        .query("bookingMaterials")
        .withIndex("by_org_material", (q) =>
          q.eq("organizationId", organizationId).eq("materialId", zeroMaterial),
        )
        .collect(),
    );
    expect(zeroRows).toHaveLength(1);
    expect(zeroRows[0]?.quantityMilli).toBe(0);
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId: zeroMaterial,
    });

    const timeBookId = await makePriceBook(ctx, organizationId, "Time Delete", [
      {
        itemId: "fab",
        kind: "time",
        setupFeeCents: 0,
        timeRateCents: 1000,
        unitName: "hour",
      },
    ]);
    const timeTypeId = await createEventType(ctx, {
      organizationId,
      name: "Time Delete Event",
      priceBookId: timeBookId,
    });
    const positiveMaterial = await makeMaterial(
      ctx,
      organizationId,
      "Positive Material",
      { initialStockMilli: 5000 },
    );
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "service_job",
      eventTypeId: timeTypeId,
      title: "Positive Qty Booking",
      description: "x",
      lines: [
        {
          itemId: "fab",
          startsAt: start,
          endsAt: start + HOUR_MS,
          materials: [{ materialId: positiveMaterial, quantityMilli: 1000 }],
        },
      ],
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: positiveMaterial,
      }),
    ).rejects.toThrow(/booking materials/);
    await flushScheduledFunctions(ctx.t);
  });

  test("reconcileMaterialStock rejects negative, cross-org, and unsafe ledgers without patching", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Reconcile Lab");
    const otherOrg = await createOrg(ctx, "Reconcile Other");
    const getStock = async (id: Id<"catalogMaterials">) =>
      (await ctx.t.run((c) => c.db.get("catalogMaterials", id)))
        ?.currentStockMilli;
    const reconcile = (materialId: Id<"catalogMaterials">) =>
      ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
        materialId,
      });

    const materialId = await makeMaterial(
      ctx,
      organizationId,
      "Reconcile Material",
    );
    expect(await reconcile(materialId)).toEqual({
      expected: 1000,
      actual: 1000,
      repaired: false,
    });

    await ctx.t.run((c) =>
      c.db.patch("catalogMaterials", materialId, { currentStockMilli: 777 }),
    );
    expect(await reconcile(materialId)).toEqual({
      expected: 1000,
      actual: 777,
      repaired: true,
    });
    expect(await getStock(materialId)).toBe(1000);
    expect(
      (await auditActions(ctx, organizationId)).some(
        (r) => r.action === "material.stockReconciled",
      ),
    ).toBe(true);

    await ctx.t.run((c) =>
      c.db.insert("stockMovements", {
        organizationId,
        materialId,
        deltaMilli: -2000,
        reason: "adjustment",
      }),
    );
    await expect(reconcile(materialId)).rejects.toThrow(/negative/);
    expect(await getStock(materialId)).toBe(1000);

    const crossMaterialId = await makeMaterial(
      ctx,
      organizationId,
      "Cross Material",
      { initialStockMilli: 500 },
    );
    await ctx.t.run((c) =>
      c.db.insert("stockMovements", {
        organizationId: otherOrg,
        materialId: crossMaterialId,
        deltaMilli: 250,
        reason: "adjustment",
      }),
    );
    await expect(reconcile(crossMaterialId)).rejects.toThrow(
      /organization mismatch/,
    );
    expect(await getStock(crossMaterialId)).toBe(500);

    const unsafeMaterialId = await makeMaterial(
      ctx,
      organizationId,
      "Unsafe Material",
      { initialStockMilli: 500 },
    );
    await ctx.t.run((c) =>
      c.db.insert("stockMovements", {
        organizationId,
        materialId: unsafeMaterialId,
        deltaMilli: 1.5,
        reason: "adjustment",
      }),
    );
    await expect(reconcile(unsafeMaterialId)).rejects.toThrow(/safe integer/);
    expect(await getStock(unsafeMaterialId)).toBe(500);

    const overflowMaterialId = await makeMaterial(
      ctx,
      organizationId,
      "Overflow Material",
      { initialStockMilli: 0 },
    );
    await ctx.t.run(async (c) => {
      for (const deltaMilli of [MAX_SAFE, 10]) {
        await c.db.insert("stockMovements", {
          organizationId,
          materialId: overflowMaterialId,
          deltaMilli,
          reason: "adjustment",
        });
      }
    });
    await expect(reconcile(overflowMaterialId)).rejects.toThrow(
      /safe integer range/,
    );
    expect(await getStock(overflowMaterialId)).toBe(0);
  });

  test("applyStockDelta validates delta/reference bounds and distinguishes overflow from insufficient stock", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Stock Delta Lab");
    const materialId = await makeMaterial(
      ctx,
      organizationId,
      "Stock Delta Material",
    );

    const callDelta = (args: {
      deltaMilli: number;
      referenceId?: string;
      stockOverride?: number;
    }) =>
      ctx.t.run(async (c) => {
        const current = await c.db.get("catalogMaterials", materialId);
        if (!current) throw new Error("material missing");
        const material: Doc<"catalogMaterials"> =
          args.stockOverride !== undefined
            ? { ...current, currentStockMilli: args.stockOverride }
            : current;
        return await applyStockDelta(c, {
          material,
          deltaMilli: args.deltaMilli,
          reason: "adjustment",
          ...(args.referenceId !== undefined
            ? { referenceId: args.referenceId }
            : {}),
        });
      });

    for (const bad of [0, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(callDelta({ deltaMilli: bad })).rejects.toThrow(
        /Stock adjustment amount must be a non-zero whole number/,
      );
    }
    for (const badRef of ["", "   ", "x".repeat(201)]) {
      await expect(
        callDelta({ deltaMilli: 10, referenceId: badRef }),
      ).rejects.toThrow(/referenceId/);
    }
    await expect(callDelta({ deltaMilli: -1001 })).rejects.toThrow(
      /Insufficient stock/,
    );
    const overflowError = await callDelta({
      deltaMilli: 1,
      stockOverride: MAX_SAFE,
    }).catch((error: unknown) => error);
    expect(String(overflowError)).toMatch(
      /Invalid stock movement: stock overflow/,
    );
    expect(String(overflowError)).not.toMatch(/Insufficient stock/);

    expect(await callDelta({ deltaMilli: 100, referenceId: "ref-1" })).toBe(
      1100,
    );
    await expect(
      callDelta({ deltaMilli: 50, referenceId: "ref-1" }),
    ).rejects.toThrow(/Duplicate stock reference/);

    await expect(
      ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId,
        deltaMilli: 1.5,
        reason: "adjustment",
      }),
    ).rejects.toThrow(
      /Stock adjustment amount must be a non-zero whole number/,
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId,
        deltaMilli: 10,
        reason: "adjustment",
        referenceId: "",
      }),
    ).rejects.toThrow(/referenceId/);
  });

  test("regression: legacy raw-float category/creationTime/id material page cursor is accepted and validated", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Legacy Material Cursor Lab");
    const seeded = await ctx.t.run(async (c) => {
      const first = await c.db.insert("catalogMaterials", {
        organizationId,
        name: "Legacy Acrylic",
        category: "Acrylic",
        unit: "sheet",
        currentStockMilli: 0,
      });
      const second = await c.db.insert("catalogMaterials", {
        organizationId,
        name: "Legacy Acrylic Two",
        category: "Acrylic",
        unit: "sheet",
        currentStockMilli: 0,
      });
      const firstDoc = await c.db.get("catalogMaterials", first);
      const secondDoc = await c.db.get("catalogMaterials", second);
      if (!firstDoc || !secondDoc) throw new Error("missing materials");
      return { firstDoc, secondDoc, second };
    });
    const delta =
      seeded.secondDoc._creationTime - seeded.firstDoc._creationTime;
    expect(delta).toBeGreaterThan(0);
    const legacyTime =
      seeded.firstDoc._creationTime + Math.min(delta / 2, 0.0005);
    expect(Number.isInteger(legacyTime)).toBe(false);
    const legacyPage = await ctx.t.run((c) =>
      listMaterialDocsPage(c, {
        organizationId,
        limit: 1,
        cursor: JSON.stringify({
          category: seeded.firstDoc.category,
          creationTime: legacyTime,
          id: seeded.firstDoc._id,
        }),
      }),
    );
    expect(legacyPage.rows.map((row) => row._id)).toEqual([seeded.second]);
    expect(legacyPage.truncated).toBe(false);

    const splitPage = await ctx.t.run((c) =>
      listMaterialDocsPage(c, {
        organizationId,
        limit: 1,
        cursor: JSON.stringify({
          category: seeded.firstDoc.category,
          ...encodeCursorTimeFields(legacyTime),
          id: seeded.firstDoc._id,
        }),
      }),
    );
    expect(splitPage.rows.map((row) => row._id)).toEqual([seeded.second]);

    for (const badCursor of [
      JSON.stringify({
        category: seeded.firstDoc.category,
        creationTime: seeded.firstDoc._creationTime,
        id: "forged-material-id",
      }),
      JSON.stringify({
        category: seeded.firstDoc.category,
        creationTime: seeded.firstDoc._creationTime,
        id: seeded.firstDoc._id,
        extra: true,
      }),
    ]) {
      await expect(
        ctx.t.run((c) =>
          listMaterialDocsPage(c, {
            organizationId,
            limit: 1,
            cursor: badCursor,
          }),
        ),
      ).rejects.toThrow(/Invalid material page cursor/);
    }

    await expect(
      listMaterialDocsPage(
        { db: {} } as unknown as Parameters<typeof listMaterialDocsPage>[0],
        {
          organizationId,
          limit: 1,
          cursor: JSON.stringify({
            category: seeded.firstDoc.category,
            creationTime: 1,
            id: "forged-material-id",
          }),
        },
      ),
    ).rejects.toThrow(/Invalid material page cursor/);
  });

  test("regression: legacy raw-float resource cursor accepted; extra keys and forged ids rejected (T04-01/T04-02/T04-03)", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Legacy Resource Cursor Lab");
    const firstId = await makeResource(ctx, organizationId, "Legacy Room One");
    const secondId = await makeResource(ctx, organizationId, "Legacy Room Two");
    const seeded = await ctx.t.run(async (c) => {
      const first = await c.db.get("catalogResources", firstId);
      const second = await c.db.get("catalogResources", secondId);
      if (!first || !second) throw new Error("missing resources");
      return { first, second };
    });
    const delta = seeded.second._creationTime - seeded.first._creationTime;
    expect(delta).toBeGreaterThan(0);
    const legacyTime = seeded.first._creationTime + Math.min(delta / 2, 0.0005);
    expect(Number.isInteger(legacyTime)).toBe(false);

    const legacyPage = await ctx.t.run((c) =>
      listResourceDocsPage(c, {
        organizationId,
        limit: 1,
        cursor: JSON.stringify({
          status: seeded.first.status,
          creationTime: legacyTime,
          id: seeded.first._id,
        }),
      }),
    );
    expect(legacyPage.rows.map((row) => row._id)).toEqual([secondId]);

    const splitPage = await ctx.t.run((c) =>
      listResourceDocsPage(c, {
        organizationId,
        limit: 1,
        cursor: JSON.stringify({
          status: seeded.first.status,
          ...encodeCursorTimeFields(legacyTime),
          id: seeded.first._id,
        }),
      }),
    );
    expect(splitPage.rows.map((row) => row._id)).toEqual([secondId]);

    for (const badCursor of [
      JSON.stringify({
        status: seeded.first.status,
        creationTime: seeded.first._creationTime,
        id: seeded.first._id,
        extra: true,
      }),
      JSON.stringify({
        status: seeded.first.status,
        creationTime: seeded.first._creationTime,
        id: seeded.first._id,
        scope: "staff",
        admin: true,
      }),
      JSON.stringify({
        status: seeded.first.status,
        creationTime: seeded.first._creationTime,
        id: "forged-resource-id",
      }),
    ]) {
      await expect(
        ctx.t.run((c) =>
          listResourceDocsPage(c, {
            organizationId,
            limit: 1,
            cursor: badCursor,
          }),
        ),
      ).rejects.toThrow(/Invalid resource page cursor/);
    }

    await expect(
      listResourceDocsPage(
        { db: {} } as unknown as Parameters<typeof listResourceDocsPage>[0],
        {
          organizationId,
          limit: 1,
          cursor: JSON.stringify({
            status: "available",
            creationTime: 1,
            id: "forged-resource-id",
          }),
        },
      ),
    ).rejects.toThrow(/Invalid resource page cursor/);
  });

  test("legacy cursor time helper accepts raw fractional floats while the split path stays strict", () => {
    const highPrecisionFractional = 1_700_000_000_000 + 0.123456;
    for (const legacyTime of [
      0,
      MAX_DATE_MS,
      1_700_000_000_000.5,
      highPrecisionFractional,
    ]) {
      expect(
        decodeLegacyCursorTimeFields(
          { creationTime: legacyTime },
          "Invalid test cursor",
        ),
      ).toBe(legacyTime);
      expect(
        decodeTimeIdCursor(
          JSON.stringify({ creationTime: legacyTime, id: "id_1" }),
          { allowLegacyRawTime: true },
        ),
      ).toEqual({ creationTime: legacyTime, id: "id_1" });
    }
    expect(
      decodeLegacyCursorTimeFields(
        { creationTime: 1_700_000_000_000, creationTimeFraction: 0.5 },
        "Invalid test cursor",
      ),
    ).toBe(1_700_000_000_000.5);
    expect(() =>
      decodeTimeIdCursor(
        JSON.stringify({ creationTime: 1_700_000_000_000.5, id: "id_1" }),
      ),
    ).toThrow(/Invalid cursor/);

    for (const badRecord of [
      { creationTime: -1 },
      { creationTime: MAX_DATE_MS + 1 },
      { creationTime: Number.NaN },
      { creationTime: Number.POSITIVE_INFINITY },
      { creationTime: "1700000000000" },
      { creationTime: null },
      { creationTime: 1_700_000_000_000, creationTimeFraction: 0 },
      { creationTime: 1_700_000_000_000, creationTimeFraction: 1 },
      { creationTime: 1_700_000_000_000.5, creationTimeFraction: 0.5 },
    ]) {
      expect(() =>
        decodeLegacyCursorTimeFields(badRecord, "Invalid test cursor"),
      ).toThrow(/Invalid test cursor/);
    }
  });

  test("adjustStock is rate limited", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Adjust Rate Lab");
    const materialId = await makeMaterial(
      ctx,
      organizationId,
      "Rate Material",
      {
        initialStockMilli: 100_000,
      },
    );
    let allowed = 0;
    let limited = 0;
    for (let i = 0; i < 25; i++) {
      try {
        await ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
          organizationId,
          materialId,
          deltaMilli: 1,
          reason: "adjustment",
          referenceId: `rate-${i}`,
        });
        allowed++;
      } catch (error) {
        limited++;
        expect(String(error)).toMatch(/rate|RateLimited|limit/i);
      }
    }
    expect(allowed).toBeGreaterThan(0);
    expect(limited).toBeGreaterThan(0);
  });

  test("catalog list endpoints are bounded and price book list projects explicit fields", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Bounded Catalog Lab");
    const bookId = await makePriceBook(ctx, organizationId, "Bounded Book", [
      { itemId: "ticket", kind: "flat", amountCents: 1000 },
    ]);
    const book = (
      await ctx.tMaker.query(api.catalog.priceBooks.listPriceBooks, {
        organizationId,
      })
    ).find((row) => row._id === bookId);
    if (!book) throw new Error("book missing");
    expect(Object.keys(book).sort()).toEqual(
      [
        "_creationTime",
        "_id",
        "currency",
        "items",
        "name",
        "organizationId",
        "status",
        "version",
      ].sort(),
    );
    expect(book.items).toHaveLength(1);

    await ctx.t.run(async (c) => {
      for (let i = 0; i < 505; i++) {
        await c.db.insert("catalogResources", {
          organizationId,
          name: `Bounded Resource ${i}`,
          category: "room",
          type: "space",
          description: "x",
          status: "available",
          quantityTotal: 1,
          imageFileIds: [],
        });
      }
    });
    expect(
      await ctx.tMaker.query(api.catalog.resources.listResources, {
        organizationId,
      }),
    ).toHaveLength(500);
  });
});

describe("Catalog review: publishing discovery", () => {
  test("private event types no longer displace public ones; public DTO privacy holds", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Discovery Private Lab");
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 505; i++) {
        await c.db.insert("eventTypes", {
          organizationId,
          name: `Private Event ${i}`,
          slug: `private-event-${i}`,
          description: "hidden",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "private",
          status: "active",
          moderationStatus: "clean",
        });
      }
    });
    await createEventType(ctx, {
      organizationId,
      name: "Visible Public",
      visibility: "public",
    });

    expect(
      await ctx.t.query(api.publishing.discovery.getPublicOrganization, {
        orgSlug: "discovery-private-lab",
      }),
    ).toMatchObject({ publicEventTypeCount: 1, truncated: false });
    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-private-lab" },
    );
    expect(listed.map((row) => row.slug)).toEqual(["visible-public"]);
    expect(listed[0]?.truncated).toBe(false);
    expect(JSON.stringify(listed)).not.toMatch(
      /organizationId|priceBookId|storageId|createdBy|memberships|email/,
    );
  });

  test("cancelled occurrences no longer displace scheduled ones in detail or list", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Discovery Cancelled Lab");
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Cancelled Flood Event",
    });
    const scheduledId = await makeOccurrence(
      ctx,
      organizationId,
      eventTypeId,
      nextMonday9am(),
    );
    const scheduledDoc = await ctx.t.run((c) =>
      c.db.get("occurrences", scheduledId),
    );
    if (!scheduledDoc) throw new Error("scheduled occurrence missing");
    const now = Date.now();
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 1005; i++) {
        await c.db.insert("occurrences", {
          organizationId,
          eventSeriesId: scheduledDoc.eventSeriesId,
          eventTypeId,
          startsAt: now + 1000 + i,
          endsAt: now + HOUR_MS + 1000 + i,
          capacity: 5,
          registeredCount: 0,
          status: "cancelled",
          resourceIds: [],
          materialIds: [],
        });
      }
    });

    const detail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { slug: "cancelled-flood-event" },
    );
    expect(detail?.upcomingOccurrences).toHaveLength(1);
    expect(detail?.upcomingOccurrences[0]).toMatchObject({
      _id: scheduledId,
      truncated: false,
    });
    expect(detail?.truncated).toBe(false);

    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "discovery-cancelled-lab", eventTypeId },
    );
    expect(listed.map((row) => row._id)).toEqual([scheduledId]);
    expect(listed[0]?.truncated).toBe(false);

    const withCancelled = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      {
        orgSlug: "discovery-cancelled-lab",
        eventTypeId,
        includeCancelled: true,
      },
    );
    expect(withCancelled).toHaveLength(100);
    expect(withCancelled.every((row) => row.status === "cancelled")).toBe(true);
    expect(withCancelled.every((row) => row.truncated)).toBe(true);
  });

  test("includePast separates past/future windows and truncates explicitly at caps", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Discovery Past Lab");
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Past Flood Event",
    });
    const seriesId = await ctx.t.run((c) =>
      c.db.insert("eventSeries", {
        organizationId,
        eventTypeId,
        firstStartTime: Date.now() - DAY_MS,
        firstEndTime: Date.now() - DAY_MS + HOUR_MS,
        mode: "single",
        status: "active",
      }),
    );
    const now = Date.now();
    const futureStartsAt = now + 2 * DAY_MS;
    await ctx.t.run(async (c) => {
      const insertOcc = (startsAt: number) =>
        c.db.insert("occurrences", {
          organizationId,
          eventSeriesId: seriesId,
          eventTypeId,
          startsAt,
          endsAt: startsAt + HOUR_MS,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      for (let i = 0; i < 1005; i++) {
        await insertOcc(now - 5 * DAY_MS - i * 60_000);
      }
      await insertOcc(futureStartsAt);
    });

    const withPast = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "discovery-past-lab", eventTypeId, includePast: true },
    );
    expect(withPast).toHaveLength(100);
    expect(withPast.some((row) => row.startsAt >= now)).toBe(true);
    expect(withPast.some((row) => row.startsAt < now)).toBe(true);
    expect(withPast.every((row) => row.truncated)).toBe(true);

    const futureOnly = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "discovery-past-lab", eventTypeId },
    );
    expect(futureOnly).toHaveLength(1);
    expect(futureOnly[0]).toMatchObject({
      startsAt: futureStartsAt,
      truncated: false,
    });
  });

  test("truncation flags surface for public event type caps and upcoming occurrence caps", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Discovery Type Cap Lab");
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 505; i++) {
        await c.db.insert("eventTypes", {
          organizationId,
          name: `Public Cap Event ${String(i).padStart(3, "0")}`,
          slug: `public-cap-event-${i}`,
          description: "x",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "public",
          status: "active",
          moderationStatus: "clean",
        });
      }
    });
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicOrganization, {
        orgSlug: "discovery-type-cap-lab",
      }),
    ).toMatchObject({ publicEventTypeCount: 501, truncated: true });
    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-type-cap-lab", limit: 10 },
    );
    expect(listed).toHaveLength(10);
    expect(listed.every((row) => row.truncated === true)).toBe(true);
    expect(
      (
        await ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
          orgSlug: "discovery-type-cap-lab",
        })
      ).truncated,
    ).toBe(true);

    const upcomingOrg = await createOrg(ctx, "Discovery Upcoming Cap Lab");
    const eventTypeId = await createEventType(ctx, {
      organizationId: upcomingOrg,
      name: "Many Upcoming",
    });
    const now = Date.now();
    await ctx.t.run(async (c) => {
      const seriesId = await c.db.insert("eventSeries", {
        organizationId: upcomingOrg,
        eventTypeId,
        firstStartTime: now + DAY_MS,
        firstEndTime: now + DAY_MS + HOUR_MS,
        mode: "single",
        status: "active",
      });
      for (let i = 0; i < 55; i++) {
        const startsAt = now + DAY_MS + i * HOUR_MS;
        await c.db.insert("occurrences", {
          organizationId: upcomingOrg,
          eventSeriesId: seriesId,
          eventTypeId,
          startsAt,
          endsAt: startsAt + HOUR_MS,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      }
    });
    const detail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "discovery-upcoming-cap-lab", slug: "many-upcoming" },
    );
    expect(detail?.upcomingOccurrences).toHaveLength(50);
    expect(detail?.upcomingOccurrences.every((row) => row.truncated)).toBe(
      true,
    );
    expect(detail?.truncated).toBe(true);
  });

  test("moderation-hidden public types do not consume the clean-indexed discovery scan", async () => {
    await withEnv(
      { ALLOW_UNMODERATED_TEXT: undefined, OPENAI_API_KEY: undefined },
      async () => {
        const ctx = await setupUsers();
        const organizationId = await createOrg(ctx, "Discovery Moderation Cap");
        await ctx.t.run(async (c) => {
          await c.db.insert("eventTypes", {
            organizationId,
            name: "Clean Visible",
            slug: "clean-visible",
            description: "clean",
            timeZone: "Asia/Manila",
            durationMinutes: 60,
            capacity: 5,
            visibility: "public",
            status: "active",
            moderationStatus: "clean",
          });
          for (let i = 0; i < 500; i++) {
            await c.db.insert("eventTypes", {
              organizationId,
              name: `Pending Event ${i}`,
              slug: `pending-event-${i}`,
              description: "pending",
              timeZone: "Asia/Manila",
              durationMinutes: 60,
              capacity: 5,
              visibility: "public",
              status: "active",
              moderationStatus: "pending",
            });
          }
        });
        const listed = await ctx.t.query(
          api.publishing.discovery.listPublicEventTypes,
          { orgSlug: "discovery-moderation-cap" },
        );
        expect(listed.map((row) => row.slug)).toEqual(["clean-visible"]);
        expect(listed[0]?.truncated).toBe(false);
        expect(
          await ctx.t.query(api.publishing.discovery.getPublicOrganization, {
            orgSlug: "discovery-moderation-cap",
          }),
        ).toMatchObject({ publicEventTypeCount: 1, truncated: false });
      },
    );
  });

  test("iCal uses bounded visible org window: excludes cancelled/private/out-of-horizon", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Ical Review Lab");
    const publicTypeId = await createEventType(ctx, {
      organizationId,
      name: "Ical Public",
      visibility: "public",
    });
    const privateTypeId = await createEventType(ctx, {
      organizationId,
      name: "Ical Private",
      visibility: "private",
    });
    const now = Date.now();
    const occurrences = await ctx.t.run(async (c) => {
      const insertSeries = (eventTypeId: Id<"eventTypes">) =>
        c.db.insert("eventSeries", {
          organizationId,
          eventTypeId,
          firstStartTime: now + DAY_MS,
          firstEndTime: now + DAY_MS + HOUR_MS,
          mode: "single",
          status: "active",
        });
      const publicSeries = await insertSeries(publicTypeId);
      const privateSeries = await insertSeries(privateTypeId);
      const insert = (
        eventTypeId: Id<"eventTypes">,
        eventSeriesId: Id<"eventSeries">,
        startsAt: number,
        status: "scheduled" | "cancelled" = "scheduled",
      ) =>
        c.db.insert("occurrences", {
          organizationId,
          eventSeriesId,
          eventTypeId,
          startsAt,
          endsAt: startsAt + HOUR_MS,
          capacity: 5,
          registeredCount: 0,
          status,
          resourceIds: [],
          materialIds: [],
        });
      return {
        first: await insert(publicTypeId, publicSeries, now + DAY_MS),
        second: await insert(publicTypeId, publicSeries, now + 2 * DAY_MS),
        cancelled: await insert(
          publicTypeId,
          publicSeries,
          now + 3 * DAY_MS,
          "cancelled",
        ),
        outside: await insert(publicTypeId, publicSeries, now + 100 * DAY_MS),
        privateOcc: await insert(privateTypeId, privateSeries, now + DAY_MS),
      };
    });

    const feed = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "ical-review-lab" },
    );
    expect(feed.filename).toBe("ical-review-lab.ics");
    expect(feed.truncated).toBe(false);
    expect(feed.ics.match(/BEGIN:VEVENT/g)?.length).toBe(2);
    for (const id of [occurrences.first, occurrences.second]) {
      expect(feed.ics).toContain(`UID:ical-review-lab.ical-public.${id}`);
    }
    for (const hidden of [
      String(occurrences.cancelled),
      String(occurrences.outside),
      String(occurrences.privateOcc),
      "Ical Private",
    ]) {
      expect(feed.ics).not.toContain(hidden);
    }

    const singleFeed = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "ical-review-lab", eventTypeSlug: "ical-public" },
    );
    expect(singleFeed.filename).toBe("ical-review-lab-ical-public.ics");
    expect(singleFeed.ics.match(/BEGIN:VEVENT/g)?.length).toBe(2);
    await expect(
      ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
        orgSlug: "ical-review-lab",
        eventTypeSlug: "ical-private",
      }),
    ).rejects.toThrow(/Event type not found/);
  });
});

describe("Catalog review: reporting staff tiers", () => {
  test("platform-admin org members, staff, and owners can read analytics/exports; members and nonmembers denied", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Reporting Review Lab");
    const otherOrg = await createOrg(ctx, "Reporting Review Other");
    const staff = await createExtraUser(
      ctx,
      "reporting-staff",
      "Reporting Staff",
      "reporting-staff@example.test",
      { privileges: [] },
    );
    await addMember(ctx, organizationId, staff.id, "staff");
    await addMember(ctx, organizationId, ctx.harleyId, "member");

    const callAll = (
      actor: Pick<Ctx["t"], "query">,
      orgId: Id<"organizations">,
    ) => [
      actor.query(api.reporting.exports.getOrgAnalyticsSummary, {
        organizationId: orgId,
      }),
      actor.query(api.reporting.exports.exportBookingsCsv, {
        organizationId: orgId,
      }),
      actor.query(api.reporting.exports.exportPaymentsCsv, {
        organizationId: orgId,
      }),
    ];

    for (const p of callAll(ctx.tAera, otherOrg)) {
      await expect(p).rejects.toThrow(/Not a member/);
    }

    await addMember(ctx, organizationId, ctx.aeraId, "member");
    for (const p of callAll(ctx.tAera, organizationId)) {
      await expect(p).resolves.toBeDefined();
    }

    const [staffSummary, staffBookings, staffPayments] = await Promise.all(
      callAll(staff.t, organizationId),
    );
    expect((staffSummary as { totalBookings: number }).totalBookings).toBe(0);
    expect((staffBookings as { filename: string }).filename).toBe(
      `bookings-${organizationId}.csv`,
    );
    expect((staffPayments as { filename: string }).filename).toBe(
      `payments-${organizationId}.csv`,
    );

    for (const p of callAll(ctx.tHarley, organizationId)) {
      await expect(p).rejects.toThrow(/insufficient-role/);
    }
    for (const p of callAll(ctx.t, organizationId)) {
      await expect(p).rejects.toThrow(/Unauthenticated/);
    }
  });
});
