import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { applyStockDelta } from "../convex/catalog/materials";
import { toKernelBook } from "../convex/catalog/priceBooks";
import { listMaterialDocsPage } from "../convex/catalog/service/materials";
import { encodeCursorTimeFields } from "../convex/lib/pagination";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests, withEnv } from "./testEnv";

// Catalog/publishing/reporting fixtures create benign text content; text
// moderation itself is covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Role = "owner" | "admin" | "staff" | "member";

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function profileIdBySubject(
  t: Ctx["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const profile = await t.run((c) =>
    c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(t, subject)),
      )
      .first(),
  );
  if (!profile) throw new Error(`Missing profile ${subject}`);
  return profile._id;
}

async function addMembership(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: Role,
): Promise<void> {
  await ctx.t.run((c) =>
    c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status: "active",
    }),
  );
}

async function createActor(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
  privileges: Array<"platform.admin" | "org.create"> = [],
) {
  const id = await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges,
      accountStatus: "active",
    }),
  );
  return {
    id,
    t: ctx.t.withIdentity({ subject: userId, name }),
  };
}

async function insertCleanFile(
  t: Ctx["t"],
  uploaderId: Id<"userProfile">,
  name: string,
  mimeType = "image/png",
  organizationId?: Id<"organizations">,
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (c) => {
    const storageId = await c.storage.store(
      new Blob([name], { type: mimeType }),
    );
    const fileId = await c.db.insert("fileRecords", {
      ...(organizationId ? { organizationId } : {}),
      storageId,
      originalName: name,
      mimeType,
      status: "pending",
      moderationStatus: "clean",
      uploadedBy: uploaderId,
    });
    return { fileId, storageId };
  });
}

async function makePriceBook(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  items: Array<{
    itemId: string;
    variantName?: string;
    kind: "flat" | "time";
    amountCents?: number;
    setupFeeCents?: number;
    timeRateCents?: number;
    unitName?: "minute" | "hour" | "day";
  }>,
): Promise<Id<"priceBooks">> {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBookWithItem,
    { organizationId, name, currency: "PHP", items },
  );
  return priceBookId;
}

async function makePublicOccurrence(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  startsAt: number,
): Promise<Id<"occurrences">> {
  const created = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId,
      eventTypeId,
      startsAt,
      endsAt: startsAt + HOUR,
    },
  );
  return created.occurrenceId;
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
    // Old bug defaulted variant unit to base "hour": 100 * 2h = 200 instead of 100 * 120min = 12000.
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

    // Direct kernel book carries variant unitName.
    const stored = await ctx.t.run(async (c) => {
      const book = await c.db.get("priceBooks", priceBookId);
      const rows = await c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
        .collect();
      return { book, rows };
    });
    if (!stored.book) throw new Error("book missing");
    const kernel = toKernelBook(stored.book, stored.rows);
    const item = kernel.items[0];
    expect(item).toMatchObject({ kind: "time", unitName: "hour" });
    if (item?.kind !== "time") throw new Error("expected time item");
    expect(item.variants?.[0]).toMatchObject({
      name: "Minute",
      unitName: "minute",
    });

    // Public DTO exposes variant unitName on both top-level variants and items.
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Time Unit Service",
        slug: "time-unit-service",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    void eventTypeId;
    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      {},
    );
    const dto = listed.find((row) => row.slug === "time-unit-service");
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
    const docs = await ctx.t.run(async (c) => {
      const flatBook = await c.db.get("priceBooks", flatBookId);
      const flatRows = await c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", flatBookId))
        .collect();
      const timeBook = await c.db.get("priceBooks", timeBookId);
      const timeRows = await c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", timeBookId))
        .collect();
      return { flatBook, flatRows, timeBook, timeRows };
    });
    const { flatBook, flatRows, timeBook, timeRows } = docs;
    if (!flatBook || !timeBook || flatRows.length < 2 || timeRows.length < 1) {
      throw new Error("fixture missing");
    }
    const flatBase = flatRows.find((r) => r.variantName === undefined);
    const flatVariant = flatRows.find((r) => r.variantName !== undefined);
    if (!flatBase || !flatVariant) throw new Error("flat rows missing");
    const timeBase = timeRows[0];
    if (!timeBase) throw new Error("time row missing");

    expect(() =>
      toKernelBook(flatBook, [{ ...flatBase, amountCents: undefined }]),
    ).toThrow(/amountCents/);
    expect(() => toKernelBook(flatBook, [{ ...flatVariant }])).toThrow(
      /no base row/,
    );
    expect(() =>
      toKernelBook(flatBook, [
        { ...flatBase, _id: "duplicate-base" as Id<"priceItems"> },
        flatBase,
      ]),
    ).toThrow(/multiple base rows/);
    expect(() =>
      toKernelBook(flatBook, [{ ...flatBase, kind: "time" }]),
    ).toThrow(/amountCents/);
    expect(() =>
      toKernelBook(flatBook, [flatBase, { ...flatVariant, kind: "time" }]),
    ).toThrow(/kind/);
    expect(() =>
      toKernelBook(timeBook, [{ ...timeBase, setupFeeCents: undefined }]),
    ).toThrow(/setupFeeCents/);
    expect(() =>
      toKernelBook(timeBook, [{ ...timeBase, timeRateCents: undefined }]),
    ).toThrow(/timeRateCents/);
    expect(() =>
      toKernelBook(timeBook, [{ ...timeBase, unitName: undefined }]),
    ).toThrow(/unitName/);
    expect(() =>
      toKernelBook(timeBook, [{ ...timeBase, unitName: "week" as "hour" }]),
    ).toThrow(/unitName/);
    expect(() =>
      toKernelBook(timeBook, [{ ...timeBase, kind: "week" as "time" }]),
    ).toThrow(/kind/);
    expect(() =>
      toKernelBook(timeBook, [{ ...timeBase, amountCents: 5 }]),
    ).toThrow(/amountCents/);

    // API quote fails closed on a corrupt stored row.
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
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, organizationId, harleyId, "member");

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Multi Base", currency: "PHP" },
    );
    // "zeta" created first, "alpha" created second; itemId ordering would pick alpha.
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
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Multi Base Service",
        slug: "multi-base-service",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );

    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      {},
    );
    const dto = listed.find((row) => row.slug === "multi-base-service");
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
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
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
        booking: { startTime: start, endTime: start + HOUR },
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
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Referenced Event",
        slug: "referenced-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: referencedBookId,
      },
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
        organizationId,
        priceBookId: referencedBookId,
      }),
    ).rejects.toThrow(/referenced by an event type/);

    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId,
    });
    // Archived event types still reference the book until reassigned.
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
        organizationId,
        priceBookId: referencedBookId,
      }),
    ).rejects.toThrow(/referenced by an event type/);

    await ctx.t.run((c) =>
      c.db.patch("eventTypes", eventTypeId, { priceBookId: undefined }),
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
      organizationId,
      priceBookId: referencedBookId,
    });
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
    await ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
      organizationId,
      priceBookId: freeBookId,
    });

    // A linked archived book yields no active pricing DTO and Unavailable status.
    const archivedLinkedBookId = await makePriceBook(
      ctx,
      organizationId,
      "Archived Linked",
      [{ itemId: "ticket", kind: "flat", amountCents: 2000 }],
    );
    await ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
      organizationId,
      name: "Archived Priced Event",
      slug: "archived-priced-event",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: archivedLinkedBookId,
    });
    await ctx.t.run((c) =>
      c.db.patch("priceBooks", archivedLinkedBookId, { status: "archived" }),
    );
    const publicList = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      {},
    );
    const archivedEvent = publicList.find(
      (row) => row.slug === "archived-priced-event",
    );
    if (!archivedEvent) throw new Error("archived priced event missing");
    expect(archivedEvent).toMatchObject({
      kind: null,
      pricing: null,
      status: "Unavailable",
    });
    const publicDetail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { slug: "archived-priced-event" },
    );
    expect(publicDetail).toMatchObject({
      kind: null,
      pricing: null,
      status: "Unavailable",
    });
  });

  test("quote commercial terms allow platform-admin org members and staff, deny plain members", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Commercial Terms Lab");
    const aeraId = await profileIdBySubject(ctx.t, "2");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, organizationId, aeraId, "member");
    await addMembership(ctx, organizationId, harleyId, "member");
    const staff = await createActor(
      ctx,
      "catalog-terms-staff",
      "Terms Staff",
      "terms-staff@example.test",
    );
    await addMembership(ctx, organizationId, staff.id, "staff");

    const priceBookId = await makePriceBook(ctx, organizationId, "Terms", [
      { itemId: "ticket", kind: "flat", amountCents: 10_000 },
    ]);
    const otherOrg = await createOrg(ctx, "Commercial Terms Other");

    const termsArgs = {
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
      coupons: [{ code: "SAVE", kind: "fixed" as const, amountCents: 500 }],
    };
    const platformAdminQuote = await ctx.tAera.query(
      api.catalog.priceBooks.quote,
      termsArgs,
    );
    expect(platformAdminQuote.totalCents).toBe(10_395);
    const staffQuote = await staff.t.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId,
      selections: [{ itemId: "ticket" }],
      discountBp: 1000,
    });
    expect(staffQuote.totalCents).toBe(9_000);
    await expect(
      ctx.tHarley.query(api.catalog.priceBooks.quote, {
        organizationId,
        priceBookId,
        selections: [{ itemId: "ticket" }],
        discountBp: 1000,
      }),
    ).rejects.toThrow(/staff/);
    const memberPlainQuote = await ctx.tHarley.query(
      api.catalog.priceBooks.quote,
      {
        organizationId,
        priceBookId,
        selections: [{ itemId: "ticket" }],
      },
    );
    expect(memberPlainQuote.totalCents).toBe(10_000);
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
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, organizationId, harleyId, "member");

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
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Resource Fab",
        slug: "resource-fab",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Pooled Room",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 3,
      },
    );
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
        resourceIds: [resourceId],
      },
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
            endsAt: start + 2 * HOUR,
            resourceId,
            quantity: 2,
          },
        ],
      },
    );

    // Peak committed usage is occurrence(1) + booking line(2) = 3.
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        quantityTotal: 1,
      }),
    ).rejects.toThrow(/committed usage/);
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        quantityTotal: 2,
      }),
    ).rejects.toThrow(/committed usage/);
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        status: "maintenance",
      }),
    ).rejects.toThrow(/committed usage/);
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        status: "unavailable",
      }),
    ).rejects.toThrow(/committed usage/);

    // Cancelling the occurrence leaves booking quantity 2, so reduction to 2 is allowed.
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId,
    });
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId,
      quantityTotal: 2,
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        quantityTotal: 1,
      }),
    ).rejects.toThrow(/committed usage/);
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        status: "maintenance",
      }),
    ).rejects.toThrow(/committed usage/);

    // Cancelled bookings do not count as committed usage.
    await ctx.t.run((c) =>
      c.db.patch("bookings", booking.bookingId, { status: "cancelled" }),
    );
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId,
      quantityTotal: 1,
    });
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId,
      status: "maintenance",
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("ongoing scheduled occurrences block status transitions and resource deletion", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Ongoing Resource Lab");
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Ongoing Event",
        slug: "ongoing-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Ongoing Room",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 2,
      },
    );
    const now = Date.now();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: now - 30 * 60_000,
        endsAt: now + 30 * 60_000,
        resourceIds: [resourceId],
      },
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
    const pdf = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "spec.pdf",
      "application/pdf",
      organizationId,
    );
    const r1 = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "r1.png",
      "image/png",
      organizationId,
    );
    const r2 = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "r2.png",
      "image/png",
      organizationId,
    );
    const m1 = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "m1.png",
      "image/png",
      organizationId,
    );
    const m2 = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "m2.png",
      "image/png",
      organizationId,
    );

    const resourceBase = {
      organizationId,
      name: "Image Room",
      category: "room",
      type: "space",
      description: "x",
      quantityTotal: 1,
    };
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.createResource, {
        ...resourceBase,
        imageFileIds: [pdf.fileId],
      }),
    ).rejects.toThrow(/image/);
    const listedAfterPdf = await ctx.tMaker.query(
      api.catalog.resources.listResources,
      { organizationId },
    );
    expect(listedAfterPdf).toEqual([]);
    const pdfAfterResourceReject = await ctx.t.run((c) =>
      c.db.get("fileRecords", pdf.fileId),
    );
    expect(pdfAfterResourceReject).toMatchObject({ status: "pending" });
    expect(pdfAfterResourceReject?.claimedById).toBeUndefined();

    await expect(
      ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
        organizationId,
        name: "PDF Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
        imageFileId: pdf.fileId,
      }),
    ).rejects.toThrow(/image/);
    const materialsAfterPdf = await ctx.tMaker.query(
      api.catalog.materials.listMaterials,
      { organizationId },
    );
    expect(materialsAfterPdf).toEqual([]);
    const pdfAfterMaterialReject = await ctx.t.run((c) =>
      c.db.get("fileRecords", pdf.fileId),
    );
    expect(pdfAfterMaterialReject?.status).toBe("pending");

    // Resource replace releases old claim and allows another entity to claim it.
    const { resourceId: resource1 } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      { ...resourceBase, name: "Image Room 1", imageFileIds: [r1.fileId] },
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
        organizationId,
        resourceId: resource1,
        imageFileIds: [pdf.fileId],
      }),
    ).rejects.toThrow(/image/);
    const r1StillClaimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", r1.fileId),
    );
    expect(r1StillClaimed).toMatchObject({
      status: "claimed",
      claimedById: resource1,
    });
    await ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
      organizationId,
      resourceId: resource1,
      imageFileIds: [r2.fileId],
    });
    const r1Released = await ctx.t.run((c) =>
      c.db.get("fileRecords", r1.fileId),
    );
    expect(r1Released).toMatchObject({ status: "pending" });
    expect(r1Released?.claimedByType).toBeUndefined();
    expect(r1Released?.claimedById).toBeUndefined();
    const r2Claimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", r2.fileId),
    );
    expect(r2Claimed).toMatchObject({
      status: "claimed",
      claimedById: resource1,
    });

    const { resourceId: resource2 } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      { ...resourceBase, name: "Image Room 2", imageFileIds: [r1.fileId] },
    );
    const r1Reclaimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", r1.fileId),
    );
    expect(r1Reclaimed).toMatchObject({
      status: "claimed",
      claimedById: resource2,
    });

    // Removing all images releases the previous claim.
    await ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
      organizationId,
      resourceId: resource1,
      imageFileIds: [],
    });
    const r2Released = await ctx.t.run((c) =>
      c.db.get("fileRecords", r2.fileId),
    );
    expect(r2Released).toMatchObject({ status: "pending" });
    const { resourceId: resource3 } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      { ...resourceBase, name: "Image Room 3", imageFileIds: [r2.fileId] },
    );
    expect(resource3).toBeTruthy();

    // Deleting a resource releases its claimed image.
    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId: resource2,
    });
    const r1AfterDelete = await ctx.t.run((c) =>
      c.db.get("fileRecords", r1.fileId),
    );
    expect(r1AfterDelete).toMatchObject({ status: "pending" });
    expect(r1AfterDelete?.claimedByType).toBeUndefined();
    const { resourceId: resource4 } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      { ...resourceBase, name: "Image Room 4", imageFileIds: [r1.fileId] },
    );
    expect(resource4).toBeTruthy();

    // Material create/update/delete lifecycle.
    const { materialId: material1 } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Image Material 1",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
        imageFileId: m1.fileId,
      },
    );
    const m1Claimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", m1.fileId),
    );
    expect(m1Claimed).toMatchObject({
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
    const m1StillClaimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", m1.fileId),
    );
    expect(m1StillClaimed).toMatchObject({
      status: "claimed",
      claimedById: material1,
    });
    await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
      organizationId,
      materialId: material1,
      imageFileId: m2.fileId,
    });
    const m1Released = await ctx.t.run((c) =>
      c.db.get("fileRecords", m1.fileId),
    );
    expect(m1Released).toMatchObject({ status: "pending" });
    const m2Claimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", m2.fileId),
    );
    expect(m2Claimed).toMatchObject({
      status: "claimed",
      claimedById: material1,
    });
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId: material1,
    });
    const m2Released = await ctx.t.run((c) =>
      c.db.get("fileRecords", m2.fileId),
    );
    expect(m2Released).toMatchObject({ status: "pending" });
    const { materialId: material2 } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Image Material 2",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
        imageFileId: m2.fileId,
      },
    );
    expect(material2).toBeTruthy();
  });

  test("deleteMaterial ignores zero-quantity booking material rows and blocks positive ones", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Zero Qty Delete Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, organizationId, harleyId, "member");
    const start = nextMonday9am();

    const flatBookId = await makePriceBook(ctx, organizationId, "Flat Delete", [
      { itemId: "ticket", kind: "flat", amountCents: 5000 },
    ]);
    const { eventTypeId: flatTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Flat Delete Event",
        slug: "flat-delete-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: flatBookId,
      },
    );
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: flatTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const { materialId: zeroMaterial } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Zero Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      },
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
      booking: { startTime: start, endTime: start + HOUR },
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

    // Positive-quantity booking material row still blocks deletion.
    const timeBookId = await makePriceBook(ctx, organizationId, "Time Delete", [
      {
        itemId: "fab",
        kind: "time",
        setupFeeCents: 0,
        timeRateCents: 1000,
        unitName: "hour",
      },
    ]);
    const { eventTypeId: timeTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Time Delete Event",
        slug: "time-delete-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: timeBookId,
      },
    );
    const { materialId: positiveMaterial } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Positive Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 5000,
      },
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
          endsAt: start + HOUR,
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

    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Reconcile Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      },
    );
    const clean = await ctx.t.mutation(
      internal.catalog.materials.reconcileMaterialStock,
      { materialId },
    );
    expect(clean).toEqual({ expected: 1000, actual: 1000, repaired: false });

    // Drift repairs to ledger sum and audits.
    await ctx.t.run((c) =>
      c.db.patch("catalogMaterials", materialId, { currentStockMilli: 777 }),
    );
    const repaired = await ctx.t.mutation(
      internal.catalog.materials.reconcileMaterialStock,
      { materialId },
    );
    expect(repaired).toEqual({ expected: 1000, actual: 777, repaired: true });
    const repairedDoc = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", materialId),
    );
    expect(repairedDoc?.currentStockMilli).toBe(1000);
    const auditRows = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    expect(auditRows.some((r) => r.action === "material.stockReconciled")).toBe(
      true,
    );

    // Negative expected sum rejects instead of installing negative stock.
    await ctx.t.run((c) =>
      c.db.insert("stockMovements", {
        organizationId,
        materialId,
        deltaMilli: -2000,
        reason: "adjustment",
      }),
    );
    await expect(
      ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
        materialId,
      }),
    ).rejects.toThrow(/negative/);
    const afterNegative = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", materialId),
    );
    expect(afterNegative?.currentStockMilli).toBe(1000);

    // Cross-org movement rejects and never patches stock.
    const { materialId: crossMaterialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Cross Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 500,
      },
    );
    await ctx.t.run((c) =>
      c.db.insert("stockMovements", {
        organizationId: otherOrg,
        materialId: crossMaterialId,
        deltaMilli: 250,
        reason: "adjustment",
      }),
    );
    await expect(
      ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
        materialId: crossMaterialId,
      }),
    ).rejects.toThrow(/organization mismatch/);
    const afterCross = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", crossMaterialId),
    );
    expect(afterCross?.currentStockMilli).toBe(500);

    // Float/unsafe movement deltas reject.
    const { materialId: unsafeMaterialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Unsafe Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 500,
      },
    );
    await ctx.t.run((c) =>
      c.db.insert("stockMovements", {
        organizationId,
        materialId: unsafeMaterialId,
        deltaMilli: 1.5,
        reason: "adjustment",
      }),
    );
    await expect(
      ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
        materialId: unsafeMaterialId,
      }),
    ).rejects.toThrow(/safe integer/);
    const afterUnsafe = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", unsafeMaterialId),
    );
    expect(afterUnsafe?.currentStockMilli).toBe(500);

    // Safe-integer overflow on sum rejects.
    const { materialId: overflowMaterialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Overflow Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 0,
      },
    );
    await ctx.t.run(async (c) => {
      await c.db.insert("stockMovements", {
        organizationId,
        materialId: overflowMaterialId,
        deltaMilli: MAX_SAFE,
        reason: "adjustment",
      });
      await c.db.insert("stockMovements", {
        organizationId,
        materialId: overflowMaterialId,
        deltaMilli: 10,
        reason: "adjustment",
      });
    });
    await expect(
      ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
        materialId: overflowMaterialId,
      }),
    ).rejects.toThrow(/safe integer range/);
    const afterOverflow = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", overflowMaterialId),
    );
    expect(afterOverflow?.currentStockMilli).toBe(0);
  });

  test("applyStockDelta validates delta/reference bounds and distinguishes overflow from insufficient stock", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Stock Delta Lab");
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Stock Delta Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      },
    );
    const material = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", materialId),
    );
    if (!material) throw new Error("material missing");

    const callDelta = (args: {
      deltaMilli: number;
      referenceId?: string;
      stockOverride?: number;
    }) =>
      ctx.t.run(async (c) => {
        const current = await c.db.get("catalogMaterials", materialId);
        if (!current) throw new Error("material missing");
        const doc = {
          ...current,
          ...(args.stockOverride !== undefined
            ? { currentStockMilli: args.stockOverride }
            : {}),
        } as Doc<"catalogMaterials">;
        return await applyStockDelta(c, {
          material: doc,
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

    const next = await callDelta({ deltaMilli: 100, referenceId: "ref-1" });
    expect(next).toBe(1100);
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

  test("regression: legacy category/creationTime/id material page cursor is accepted and validated", async () => {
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
        name: "Legacy Resin",
        category: "Resin",
        unit: "kg",
        currentStockMilli: 0,
      });
      const firstDoc = await c.db.get("catalogMaterials", first);
      if (!firstDoc) throw new Error("missing first material");
      return { firstDoc, second };
    });
    const legacyCursor = JSON.stringify({
      category: seeded.firstDoc.category,
      ...encodeCursorTimeFields(seeded.firstDoc._creationTime),
      id: seeded.firstDoc._id,
    });
    const page = await ctx.t.run((c) =>
      listMaterialDocsPage(c, {
        organizationId,
        limit: 1,
        cursor: legacyCursor,
      }),
    );
    expect(page.rows.map((row) => row._id)).toEqual([seeded.second]);
    expect(page.truncated).toBe(false);

    await expect(
      ctx.t.run((c) =>
        listMaterialDocsPage(c, {
          organizationId,
          limit: 1,
          cursor: JSON.stringify({
            category: seeded.firstDoc.category,
            creationTime: seeded.firstDoc._creationTime,
            id: "forged-material-id",
          }),
        }),
      ),
    ).rejects.toThrow(/Invalid material page cursor/);
    await expect(
      ctx.t.run((c) =>
        listMaterialDocsPage(c, {
          organizationId,
          limit: 1,
          cursor: JSON.stringify({
            category: seeded.firstDoc.category,
            creationTime: seeded.firstDoc._creationTime,
            id: seeded.firstDoc._id,
            extra: true,
          }),
        }),
      ),
    ).rejects.toThrow(/Invalid material page cursor/);
  });

  test("adjustStock is rate limited", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Adjust Rate Lab");
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Rate Material",
        category: "Filament",
        unit: "g",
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
    const listedBooks = await ctx.tMaker.query(
      api.catalog.priceBooks.listPriceBooks,
      { organizationId },
    );
    const book = listedBooks.find((row) => row._id === bookId);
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

    // 505 resource rows exceed the list cap (500); newest/ordered scan bounded.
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
    const listedResources = await ctx.tMaker.query(
      api.catalog.resources.listResources,
      { organizationId },
    );
    expect(listedResources).toHaveLength(500);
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
    await ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
      organizationId,
      name: "Visible Public",
      slug: "visible-public",
      description: "public",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: "public",
    });

    const org = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "discovery-private-lab" },
    );
    expect(org).toMatchObject({
      publicEventTypeCount: 1,
      truncated: false,
    });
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
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Cancelled Flood Event",
        slug: "cancelled-flood-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    const start = nextMonday9am();
    const scheduledId = await makePublicOccurrence(
      ctx,
      organizationId,
      eventTypeId,
      start,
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
          endsAt: now + HOUR + 1000 + i,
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
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Past Flood Event",
        slug: "past-flood-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    const seriesId = await ctx.t.run((c) =>
      c.db.insert("eventSeries", {
        organizationId,
        eventTypeId,
        firstStartTime: Date.now() - DAY,
        firstEndTime: Date.now() - DAY + HOUR,
        mode: "single",
        status: "active",
      }),
    );
    const now = Date.now();
    const futureStartsAt = now + 2 * DAY;
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 1005; i++) {
        const startsAt = now - 5 * DAY - i * 60_000;
        await c.db.insert("occurrences", {
          organizationId,
          eventSeriesId: seriesId,
          eventTypeId,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      }
      await c.db.insert("occurrences", {
        organizationId,
        eventSeriesId: seriesId,
        eventTypeId,
        startsAt: futureStartsAt,
        endsAt: futureStartsAt + HOUR,
        capacity: 5,
        registeredCount: 0,
        status: "scheduled",
        resourceIds: [],
        materialIds: [],
      });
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
    const org = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "discovery-type-cap-lab" },
    );
    // Filter-then-count over the bounded look-ahead set (500-row page + 1
    // look-ahead row); `truncated` signals rows beyond that scan window.
    expect(org).toMatchObject({ publicEventTypeCount: 501, truncated: true });
    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-type-cap-lab", limit: 10 },
    );
    expect(listed).toHaveLength(10);
    expect(listed.every((row) => row.truncated === true)).toBe(true);
    const ical = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "discovery-type-cap-lab" },
    );
    expect(ical.truncated).toBe(true);

    const upcomingOrg = await createOrg(ctx, "Discovery Upcoming Cap Lab");
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: upcomingOrg,
        name: "Many Upcoming",
        slug: "many-upcoming",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    const seriesId = await ctx.t.run((c) =>
      c.db.insert("eventSeries", {
        organizationId: upcomingOrg,
        eventTypeId,
        firstStartTime: Date.now() + DAY,
        firstEndTime: Date.now() + DAY + HOUR,
        mode: "single",
        status: "active",
      }),
    );
    const now = Date.now();
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 55; i++) {
        const startsAt = now + DAY + i * HOUR;
        await c.db.insert("occurrences", {
          organizationId: upcomingOrg,
          eventSeriesId: seriesId,
          eventTypeId,
          startsAt,
          endsAt: startsAt + HOUR,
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
        const org = await ctx.t.query(
          api.publishing.discovery.getPublicOrganization,
          { orgSlug: "discovery-moderation-cap" },
        );
        expect(org).toMatchObject({
          publicEventTypeCount: 1,
          truncated: false,
        });
      },
    );
  });

  test("iCal uses bounded visible org window: excludes cancelled/private/out-of-horizon", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Ical Review Lab");
    const { eventTypeId: publicTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Ical Public",
        slug: "ical-public",
        description: "public",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public",
      },
    );
    const { eventTypeId: privateTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Ical Private",
        slug: "ical-private",
        description: "private",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "private",
      },
    );
    const publicSeries = await ctx.t.run((c) =>
      c.db.insert("eventSeries", {
        organizationId,
        eventTypeId: publicTypeId,
        firstStartTime: Date.now() + DAY,
        firstEndTime: Date.now() + DAY + HOUR,
        mode: "single",
        status: "active",
      }),
    );
    const privateSeries = await ctx.t.run((c) =>
      c.db.insert("eventSeries", {
        organizationId,
        eventTypeId: privateTypeId,
        firstStartTime: Date.now() + DAY,
        firstEndTime: Date.now() + DAY + HOUR,
        mode: "single",
        status: "active",
      }),
    );
    const now = Date.now();
    const occurrences = await ctx.t.run(async (c) => {
      const insert = async (
        eventTypeId: Id<"eventTypes">,
        eventSeriesId: Id<"eventSeries">,
        startsAt: number,
        status: "scheduled" | "cancelled",
      ) =>
        await c.db.insert("occurrences", {
          organizationId,
          eventSeriesId,
          eventTypeId,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 5,
          registeredCount: 0,
          status,
          resourceIds: [],
          materialIds: [],
        });
      return {
        first: await insert(publicTypeId, publicSeries, now + DAY, "scheduled"),
        second: await insert(
          publicTypeId,
          publicSeries,
          now + 2 * DAY,
          "scheduled",
        ),
        cancelled: await insert(
          publicTypeId,
          publicSeries,
          now + 3 * DAY,
          "cancelled",
        ),
        outside: await insert(
          publicTypeId,
          publicSeries,
          now + 100 * DAY,
          "scheduled",
        ),
        privateOcc: await insert(
          privateTypeId,
          privateSeries,
          now + DAY,
          "scheduled",
        ),
      };
    });

    const feed = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "ical-review-lab" },
    );
    expect(feed.filename).toBe("ical-review-lab.ics");
    expect(feed.truncated).toBe(false);
    expect(feed.ics.match(/BEGIN:VEVENT/g)?.length).toBe(2);
    expect(feed.ics).toContain(
      `UID:ical-review-lab.ical-public.${occurrences.first}`,
    );
    expect(feed.ics).toContain(
      `UID:ical-review-lab.ical-public.${occurrences.second}`,
    );
    expect(feed.ics).not.toContain(String(occurrences.cancelled));
    expect(feed.ics).not.toContain(String(occurrences.outside));
    expect(feed.ics).not.toContain(String(occurrences.privateOcc));
    expect(feed.ics).not.toContain("Ical Private");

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
    const aeraId = await profileIdBySubject(ctx.t, "2");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const staff = await createActor(
      ctx,
      "reporting-staff",
      "Reporting Staff",
      "reporting-staff@example.test",
    );
    await addMembership(ctx, organizationId, staff.id, "staff");
    await addMembership(ctx, organizationId, harleyId, "member");

    // Platform admin outside the organization is still blocked by membership.
    for (const call of [
      () =>
        ctx.tAera.query(api.reporting.exports.getOrgAnalyticsSummary, {
          organizationId: otherOrg,
        }),
      () =>
        ctx.tAera.query(api.reporting.exports.exportBookingsCsv, {
          organizationId: otherOrg,
        }),
      () =>
        ctx.tAera.query(api.reporting.exports.exportPaymentsCsv, {
          organizationId: otherOrg,
        }),
    ]) {
      await expect(call()).rejects.toThrow(/Not a member/);
    }

    // Platform-admin org member (plain membership role) is allowed.
    await addMembership(ctx, organizationId, aeraId, "member");
    for (const call of [
      () =>
        ctx.tAera.query(api.reporting.exports.getOrgAnalyticsSummary, {
          organizationId,
        }),
      () =>
        ctx.tAera.query(api.reporting.exports.exportBookingsCsv, {
          organizationId,
        }),
      () =>
        ctx.tAera.query(api.reporting.exports.exportPaymentsCsv, {
          organizationId,
        }),
    ]) {
      await expect(call()).resolves.toBeDefined();
    }

    // Staff role allowed.
    const staffSummary = await staff.t.query(
      api.reporting.exports.getOrgAnalyticsSummary,
      { organizationId },
    );
    expect(staffSummary.totalBookings).toBe(0);
    const staffBookings = await staff.t.query(
      api.reporting.exports.exportBookingsCsv,
      { organizationId },
    );
    expect(staffBookings.filename).toBe(`bookings-${organizationId}.csv`);
    const staffPayments = await staff.t.query(
      api.reporting.exports.exportPaymentsCsv,
      { organizationId },
    );
    expect(staffPayments.filename).toBe(`payments-${organizationId}.csv`);

    // Plain member denied all three.
    await expect(
      ctx.tHarley.query(api.reporting.exports.getOrgAnalyticsSummary, {
        organizationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tHarley.query(api.reporting.exports.exportBookingsCsv, {
        organizationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tHarley.query(api.reporting.exports.exportPaymentsCsv, {
        organizationId,
      }),
    ).rejects.toThrow(/insufficient-role/);

    // Anonymous denied.
    await expect(
      ctx.t.query(api.reporting.exports.getOrgAnalyticsSummary, {
        organizationId,
      }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.query(api.reporting.exports.exportBookingsCsv, {
        organizationId,
      }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.query(api.reporting.exports.exportPaymentsCsv, {
        organizationId,
      }),
    ).rejects.toThrow(/Unauthenticated/);
  });
});
