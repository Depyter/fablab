import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { listOccurrenceDocsByOrgWindow } from "../convex/events/service/occurrences";
import { checkInCodeFor } from "../shared/checkin";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Adversarial regressions for bounded-scan fail-closed guards in the events
// and catalog services: truncated booking scans, waitlist promotion past a
// batch cap, tombstoned transfer targets, price-item caps/ids, recurrence
// timestamps, archived event types for non-staff, event-type link caps,
// material deletion vs cancelled bookings, and descending occurrence cursors.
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

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function addMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: "member" | "staff" = "member",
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

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
): Promise<{ id: Id<"userProfile">; t: ReturnType<Ctx["t"]["withIdentity"]> }> {
  const id = await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      accountStatus: "active",
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: userId, name }) };
}

async function profileIdBySubject(
  ctx: Ctx,
  subject: string,
): Promise<Id<"userProfile">> {
  const id = await ctx.t.run(async (c) => {
    const p = await c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(ctx.t, subject)),
      )
      .first();
    return p?._id;
  });
  if (!id) throw new Error(`missing profile ${subject}`);
  return id;
}

async function createEventType(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  args: {
    name: string;
    slug: string;
    capacity?: number;
    priceBookId?: Id<"priceBooks">;
    recurrenceFreq?: "daily" | "weekly" | "monthly" | "yearly";
    recurrenceInterval?: number;
    recurrenceCount?: number;
    recurrenceUntil?: number;
    byWeekday?: number[];
    byMonthDay?: number[];
  },
): Promise<Id<"eventTypes">> {
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: args.name,
      slug: args.slug,
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: args.capacity ?? 5,
      ...(args.priceBookId !== undefined
        ? { priceBookId: args.priceBookId }
        : {}),
      ...(args.recurrenceFreq !== undefined
        ? { recurrenceFreq: args.recurrenceFreq }
        : {}),
      ...(args.recurrenceInterval !== undefined
        ? { recurrenceInterval: args.recurrenceInterval }
        : {}),
      ...(args.recurrenceCount !== undefined
        ? { recurrenceCount: args.recurrenceCount }
        : {}),
      ...(args.recurrenceUntil !== undefined
        ? { recurrenceUntil: args.recurrenceUntil }
        : {}),
      ...(args.byWeekday !== undefined ? { byWeekday: args.byWeekday } : {}),
      ...(args.byMonthDay !== undefined ? { byMonthDay: args.byMonthDay } : {}),
    },
  );
  return eventTypeId as Id<"eventTypes">;
}

async function makeOccurrence(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  startsAt: number,
): Promise<Id<"occurrences">> {
  const { occurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId,
      eventTypeId,
      startsAt,
      endsAt: startsAt + HOUR,
    },
  );
  return occurrenceId as Id<"occurrences">;
}

async function registrationsFor(ctx: Ctx, occurrenceId: Id<"occurrences">) {
  return ctx.t.run((c) =>
    c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrenceId),
      )
      .collect(),
  );
}

/** Direct-insert legacy booking rows (public booking creation cannot mint 201+ rows for one occurrence cheaply). */
async function insertBookingsForOccurrence(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    eventTypeId: Id<"eventTypes">;
    participantProfileId: Id<"userProfile">;
    count: number;
    status?: Doc<"bookings">["status"];
  },
): Promise<Array<Id<"bookings">>> {
  return await ctx.t.run(async (c) => {
    const ids: Array<Id<"bookings">> = [];
    for (let i = 0; i < args.count; i++) {
      ids.push(
        await c.db.insert("bookings", {
          organizationId: args.organizationId,
          kind: "event",
          eventTypeId: args.eventTypeId,
          occurrenceId: args.occurrenceId,
          participantProfileId: args.participantProfileId,
          title: `Legacy booking ${i}`,
          description: "x",
          notes: "",
          status: args.status ?? "pending",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
        }),
      );
    }
    return ids;
  });
}

describe("events/catalog adversarial bounded-scan regressions", () => {
  test("assertNotBookingManaged fails closed when the linked-booking scan is truncated", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Managed Truncation Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const dana = await createExtraUser(
      ctx,
      "adv-dana-1",
      "Dana",
      "delivered+adv-dana-1@resend.dev",
    );
    await addMember(ctx, organizationId, dana.id);
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Managed Truncation Workshop",
      slug: "managed-truncation-workshop",
      capacity: 5,
    });
    const occurrenceId = await makeOccurrence(
      ctx,
      organizationId,
      eventTypeId,
      nextMonday9am(),
    );
    const reg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );
    expect(reg.status).toBe("registered");
    // 201 bookings for another participant push the legacy scan past its
    // 200 cap: the old code found no match in the first page and allowed
    // the public cancel; it must now fail closed as potentially managed.
    await insertBookingsForOccurrence(ctx, {
      organizationId,
      occurrenceId,
      eventTypeId,
      participantProfileId: dana.id,
      count: 201,
    });
    await expect(
      ctx.tHarley.mutation(api.events.registrations.cancelRegistration, {
        organizationId,
        registrationId: reg.registrationId,
      }),
    ).rejects.toThrow(/Too many linked bookings|managed by a linked booking/);
    const after = await registrationsFor(ctx, occurrenceId);
    expect(after.find((r) => r._id === reg.registrationId)?.status).toBe(
      "registered",
    );
  }, 30_000);

  test("completeOccurrence fails closed before completion when linked bookings exceed 500", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Complete Truncation Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const dana = await createExtraUser(
      ctx,
      "adv-dana-2",
      "Dana",
      "delivered+adv-dana-2@resend.dev",
    );
    await addMember(ctx, organizationId, dana.id);
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Complete Truncation Workshop",
      slug: "complete-truncation-workshop",
      capacity: 5,
    });
    const occurrenceId = await makeOccurrence(
      ctx,
      organizationId,
      eventTypeId,
      nextMonday9am(),
    );
    const reg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );
    await insertBookingsForOccurrence(ctx, {
      organizationId,
      occurrenceId,
      eventTypeId,
      participantProfileId: dana.id,
      count: 501,
    });
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
        organizationId,
        occurrenceId,
      }),
    ).rejects.toThrow(/Too many linked bookings to complete/);
    // Fail-closed happened before any completion writes.
    const occurrence = await ctx.t.run((c) =>
      c.db.get("occurrences", occurrenceId),
    );
    expect(occurrence?.status).toBe("scheduled");
    expect(
      (await registrationsFor(ctx, occurrenceId)).find(
        (r) => r._id === reg.registrationId,
      )?.status,
    ).toBe("registered");
  }, 30_000);

  test("waitlist promotion continues past 500 ineligible rows in batches and promotes the next eligible FIFO row", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Promotion Batch Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const dana = await createExtraUser(
      ctx,
      "adv-dana-3",
      "Dana",
      "delivered+adv-dana-3@resend.dev",
    );
    const eve = await createExtraUser(
      ctx,
      "adv-eve-3",
      "Eve",
      "delivered+adv-eve-3@resend.dev",
    );
    await addMember(ctx, organizationId, dana.id);
    await addMember(ctx, organizationId, eve.id);
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Promotion Batch Workshop",
      slug: "promotion-batch-workshop",
      capacity: 1,
    });
    const occurrenceId = await makeOccurrence(
      ctx,
      organizationId,
      eventTypeId,
      nextMonday9am(),
    );
    const seat = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );
    expect(seat.status).toBe("registered");
    await ctx.t.run((c) =>
      c.db.patch("userProfile", dana.id, { accountStatus: "suspended" }),
    );
    // 501 ineligible (suspended) waitlisted rows, then one eligible row.
    // The old single-batch cap of 500 stopped before reaching Eve.
    const { eveRegistrationId } = await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i++) {
        await c.db.insert("registrations", {
          organizationId,
          occurrenceId,
          eventTypeId,
          participantProfileId: dana.id,
          status: "waitlisted",
        });
      }
      const eveRegistrationId = await c.db.insert("registrations", {
        organizationId,
        occurrenceId,
        eventTypeId,
        participantProfileId: eve.id,
        status: "waitlisted",
      });
      return { eveRegistrationId };
    });
    const cancelled = await ctx.tHarley.mutation(
      api.events.registrations.cancelRegistration,
      { organizationId, registrationId: seat.registrationId },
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
    const organizationId = await createOrg(ctx, "Transfer Tombstone Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const dana = await createExtraUser(
      ctx,
      "adv-dana-4",
      "Dana",
      "delivered+adv-dana-4@resend.dev",
    );
    await addMember(ctx, organizationId, dana.id);
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Transfer Tombstone Workshop",
      slug: "transfer-tombstone-workshop",
      capacity: 5,
    });
    const occurrenceId = await makeOccurrence(
      ctx,
      organizationId,
      eventTypeId,
      nextMonday9am(),
    );
    const reg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );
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
    const after = await ctx.t.run((c) =>
      c.db.get("registrations", reg.registrationId),
    );
    expect(after?.participantProfileId).toBe(harleyId);
  });

  test("addPriceItem enforces the 500-item cap and itemId validation (including createPriceBookWithItem)", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Price Cap Lab");
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Cap Book", currency: "PHP" },
    );
    for (const badItemId of ["", "   ", "x".repeat(201)]) {
      await expect(
        ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
          organizationId,
          priceBookId,
          itemId: badItemId,
          kind: "flat",
          amountCents: 100,
        }),
      ).rejects.toThrow(/itemId/);
    }
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.createPriceBookWithItem, {
        organizationId,
        name: "Bad Item Book",
        currency: "PHP",
        items: [{ itemId: "  ", kind: "flat", amountCents: 100 }],
      }),
    ).rejects.toThrow(/itemId/);
    const booksAfterBadCreate = await ctx.tMaker.query(
      api.catalog.priceBooks.listPriceBooks,
      { organizationId },
    );
    expect(booksAfterBadCreate).toHaveLength(1);

    // Trimmed ids are stored canonically and duplicate-checked trimmed.
    const { priceBookId: trimBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Trim Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId: trimBookId,
      itemId: "  spaced  ",
      kind: "flat",
      amountCents: 100,
    });
    const trimRows = await ctx.t.run((c) =>
      c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", trimBookId))
        .collect(),
    );
    expect(trimRows.map((r) => r.itemId)).toEqual(["spaced"]);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId: trimBookId,
        itemId: "spaced",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/Duplicate price item/);

    // Exactly 500 legacy rows: the 501st insert must be rejected pre-insert.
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
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "overflow",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/maximum of 500 price items/);
    const cappedRows = await ctx.t.run((c) =>
      c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
        .collect(),
    );
    expect(cappedRows).toHaveLength(500);
  }, 30_000);

  test("recurrenceUntil must be a safe-integer Date timestamp even without a freq", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Recurrence Until Lab");
    const base = {
      organizationId,
      name: "Until Workshop",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
    };
    // Freq absent: invalid values previously slipped through the early return.
    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
        ...base,
        slug: "until-no-freq-float",
        recurrenceUntil: 1.5,
      }),
    ).rejects.toThrow(/recurrenceUntil/);
    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
        ...base,
        slug: "until-no-freq-huge",
        recurrenceUntil: 9e15,
      }),
    ).rejects.toThrow(/recurrenceUntil/);
    // Freq present: beyond Date range still rejected.
    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
        ...base,
        slug: "until-daily-huge",
        recurrenceFreq: "daily",
        recurrenceInterval: 1,
        recurrenceUntil: Number.MAX_SAFE_INTEGER,
      }),
    ).rejects.toThrow(/recurrenceUntil/);
    // Valid timestamps are accepted with and without a freq.
    const noFreq = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        ...base,
        slug: "until-no-freq-valid",
        recurrenceUntil: Date.now() + 7 * DAY,
      },
    );
    expect(noFreq.eventTypeId).toBeTruthy();
    const daily = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        ...base,
        slug: "until-daily-valid",
        recurrenceFreq: "daily",
        recurrenceInterval: 1,
        recurrenceUntil: Date.now() + 30 * DAY,
      },
    );
    expect(daily.eventTypeId).toBeTruthy();
  });

  test("getEventType hides archived types from non-staff but staff still see them", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Archived Viewer Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Archived Viewer Workshop",
      slug: "archived-viewer-workshop",
      capacity: 5,
    });
    const before = await ctx.tHarley.query(api.events.eventTypes.getEventType, {
      organizationId,
      eventTypeId,
    });
    expect(before._id).toBe(eventTypeId);
    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId,
    });
    await expect(
      ctx.tHarley.query(api.events.eventTypes.getEventType, {
        organizationId,
        eventTypeId,
      }),
    ).rejects.toThrow(/not available/);
    const staffView = await ctx.tMaker.query(
      api.events.eventTypes.getEventType,
      { organizationId, eventTypeId },
    );
    expect(staffView.status).toBe("archived");
  });

  test("setEventTypeResources/Materials reject >1000 distinct ids before deleting existing links", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Link Cap Lab");
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Link Cap Workshop",
      slug: "link-cap-workshop",
      capacity: 5,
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
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [baselineResourceId],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId,
      materialIds: [baselineMaterialId],
    });

    const { manyResourceIds, manyMaterialIds } = await ctx.t.run(async (c) => {
      const manyResourceIds: Array<Id<"catalogResources">> = [];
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
      }
      const manyMaterialIds: Array<Id<"catalogMaterials">> = [];
      for (let i = 0; i < 1001; i++) {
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

    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
        organizationId,
        eventTypeId,
        resourceIds: manyResourceIds,
      }),
    ).rejects.toThrow(/at most 1000 distinct/);
    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
        organizationId,
        eventTypeId,
        materialIds: manyMaterialIds,
      }),
    ).rejects.toThrow(/at most 1000 distinct/);

    // Existing links survived both rejected replacements.
    const resourceJoins = await ctx.t.run((c) =>
      c.db
        .query("eventTypeResources")
        .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
        .collect(),
    );
    expect(resourceJoins.map((j) => j.resourceId)).toEqual([
      baselineResourceId,
    ]);
    const materialJoins = await ctx.t.run((c) =>
      c.db
        .query("eventTypeMaterials")
        .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
        .collect(),
    );
    expect(materialJoins.map((j) => j.materialId)).toEqual([
      baselineMaterialId,
    ]);

    // >1000 raw entries with <=1000 distinct ids are allowed (distinct cap).
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: Array.from({ length: 1001 }, () => baselineResourceId),
    });
    const dedupedJoins = await ctx.t.run((c) =>
      c.db
        .query("eventTypeResources")
        .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
        .collect(),
    );
    expect(dedupedJoins).toHaveLength(1);
  }, 30_000);

  test("deleteMaterial skips cancelled/rejected bookings but still blocks live/completed ones", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Material Delete Booking Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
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
      capacity: 5,
      priceBookId: priceBookId as Id<"priceBooks">,
    });
    const start = nextMonday9am();
    const bookWithMaterial = async (
      name: string,
    ): Promise<{
      materialId: Id<"catalogMaterials">;
      bookingId: Id<"bookings">;
    }> => {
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
              endsAt: start + HOUR,
              materials: [
                {
                  materialId: materialId as Id<"catalogMaterials">,
                  quantityMilli: 1000,
                },
              ],
            },
          ],
        },
      );
      return {
        materialId: materialId as Id<"catalogMaterials">,
        bookingId: booking.bookingId as Id<"bookings">,
      };
    };

    // Cancelled booking: positive row no longer blocks deletion.
    const cancelled = await bookWithMaterial("Cancelled Material");
    await ctx.t.run((c) =>
      c.db.patch("bookings", cancelled.bookingId, { status: "cancelled" }),
    );
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId: cancelled.materialId,
    });
    expect(
      await ctx.t.run((c) =>
        c.db.get("catalogMaterials", cancelled.materialId),
      ),
    ).toBeNull();

    // Live pending booking blocks; completed still blocks; rejected skips.
    const live = await bookWithMaterial("Live Material");
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: live.materialId,
      }),
    ).rejects.toThrow(/booking materials/);
    await ctx.t.run((c) =>
      c.db.patch("bookings", live.bookingId, { status: "completed" }),
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: live.materialId,
      }),
    ).rejects.toThrow(/booking materials/);
    await ctx.t.run((c) =>
      c.db.patch("bookings", live.bookingId, { status: "rejected" }),
    );
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId: live.materialId,
    });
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
    for (const offset of [0, 1000, 2000, 3000]) {
      occurrenceIds.push(
        await makeOccurrence(ctx, organizationId, eventTypeId, base + offset),
      );
    }
    const firstId = occurrenceIds[0];
    if (!firstId) throw new Error("occurrence missing");
    // Cursor startsAt sits past the exclusive bound (at a row beyond the
    // window): without clamping, the BASE+3000 row (== rangeEndExclusive)
    // leaks into the descending page.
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
    // Cursor startsAt outside the valid Date range fails closed.
    const invalidCursor = JSON.stringify({
      startsAt: 8_640_000_000_000_001,
      creationTime: 0,
      id: firstId,
    });
    await expect(
      ctx.t.run((c) =>
        listOccurrenceDocsByOrgWindow(c, {
          organizationId,
          order: "desc",
          cursor: invalidCursor,
        }),
      ),
    ).rejects.toThrow(/Invalid occurrence page cursor/);
  });

  test("checkInByCode fails closed on colliding codes and trims valid codes", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Checkin Collision Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const dana = await createExtraUser(
      ctx,
      "chk-collision-dana",
      "Dana Checkin",
      "chk-collision-dana@example.test",
    );
    await addMember(ctx, organizationId, dana.id);

    const start = nextMonday9am();
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Checkin Collision Class",
      slug: "checkin-collision-class",
      capacity: 5,
    });
    const occurrenceId = await makeOccurrence(
      ctx,
      organizationId,
      eventTypeId,
      start,
    );
    const regA = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );
    const regB = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );
    const codeA = checkInCodeFor(regA.registrationId, harleyId);
    const collision = "deadbeefdeadbeef";
    await ctx.t.run(async (c) => {
      await c.db.patch("registrations", regA.registrationId, {
        checkInCode: collision,
      });
      await c.db.patch("registrations", regB.registrationId, {
        checkInCode: collision,
      });
    });

    await expect(
      ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
        organizationId,
        code: collision,
      }),
    ).rejects.toThrow(/Check-in code is ambiguous/);

    await ctx.t.run((c) =>
      c.db.patch("registrations", regA.registrationId, {
        checkInCode: codeA,
      }),
    );
    const checked = await ctx.tMaker.mutation(
      api.events.registrations.checkInByCode,
      { organizationId, code: `  ${codeA}  ` },
    );
    expect(checked).toEqual({
      registrationId: regA.registrationId,
      occurrenceId,
    });
    await expect(
      ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
        organizationId,
        code: codeA,
      }),
    ).rejects.toThrow(/Cannot move registration from checkedIn to checkedIn/);
    await flushScheduledFunctions(ctx.t);
  });

  test("updateEventType allows timeZone change before series creation and locks it afterward", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Timezone Lock Lab");
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Timezone Lock Class",
      slug: "timezone-lock-class",
      capacity: 5,
    });

    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId,
      eventTypeId,
      timeZone: "UTC",
    });
    const start = nextMonday9am();
    await ctx.tMaker.mutation(api.events.occurrences.createEventSeries, {
      organizationId,
      eventTypeId,
      firstStartTime: start,
      firstEndTime: start + 60 * 60_000,
    });
    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        timeZone: "Asia/Tokyo",
      }),
    ).rejects.toThrow(/timeZone cannot be changed after series/);

    // No-op update keeping the existing timeZone still succeeds.
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId,
      eventTypeId,
      timeZone: "UTC",
    });
    await flushScheduledFunctions(ctx.t);
  });
});
