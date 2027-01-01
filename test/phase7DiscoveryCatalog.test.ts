import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  auditActions,
  createEventType,
  createOrg,
  DAY_MS,
  getFile,
  HOUR_MS,
  insertCleanFile,
  nextMonday9am,
  setupOrg,
} from "./fixtures";
import { setupUsers, type TestActor } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Discovery/catalog fixtures create benign text content; text moderation is
// covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const createBook = async (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
) =>
  (
    await ctx.tMaker.mutation(api.catalog.priceBooks.createPriceBook, {
      organizationId,
      name,
      currency: "PHP",
    })
  ).priceBookId;

const addPriceItem = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  priceBookId: Id<"priceBooks">,
  item: {
    itemId: string;
    variantName?: string;
    kind: "flat" | "time";
    amountCents?: number;
    setupFeeCents?: number;
    timeRateCents?: number;
    unitName?: "minute" | "hour" | "day";
  },
) =>
  ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId,
    ...item,
  });

const updatePriceItem = (
  actor: TestActor,
  organizationId: Id<"organizations">,
  priceItemId: Id<"priceItems">,
  patch: {
    variantName?: string;
    kind?: "flat" | "time";
    amountCents?: number;
    setupFeeCents?: number;
    timeRateCents?: number;
    unitName?: "minute" | "hour" | "day";
  },
) =>
  actor.mutation(api.catalog.priceBooks.updatePriceItem, {
    organizationId,
    priceItemId,
    ...patch,
  });

const createResource = async (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  overrides: Partial<{
    category: string;
    type: string;
    description: string;
    quantityTotal: number;
    imageFileIds: Id<"fileRecords">[];
  }> = {},
) =>
  (
    await ctx.tMaker.mutation(api.catalog.resources.createResource, {
      organizationId,
      name,
      category: "room",
      type: "space",
      description: "x",
      quantityTotal: 1,
      ...overrides,
    })
  ).resourceId;

const createMaterial = async (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  overrides: Partial<{
    initialStockMilli: number;
    reorderThresholdMilli: number;
    unitPriceCents: number;
    costPerUnitCents: number;
    color: string;
    imageFileId: Id<"fileRecords">;
  }> = {},
) =>
  (
    await ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
      organizationId,
      name,
      category: "Filament",
      unit: "g",
      initialStockMilli: 5000,
      ...overrides,
    })
  ).materialId;

describe("Phase 7.2 public discovery + extended public DTOs", () => {
  test("default orgSlug, extended DTO pricing/images/materials/resources, privacy, admin slug detail", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Discovery Extended Lab");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const otherOrg = await createOrg(ctx, "Second Discovery Lab");

    const img = await insertCleanFile(ctx.t, ctx.makerId, "event.png");
    const sample = await insertCleanFile(ctx.t, ctx.makerId, "sample.png");
    const matImg = await insertCleanFile(ctx.t, ctx.makerId, "material.png");

    const flatBookId = await createBook(ctx, organizationId, "Workshop Book");
    await addPriceItem(ctx, organizationId, flatBookId, {
      itemId: "ticket",
      kind: "flat",
      amountCents: 12_000,
    });
    await addPriceItem(ctx, organizationId, flatBookId, {
      itemId: "ticket",
      variantName: "Student",
      kind: "flat",
      amountCents: 8_000,
    });
    const timeBookId = await createBook(ctx, organizationId, "Fab Book");
    await addPriceItem(ctx, organizationId, timeBookId, {
      itemId: "fab",
      kind: "time",
      setupFeeCents: 15_000,
      timeRateCents: 30_000,
      unitName: "hour",
    });
    await addPriceItem(ctx, organizationId, timeBookId, {
      itemId: "fab",
      variantName: "UP",
      kind: "time",
      setupFeeCents: 10_000,
      timeRateCents: 20_000,
      unitName: "hour",
    });

    const materialId = await createMaterial(ctx, organizationId, "PLA Blue", {
      reorderThresholdMilli: 1000,
      unitPriceCents: 250,
      costPerUnitCents: 100,
      color: "blue",
      imageFileId: matImg.fileId,
    });
    const resourceId = await createResource(
      ctx,
      organizationId,
      "Studio Room",
      { description: "Main studio", quantityTotal: 2 },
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

    await createEventType(ctx, organizationId, {
      name: "Beta Fabrication",
      slug: "beta-fabrication",
      description: "Cut things",
      durationMinutes: 90,
      capacity: 2,
      priceBookId: timeBookId,
      availability: "unavailable",
    });
    await createEventType(ctx, organizationId, {
      name: "Hidden Draft",
      slug: "hidden-draft",
      description: "Hidden",
      visibility: "private",
    });
    await createEventType(ctx, organizationId, {
      name: "Unlisted Offer",
      slug: "unlisted-offer",
      description: "Unlisted",
      visibility: "unlisted",
    });
    await createEventType(ctx, otherOrg, {
      name: "Other Org Event",
      slug: "other-org-event",
      description: "Other",
    });

    const publicOrg = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      {},
    );
    expect(publicOrg?.slug).toBe("discovery-extended-lab");
    const all = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      {},
    );
    expect(all.map((r) => r.slug)).toEqual([
      "alpha-workshop",
      "beta-fabrication",
    ]);
    const otherList = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "second-discovery-lab" },
    );
    expect(otherList.map((r) => r.slug)).toEqual(["other-org-event"]);

    const alpha = all.find((r) => r.slug === "alpha-workshop");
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
      pricing: {
        priceBookId: flatBookId,
        currency: "PHP",
        version: 1,
        primaryItemId: "ticket",
        kind: "WORKSHOP",
        amountCents: 12_000,
        variants: [{ name: "Student", amountCents: 8_000 }],
        items: [
          {
            itemId: "ticket",
            kind: "WORKSHOP",
            base: { amountCents: 12_000 },
            variants: [{ name: "Student", amountCents: 8_000 }],
          },
        ],
      },
      materials: [
        {
          _id: materialId,
          name: "PLA Blue",
          category: "Filament",
          unit: "g",
          unitPriceCents: 250,
          color: "blue",
          imageUrl: expect.any(String),
        },
      ],
      resources: [
        {
          _id: resourceId,
          name: "Studio Room",
          category: "room",
          type: "space",
          status: "available",
          description: "Main studio",
        },
      ],
    });
    expect(alpha.images).toHaveLength(1);
    expect(typeof alpha.images[0]).toBe("string");
    expect(alpha.images[0]).toMatch(/^https?:\/\//);
    expect(alpha.samples).toHaveLength(1);
    expect(typeof alpha.samples[0]).toBe("string");
    expect(JSON.stringify(alpha)).not.toMatch(
      /costPerUnitCents|currentStockMilli|organizationId|memberships|email|createdBy/,
    );
    expect(alpha.materials[0]).not.toHaveProperty("costPerUnitCents");
    expect(alpha.materials[0]).not.toHaveProperty("currentStockMilli");

    const beta = all.find((r) => r.slug === "beta-fabrication");
    if (!beta) throw new Error("beta missing");
    expect(beta).toMatchObject({
      kind: "FABRICATION",
      status: "Unavailable",
      pricing: {
        kind: "FABRICATION",
        primaryItemId: "fab",
        setupFeeCents: 15_000,
        timeRateCents: 30_000,
        unitName: "hour",
        variants: [
          { name: "UP", setupFeeCents: 10_000, timeRateCents: 20_000 },
        ],
      },
    });

    const adminDetail = await ctx.tMaker.query(
      api.events.eventTypes.getEventTypeBySlug,
      { organizationId, slug: "alpha-workshop" },
    );
    expect(adminDetail).toMatchObject({
      _id: workshopId,
      slug: "alpha-workshop",
      resourceIds: [resourceId],
      materialIds: [materialId],
      priceBook: {
        _id: flatBookId,
        name: "Workshop Book",
        currency: "PHP",
        version: 1,
        status: "active",
      },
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
    const triggerId = await createEventType(ctx, organizationId, {
      name: "A Truncated Materials",
      slug: "a-truncated-materials",
    });
    await createEventType(ctx, organizationId, {
      name: "B Healthy Materials",
      slug: "b-healthy-materials",
    });
    const materialId = await createMaterial(
      ctx,
      organizationId,
      "Sibling Material",
      { initialStockMilli: 1000 },
    );
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 501; index += 1) {
        await c.db.insert("eventTypeMaterials", {
          eventTypeId: triggerId,
          materialId,
        });
      }
    });

    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-sibling-cap-lab" },
    );
    expect(
      listed.find((r) => r.slug === "a-truncated-materials")?.truncated,
    ).toBe(true);
    expect(
      listed.find((r) => r.slug === "b-healthy-materials")?.truncated,
    ).toBe(false);
    expect(listed.filter((r) => r.truncated)).toHaveLength(1);
  });

  test("listPublicOccurrences filters visibility/future/cancelled and validates limit", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Occurrence Discovery Lab");
    const otherOrg = await createOrg(ctx, "Occurrence Other Lab");

    const publicType = await createEventType(ctx, organizationId, {
      name: "Public Single",
      slug: "public-single",
      description: "desc",
    });
    const unlistedType = await createEventType(ctx, organizationId, {
      name: "Unlisted Single",
      slug: "unlisted-single",
      description: "desc",
      visibility: "unlisted",
    });
    const privateType = await createEventType(ctx, organizationId, {
      name: "Private Single",
      slug: "private-single",
      description: "desc",
      visibility: "private",
    });
    const otherType = await createEventType(ctx, otherOrg, {
      name: "Other Single",
      slug: "other-single",
      description: "desc",
    });

    const start = nextMonday9am();
    const createSingle = (
      eventTypeId: Id<"eventTypes">,
      startsAt: number,
      org = organizationId,
    ) =>
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId: org,
        eventTypeId,
        startsAt,
        endsAt: startsAt + HOUR_MS,
      });

    const first = await createSingle(publicType, start);
    const second = await createSingle(publicType, start + DAY_MS);
    await createSingle(publicType, Date.now() - 2 * DAY_MS);
    const cancelled = await createSingle(publicType, start + 2 * DAY_MS);
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: cancelled.occurrenceId,
    });
    const unlistedOcc = await createSingle(unlistedType, start);
    await createSingle(privateType, start);
    await createSingle(otherType, start, otherOrg);

    await ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
      organizationId,
      occurrenceId: first.occurrenceId,
    });

    const listOccs = (
      args: Parameters<
        typeof ctx.t.query<
          typeof api.publishing.discovery.listPublicOccurrences
        >
      >[1] = {},
    ) => ctx.t.query(api.publishing.discovery.listPublicOccurrences, args);

    const listed = await listOccs();
    expect(listed.map((r) => r._id)).toEqual([
      first.occurrenceId,
      second.occurrenceId,
    ]);
    expect(listed[0]).toMatchObject({
      eventTypeId: publicType,
      startsAt: start,
      endsAt: start + HOUR_MS,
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

    const withCancelled = await listOccs({
      eventTypeId: publicType,
      includeCancelled: true,
    });
    expect(withCancelled.map((r) => r.status)).toEqual([
      "scheduled",
      "scheduled",
      "cancelled",
    ]);
    const withPast = await listOccs({
      eventTypeId: publicType,
      includePast: true,
    });
    expect(withPast).toHaveLength(3);
    expect(withPast[0]?.startsAt).toBeLessThan(Date.now());

    expect(
      (await listOccs({ eventTypeSlug: "unlisted-single" })).map((r) => r._id),
    ).toEqual([unlistedOcc.occurrenceId]);
    expect(
      await listOccs({
        eventTypeId: publicType,
        eventTypeSlug: "public-single",
      }),
    ).toHaveLength(2);
    expect(
      (await listOccs({ orgSlug: "occurrence-discovery-lab", limit: 1 })).map(
        (r) => r._id,
      ),
    ).toEqual([first.occurrenceId]);

    for (const emptyArgs of [
      { eventTypeSlug: "private-single" },
      { eventTypeId: privateType },
      { eventTypeId: otherType, orgSlug: "occurrence-discovery-lab" },
      { eventTypeId: publicType, eventTypeSlug: "wrong-slug" },
      { orgSlug: "missing-org" },
    ]) {
      expect(await listOccs(emptyArgs)).toEqual([]);
    }
    for (const badLimit of [0, 201, 1.5]) {
      await expect(listOccs({ limit: badLimit })).rejects.toThrow(/limit/);
    }
  });
});

describe("Phase 7.2 catalog price item + resource/material coverage", () => {
  test("price item update/delete validation, duplicate/base-row guards, audit, org isolation", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Price Ops Lab");
    const otherOrg = await createOrg(ctx, "Price Ops Other");

    const priceBookId = await createBook(ctx, organizationId, "Main");
    const { priceItemId: ticketBase } = await addPriceItem(
      ctx,
      organizationId,
      priceBookId,
      { itemId: "ticket", kind: "flat", amountCents: 10_000 },
    );
    const { priceItemId: ticketStudent } = await addPriceItem(
      ctx,
      organizationId,
      priceBookId,
      {
        itemId: "ticket",
        variantName: "Student",
        kind: "flat",
        amountCents: 8_000,
      },
    );
    const { priceItemId: fabBase } = await addPriceItem(
      ctx,
      organizationId,
      priceBookId,
      {
        itemId: "fab",
        kind: "time",
        setupFeeCents: 15_000,
        timeRateCents: 30_000,
        unitName: "hour",
      },
    );
    const { priceItemId: fabVariants } = await addPriceItem(
      ctx,
      organizationId,
      priceBookId,
      {
        itemId: "fab",
        variantName: "UP",
        kind: "time",
        setupFeeCents: 10_000,
        timeRateCents: 20_000,
        unitName: "hour",
      },
    );
    const { priceItemId: ticketVip } = await addPriceItem(
      ctx,
      organizationId,
      priceBookId,
      {
        itemId: "ticket",
        variantName: "VIP",
        kind: "flat",
        amountCents: 20_000,
      },
    );

    for (const [actor, org, itemId, patch, pattern] of [
      [
        ctx.tHarley,
        organizationId,
        ticketBase,
        { amountCents: 1 },
        /insufficient-role/,
      ],
      [
        ctx.tMaker,
        organizationId,
        ticketStudent,
        { variantName: "Default" },
        /reserved/,
      ],
      [
        ctx.tMaker,
        organizationId,
        ticketVip,
        { variantName: "Student" },
        /Duplicate price item/,
      ],
      [
        ctx.tMaker,
        organizationId,
        ticketBase,
        { amountCents: -1 },
        /non-negative/,
      ],
      [
        ctx.tMaker,
        organizationId,
        ticketBase,
        { setupFeeCents: 100 },
        /flat items do not use/,
      ],
      [
        ctx.tMaker,
        organizationId,
        fabBase,
        { amountCents: 100 },
        /time items do not use/,
      ],
      [
        ctx.tMaker,
        organizationId,
        fabVariants,
        { kind: "flat" as const },
        /kind must match/,
      ],
      [
        ctx.tMaker,
        otherOrg,
        ticketBase,
        { amountCents: 1 },
        /not found in this organization/,
      ],
    ] as const) {
      await expect(updatePriceItem(actor, org, itemId, patch)).rejects.toThrow(
        pattern,
      );
    }

    expect(
      await updatePriceItem(ctx.tMaker, organizationId, ticketStudent, {
        amountCents: 7_500,
        variantName: "Student Plus",
      }),
    ).toMatchObject({
      itemId: "ticket",
      variantName: "Student Plus",
      amountCents: 7_500,
      kind: "flat",
    });
    expect(
      await updatePriceItem(ctx.tMaker, organizationId, fabBase, {
        setupFeeCents: 12_000,
        timeRateCents: 25_000,
        unitName: "minute",
      }),
    ).toMatchObject({
      setupFeeCents: 12_000,
      timeRateCents: 25_000,
      unitName: "minute",
    });

    const del = (actor: TestActor, priceItemId: Id<"priceItems">) =>
      actor.mutation(api.catalog.priceBooks.deletePriceItem, {
        organizationId,
        priceItemId,
      });
    await expect(del(ctx.tMaker, ticketBase)).rejects.toThrow(
      /Cannot delete the base price row/,
    );
    await del(ctx.tMaker, ticketVip);
    await del(ctx.tMaker, ticketStudent);
    await del(ctx.tMaker, ticketBase);
    await expect(del(ctx.tMaker, ticketBase)).rejects.toThrow(
      /Price item not found/,
    );
    await expect(del(ctx.tHarley, fabBase)).rejects.toThrow(
      /insufficient-role/,
    );

    const audits = await auditActions(ctx.t, organizationId);
    expect(audits.some((r) => r.action === "priceItem.updated")).toBe(true);
    expect(audits.some((r) => r.action === "priceItem.deleted")).toBe(true);
  });

  test("resource/material image claims + DTOs and organization isolation", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Catalog Image Lab");
    const otherOrg = await createOrg(ctx, "Catalog Image Other");

    const r1 = await insertCleanFile(ctx.t, ctx.makerId, "res1.png");
    const r2 = await insertCleanFile(ctx.t, ctx.makerId, "res2.png");
    const m1 = await insertCleanFile(ctx.t, ctx.makerId, "mat1.png");
    const m2 = await insertCleanFile(ctx.t, ctx.makerId, "mat2.png");

    const resourceId = await createResource(
      ctx,
      organizationId,
      "Laser Cutter",
      {
        category: "machine",
        type: "laser",
        description: "40W",
        imageFileIds: [r1.fileId],
      },
    );
    expect(await getFile(ctx.t, r1.fileId)).toMatchObject({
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
      status: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: r2.fileId,
      status: "flagged",
      categories: "violence",
    });
    expect(
      await ctx.tHarley.query(api.catalog.resources.getResource, {
        organizationId,
        resourceId,
      }),
    ).toMatchObject({ images: [], imageUrls: [] });

    const materialId = await createMaterial(ctx, organizationId, "PLA", {
      initialStockMilli: 4000,
      reorderThresholdMilli: 1000,
      unitPriceCents: 250,
      costPerUnitCents: 100,
      imageFileId: m1.fileId,
    });
    expect(await getFile(ctx.t, m1.fileId)).toMatchObject({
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
      image: { fileId: m1.fileId, url: expect.any(String) },
    });
    expect(memberMaterial.image).not.toHaveProperty("storageId");
    expect(memberMaterial).not.toHaveProperty("costPerUnitCents");
    expect(memberMaterial).not.toHaveProperty("currentStockMilli");
    expect(
      await ctx.tMaker.query(api.catalog.materials.getMaterial, {
        organizationId,
        materialId,
      }),
    ).toMatchObject({ currentStockMilli: 4000, costPerUnitCents: 100 });

    await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
      organizationId,
      materialId,
      imageFileId: m2.fileId,
    });
    expect(
      (
        await ctx.tMaker.query(api.catalog.materials.getMaterial, {
          organizationId,
          materialId,
        })
      ).image?.fileId,
    ).toBe(m2.fileId);
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: m2.fileId,
      status: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: m2.fileId,
      status: "flagged",
    });
    expect(
      await ctx.tMaker.query(api.catalog.materials.getMaterial, {
        organizationId,
        materialId,
      }),
    ).toMatchObject({ imageUrl: null, image: null });

    const otherOrgFile = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "other.png",
      { organizationId: otherOrg },
    );
    await expect(
      createResource(ctx, organizationId, "Cross Org Resource", {
        category: "machine",
        type: "laser",
        imageFileIds: [otherOrgFile.fileId],
      }),
    ).rejects.toThrow(/different organization/);
    await expect(
      createMaterial(ctx, organizationId, "Cross Org Mat", {
        initialStockMilli: 1000,
        imageFileId: otherOrgFile.fileId,
      }),
    ).rejects.toThrow(/different organization/);

    const otherResourceId = await createResource(
      ctx,
      otherOrg,
      "Other Resource",
      { description: "other" },
    );
    const otherMaterialId = await createMaterial(
      ctx,
      otherOrg,
      "Other Material",
      { initialStockMilli: 1000 },
    );
    for (const p of [
      ctx.tMaker.query(api.catalog.resources.getResource, {
        organizationId,
        resourceId: otherResourceId,
      }),
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId: otherResourceId,
        name: "Hijacked",
      }),
      ctx.tMaker.query(api.catalog.materials.getMaterial, {
        organizationId,
        materialId: otherMaterialId,
      }),
      ctx.tMaker.query(api.catalog.materials.listStockMovements, {
        organizationId,
        materialId: otherMaterialId,
      }),
    ]) {
      await expect(p).rejects.toThrow(/not found in this organization/);
    }
    expect(
      (
        await ctx.tMaker.query(api.catalog.resources.listResources, {
          organizationId,
        })
      ).map((r) => r._id),
    ).toEqual([resourceId]);
    expect(
      (
        await ctx.tMaker.query(api.catalog.materials.listMaterials, {
          organizationId,
        })
      ).map((r) => r._id),
    ).toEqual([materialId]);
    await expect(
      ctx.tHarley.query(api.catalog.materials.listMaterials, {
        organizationId: otherOrg,
      }),
    ).rejects.toThrow(/Not a member/);
  });

  test("addPriceItem requires base rows, matching kinds, rejects extra kind fields and bad cents", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Price Validation Lab");
    const priceBookId = await createBook(
      ctx,
      organizationId,
      "Validation Book",
    );

    const invalidCases = [
      [
        {
          itemId: "orphan",
          variantName: "V",
          kind: "flat" as const,
          amountCents: 100,
        },
        /Base price item required/,
      ],
      [
        {
          itemId: "ticket",
          kind: "flat" as const,
          amountCents: 100,
          setupFeeCents: 10,
        },
        /flat items do not use/,
      ],
      [
        {
          itemId: "fab",
          kind: "time" as const,
          setupFeeCents: 100,
          timeRateCents: 50,
          unitName: "hour",
          amountCents: 10,
        },
        /time items do not use/,
      ],
      [
        { itemId: "ticket", kind: "flat" as const, amountCents: -1 },
        /non-negative/,
      ],
    ] as const;
    for (const [item, pattern] of invalidCases) {
      await expect(
        addPriceItem(ctx, organizationId, priceBookId, item),
      ).rejects.toThrow(pattern);
    }

    await addPriceItem(ctx, organizationId, priceBookId, {
      itemId: "ticket",
      kind: "flat",
      amountCents: 1000,
    });
    await expect(
      addPriceItem(ctx, organizationId, priceBookId, {
        itemId: "ticket",
        kind: "flat",
        amountCents: 1000,
      }),
    ).rejects.toThrow(/Duplicate price item/);
    await expect(
      addPriceItem(ctx, organizationId, priceBookId, {
        itemId: "ticket",
        variantName: "Student",
        kind: "time",
        setupFeeCents: 100,
        timeRateCents: 50,
        unitName: "hour",
      }),
    ).rejects.toThrow(/kind must match/);

    await addPriceItem(ctx, organizationId, priceBookId, {
      itemId: "fab",
      kind: "time",
      setupFeeCents: 1000,
      timeRateCents: 500,
      unitName: "hour",
    });
    await expect(
      addPriceItem(ctx, organizationId, priceBookId, {
        itemId: "fab",
        variantName: "FlatVariant",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/kind must match/);
    const validVariant = await addPriceItem(ctx, organizationId, priceBookId, {
      itemId: "fab",
      variantName: "Fast",
      kind: "time",
      setupFeeCents: 800,
      timeRateCents: 400,
      unitName: "hour",
    });
    expect(validVariant.priceItemId).toBeTruthy();
  });

  test("deleteResource/deleteMaterial block joins, booking references, and future occurrences", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Delete Guard Lab");
    const otherOrg = await createOrg(ctx, "Delete Guard Other");
    const start = nextMonday9am();

    const flatBookId = await createBook(ctx, organizationId, "Flat");
    await addPriceItem(ctx, organizationId, flatBookId, {
      itemId: "ticket",
      kind: "flat",
      amountCents: 1000,
    });
    const timeBookId = await createBook(ctx, organizationId, "Time");
    await addPriceItem(ctx, organizationId, timeBookId, {
      itemId: "fab",
      kind: "time",
      setupFeeCents: 1000,
      timeRateCents: 600,
      unitName: "hour",
    });

    const delRes = (resourceId: Id<"catalogResources">) =>
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId,
      });
    const delMat = (materialId: Id<"catalogMaterials">) =>
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId,
      });

    const linkedResource = await createResource(
      ctx,
      organizationId,
      "Linked Resource",
    );
    const linkedMaterial = await createMaterial(
      ctx,
      organizationId,
      "Linked Material",
    );
    const linkedType = await createEventType(ctx, organizationId, {
      name: "Linked Type",
      slug: "linked-type",
      priceBookId: flatBookId,
    });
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
    await expect(delRes(linkedResource)).rejects.toThrow(/event type/);
    await expect(delMat(linkedMaterial)).rejects.toThrow(/event type/);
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

    const bookedResource = await createResource(
      ctx,
      organizationId,
      "Booked Resource",
    );
    const bookedMaterial = await createMaterial(
      ctx,
      organizationId,
      "Booked Material",
    );
    const fabType = await createEventType(ctx, organizationId, {
      name: "Fabrication",
      slug: "fabrication",
      priceBookId: timeBookId,
    });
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
          endsAt: start + HOUR_MS,
          resourceId: bookedResource,
          materials: [{ materialId: bookedMaterial, quantityMilli: 1000 }],
        },
      ],
    });
    await expect(delRes(bookedResource)).rejects.toThrow(/booking lines/);
    await expect(delMat(bookedMaterial)).rejects.toThrow(/booking materials/);

    const occResource = await createResource(
      ctx,
      organizationId,
      "Occurrence Resource",
    );
    const occMaterial = await createMaterial(
      ctx,
      organizationId,
      "Occurrence Material",
    );
    const occType = await createEventType(ctx, organizationId, {
      name: "Occurrence Type",
      slug: "occurrence-type",
    });
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: occType,
        startsAt: start + 2 * HOUR_MS,
        endsAt: start + 3 * HOUR_MS,
        resourceIds: [occResource],
        materialIds: [occMaterial],
      },
    );
    await expect(delRes(occResource)).rejects.toThrow(/upcoming occurrences/);
    await expect(delMat(occMaterial)).rejects.toThrow(/upcoming occurrences/);
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId,
    });
    await delRes(occResource);
    await delMat(occMaterial);

    const freeResource = await createResource(
      ctx,
      organizationId,
      "Free Resource",
    );
    const freeMaterial = await createMaterial(
      ctx,
      organizationId,
      "Free Material",
    );
    const otherType = await createEventType(ctx, otherOrg, {
      name: "Other Join Type",
      slug: "other-join-type",
    });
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
    await delRes(freeResource);
    await delMat(freeMaterial);
  });
});
