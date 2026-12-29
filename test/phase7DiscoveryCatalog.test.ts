import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { resolveTestSubject, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Discovery/catalog fixtures create benign text content; text moderation is
// covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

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

async function createOrg(
  ctx: Ctx,
  name: string,
  owner: Ctx["tMaker"] = ctx.tMaker,
): Promise<Id<"organizations">> {
  const created = await owner.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function inviteMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  email: string,
  role: "member" | "staff",
  accepter:
    | Ctx["tHarley"]
    | Ctx["tAera"]
    | Ctx["tMaker"]
    | ReturnType<Ctx["t"]["withIdentity"]>,
) {
  const { invitationId } = await ctx.tMaker.mutation(
    api.identity.memberships.inviteMember,
    { organizationId, email, role },
  );
  await accepter.mutation(api.identity.memberships.acceptInvitation, {
    invitationId,
  });
}

async function bindHarley(ctx: Ctx): Promise<void> {
  ctx.tHarley = ctx.t.withIdentity({
    subject: resolveTestSubject(ctx.t, "1"),
    name: "Harley",
  });
}

async function insertCleanFile(
  t: Ctx["t"],
  uploaderId: Id<"userProfile">,
  name: string,
  mimeType = "image/png",
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (ctx) => {
    const storageId = await ctx.storage.store(
      new Blob([name], { type: mimeType }),
    );
    const fileId = await ctx.db.insert("fileRecords", {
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

async function auditActions(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
): Promise<Array<{ action: string; details?: string; targetId: string }>> {
  return t.run(async (ctx) => {
    const rows = await ctx.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect();
    return rows.map((row) => ({
      action: row.action,
      details: row.details,
      targetId: row.targetId,
    }));
  });
}

describe("Phase 7.2 public discovery + extended public DTOs", () => {
  test("default orgSlug, extended DTO pricing/images/materials/resources, privacy, admin slug detail", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Discovery Extended Lab");
    await bindHarley(ctx);
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const otherOrg = await createOrg(ctx, "Second Discovery Lab");

    const img = await insertCleanFile(ctx.t, ctx.makerId, "event.png");
    const sample = await insertCleanFile(ctx.t, ctx.makerId, "sample.png");
    const matImg = await insertCleanFile(ctx.t, ctx.makerId, "material.png");

    const { priceBookId: flatBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Workshop Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId: flatBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 12_000,
    });
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId: flatBookId,
      itemId: "ticket",
      variantName: "Student",
      kind: "flat",
      amountCents: 8_000,
    });
    const { priceBookId: timeBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Fab Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId: timeBookId,
      itemId: "fab",
      kind: "time",
      setupFeeCents: 15_000,
      timeRateCents: 30_000,
      unitName: "hour",
    });
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId: timeBookId,
      itemId: "fab",
      variantName: "UP",
      kind: "time",
      setupFeeCents: 10_000,
      timeRateCents: 20_000,
      unitName: "hour",
    });

    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "PLA Blue",
        category: "Filament",
        unit: "g",
        initialStockMilli: 5000,
        reorderThresholdMilli: 1000,
        unitPriceCents: 250,
        costPerUnitCents: 100,
        color: "blue",
        imageFileId: matImg.fileId,
      },
    );
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Studio Room",
        category: "room",
        type: "space",
        description: "Main studio",
        quantityTotal: 2,
      },
    );

    const { eventTypeId: workshopId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Alpha Workshop",
        slug: "alpha-workshop",
        description: "Make things",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 8,
        priceBookId: flatBookId,
        category: "Craft",
        tags: ["clay"],
        requirements: ["apron"],
        fileTypes: ["Images"],
        availableDays: [1, 3],
        imageFileIds: [img.fileId],
        sampleFileIds: [sample.fileId],
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId: workshopId,
      resourceIds: [resourceId],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId: workshopId,
      materialIds: [materialId],
    });

    await ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
      organizationId,
      name: "Beta Fabrication",
      slug: "beta-fabrication",
      description: "Cut things",
      timeZone: "Asia/Manila",
      durationMinutes: 90,
      capacity: 2,
      priceBookId: timeBookId,
      availability: "unavailable",
    });

    await ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
      organizationId,
      name: "Hidden Draft",
      slug: "hidden-draft",
      description: "Hidden",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: "private",
    });
    await ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
      organizationId,
      name: "Unlisted Offer",
      slug: "unlisted-offer",
      description: "Unlisted",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: "unlisted",
    });
    await ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
      organizationId: otherOrg,
      name: "Other Org Event",
      slug: "other-org-event",
      description: "Other",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
    });

    // Omitting orgSlug resolves the oldest active organization.
    const publicOrg = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      {},
    );
    expect(publicOrg?.slug).toBe("discovery-extended-lab");
    const all = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      {},
    );
    expect(all.map((row) => row.slug)).toEqual([
      "alpha-workshop",
      "beta-fabrication",
    ]);
    const otherList = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "second-discovery-lab" },
    );
    expect(otherList.map((row) => row.slug)).toEqual(["other-org-event"]);

    const alpha = all.find((row) => row.slug === "alpha-workshop");
    if (!alpha) throw new Error("alpha missing");
    expect(Object.keys(alpha).sort()).toEqual(
      [
        "_id",
        "availableDays",
        "capacity",
        "category",
        "description",
        "durationMinutes",
        "fileTypes",
        "images",
        "kind",
        "materials",
        "name",
        "pricing",
        "requirements",
        "resources",
        "samples",
        "slug",
        "status",
        "tags",
        "truncated",
        "visibility",
      ].sort(),
    );
    expect(alpha).toMatchObject({
      name: "Alpha Workshop",
      durationMinutes: 60,
      capacity: 8,
      category: "Craft",
      tags: ["clay"],
      visibility: "public",
      kind: "WORKSHOP",
      status: "Available",
      requirements: ["apron"],
      fileTypes: ["Images"],
      availableDays: [1, 3],
    });
    expect(alpha.pricing).toMatchObject({
      priceBookId: flatBookId,
      currency: "PHP",
      version: 1,
      primaryItemId: "ticket",
      kind: "WORKSHOP",
      amountCents: 12_000,
      variants: [{ name: "Student", amountCents: 8_000 }],
    });
    expect(alpha.pricing?.items).toEqual([
      {
        itemId: "ticket",
        kind: "WORKSHOP",
        base: { amountCents: 12_000 },
        variants: [{ name: "Student", amountCents: 8_000 }],
      },
    ]);
    expect(alpha.images).toHaveLength(1);
    expect(typeof alpha.images[0]).toBe("string");
    expect(alpha.images[0]).toMatch(/^https?:\/\//);
    expect(alpha.samples).toHaveLength(1);
    expect(typeof alpha.samples[0]).toBe("string");
    expect(alpha.materials).toEqual([
      {
        _id: materialId,
        name: "PLA Blue",
        category: "Filament",
        unit: "g",
        unitPriceCents: 250,
        color: "blue",
        imageUrl: expect.any(String),
      },
    ]);
    expect(alpha.resources).toEqual([
      {
        _id: resourceId,
        name: "Studio Room",
        category: "room",
        type: "space",
        status: "available",
        description: "Main studio",
      },
    ]);
    const alphaJson = JSON.stringify(alpha);
    expect(alphaJson).not.toMatch(
      /costPerUnitCents|currentStockMilli|organizationId|memberships|email|createdBy/,
    );
    expect(alpha.materials[0]).not.toHaveProperty("costPerUnitCents");
    expect(alpha.materials[0]).not.toHaveProperty("currentStockMilli");

    const beta = all.find((row) => row.slug === "beta-fabrication");
    if (!beta) throw new Error("beta missing");
    expect(beta).toMatchObject({
      kind: "FABRICATION",
      status: "Unavailable",
    });
    expect(beta.pricing).toMatchObject({
      kind: "FABRICATION",
      primaryItemId: "fab",
      setupFeeCents: 15_000,
      timeRateCents: 30_000,
      unitName: "hour",
      variants: [
        {
          name: "UP",
          setupFeeCents: 10_000,
          timeRateCents: 20_000,
        },
      ],
    });

    // Admin/staff slug lookup returns full price book, join ids, files.
    const adminDetail = await ctx.tMaker.query(
      api.events.eventTypes.getEventTypeBySlug,
      { organizationId, slug: "alpha-workshop" },
    );
    expect(adminDetail).toMatchObject({
      _id: workshopId,
      slug: "alpha-workshop",
      resourceIds: [resourceId],
      materialIds: [materialId],
    });
    expect(adminDetail.priceBook).toMatchObject({
      _id: flatBookId,
      name: "Workshop Book",
      currency: "PHP",
      version: 1,
      status: "active",
    });
    expect(adminDetail.priceBook?.items.map((i) => i.variantName)).toEqual([
      undefined,
      "Student",
    ]);
    expect(adminDetail.images).toHaveLength(1);
    expect(adminDetail.images[0]).toMatchObject({
      fileId: img.fileId,
      originalName: "event.png",
      mimeType: "image/png",
    });
    expect(adminDetail.images[0]).not.toHaveProperty("storageId");
    expect(adminDetail).not.toHaveProperty("imagesStorageIds");
    expect(adminDetail).not.toHaveProperty("sampleStorageIds");
    expect(adminDetail.samples).toHaveLength(1);
    expect(adminDetail.samples[0]).not.toHaveProperty("storageId");
    await expect(
      ctx.tHarley.query(api.events.eventTypes.getEventTypeBySlug, {
        organizationId,
        slug: "alpha-workshop",
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tMaker.query(api.events.eventTypes.getEventTypeBySlug, {
        organizationId,
        slug: "missing",
      }),
    ).rejects.toThrow(/not found/);
  });

  test("listPublicEventTypes does not smear one event type's hydration truncation onto siblings", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Discovery Sibling Cap Lab");
    const triggerId = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "A Truncated Materials",
        slug: "a-truncated-materials",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
      organizationId,
      name: "B Healthy Materials",
      slug: "b-healthy-materials",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
    });
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Sibling Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      },
    );
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 501; index += 1) {
        await c.db.insert("eventTypeMaterials", {
          eventTypeId: triggerId.eventTypeId,
          materialId,
        });
      }
    });

    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-sibling-cap-lab" },
    );
    const truncatedRow = listed.find(
      (row) => row.slug === "a-truncated-materials",
    );
    const healthyRow = listed.find((row) => row.slug === "b-healthy-materials");
    expect(truncatedRow?.truncated).toBe(true);
    expect(healthyRow?.truncated).toBe(false);
    expect(listed.filter((row) => row.truncated)).toHaveLength(1);
  });

  test("listPublicOccurrences filters visibility/future/cancelled and validates limit", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Occurrence Discovery Lab");
    await bindHarley(ctx);
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const otherOrg = await createOrg(ctx, "Occurrence Other Lab");

    const base = {
      description: "desc",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
    };
    const { eventTypeId: publicType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      { organizationId, name: "Public Single", slug: "public-single", ...base },
    );
    const { eventTypeId: unlistedType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Unlisted Single",
        slug: "unlisted-single",
        visibility: "unlisted",
        ...base,
      },
    );
    const { eventTypeId: privateType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Private Single",
        slug: "private-single",
        visibility: "private",
        ...base,
      },
    );
    const { eventTypeId: otherType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: otherOrg,
        name: "Other Single",
        slug: "other-single",
        ...base,
      },
    );

    const start = nextMonday9am();
    const createSingle = async (
      eventTypeId: Id<"eventTypes">,
      startsAt: number,
      organization = organizationId,
    ) =>
      await ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId: organization,
        eventTypeId,
        startsAt,
        endsAt: startsAt + HOUR,
      });

    const first = await createSingle(publicType, start);
    const second = await createSingle(publicType, start + DAY);
    await createSingle(publicType, Date.now() - 2 * DAY);
    const cancelled = await createSingle(publicType, start + 2 * DAY);
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: cancelled.occurrenceId,
    });
    const unlistedOcc = await createSingle(unlistedType, start);
    await createSingle(privateType, start);
    await createSingle(otherType, start, otherOrg);

    // A registration reduces the public remaining capacity.
    await ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
      organizationId,
      occurrenceId: first.occurrenceId,
    });

    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      {},
    );
    expect(listed.map((row) => row._id)).toEqual([
      first.occurrenceId,
      second.occurrenceId,
    ]);
    expect(listed[0]).toMatchObject({
      eventTypeId: publicType,
      startsAt: start,
      endsAt: start + HOUR,
      capacity: 5,
      registeredCount: 1,
      remainingCapacity: 4,
      status: "scheduled",
    });
    expect(Object.keys(listed[0] ?? {}).sort()).toEqual(
      [
        "_id",
        "capacity",
        "endsAt",
        "eventTypeId",
        "registeredCount",
        "remainingCapacity",
        "startsAt",
        "status",
        "truncated",
      ].sort(),
    );

    const withCancelled = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { eventTypeId: publicType, includeCancelled: true },
    );
    expect(withCancelled.map((row) => row.status)).toEqual([
      "scheduled",
      "scheduled",
      "cancelled",
    ]);
    const withPast = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { eventTypeId: publicType, includePast: true },
    );
    expect(withPast).toHaveLength(3);
    expect(withPast[0]?.startsAt).toBeLessThan(Date.now());

    // Unlisted types are reachable only via explicit slug/id filter.
    const unlistedList = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { eventTypeSlug: "unlisted-single" },
    );
    expect(unlistedList.map((row) => row._id)).toEqual([
      unlistedOcc.occurrenceId,
    ]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        eventTypeSlug: "private-single",
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        eventTypeId: privateType,
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        eventTypeId: otherType,
        orgSlug: "occurrence-discovery-lab",
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        eventTypeId: publicType,
        eventTypeSlug: "public-single",
      }),
    ).toHaveLength(2);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        eventTypeId: publicType,
        eventTypeSlug: "wrong-slug",
      }),
    ).toEqual([]);
    const limited = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "occurrence-discovery-lab", limit: 1 },
    );
    expect(limited.map((row) => row._id)).toEqual([first.occurrenceId]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: "missing-org",
      }),
    ).toEqual([]);
    for (const badLimit of [0, 201, 1.5]) {
      await expect(
        ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
          limit: badLimit,
        }),
      ).rejects.toThrow(/limit/);
    }
  });
});

describe("Phase 7.2 catalog price item + resource/material coverage", () => {
  test("price item update/delete validation, duplicate/base-row guards, audit, org isolation", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Price Ops Lab");
    await bindHarley(ctx);
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const otherOrg = await createOrg(ctx, "Price Ops Other");

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Main", currency: "PHP" },
    );
    const { priceItemId: ticketBase } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "ticket",
        kind: "flat",
        amountCents: 10_000,
      },
    );
    const { priceItemId: ticketStudent } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "ticket",
        variantName: "Student",
        kind: "flat",
        amountCents: 8_000,
      },
    );
    const { priceItemId: fabBase } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "fab",
        kind: "time",
        setupFeeCents: 15_000,
        timeRateCents: 30_000,
        unitName: "hour",
      },
    );
    const { priceItemId: fabVariants } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "fab",
        variantName: "UP",
        kind: "time",
        setupFeeCents: 10_000,
        timeRateCents: 20_000,
        unitName: "hour",
      },
    );

    await expect(
      ctx.tHarley.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: ticketBase,
        amountCents: 1,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: ticketStudent,
        variantName: "Default",
      }),
    ).rejects.toThrow(/reserved/);
    // Duplicate variant name check.
    const { priceItemId: ticketVip } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "ticket",
        variantName: "VIP",
        kind: "flat",
        amountCents: 20_000,
      },
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: ticketVip,
        variantName: "Student",
      }),
    ).rejects.toThrow(/Duplicate price item/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: ticketBase,
        amountCents: -1,
      }),
    ).rejects.toThrow(/non-negative/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: ticketBase,
        setupFeeCents: 100,
      }),
    ).rejects.toThrow(/flat items do not use/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: fabBase,
        amountCents: 100,
      }),
    ).rejects.toThrow(/time items do not use/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: fabVariants,
        kind: "flat",
      }),
    ).rejects.toThrow(/kind must match/);
    const updated = await ctx.tMaker.mutation(
      api.catalog.priceBooks.updatePriceItem,
      {
        organizationId,
        priceItemId: ticketStudent,
        amountCents: 7_500,
        variantName: "Student Plus",
      },
    );
    expect(updated).toMatchObject({
      itemId: "ticket",
      variantName: "Student Plus",
      amountCents: 7_500,
      kind: "flat",
    });
    const updatedFab = await ctx.tMaker.mutation(
      api.catalog.priceBooks.updatePriceItem,
      {
        organizationId,
        priceItemId: fabBase,
        setupFeeCents: 12_000,
        timeRateCents: 25_000,
        unitName: "minute",
      },
    );
    expect(updatedFab).toMatchObject({
      setupFeeCents: 12_000,
      timeRateCents: 25_000,
      unitName: "minute",
    });

    // Cross-org update/delete rejected through price-book ownership check.
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId: otherOrg,
        priceItemId: ticketBase,
        amountCents: 1,
      }),
    ).rejects.toThrow(/not found in this organization/);

    // Base row with variants cannot be deleted; variant can.
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.deletePriceItem, {
        organizationId,
        priceItemId: ticketBase,
      }),
    ).rejects.toThrow(/Cannot delete the base price row/);
    await ctx.tMaker.mutation(api.catalog.priceBooks.deletePriceItem, {
      organizationId,
      priceItemId: ticketVip,
    });
    await ctx.tMaker.mutation(api.catalog.priceBooks.deletePriceItem, {
      organizationId,
      priceItemId: ticketStudent,
    });
    // Last remaining base row can now be deleted.
    await ctx.tMaker.mutation(api.catalog.priceBooks.deletePriceItem, {
      organizationId,
      priceItemId: ticketBase,
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.deletePriceItem, {
        organizationId,
        priceItemId: ticketBase,
      }),
    ).rejects.toThrow(/Price item not found/);
    await expect(
      ctx.tHarley.mutation(api.catalog.priceBooks.deletePriceItem, {
        organizationId,
        priceItemId: fabBase,
      }),
    ).rejects.toThrow(/insufficient-role/);

    const audits = await auditActions(ctx.t, organizationId);
    expect(audits.some((row) => row.action === "priceItem.updated")).toBe(true);
    expect(audits.some((row) => row.action === "priceItem.deleted")).toBe(true);
  });

  test("resource/material image claims + DTOs and organization isolation", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Catalog Image Lab");
    await bindHarley(ctx);
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const otherOrg = await createOrg(ctx, "Catalog Image Other");

    const r1 = await insertCleanFile(ctx.t, ctx.makerId, "res1.png");
    const r2 = await insertCleanFile(ctx.t, ctx.makerId, "res2.png");
    const m1 = await insertCleanFile(ctx.t, ctx.makerId, "mat1.png");
    const m2 = await insertCleanFile(ctx.t, ctx.makerId, "mat2.png");

    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Laser Cutter",
        category: "machine",
        type: "laser",
        description: "40W",
        quantityTotal: 1,
        imageFileIds: [r1.fileId],
      },
    );
    const claimedR1 = await ctx.t.run((c) =>
      c.db.get("fileRecords", r1.fileId),
    );
    expect(claimedR1).toMatchObject({
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: resourceId,
      organizationId,
    });
    const resourceDto = await ctx.tHarley.query(
      api.catalog.resources.getResource,
      { organizationId, resourceId },
    );
    expect(resourceDto).toMatchObject({
      _id: resourceId,
      name: "Laser Cutter",
    });
    expect(resourceDto).not.toHaveProperty("imageFileIds");
    expect(resourceDto.images).toHaveLength(1);
    expect(resourceDto.images[0]).toMatchObject({
      fileId: r1.fileId,
      originalName: "res1.png",
      mimeType: "image/png",
    });
    expect(resourceDto.images[0]).not.toHaveProperty("storageId");
    expect(typeof resourceDto.images[0]?.url).toBe("string");
    expect(resourceDto.imageUrls).toEqual([resourceDto.images[0]?.url]);

    await ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
      organizationId,
      resourceId,
      imageFileIds: [r2.fileId],
    });
    const afterReplace = await ctx.tMaker.query(
      api.catalog.resources.getResource,
      { organizationId, resourceId },
    );
    expect(afterReplace.images).toHaveLength(1);
    expect(afterReplace.images[0]?.fileId).toBe(r2.fileId);
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: r2.fileId,
      status: "flagged",
      categories: "violence",
    });
    const afterFlag = await ctx.tHarley.query(
      api.catalog.resources.getResource,
      { organizationId, resourceId },
    );
    expect(afterFlag.images).toEqual([]);
    expect(afterFlag.imageUrls).toEqual([]);

    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "PLA",
        category: "Filament",
        unit: "g",
        initialStockMilli: 4000,
        reorderThresholdMilli: 1000,
        unitPriceCents: 250,
        costPerUnitCents: 100,
        imageFileId: m1.fileId,
      },
    );
    const claimedM1 = await ctx.t.run((c) =>
      c.db.get("fileRecords", m1.fileId),
    );
    expect(claimedM1).toMatchObject({
      status: "claimed",
      claimedByType: "catalogMaterial",
      claimedById: materialId,
      organizationId,
    });
    const memberMaterial = await ctx.tHarley.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId },
    );
    expect(memberMaterial).toMatchObject({
      imageUrl: expect.any(String),
      image: {
        fileId: m1.fileId,
        url: expect.any(String),
      },
    });
    expect(memberMaterial.image).not.toHaveProperty("storageId");
    expect(memberMaterial).not.toHaveProperty("costPerUnitCents");
    expect(memberMaterial).not.toHaveProperty("currentStockMilli");
    const staffMaterial = await ctx.tMaker.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId },
    );
    expect(staffMaterial).toMatchObject({
      currentStockMilli: 4000,
      costPerUnitCents: 100,
    });

    await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
      organizationId,
      materialId,
      imageFileId: m2.fileId,
    });
    const updatedMaterial = await ctx.tMaker.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId },
    );
    expect(updatedMaterial.image?.fileId).toBe(m2.fileId);
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: m2.fileId,
      status: "flagged",
    });
    const flaggedMaterial = await ctx.tMaker.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId },
    );
    expect(flaggedMaterial.imageUrl).toBeNull();
    expect(flaggedMaterial.image).toBeNull();

    // Cross-org file claims are rejected.
    const otherOrgFile = await ctx.t.run(async (c) => {
      const storageId = await c.storage.store(
        new Blob(["other"], { type: "image/png" }),
      );
      const fileId = await c.db.insert("fileRecords", {
        organizationId: otherOrg,
        storageId,
        originalName: "other.png",
        mimeType: "image/png",
        status: "pending",
        moderationStatus: "clean",
        uploadedBy: ctx.makerId,
      });
      return { fileId, storageId };
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.createResource, {
        organizationId,
        name: "Cross Org Resource",
        category: "machine",
        type: "laser",
        description: "x",
        quantityTotal: 1,
        imageFileIds: [otherOrgFile.fileId],
      }),
    ).rejects.toThrow(/different organization/);
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
        organizationId,
        name: "Cross Org Mat",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
        imageFileId: otherOrgFile.fileId,
      }),
    ).rejects.toThrow(/different organization/);

    // Org isolation: resources/materials from another org are invisible.
    const { resourceId: otherResourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId: otherOrg,
        name: "Other Resource",
        category: "room",
        type: "space",
        description: "other",
        quantityTotal: 1,
      },
    );
    const { materialId: otherMaterialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId: otherOrg,
        name: "Other Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      },
    );
    await expect(
      ctx.tMaker.query(api.catalog.resources.getResource, {
        organizationId,
        resourceId: otherResourceId,
      }),
    ).rejects.toThrow(/not found in this organization/);
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId: otherResourceId,
        name: "Hijacked",
      }),
    ).rejects.toThrow(/not found in this organization/);
    await expect(
      ctx.tMaker.query(api.catalog.materials.getMaterial, {
        organizationId,
        materialId: otherMaterialId,
      }),
    ).rejects.toThrow(/not found in this organization/);
    await expect(
      ctx.tMaker.query(api.catalog.materials.listStockMovements, {
        organizationId,
        materialId: otherMaterialId,
      }),
    ).rejects.toThrow(/not found in this organization/);
    const resources = await ctx.tMaker.query(
      api.catalog.resources.listResources,
      {
        organizationId,
      },
    );
    expect(resources.map((row) => row._id)).toEqual([resourceId]);
    const materials = await ctx.tMaker.query(
      api.catalog.materials.listMaterials,
      {
        organizationId,
      },
    );
    expect(materials.map((row) => row._id)).toEqual([materialId]);
    await expect(
      ctx.tHarley.query(api.catalog.materials.listMaterials, {
        organizationId: otherOrg,
      }),
    ).rejects.toThrow(/Not a member/);
  });

  test("addPriceItem requires base rows, matching kinds, rejects extra kind fields and bad cents", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Price Validation Lab");
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Validation Book", currency: "PHP" },
    );

    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "orphan",
        variantName: "V",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/Base price item required/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        kind: "flat",
        amountCents: 100,
        setupFeeCents: 10,
      }),
    ).rejects.toThrow(/flat items do not use/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "fab",
        kind: "time",
        setupFeeCents: 100,
        timeRateCents: 50,
        unitName: "hour",
        amountCents: 10,
      }),
    ).rejects.toThrow(/time items do not use/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        kind: "flat",
        amountCents: -1,
      }),
    ).rejects.toThrow(/non-negative/);

    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 1000,
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        kind: "flat",
        amountCents: 1000,
      }),
    ).rejects.toThrow(/Duplicate price item/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        variantName: "Student",
        kind: "time",
        setupFeeCents: 100,
        timeRateCents: 50,
        unitName: "hour",
      }),
    ).rejects.toThrow(/kind must match/);

    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "fab",
      kind: "time",
      setupFeeCents: 1000,
      timeRateCents: 500,
      unitName: "hour",
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "fab",
        variantName: "FlatVariant",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/kind must match/);
    const validVariant = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "fab",
        variantName: "Fast",
        kind: "time",
        setupFeeCents: 800,
        timeRateCents: 400,
        unitName: "hour",
      },
    );
    expect(validVariant.priceItemId).toBeTruthy();
  });

  test("deleteResource/deleteMaterial block joins, booking references, and future occurrences", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Delete Guard Lab");
    const otherOrg = await createOrg(ctx, "Delete Guard Other");
    const start = nextMonday9am();

    const { priceBookId: flatBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Flat", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId: flatBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 1000,
    });
    const { priceBookId: timeBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Time", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId: timeBookId,
      itemId: "fab",
      kind: "time",
      setupFeeCents: 1000,
      timeRateCents: 600,
      unitName: "hour",
    });

    const makeResource = async (name: string) =>
      (
        await ctx.tMaker.mutation(api.catalog.resources.createResource, {
          organizationId,
          name,
          category: "room",
          type: "space",
          description: "x",
          quantityTotal: 1,
        })
      ).resourceId;
    const makeMaterial = async (name: string, stock = 5000) =>
      (
        await ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
          organizationId,
          name,
          category: "Filament",
          unit: "g",
          initialStockMilli: stock,
        })
      ).materialId;

    // Event type joins block deletion.
    const linkedResource = await makeResource("Linked Resource");
    const linkedMaterial = await makeMaterial("Linked Material");
    const { eventTypeId: linkedType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Linked Type",
        slug: "linked-type",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: flatBookId,
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId: linkedType,
      resourceIds: [linkedResource],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId: linkedType,
      materialIds: [linkedMaterial],
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: linkedResource,
      }),
    ).rejects.toThrow(/event type/);
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: linkedMaterial,
      }),
    ).rejects.toThrow(/event type/);
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId: linkedType,
      resourceIds: [],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId: linkedType,
      materialIds: [],
    });

    // Booking line resource/material references block deletion.
    const bookedResource = await makeResource("Booked Resource");
    const bookedMaterial = await makeMaterial("Booked Material");
    const { eventTypeId: fabType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Fabrication",
        slug: "fabrication",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: timeBookId,
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "service_job",
      eventTypeId: fabType,
      title: "Booked slot",
      description: "x",
      lines: [
        {
          itemId: "fab",
          startsAt: start,
          endsAt: start + HOUR,
          resourceId: bookedResource,
          materials: [{ materialId: bookedMaterial, quantityMilli: 1000 }],
        },
      ],
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: bookedResource,
      }),
    ).rejects.toThrow(/booking lines/);
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: bookedMaterial,
      }),
    ).rejects.toThrow(/booking materials/);

    // Future non-cancelled occurrence references block deletion.
    const occResource = await makeResource("Occurrence Resource");
    const occMaterial = await makeMaterial("Occurrence Material");
    const { eventTypeId: occType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Occurrence Type",
        slug: "occurrence-type",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: occType,
        startsAt: start + 2 * HOUR,
        endsAt: start + 3 * HOUR,
        resourceIds: [occResource],
        materialIds: [occMaterial],
      },
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: occResource,
      }),
    ).rejects.toThrow(/upcoming occurrences/);
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: occMaterial,
      }),
    ).rejects.toThrow(/upcoming occurrences/);
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId,
    });
    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId: occResource,
    });
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId: occMaterial,
    });

    // Cross-org joins referencing the same resource/material id do not block
    // deletion in this organization (org-scoped reference checks).
    const freeResource = await makeResource("Free Resource");
    const freeMaterial = await makeMaterial("Free Material");
    const { eventTypeId: otherType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: otherOrg,
        name: "Other Join Type",
        slug: "other-join-type",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    await ctx.t.run(async (c) => {
      await c.db.insert("eventTypeResources", {
        eventTypeId: otherType,
        resourceId: freeResource,
      });
      await c.db.insert("eventTypeMaterials", {
        eventTypeId: otherType,
        materialId: freeMaterial,
      });
    });
    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId: freeResource,
    });
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId: freeMaterial,
    });
  });
});
