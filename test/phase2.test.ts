import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  createEventType,
  createOrg,
  DAY_MS,
  getFile,
  HOUR_MS,
  nextMonday9am,
  profileIdBySubject,
  setupOrg,
  storeBlob,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers, type TestActor } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Phase 2 events/catalog fixtures create benign text content; text moderation
// is covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function setupSeriesOcc(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  opts: Partial<Parameters<typeof createEventType>[2]> & {
    firstStart?: number;
  } = {},
) {
  const { firstStart = nextMonday9am(), ...typeOpts } = opts;
  const eventTypeId = await createEventType(ctx, organizationId, typeOpts);
  const { seriesId } = await ctx.tMaker.mutation(
    api.events.occurrences.createEventSeries,
    {
      organizationId,
      eventTypeId,
      firstStartTime: firstStart,
      firstEndTime: firstStart + HOUR_MS,
    },
  );
  const occ = (
    await ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
      organizationId,
      seriesId,
    })
  )[0];
  if (!occ) throw new Error("occurrence missing");
  return { eventTypeId, seriesId, occ };
}

const register = (
  actor: TestActor,
  organizationId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
  formResponses?: string,
) =>
  actor.mutation(api.events.registrations.registerForOccurrence, {
    organizationId,
    occurrenceId,
    ...(formResponses !== undefined ? { formResponses } : {}),
  });

const listSeriesOccs = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  seriesId: Id<"eventSeries">,
) =>
  ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
    organizationId,
    seriesId,
  });

const trackPng = async (
  ctx: Ctx,
  actor: TestActor,
  originalName: string,
  content: string,
) => {
  const storageId = await storeBlob(ctx.t, content, "image/png");
  const tracked = await actor.action(api.filesGateway.actions.trackUpload, {
    originalName,
    upload: storageId,
    size: content.length,
    type: "image/png",
  });
  return { fileId: tracked.fileId as Id<"fileRecords">, storageId };
};

describe("Phase 2 events: types, series, occurrences", () => {
  test("weekly series materializes Mon/Wed occurrences; resource conflicts reported", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Phase 2 Lab");
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.mutations.createResource,
      {
        organizationId,
        name: "Room A",
        category: "room",
        type: "space",
        description: "Main room",
        quantityTotal: 1,
      },
    );
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Pottery",
      slug: "pottery",
      description: "Weekly pottery",
      durationMinutes: 120,
      capacity: 10,
      recurrenceFreq: "weekly",
      recurrenceInterval: 1,
      byWeekday: [1, 3],
      recurrenceCount: 4,
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [resourceId],
    });

    const firstStart = nextMonday9am();
    const seriesArgs = {
      organizationId,
      eventTypeId,
      firstStartTime: firstStart,
      firstEndTime: firstStart + 2 * HOUR_MS,
    };
    const series = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      seriesArgs,
    );
    expect(series.inserted).toBe(4);
    expect(series.conflicts).toEqual([]);

    const occurrences = await listSeriesOccs(
      ctx,
      organizationId,
      series.seriesId,
    );
    expect(occurrences).toHaveLength(4);
    for (const o of occurrences) {
      expect(o).toMatchObject({ status: "scheduled", remainingCapacity: 10 });
    }

    const second = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      seriesArgs,
    );
    expect(second.inserted).toBe(0);
    expect(second.conflicts.length).toBeGreaterThan(0);
  });

  test("registrations: capacity, waitlist promotion, duplicate guard", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Phase 2 Lab");
    const { occ } = await setupSeriesOcc(ctx, organizationId, {
      name: "Tiny Workshop",
      slug: "tiny",
      description: "One seat",
      capacity: 1,
    });

    const first = await register(ctx.tHarley, organizationId, occ._id);
    expect(first.status).toBe("registered");
    await expect(
      register(ctx.tHarley, organizationId, occ._id),
    ).rejects.toThrow(/already has an active registration/);

    const second = await register(ctx.tMaker, organizationId, occ._id);
    expect(second.status).toBe("waitlisted");

    const cancelled = await ctx.tHarley.mutation(
      api.events.registrations.cancelRegistration,
      { organizationId, registrationId: first.registrationId },
    );
    expect(cancelled.promotedRegistrationId).toBe(second.registrationId);

    const mine = await ctx.tMaker.query(
      api.events.registrations.getMyRegistrations,
      {},
    );
    expect(mine[0]?.status).toBe("registered");
  });

  test("noShow frees the seat and promotes the waitlist; checked-in cannot cancel", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Phase 2 Lab");
    const { seriesId, occ } = await setupSeriesOcc(ctx, organizationId, {
      name: "One Seat NoShow",
      slug: "one-seat-noshow",
      description: "One seat",
      capacity: 1,
    });

    const first = await register(ctx.tHarley, organizationId, occ._id);
    const second = await register(ctx.tMaker, organizationId, occ._id);
    expect(first.status).toBe("registered");
    expect(second.status).toBe("waitlisted");

    await ctx.tMaker.mutation(api.events.registrations.markNoShowRegistration, {
      organizationId,
      registrationId: first.registrationId,
    });

    const regs = await ctx.tMaker.query(
      api.events.registrations.listRegistrationsForOccurrence,
      { organizationId, occurrenceId: occ._id },
    );
    const byId = new Map(regs.map((r) => [r._id, r.status]));
    expect(byId.get(first.registrationId)).toBe("noShow");
    expect(byId.get(second.registrationId)).toBe("registered");

    expect(
      (await listSeriesOccs(ctx, organizationId, seriesId))[0]?.registeredCount,
    ).toBe(1);

    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: second.registrationId,
    });
    await expect(
      ctx.tMaker.mutation(api.events.registrations.cancelRegistration, {
        organizationId,
        registrationId: second.registrationId,
      }),
    ).rejects.toThrow(/Cannot cancel a registration/);
  });

  test("form validation, check-in flow, occurrence cancellation", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Phase 2 Lab");
    const { seriesId, occ } = await setupSeriesOcc(ctx, organizationId, {
      name: "Meal Workshop",
      slug: "meal",
      description: "Pick a meal",
      formFields: [
        {
          key: "meal",
          label: "Meal",
          type: "select",
          required: true,
          options: ["veg", "meat"],
        },
      ],
    });

    await expect(
      register(ctx.tHarley, organizationId, occ._id),
    ).rejects.toThrow(/Invalid registration form/);

    const reg = await register(
      ctx.tHarley,
      organizationId,
      occ._id,
      JSON.stringify({ meal: "veg" }),
    );
    expect(reg.status).toBe("registered");

    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: reg.registrationId,
    });
    await ctx.tMaker.mutation(
      api.events.registrations.markAttendedRegistration,
      { organizationId, registrationId: reg.registrationId },
    );
    await expect(
      ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
        organizationId,
        registrationId: reg.registrationId,
      }),
    ).rejects.toThrow(/Cannot move registration/);

    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: occ._id,
    });
    expect(
      (await listSeriesOccs(ctx, organizationId, seriesId))[0]?.status,
    ).toBe("cancelled");
  });
});

describe("Phase 2 catalog: resources, materials, pricing", () => {
  test("materials ledger: derived status, insufficient-stock guard, staff-only cost visibility", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Phase 2 Lab");

    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.mutations.createMaterial,
      {
        organizationId,
        name: "PLA Filament",
        category: "Filament",
        unit: "grams",
        initialStockMilli: 5000,
        reorderThresholdMilli: 1000,
        unitPriceCents: 250,
        costPerUnitCents: 100,
      },
    );

    expect(
      await ctx.tMaker.query(api.catalog.queries.getMaterial, {
        organizationId,
        materialId,
      }),
    ).toMatchObject({
      currentStockMilli: 5000,
      costPerUnitCents: 100,
      status: "IN_STOCK",
    });

    const memberView = await ctx.tHarley.query(
      api.catalog.queries.getMaterial,
      { organizationId, materialId },
    );
    expect(memberView.status).toBe("IN_STOCK");
    expect("costPerUnitCents" in memberView).toBe(false);
    expect("currentStockMilli" in memberView).toBe(false);

    await expect(
      ctx.tMaker.mutation(api.catalog.mutations.adjustStock, {
        organizationId,
        materialId,
        deltaMilli: -6000,
        reason: "usage",
      }),
    ).rejects.toThrow(/Insufficient stock/);

    await ctx.tMaker.mutation(api.catalog.mutations.adjustStock, {
      organizationId,
      materialId,
      deltaMilli: -4500,
      reason: "usage",
    });
    expect(
      await ctx.tMaker.query(api.catalog.queries.getMaterial, {
        organizationId,
        materialId,
      }),
    ).toMatchObject({ currentStockMilli: 500, status: "LOW_STOCK" });

    const movements = await ctx.tMaker.query(
      api.catalog.queries.listStockMovements,
      { organizationId, materialId },
    );
    expect(movements).toHaveLength(2);
  });

  test("price book quoting through the kernel: tax, discount, deposit, materials", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Phase 2 Lab");

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.mutations.createPriceBook,
      { organizationId, name: "Main", currency: "PHP" },
    );
    for (const item of [
      { itemId: "ticket", kind: "flat" as const, amountCents: 10_000 },
      {
        itemId: "fab",
        kind: "time" as const,
        setupFeeCents: 15_000,
        timeRateCents: 30_000,
        unitName: "hour" as const,
      },
      {
        itemId: "fab",
        variantName: "UP",
        kind: "time" as const,
        setupFeeCents: 10_000,
        timeRateCents: 20_000,
        unitName: "hour" as const,
      },
    ]) {
      await ctx.tMaker.mutation(api.catalog.mutations.addPriceItem, {
        organizationId,
        priceBookId,
        ...item,
      });
    }

    const quote = await ctx.tMaker.query(api.catalog.queries.quote, {
      organizationId,
      priceBookId,
      selections: [
        { itemId: "ticket", quantity: 2 },
        {
          itemId: "fab",
          variant: "UP",
          durationMinutes: 90,
          materials: [{ unitPriceCents: 333, quantityMilli: 1500 }],
        },
      ],
      discountBp: 1000,
      depositBp: 5000,
      taxRateBp: 1200,
    });
    expect(quote).toMatchObject({
      subtotalCents: 60_500,
      discountCents: 6050,
      netCents: 54_450,
      taxCents: 6534,
      totalCents: 60_984,
      depositCents: 30_492,
      balanceDueCents: 30_492,
      exponent: 2,
    });
  });
});

describe("Phase 2 files gateway", () => {
  test("track -> moderate-set -> claim ownership/idempotency -> flagged blocks URL", async () => {
    const ctx = await setupUsers();
    const { fileId, storageId } = await trackPng(
      ctx,
      ctx.tHarley,
      "hello.png",
      "hello",
    );
    const record: Doc<"fileRecords"> | null = await getFile(ctx.t, fileId);
    expect(record?.status).toBe("pending");
    expect(["pending", "skipped"]).toContain(record?.moderationStatus);

    await ctx.t.mutation(internal.filesGateway.mutations.setFileModeration, {
      fileId,
      status: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.mutations.setFileModeration, {
      fileId,
      status: "clean",
    });

    const harleyId = await profileIdBySubject(ctx.t, "1");
    const claim = (
      actorProfileId: Id<"userProfile">,
      claimedByType: "catalogResource" | "catalogMaterial" = "catalogResource",
      claimedById = "some-resource",
    ) =>
      ctx.t.mutation(internal.filesGateway.mutations.claimFilesInternal, {
        storageIds: [storageId],
        claimedByType,
        claimedById,
        actorProfileId,
      });

    await expect(claim(ctx.makerId)).rejects.toThrow(/did not upload/);
    await claim(harleyId);
    await claim(harleyId);
    await expect(claim(harleyId, "catalogMaterial", "other")).rejects.toThrow(
      /already been claimed/,
    );

    const url = await ctx.tHarley.query(api.filesGateway.queries.getFileUrl, {
      fileId,
    });
    expect(typeof url).toBe("string");

    await ctx.t.mutation(internal.filesGateway.mutations.setFileModeration, {
      fileId,
      status: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.mutations.setFileModeration, {
      fileId,
      status: "flagged",
      categories: "violence",
    });
    await expect(
      ctx.tHarley.query(api.filesGateway.queries.getFileUrl, { fileId }),
    ).rejects.toThrow(/content policies/);
    await flushScheduledFunctions(ctx.t);
  });

  test("purge removes pending records past grace only", async () => {
    const ctx = await setupUsers();
    const { fileId } = await trackPng(ctx, ctx.tHarley, "junk.png", "junk");
    expect(
      (
        await ctx.t.mutation(
          internal.filesGateway.mutations.purgeOrphanedFiles,
          {},
        )
      ).purged,
    ).toBe(0);

    await new Promise((r) => setTimeout(r, 5));
    expect(
      (
        await ctx.t.mutation(
          internal.filesGateway.mutations.purgeOrphanedFiles,
          {
            graceMs: 0,
          },
        )
      ).purged,
    ).toBe(1);
    expect(await getFile(ctx.t, fileId)).toBeNull();
  });
});

describe("Phase 2 review regressions", () => {
  test("duplicate guard survives cancel + re-register cycle", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Phase 2 Lab");
    const { occ } = await setupSeriesOcc(ctx, organizationId, {
      name: "Dup Guard",
      slug: "dup-guard",
    });

    const first = await register(ctx.tHarley, organizationId, occ._id);
    await ctx.tHarley.mutation(api.events.registrations.cancelRegistration, {
      organizationId,
      registrationId: first.registrationId,
    });
    const secondReg = await register(ctx.tHarley, organizationId, occ._id);
    expect(secondReg.status).toBe("registered");
    await expect(
      register(ctx.tHarley, organizationId, occ._id),
    ).rejects.toThrow(/already has an active registration/);
  });

  test("noShow frees the seat and promotes waitlist; counter stays exact", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Phase 2 Lab");
    const { seriesId, occ } = await setupSeriesOcc(ctx, organizationId, {
      name: "NoShow Lab",
      slug: "noshow",
      capacity: 1,
    });

    const first = await register(ctx.tHarley, organizationId, occ._id);
    const second = await register(ctx.tMaker, organizationId, occ._id);
    expect(second.status).toBe("waitlisted");

    await ctx.tMaker.mutation(api.events.registrations.markNoShowRegistration, {
      organizationId,
      registrationId: first.registrationId,
    });
    const mine = await ctx.tMaker.query(
      api.events.registrations.getMyRegistrations,
      {},
    );
    expect(mine[0]?.status).toBe("registered");
    const after = await listSeriesOccs(ctx, organizationId, seriesId);
    expect(after[0]).toMatchObject({
      registeredCount: 1,
      remainingCapacity: 0,
    });
  });

  test("private types hidden from members; archived type blocks registration and cancels future", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Phase 2 Lab");
    const { eventTypeId, seriesId, occ } = await setupSeriesOcc(
      ctx,
      organizationId,
      { name: "Secret", slug: "secret", visibility: "private" },
    );

    const memberTypes = await ctx.tHarley.query(
      api.events.eventTypes.listEventTypes,
      { organizationId },
    );
    expect(memberTypes.some((t) => t._id === eventTypeId)).toBe(false);
    const staffTypes = await ctx.tMaker.query(
      api.events.eventTypes.listEventTypes,
      { organizationId },
    );
    expect(staffTypes.some((t) => t._id === eventTypeId)).toBe(true);

    await expect(
      register(ctx.tHarley, organizationId, occ._id),
    ).rejects.toThrow(/private/);

    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId,
    });
    expect(
      (await listSeriesOccs(ctx, organizationId, seriesId))[0]?.status,
    ).toBe("cancelled");
  });

  test("anchor must match recurrence and be in the future; null JSON form rejected cleanly", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Phase 2 Lab");
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Anchored",
      slug: "anchored",
      recurrenceFreq: "weekly",
      recurrenceInterval: 1,
      byWeekday: [3],
      formFields: [
        {
          key: "meal",
          label: "Meal",
          type: "select",
          required: true,
          options: ["veg"],
        },
      ],
    });
    const monday = nextMonday9am();
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createEventSeries, {
        organizationId,
        eventTypeId,
        firstStartTime: monday,
        firstEndTime: monday + HOUR_MS,
      }),
    ).rejects.toThrow(/does not match the recurrence/);

    const wednesday = monday + 2 * DAY_MS;
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: wednesday,
        firstEndTime: wednesday + HOUR_MS,
      },
    );
    const occ = (await listSeriesOccs(ctx, organizationId, seriesId))[0];
    if (!occ) throw new Error("occurrence missing");
    await expect(
      register(ctx.tHarley, organizationId, occ._id, "null"),
    ).rejects.toThrow(/Invalid registration form|JSON object/);
  });

  test("quote commercial terms are staff-only; negative material prices rejected", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Phase 2 Lab");

    await expect(
      ctx.tMaker.mutation(api.catalog.mutations.createMaterial, {
        organizationId,
        name: "Bad Price",
        category: "x",
        unit: "pcs",
        initialStockMilli: 100,
        unitPriceCents: -5,
      }),
    ).rejects.toThrow(/unitPriceCents/);

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.mutations.createPriceBook,
      { organizationId, name: "Terms", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.mutations.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    await expect(
      ctx.tHarley.query(api.catalog.queries.quote, {
        organizationId,
        priceBookId,
        selections: [{ itemId: "ticket" }],
        discountBp: 10_000,
      }),
    ).rejects.toThrow(/staff/);
    const memberQuote = await ctx.tHarley.query(api.catalog.queries.quote, {
      organizationId,
      priceBookId,
      selections: [{ itemId: "ticket" }],
    });
    expect(memberQuote.totalCents).toBe(10_000);
  });

  test("duplicate trackUpload returns existing record for owner, rejects others", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx.t, "x", "image/png");
    const upload = {
      originalName: "x.png",
      upload: storageId,
      size: 1,
      type: "image/png",
    };
    const first = await ctx.tHarley.action(
      api.filesGateway.actions.trackUpload,
      upload,
    );
    const again = await ctx.tHarley.action(
      api.filesGateway.actions.trackUpload,
      upload,
    );
    expect(again.fileId).toBe(first.fileId);
    await expect(
      ctx.tMaker.action(api.filesGateway.actions.trackUpload, upload),
    ).rejects.toThrow(/already tracked/);
  });

  test("gateway serves only moderated-clean files to authorized users", async () => {
    const ctx = await setupUsers();
    const { fileId } = await trackPng(ctx, ctx.tHarley, "y.png", "y");
    await expect(
      ctx.tHarley.query(api.filesGateway.queries.getFileUrl, { fileId }),
    ).rejects.toThrow(/moderation|not available|still being/);
  });
});
