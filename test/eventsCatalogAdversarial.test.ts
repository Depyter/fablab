import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { listOccurrenceDocsByOrgWindow } from "../convex/events/service/occurrences";
import { checkInCodeFor } from "../shared/checkin";
import {
  addMember,
  createEventType,
  createExtraUser,
  createOrg,
  DAY_MS,
  HOUR_MS,
  nextMonday9am,
  setupOrg,
} from "./fixtures";
import {
  flushScheduledFunctions,
  setupUsers,
  type TestActor,
  type TestSetup,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

const makeOccurrence = async (
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  startsAt: number,
) =>
  (
    await ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
      organizationId,
      eventTypeId,
      startsAt,
      endsAt: startsAt + HOUR_MS,
    })
  ).occurrenceId as Id<"occurrences">;

const registerOcc = (
  actor: TestActor,
  organizationId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
) =>
  actor.mutation(api.events.registrations.registerForOccurrence, {
    organizationId,
    occurrenceId,
  });
const registrationsFor = (ctx: TestSetup, occurrenceId: Id<"occurrences">) =>
  ctx.t.run((c) =>
    c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrenceId),
      )
      .collect(),
  );

const insertBookings = (
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
  eventTypeId: Id<"eventTypes">,
  participantProfileId: Id<"userProfile">,
  count: number,
) =>
  ctx.t.run(async (c) => {
    for (let i = 0; i < count; i++) {
      await c.db.insert("bookings", {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId,
        participantProfileId,
        title: `Legacy booking ${i}`,
        description: "x",
        notes: "",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
      });
    }
  });

const setupOccurrenceWithDana = async (
  ctx: TestSetup,
  labName: string,
  slug: string,
  danaId: string,
  capacity = 5,
) => {
  const organizationId = await setupOrg(ctx, labName);
  const dana = await createExtraUser(
    ctx,
    danaId,
    "Dana",
    `delivered+${danaId}@resend.dev`,
  );
  await addMember(ctx, organizationId, dana.id);
  const eventTypeId = await createEventType(ctx, organizationId, {
    name: `${labName} Workshop`,
    slug,
    capacity,
  });
  const occurrenceId = await makeOccurrence(
    ctx,
    organizationId,
    eventTypeId,
    nextMonday9am(),
  );
  return { organizationId, dana, eventTypeId, occurrenceId };
};

describe("events/catalog adversarial bounded-scan regressions", () => {
  test("assertNotBookingManaged fails closed when the linked-booking scan is truncated", async () => {
    const ctx = await setupUsers();
    const { organizationId, dana, eventTypeId, occurrenceId } =
      await setupOccurrenceWithDana(
        ctx,
        "Managed Truncation Lab",
        "managed-truncation-workshop",
        "adv-dana-1",
      );
    const reg = await registerOcc(ctx.tHarley, organizationId, occurrenceId);
    expect(reg.status).toBe("registered");
    await insertBookings(
      ctx,
      organizationId,
      occurrenceId,
      eventTypeId,
      dana.id,
      201,
    );
    await expect(
      ctx.tHarley.mutation(api.events.registrations.cancelRegistration, {
        organizationId,
        registrationId: reg.registrationId,
      }),
    ).rejects.toThrow(/Too many linked bookings|managed by a linked booking/);
    expect(
      (await registrationsFor(ctx, occurrenceId)).find(
        (r) => r._id === reg.registrationId,
      )?.status,
    ).toBe("registered");
  }, 30_000);

  test("completeOccurrence fails closed before completion when linked bookings exceed 500", async () => {
    const ctx = await setupUsers();
    const { organizationId, dana, eventTypeId, occurrenceId } =
      await setupOccurrenceWithDana(
        ctx,
        "Complete Truncation Lab",
        "complete-truncation-workshop",
        "adv-dana-2",
      );
    const reg = await registerOcc(ctx.tHarley, organizationId, occurrenceId);
    await insertBookings(
      ctx,
      organizationId,
      occurrenceId,
      eventTypeId,
      dana.id,
      501,
    );
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
        organizationId,
        occurrenceId,
      }),
    ).rejects.toThrow(/Too many linked bookings to complete/);
    expect(
      (await ctx.t.run((c) => c.db.get("occurrences", occurrenceId)))?.status,
    ).toBe("scheduled");
    expect(
      (await registrationsFor(ctx, occurrenceId)).find(
        (r) => r._id === reg.registrationId,
      )?.status,
    ).toBe("registered");
  }, 30_000);

  test("waitlist promotion continues past 500 ineligible rows in batches and promotes the next eligible FIFO row", async () => {
    const ctx = await setupUsers();
    const { organizationId, dana, eventTypeId, occurrenceId } =
      await setupOccurrenceWithDana(
        ctx,
        "Promotion Batch Lab",
        "promotion-batch-workshop",
        "adv-dana-3",
        1,
      );
    const eve = await createExtraUser(
      ctx,
      "adv-eve-3",
      "Eve",
      "delivered+adv-eve-3@resend.dev",
    );
    await addMember(ctx, organizationId, eve.id);
    const seat = await registerOcc(ctx.tHarley, organizationId, occurrenceId);
    expect(seat.status).toBe("registered");
    await ctx.t.run((c) =>
      c.db.patch("userProfile", dana.id, { accountStatus: "suspended" }),
    );
    const eveRegistrationId = await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i++) {
        await c.db.insert("registrations", {
          organizationId,
          occurrenceId,
          eventTypeId,
          participantProfileId: dana.id,
          status: "waitlisted",
        });
      }
      return await c.db.insert("registrations", {
        organizationId,
        occurrenceId,
        eventTypeId,
        participantProfileId: eve.id,
        status: "waitlisted",
      });
    });
    const cancelled = await ctx.tHarley.mutation(
      api.events.registrations.cancelRegistration,
      {
        organizationId,
        registrationId: seat.registrationId,
      },
    );
    expect(cancelled.promotedRegistrationId).toBe(eveRegistrationId);
    const regs = await registrationsFor(ctx, occurrenceId);
    const danaRegs = regs.filter((r) => r.participantProfileId === dana.id);
    expect(danaRegs).toHaveLength(501);
    expect(danaRegs.every((r) => r.status === "cancelled")).toBe(true);
    expect(regs.find((r) => r._id === eveRegistrationId)?.status).toBe(
      "registered",
    );
  }, 30_000);

  test("transferRegistration rejects a tombstoned (accountDeletedAt) target", async () => {
    const ctx = await setupUsers();
    const { organizationId, dana, occurrenceId } =
      await setupOccurrenceWithDana(
        ctx,
        "Transfer Tombstone Lab",
        "transfer-tombstone-workshop",
        "adv-dana-4",
      );
    const reg = await registerOcc(ctx.tHarley, organizationId, occurrenceId);
    await ctx.t.run((c) =>
      c.db.patch("userProfile", dana.id, { accountDeletedAt: Date.now() }),
    );
    await expect(
      ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: reg.registrationId,
        targetProfileId: dana.id,
      }),
    ).rejects.toThrow(/not eligible/);
    expect(
      (await ctx.t.run((c) => c.db.get("registrations", reg.registrationId)))
        ?.participantProfileId,
    ).toBe(ctx.harleyId);
  });

  test("addPriceItem enforces the 500-item cap and itemId validation (including createPriceBookWithItem)", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Price Cap Lab");
    const createBook = (name: string) =>
      ctx.tMaker.mutation(api.catalog.priceBooks.createPriceBook, {
        organizationId,
        name,
        currency: "PHP",
      });
    const addFlat = (priceBookId: Id<"priceBooks">, itemId: string) =>
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId,
        kind: "flat",
        amountCents: 100,
      });
    const rowsForBook = (priceBookId: Id<"priceBooks">) =>
      ctx.t.run((c) =>
        c.db
          .query("priceItems")
          .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
          .collect(),
      );

    const { priceBookId } = await createBook("Cap Book");
    for (const badItemId of ["", "   ", "x".repeat(201)])
      await expect(addFlat(priceBookId, badItemId)).rejects.toThrow(/itemId/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.createPriceBookWithItem, {
        organizationId,
        name: "Bad Item Book",
        currency: "PHP",
        items: [{ itemId: "  ", kind: "flat", amountCents: 100 }],
      }),
    ).rejects.toThrow(/itemId/);
    expect(
      await ctx.tMaker.query(api.catalog.priceBooks.listPriceBooks, {
        organizationId,
      }),
    ).toHaveLength(1);

    const { priceBookId: trimBookId } = await createBook("Trim Book");
    await addFlat(trimBookId, "  spaced  ");
    expect((await rowsForBook(trimBookId)).map((r) => r.itemId)).toEqual([
      "spaced",
    ]);
    await expect(addFlat(trimBookId, "spaced")).rejects.toThrow(
      /Duplicate price item/,
    );

    await ctx.t.run(async (c) => {
      for (let i = 0; i < 500; i++) {
        await c.db.insert("priceItems", {
          priceBookId,
          itemId: `cap-${i}`,
          kind: "flat",
          amountCents: 100,
        });
      }
    });
    await expect(addFlat(priceBookId, "overflow")).rejects.toThrow(
      /maximum of 500 price items/,
    );
    expect(await rowsForBook(priceBookId)).toHaveLength(500);
  }, 30_000);

  test("recurrenceUntil must be a safe-integer Date timestamp even without a freq", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Recurrence Until Lab");
    const createWith = (
      slug: string,
      extra: {
        recurrenceFreq?: "daily";
        recurrenceInterval?: number;
        recurrenceUntil: number;
      },
    ) =>
      createEventType(ctx, organizationId, {
        name: "Until Workshop",
        slug,
        ...extra,
      });

    for (const [slug, extra] of [
      ["until-no-freq-float", { recurrenceUntil: 1.5 }],
      ["until-no-freq-huge", { recurrenceUntil: 9e15 }],
      [
        "until-daily-huge",
        {
          recurrenceFreq: "daily",
          recurrenceInterval: 1,
          recurrenceUntil: Number.MAX_SAFE_INTEGER,
        },
      ],
    ] as const) {
      await expect(createWith(slug, extra)).rejects.toThrow(/recurrenceUntil/);
    }
    expect(
      await createWith("until-no-freq-valid", {
        recurrenceUntil: Date.now() + 7 * DAY_MS,
      }),
    ).toBeTruthy();
    expect(
      await createWith("until-daily-valid", {
        recurrenceFreq: "daily",
        recurrenceInterval: 1,
        recurrenceUntil: Date.now() + 30 * DAY_MS,
      }),
    ).toBeTruthy();
  });

  test("getEventType hides archived types from non-staff but staff still see them", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Archived Viewer Lab");
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Archived Viewer Workshop",
      slug: "archived-viewer-workshop",
    });
    const get = (actor: TestActor) =>
      actor.query(api.events.eventTypes.getEventType, {
        organizationId,
        eventTypeId,
      });
    expect((await get(ctx.tHarley))._id).toBe(eventTypeId);
    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId,
    });
    await expect(get(ctx.tHarley)).rejects.toThrow(/not available/);
    expect((await get(ctx.tMaker)).status).toBe("archived");
  });

  test("setEventTypeResources/Materials reject >1000 distinct ids before deleting existing links", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Link Cap Lab");
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Link Cap Workshop",
      slug: "link-cap-workshop",
    });
    const { resourceId: baselineResourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Baseline Room",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      },
    );
    const { materialId: baselineMaterialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Baseline Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      },
    );
    const setResources = (resourceIds: Array<Id<"catalogResources">>) =>
      ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
        organizationId,
        eventTypeId,
        resourceIds,
      });
    const setMaterials = (materialIds: Array<Id<"catalogMaterials">>) =>
      ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
        organizationId,
        eventTypeId,
        materialIds,
      });
    await setResources([baselineResourceId]);
    await setMaterials([baselineMaterialId]);

    const { manyResourceIds, manyMaterialIds } = await ctx.t.run(async (c) => {
      const manyResourceIds: Array<Id<"catalogResources">> = [];
      const manyMaterialIds: Array<Id<"catalogMaterials">> = [];
      for (let i = 0; i < 1001; i++) {
        manyResourceIds.push(
          await c.db.insert("catalogResources", {
            organizationId,
            name: `Cap Room ${i}`,
            category: "room",
            type: "space",
            description: "x",
            status: "available",
            quantityTotal: 1,
            imageFileIds: [],
          }),
        );
        manyMaterialIds.push(
          await c.db.insert("catalogMaterials", {
            organizationId,
            name: `Cap Material ${i}`,
            category: "Filament",
            unit: "g",
            currentStockMilli: 1000,
          }),
        );
      }
      return { manyResourceIds, manyMaterialIds };
    });

    await expect(setResources(manyResourceIds)).rejects.toThrow(
      /at most 1000 distinct/,
    );
    await expect(setMaterials(manyMaterialIds)).rejects.toThrow(
      /at most 1000 distinct/,
    );

    const resourceJoins = () =>
      ctx.t.run((c) =>
        c.db
          .query("eventTypeResources")
          .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
          .collect(),
      );
    const materialJoins = () =>
      ctx.t.run((c) =>
        c.db
          .query("eventTypeMaterials")
          .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
          .collect(),
      );
    expect((await resourceJoins()).map((j) => j.resourceId)).toEqual([
      baselineResourceId,
    ]);
    expect((await materialJoins()).map((j) => j.materialId)).toEqual([
      baselineMaterialId,
    ]);

    await setResources(Array.from({ length: 1001 }, () => baselineResourceId));
    expect(await resourceJoins()).toHaveLength(1);
  }, 30_000);

  test("deleteMaterial skips cancelled/rejected bookings but still blocks live/completed ones", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Material Delete Booking Lab");
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBookWithItem,
      {
        organizationId,
        name: "Material Delete Book",
        currency: "PHP",
        items: [
          {
            itemId: "fab",
            kind: "time",
            setupFeeCents: 0,
            timeRateCents: 1000,
            unitName: "hour",
          },
        ],
      },
    );
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Material Delete Event",
      slug: "material-delete-event",
      priceBookId: priceBookId as Id<"priceBooks">,
    });
    const start = nextMonday9am();
    const bookWithMaterial = async (name: string) => {
      const { materialId } = await ctx.tMaker.mutation(
        api.catalog.materials.createMaterial,
        {
          organizationId,
          name,
          category: "Filament",
          unit: "g",
          initialStockMilli: 5000,
        },
      );
      const booking = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId,
          kind: "service_job",
          eventTypeId,
          title: `Booking for ${name}`,
          description: "x",
          lines: [
            {
              itemId: "fab",
              startsAt: start,
              endsAt: start + HOUR_MS,
              materials: [{ materialId, quantityMilli: 1000 }],
            },
          ],
        },
      );
      return {
        materialId: materialId as Id<"catalogMaterials">,
        bookingId: booking.bookingId as Id<"bookings">,
      };
    };
    const deleteMat = (materialId: Id<"catalogMaterials">) =>
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId,
      });
    const setBookingStatus = (
      bookingId: Id<"bookings">,
      status: Doc<"bookings">["status"],
    ) => ctx.t.run((c) => c.db.patch("bookings", bookingId, { status }));

    const cancelled = await bookWithMaterial("Cancelled Material");
    await setBookingStatus(cancelled.bookingId, "cancelled");
    await deleteMat(cancelled.materialId);
    expect(
      await ctx.t.run((c) =>
        c.db.get("catalogMaterials", cancelled.materialId),
      ),
    ).toBeNull();

    const live = await bookWithMaterial("Live Material");
    await expect(deleteMat(live.materialId)).rejects.toThrow(
      /booking materials/,
    );
    await setBookingStatus(live.bookingId, "completed");
    await expect(deleteMat(live.materialId)).rejects.toThrow(
      /booking materials/,
    );
    await setBookingStatus(live.bookingId, "rejected");
    await deleteMat(live.materialId);
    expect(
      await ctx.t.run((c) => c.db.get("catalogMaterials", live.materialId)),
    ).toBeNull();
    await flushScheduledFunctions(ctx.t);
  }, 30_000);

  test("descending occurrence cursor is clamped to rangeEndExclusive and out-of-Date-range cursors are rejected", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Descending Cursor Lab");
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Descending Cursor Workshop",
      slug: "descending-cursor-workshop",
      capacity: 10,
    });
    const base = nextMonday9am();
    const occurrenceIds: Array<Id<"occurrences">> = [];
    for (const offset of [0, 1000, 2000, 3000])
      occurrenceIds.push(
        await makeOccurrence(ctx, organizationId, eventTypeId, base + offset),
      );
    const firstId = occurrenceIds[0];
    if (!firstId) throw new Error("occurrence missing");
    const cursor = JSON.stringify({
      startsAt: base + 4000,
      creationTime: 0,
      id: firstId,
    });
    for (const status of [undefined, "scheduled"] as const) {
      const page = await ctx.t.run((c) =>
        listOccurrenceDocsByOrgWindow(c, {
          organizationId,
          ...(status !== undefined ? { status } : {}),
          rangeStart: base,
          rangeEndExclusive: base + 3000,
          order: "desc",
          cursor,
        }),
      );
      expect(page.rows.map((r) => r.startsAt)).toEqual([
        base + 2000,
        base + 1000,
        base,
      ]);
    }
    await expect(
      ctx.t.run((c) =>
        listOccurrenceDocsByOrgWindow(c, {
          organizationId,
          order: "desc",
          cursor: JSON.stringify({
            startsAt: 8_640_000_000_000_001,
            creationTime: 0,
            id: firstId,
          }),
        }),
      ),
    ).rejects.toThrow(/Invalid occurrence page cursor/);
  });

  test("checkInByCode fails closed on colliding codes and trims valid codes", async () => {
    const ctx = await setupUsers();
    const { organizationId, dana, occurrenceId } =
      await setupOccurrenceWithDana(
        ctx,
        "Checkin Collision Lab",
        "checkin-collision-class",
        "chk-collision-dana",
      );
    const regA = await registerOcc(ctx.tHarley, organizationId, occurrenceId);
    await registerOcc(dana.t, organizationId, occurrenceId);
    const regB = (await registrationsFor(ctx, occurrenceId)).find(
      (r) => r._id !== regA.registrationId,
    );
    if (!regB) throw new Error("second registration missing");

    const codeA = checkInCodeFor(regA.registrationId, ctx.harleyId);
    const collision = "deadbeefdeadbeef";
    await ctx.t.run(async (c) => {
      await c.db.patch("registrations", regA.registrationId, {
        checkInCode: collision,
      });
      await c.db.patch("registrations", regB._id, { checkInCode: collision });
    });

    const checkIn = (code: string) =>
      ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
        organizationId,
        code,
      });
    await expect(checkIn(collision)).rejects.toThrow(
      /Check-in code is ambiguous/,
    );
    await ctx.t.run((c) =>
      c.db.patch("registrations", regA.registrationId, { checkInCode: codeA }),
    );
    expect(await checkIn(`  ${codeA}  `)).toEqual({
      registrationId: regA.registrationId,
      occurrenceId,
    });
    await expect(checkIn(codeA)).rejects.toThrow(
      /Cannot move registration from checkedIn to checkedIn/,
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("updateEventType allows timeZone change before series creation and locks it afterward", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Timezone Lock Lab");
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Timezone Lock Class",
      slug: "timezone-lock-class",
    });
    const setTz = (timeZone: string) =>
      ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        timeZone,
      });
    await setTz("UTC");
    const start = nextMonday9am();
    await ctx.tMaker.mutation(api.events.occurrences.createEventSeries, {
      organizationId,
      eventTypeId,
      firstStartTime: start,
      firstEndTime: start + HOUR_MS,
    });
    await expect(setTz("Asia/Tokyo")).rejects.toThrow(
      /timeZone cannot be changed after series/,
    );
    await setTz("UTC");
    await flushScheduledFunctions(ctx.t);
  });
});
