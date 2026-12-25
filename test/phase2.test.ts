import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Phase 2 events/catalog fixtures create benign text content; text moderation
// is covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3600_000;
const DAY = 86_400_000;

/** Next Monday 09:00 at the given UTC offset (default Manila +08). */
function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

async function makerOrg(
  tMaker: Awaited<ReturnType<typeof setupUsers>>["tMaker"],
) {
  const { organizationId } = await tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name: "Phase 2 Lab" },
  );
  return organizationId;
}

async function joinAsMember(
  ctx: Awaited<ReturnType<typeof setupUsers>>,
  role: "member" | "staff",
) {
  const organizationId = await makerOrg(ctx.tMaker);
  const { invitationId } = await ctx.tMaker.mutation(
    api.identity.memberships.inviteMember,
    { organizationId, email: "delivered+harley@resend.dev", role },
  );
  await ctx.tHarley.mutation(api.identity.memberships.acceptInvitation, {
    invitationId,
  });
  return organizationId;
}

describe("Phase 2 events: types, series, occurrences", () => {
  test("weekly series materializes Mon/Wed occurrences; resource conflicts reported", async () => {
    const ctx = await setupUsers();
    const organizationId = await makerOrg(ctx.tMaker);

    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Room A",
        category: "room",
        type: "space",
        description: "Main room",
        quantityTotal: 1,
      },
    );

    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Pottery",
        slug: "pottery",
        description: "Weekly pottery",
        timeZone: "Asia/Manila",
        durationMinutes: 120,
        capacity: 10,
        recurrenceFreq: "weekly",
        recurrenceInterval: 1,
        byWeekday: [1, 3],
        recurrenceCount: 4,
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [resourceId],
    });

    const firstStart = nextMonday9am();
    const series = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + 2 * HOUR,
      },
    );
    expect(series.inserted).toBe(4);
    expect(series.conflicts).toEqual([]);

    const occurrences = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId: series.seriesId },
    );
    expect(occurrences).toHaveLength(4);
    for (const o of occurrences) {
      expect(o.status).toBe("scheduled");
      expect(o.remainingCapacity).toBe(10);
    }

    // A second series at the same time conflicts on the single room.
    const second = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + 2 * HOUR,
      },
    );
    expect(second.inserted).toBe(0);
    expect(second.conflicts.length).toBeGreaterThan(0);
  });

  test("registrations: capacity, waitlist promotion, duplicate guard", async () => {
    const ctx = await setupUsers();
    const organizationId = await joinAsMember(ctx, "member");
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Tiny Workshop",
        slug: "tiny",
        description: "One seat",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 1,
      },
    );
    const firstStart = nextMonday9am();
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + HOUR,
      },
    );
    const occurrences = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    const occurrence = occurrences[0];
    if (!occurrence) throw new Error("occurrence missing");

    const first = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(first.status).toBe("registered");

    await expect(
      ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/already has an active registration/);

    const second = await ctx.tMaker.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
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
    const organizationId = await joinAsMember(ctx, "member");
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "One Seat NoShow",
        slug: "one-seat-noshow",
        description: "One seat",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 1,
      },
    );
    const firstStart = nextMonday9am();
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + HOUR,
      },
    );
    const occurrences = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    const occurrence = occurrences[0];
    if (!occurrence) throw new Error("occurrence missing");

    const first = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    const second = await ctx.tMaker.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(first.status).toBe("registered");
    expect(second.status).toBe("waitlisted");

    await ctx.tMaker.mutation(api.events.registrations.markNoShowRegistration, {
      organizationId,
      registrationId: first.registrationId,
    });

    const regs = await ctx.tMaker.query(
      api.events.registrations.listRegistrationsForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    const byId = new Map(regs.map((r) => [r._id, r.status]));
    expect(byId.get(first.registrationId)).toBe("noShow");
    // promoted by the noShow transition, not left waitlisted behind a free seat
    expect(byId.get(second.registrationId)).toBe("registered");

    const afterOccurrences = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(afterOccurrences[0]?.registeredCount).toBe(1);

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
    const organizationId = await joinAsMember(ctx, "member");
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Meal Workshop",
        slug: "meal",
        description: "Pick a meal",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        formFields: [
          {
            key: "meal",
            label: "Meal",
            type: "select",
            required: true,
            options: ["veg", "meat"],
          },
        ],
      },
    );
    const firstStart = nextMonday9am();
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + HOUR,
      },
    );
    const occurrences = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    const occurrence = occurrences[0];
    if (!occurrence) throw new Error("occurrence missing");

    await expect(
      ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/Invalid registration form/);

    const reg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      {
        organizationId,
        occurrenceId: occurrence._id,
        formResponses: JSON.stringify({ meal: "veg" }),
      },
    );
    expect(reg.status).toBe("registered");

    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: reg.registrationId,
    });
    await ctx.tMaker.mutation(
      api.events.registrations.markAttendedRegistration,
      {
        organizationId,
        registrationId: reg.registrationId,
      },
    );
    await expect(
      ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
        organizationId,
        registrationId: reg.registrationId,
      }),
    ).rejects.toThrow(/Cannot move registration/);

    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: occurrence._id,
    });
    const after = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(after[0]?.status).toBe("cancelled");
  });
});

describe("Phase 2 catalog: resources, materials, pricing", () => {
  test("materials ledger: derived status, insufficient-stock guard, staff-only cost visibility", async () => {
    const ctx = await setupUsers();
    const organizationId = await joinAsMember(ctx, "member");

    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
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

    const staffView = await ctx.tMaker.query(
      api.catalog.materials.getMaterial,
      {
        organizationId,
        materialId,
      },
    );
    expect(staffView).toMatchObject({
      currentStockMilli: 5000,
      costPerUnitCents: 100,
      status: "IN_STOCK",
    });

    const memberView = await ctx.tHarley.query(
      api.catalog.materials.getMaterial,
      {
        organizationId,
        materialId,
      },
    );
    expect(memberView.status).toBe("IN_STOCK");
    expect("costPerUnitCents" in memberView).toBe(false);
    expect("currentStockMilli" in memberView).toBe(false);

    await expect(
      ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId,
        deltaMilli: -6000,
        reason: "usage",
      }),
    ).rejects.toThrow(/Insufficient stock/);

    await ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
      organizationId,
      materialId,
      deltaMilli: -4500,
      reason: "usage",
    });
    const low = await ctx.tMaker.query(api.catalog.materials.getMaterial, {
      organizationId,
      materialId,
    });
    expect(low).toMatchObject({ currentStockMilli: 500, status: "LOW_STOCK" });

    const movements = await ctx.tMaker.query(
      api.catalog.materials.listStockMovements,
      { organizationId, materialId },
    );
    expect(movements.length).toBe(2); // initial + one successful adjustment
  });

  test("price book quoting through the kernel: tax, discount, deposit, materials", async () => {
    const ctx = await setupUsers();
    const organizationId = await joinAsMember(ctx, "member");

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Main", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "fab",
      kind: "time",
      setupFeeCents: 15_000,
      timeRateCents: 30_000,
      unitName: "hour",
    });
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "fab",
      variantName: "UP",
      kind: "time",
      setupFeeCents: 10_000,
      timeRateCents: 20_000,
      unitName: "hour",
    });

    const quote = await ctx.tMaker.query(api.catalog.priceBooks.quote, {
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
    expect(quote.subtotalCents).toBe(60_500);
    expect(quote.discountCents).toBe(6050);
    expect(quote.netCents).toBe(54_450);
    expect(quote.taxCents).toBe(6534);
    expect(quote.totalCents).toBe(60_984);
    expect(quote.depositCents).toBe(30_492);
    expect(quote.balanceDueCents).toBe(30_492);
    expect(quote.exponent).toBe(2);
  });
});

describe("Phase 2 files gateway", () => {
  test("track -> moderate-set -> claim ownership/idempotency -> flagged blocks URL", async () => {
    const ctx = await setupUsers();

    const storageId = await ctx.t.run(async (c) =>
      c.storage.store(new Blob(["hello"], { type: "image/png" })),
    );
    const tracked = await ctx.tHarley.action(
      api.filesGateway.files.trackUpload,
      {
        originalName: "hello.png",
        upload: storageId,
        size: 5,
        type: "image/png",
      },
    );
    const record = await ctx.t.run(async (c) =>
      c.db.get("fileRecords", tracked.fileId as Id<"fileRecords">),
    );
    expect(record?.status).toBe("pending");
    expect(["pending", "skipped"]).toContain(record?.moderationStatus);

    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: tracked.fileId,
      status: "clean",
    });

    // Another user (not owner, not admin) cannot claim Harley's file.
    const harleyId = await ctx.t.run(async (c) => {
      const p = await c.db
        .query("userProfile")
        .withIndex("by_userId", (q) =>
          q.eq("userId", resolveTestSubject(ctx.t, "1")),
        )
        .first();
      if (!p) throw new Error("harley profile missing");
      return p._id;
    });
    await expect(
      ctx.t.mutation(internal.filesGateway.files.claimFilesInternal, {
        storageIds: [storageId],
        claimedByType: "catalogResource",
        claimedById: "some-resource",
        actorProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/did not upload/);

    // Owner claims; identical re-claim is idempotent; other-entity claim rejected.
    await ctx.t.mutation(internal.filesGateway.files.claimFilesInternal, {
      storageIds: [storageId],
      claimedByType: "catalogResource",
      claimedById: "some-resource",
      actorProfileId: harleyId,
    });
    await ctx.t.mutation(internal.filesGateway.files.claimFilesInternal, {
      storageIds: [storageId],
      claimedByType: "catalogResource",
      claimedById: "some-resource",
      actorProfileId: harleyId,
    });
    await expect(
      ctx.t.mutation(internal.filesGateway.files.claimFilesInternal, {
        storageIds: [storageId],
        claimedByType: "catalogMaterial",
        claimedById: "other",
        actorProfileId: harleyId,
      }),
    ).rejects.toThrow(/already been claimed/);

    const url = await ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
      fileId: tracked.fileId,
    });
    expect(typeof url).toBe("string");

    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: tracked.fileId,
      status: "flagged",
      categories: "violence",
    });
    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        fileId: tracked.fileId,
      }),
    ).rejects.toThrow(/content policies/);

    await flushScheduledFunctions(ctx.t);
  });

  test("purge removes pending records past grace only", async () => {
    const ctx = await setupUsers();
    const storageId = await ctx.t.run(async (c) =>
      c.storage.store(new Blob(["junk"], { type: "image/png" })),
    );
    const tracked = await ctx.tHarley.action(
      api.filesGateway.files.trackUpload,
      {
        originalName: "junk.png",
        upload: storageId,
        size: 4,
        type: "image/png",
      },
    );
    const fresh = await ctx.t.mutation(
      internal.filesGateway.files.purgeOrphanedFiles,
      {},
    );
    expect(fresh.purged).toBe(0);

    await new Promise((r) => setTimeout(r, 5));
    const forced = await ctx.t.mutation(
      internal.filesGateway.files.purgeOrphanedFiles,
      { graceMs: 0 },
    );
    expect(forced.purged).toBe(1);
    const gone = await ctx.t.run(async (c) =>
      c.db.get("fileRecords", tracked.fileId as Id<"fileRecords">),
    );
    expect(gone).toBeNull();
  });
});

describe("Phase 2 review regressions", () => {
  test("duplicate guard survives cancel + re-register cycle", async () => {
    const ctx = await setupUsers();
    const organizationId = await joinAsMember(ctx, "member");
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Dup Guard",
        slug: "dup-guard",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    const firstStart = nextMonday9am();
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + HOUR,
      },
    );
    const occ = (
      await ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
        organizationId,
        seriesId,
      })
    )[0];
    if (!occ) throw new Error("occurrence missing");

    const first = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occ._id },
    );
    await ctx.tHarley.mutation(api.events.registrations.cancelRegistration, {
      organizationId,
      registrationId: first.registrationId,
    });
    const secondReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occ._id },
    );
    expect(secondReg.status).toBe("registered");
    await expect(
      ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
        organizationId,
        occurrenceId: occ._id,
      }),
    ).rejects.toThrow(/already has an active registration/);
  });

  test("noShow frees the seat and promotes waitlist; counter stays exact", async () => {
    const ctx = await setupUsers();
    const organizationId = await joinAsMember(ctx, "member");
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "NoShow Lab",
        slug: "noshow",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 1,
      },
    );
    const firstStart = nextMonday9am();
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + HOUR,
      },
    );
    const occ = (
      await ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
        organizationId,
        seriesId,
      })
    )[0];
    if (!occ) throw new Error("occurrence missing");

    const first = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occ._id },
    );
    const second = await ctx.tMaker.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occ._id },
    );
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
    const after = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(after[0]?.registeredCount).toBe(1);
    expect(after[0]?.remainingCapacity).toBe(0);
  });

  test("private types hidden from members; archived type blocks registration and cancels future", async () => {
    const ctx = await setupUsers();
    const organizationId = await joinAsMember(ctx, "member");
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Secret",
        slug: "secret",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "private",
      },
    );
    const memberTypes = await ctx.tHarley.query(
      api.events.eventTypes.listEventTypes,
      {
        organizationId,
      },
    );
    expect(memberTypes.some((t) => t._id === eventTypeId)).toBe(false);
    const staffTypes = await ctx.tMaker.query(
      api.events.eventTypes.listEventTypes,
      {
        organizationId,
      },
    );
    expect(staffTypes.some((t) => t._id === eventTypeId)).toBe(true);

    const firstStart = nextMonday9am();
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + HOUR,
      },
    );
    const occ = (
      await ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
        organizationId,
        seriesId,
      })
    )[0];
    if (!occ) throw new Error("occurrence missing");
    await expect(
      ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
        organizationId,
        occurrenceId: occ._id,
      }),
    ).rejects.toThrow(/private/);

    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId,
    });
    const after = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(after[0]?.status).toBe("cancelled");
  });

  test("anchor must match recurrence and be in the future; null JSON form rejected cleanly", async () => {
    const ctx = await setupUsers();
    const organizationId = await joinAsMember(ctx, "member");
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Anchored",
        slug: "anchored",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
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
      },
    );
    const monday = nextMonday9am();
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createEventSeries, {
        organizationId,
        eventTypeId,
        firstStartTime: monday,
        firstEndTime: monday + HOUR,
      }),
    ).rejects.toThrow(/does not match the recurrence/);

    const wednesday = monday + 2 * DAY;
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: wednesday,
        firstEndTime: wednesday + HOUR,
      },
    );
    const occ = (
      await ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
        organizationId,
        seriesId,
      })
    )[0];
    if (!occ) throw new Error("occurrence missing");
    await expect(
      ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
        organizationId,
        occurrenceId: occ._id,
        formResponses: "null",
      }),
    ).rejects.toThrow(/Invalid registration form|JSON object/);
  });

  test("quote commercial terms are staff-only; negative material prices rejected", async () => {
    const ctx = await setupUsers();
    const organizationId = await joinAsMember(ctx, "member");

    await expect(
      ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
        organizationId,
        name: "Bad Price",
        category: "x",
        unit: "pcs",
        initialStockMilli: 100,
        unitPriceCents: -5,
      }),
    ).rejects.toThrow(/unitPriceCents/);

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Terms", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    await expect(
      ctx.tHarley.query(api.catalog.priceBooks.quote, {
        organizationId,
        priceBookId,
        selections: [{ itemId: "ticket" }],
        discountBp: 10_000,
      }),
    ).rejects.toThrow(/staff/);
    const memberQuote = await ctx.tHarley.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId,
      selections: [{ itemId: "ticket" }],
    });
    expect(memberQuote.totalCents).toBe(10_000);
  });

  test("duplicate trackUpload returns existing record for owner, rejects others", async () => {
    const ctx = await setupUsers();
    const storageId = await ctx.t.run(async (c) =>
      c.storage.store(new Blob(["x"], { type: "image/png" })),
    );
    const first = await ctx.tHarley.action(api.filesGateway.files.trackUpload, {
      originalName: "x.png",
      upload: storageId,
      size: 1,
      type: "image/png",
    });
    const again = await ctx.tHarley.action(api.filesGateway.files.trackUpload, {
      originalName: "x.png",
      upload: storageId,
      size: 1,
      type: "image/png",
    });
    expect(again.fileId).toBe(first.fileId);
    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "x.png",
        upload: storageId,
        size: 1,
        type: "image/png",
      }),
    ).rejects.toThrow(/already tracked/);
  });

  test("gateway serves only moderated-clean files to authorized users", async () => {
    const ctx = await setupUsers();
    const storageId = await ctx.t.run(async (c) =>
      c.storage.store(new Blob(["y"], { type: "image/png" })),
    );
    const tracked = await ctx.tHarley.action(
      api.filesGateway.files.trackUpload,
      { originalName: "y.png", upload: storageId, size: 1, type: "image/png" },
    );
    // Freshly tracked (pending or skipped in test env) must not be servable.
    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        fileId: tracked.fileId,
      }),
    ).rejects.toThrow(/moderation|not available|still being/);
  });
});
