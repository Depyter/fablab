import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { zonedDayBounds } from "../shared/zonedTime";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Occurrence/workshop fixtures create benign event text; text moderation is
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

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
) {
  const id = await ctx.t.run(async (c) =>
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

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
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
  _accepter:
    | Ctx["tHarley"]
    | Ctx["tAera"]
    | Ctx["tMaker"]
    | ReturnType<Ctx["t"]["withIdentity"]>,
) {
  // Fixture membership: event/workshop tests exercise scheduling and capacity,
  // not Better Auth invitation acceptance.
  await ctx.t.run(async (c) => {
    const profiles = await c.db.query("userProfile").collect();
    const profile = profiles.find(
      (p) => p.email.trim().toLowerCase() === email.trim().toLowerCase(),
    );
    if (!profile) throw new Error(`profile missing for ${email}`);
    const existing = await c.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q.eq("organizationId", organizationId).eq("userProfileId", profile._id),
      )
      .first();
    if (existing) return;
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: profile._id,
      role,
      status: "active",
    });
  });
}

async function setupOrg(
  ctx: Ctx,
  name = "Events Gap Lab",
): Promise<Id<"organizations">> {
  const organizationId = await createOrg(ctx, name);
  await inviteMember(
    ctx,
    organizationId,
    "delivered+harley@resend.dev",
    "member",
    ctx.tHarley,
  );
  return organizationId;
}

async function auditActions(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
): Promise<Array<{ action: string; details?: string }>> {
  return t.run(async (ctx) => {
    const rows = await ctx.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect();
    return rows.map((row) => ({
      action: row.action,
      details: row.details,
    }));
  });
}

async function eventsFor(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  eventType?: string,
) {
  return t.run(async (ctx) => {
    const rows = await ctx.db
      .query("domainEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect();
    return rows
      .filter((row) => eventType === undefined || row.eventType === eventType)
      .map((row) => ({
        ...row,
        parsed: JSON.parse(row.payload) as Record<string, unknown>,
      }));
  });
}

describe("Phase 7.2 occurrences + workshop schedule gaps", () => {
  test("createOccurrence single mode: defaults, joins, resource/material validation, archive", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const otherOrg = await createOrg(ctx, "Occurrence Other Org");

    const { resourceId: r1 } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Room 1",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      },
    );
    const { resourceId: r2 } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Room 2",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      },
    );
    const { resourceId: otherResource } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId: otherOrg,
        name: "Other Room",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      },
    );
    const { materialId: m1 } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "PLA",
        category: "Filament",
        unit: "g",
        initialStockMilli: 5000,
      },
    );
    const { materialId: emptyMat } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Empty PLA",
        category: "Filament",
        unit: "g",
        initialStockMilli: 0,
      },
    );

    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Single Class",
        slug: "single-class",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [r1],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId,
      materialIds: [m1],
    });

    const start = nextMonday9am();
    const { occurrenceId, eventSeriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const series = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId: eventSeriesId },
    );
    expect(series).toHaveLength(1);
    expect(series[0]).toMatchObject({
      _id: occurrenceId,
      eventTypeId,
      startsAt: start,
      endsAt: start + HOUR,
      capacity: 5,
      registeredCount: 0,
      status: "scheduled",
      resourceIds: [r1],
      materialIds: [m1],
      eventTypeName: "Single Class",
      eventTypeStatus: "active",
      eventTypeVisibility: "public",
      remainingCapacity: 5,
    });

    // Explicit overrides win over joined defaults.
    const override = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start + DAY,
        endsAt: start + DAY + 2 * HOUR,
        capacity: 3,
        resourceIds: [r2],
        materialIds: [],
      },
    );
    const overrideSeries = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId: override.eventSeriesId },
    );
    expect(overrideSeries[0]).toMatchObject({
      capacity: 3,
      resourceIds: [r2],
      materialIds: [],
    });

    // Recurrence-configured event types require createEventSeries.
    const { eventTypeId: recurringType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Recurring",
        slug: "recurring",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        recurrenceFreq: "weekly",
        byWeekday: [1],
        recurrenceCount: 2,
      },
    );
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId: recurringType,
        startsAt: start,
        endsAt: start + HOUR,
      }),
    ).rejects.toThrow(/recurrence configured/);

    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId,
        startsAt: start + 3 * DAY + HOUR,
        endsAt: start + 3 * DAY + HOUR,
      }),
    ).rejects.toThrow(/endsAt must be after/);
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId,
        startsAt: start + 3 * DAY,
        endsAt: start + 3 * DAY + HOUR,
        capacity: 0,
      }),
    ).rejects.toThrow(/capacity/);
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId,
        startsAt: start + 3 * DAY,
        endsAt: start + 3 * DAY + HOUR,
        resourceIds: [otherResource],
      }),
    ).rejects.toThrow(/not found in this organization/);
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId,
        startsAt: start + 3 * DAY,
        endsAt: start + 3 * DAY + HOUR,
        materialIds: [emptyMat],
      }),
    ).rejects.toThrow(/out of stock/);

    // Overlapping use of a quantity-1 resource is rejected.
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId,
        startsAt: start + 30 * 60_000,
        endsAt: start + 90 * 60_000,
        resourceIds: [r1],
      }),
    ).rejects.toThrow(/over capacity/);

    await expect(
      ctx.tHarley.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId,
        startsAt: start + 3 * DAY,
        endsAt: start + 3 * DAY + HOUR,
      }),
    ).rejects.toThrow(/insufficient-role/);

    // Maintenance resources cannot be scheduled; cancel the override
    // occurrence that still committed r2 before taking the resource offline.
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: override.occurrenceId,
    });
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId: r2,
      status: "maintenance",
    });
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId,
        startsAt: start + 4 * DAY,
        endsAt: start + 4 * DAY + HOUR,
        resourceIds: [r2],
      }),
    ).rejects.toThrow(/maintenance/);

    // Archive still cancels future occurrences/registrations and blocks new.
    const reg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId,
    });
    const archivedType = await ctx.tMaker.query(
      api.events.eventTypes.getEventType,
      { organizationId, eventTypeId },
    );
    expect(archivedType.status).toBe("archived");
    const archivedOccurrences = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId: eventSeriesId },
    );
    expect(archivedOccurrences[0]?.status).toBe("cancelled");
    const archivedReg = await ctx.t.run((c) =>
      c.db.get("registrations", reg.registrationId),
    );
    expect(archivedReg?.status).toBe("cancelled");
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId,
        startsAt: start + 5 * DAY,
        endsAt: start + 5 * DAY + HOUR,
      }),
    ).rejects.toThrow(/archived/);
    expect(
      (
        await ctx.tMaker.query(api.events.eventTypes.listEventTypes, {
          organizationId,
        })
      ).some((row) => row._id === eventTypeId),
    ).toBe(false);
  });

  test("updateOccurrence: authz, capacity/seat guard, resource edits, audit, flat reschedule outbox cascade", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Reschedule Lab");
    const dana = await createExtraUser(
      ctx,
      "dana-reschedule",
      "Dana Reschedule",
      "delivered+danareschedule@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+danareschedule@resend.dev",
      "member",
      dana.t,
    );

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Flat Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const { resourceId: r1 } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Room A",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      },
    );
    const { resourceId: r2 } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Room B",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      },
    );
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Flat Workshop",
        slug: "flat-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 3,
        priceBookId,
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
        resourceIds: [r1],
      },
    );

    // Linked flat booking + direct registration create two seats.
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId,
        title: "Harley Seat",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const danaReg = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );

    // Consume booking.created events before rescheduling.
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const beforeNotifications = await ctx.t.run(async (c) =>
      c.db.query("notifications").collect(),
    );
    expect(
      beforeNotifications.some((n) => n.templateKey === "booking.created"),
    ).toBe(true);

    await expect(
      ctx.tHarley.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId,
        capacity: 5,
      }),
    ).rejects.toThrow(/insufficient-role/);

    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId,
        capacity: 1,
      }),
    ).rejects.toThrow(/cannot be below current registrations/);

    // No-op update returns changed:false with no audit/outbox write.
    const auditsBefore = await auditActions(ctx.t, organizationId);
    const noop = await ctx.tMaker.mutation(
      api.events.occurrences.updateOccurrence,
      { organizationId, occurrenceId },
    );
    expect(noop).toEqual({ occurrenceId, changed: false });
    expect((await auditActions(ctx.t, organizationId)).length).toBe(
      auditsBefore.length,
    );

    const capacityUpdate = await ctx.tMaker.mutation(
      api.events.occurrences.updateOccurrence,
      { organizationId, occurrenceId, capacity: 5 },
    );
    expect(capacityUpdate).toEqual({ occurrenceId, changed: true });
    const resourceUpdate = await ctx.tMaker.mutation(
      api.events.occurrences.updateOccurrence,
      { organizationId, occurrenceId, resourceIds: [r2] },
    );
    expect(resourceUpdate.changed).toBe(true);

    const newStart = start + HOUR;
    const rescheduled = await ctx.tMaker.mutation(
      api.events.occurrences.updateOccurrence,
      {
        organizationId,
        occurrenceId,
        startsAt: newStart,
        endsAt: newStart + HOUR,
      },
    );
    expect(rescheduled.changed).toBe(true);
    const audits = await auditActions(ctx.t, organizationId);
    expect(
      audits.some(
        (row) =>
          row.action === "occurrence.updated" &&
          row.details?.includes("capacity"),
      ),
    ).toBe(true);
    expect(
      audits.some(
        (row) =>
          row.action === "occurrence.updated" &&
          row.details?.includes("resourceIds"),
      ),
    ).toBe(true);
    expect(
      audits.some(
        (row) =>
          row.action === "occurrence.updated" &&
          row.details?.includes("startsAt"),
      ),
    ).toBe(true);

    const rescheduleEvents = await eventsFor(
      ctx.t,
      organizationId,
      "occurrence.rescheduled",
    );
    expect(rescheduleEvents).toHaveLength(2);
    expect(
      rescheduleEvents.some(
        (event) =>
          (event.parsed.changed as string[] | undefined)?.[0] === "capacity",
      ),
    ).toBe(true);
    const windowEvent = rescheduleEvents.find((event) =>
      (event.parsed.changed as string[] | undefined)?.includes("startsAt"),
    );
    expect(windowEvent?.parsed).toMatchObject({
      occurrenceId,
      startsAt: newStart,
      previousStartsAt: start,
      changed: ["startsAt", "endsAt"],
    });

    // Outbox cascade: booking lines updated, system message, reminders
    // rescheduled, and rendered booking/occurrence reschedule notifications.
    const processed = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(processed.failed).toBe(0);
    expect(processed.processed).toBeGreaterThanOrEqual(1);
    const ownBooking = await ctx.tHarley.query(
      api.bookings.bookings.getBooking,
      { organizationId, bookingId: booking.bookingId },
    );
    expect(ownBooking.lines[0]).toMatchObject({
      startsAt: newStart,
      endsAt: newStart + HOUR,
    });

    const notifications = await ctx.t.run(async (c) =>
      c.db.query("notifications").collect(),
    );
    const bookingRescheduledForHarley = notifications.find(
      (n) => n.templateKey === "booking.rescheduled",
    );
    if (!bookingRescheduledForHarley) {
      throw new Error("booking.rescheduled notification missing");
    }
    expect(bookingRescheduledForHarley.body).toContain("Harley Seat");
    expect(bookingRescheduledForHarley.body).toContain(
      new Date(newStart).toISOString(),
    );
    expect(bookingRescheduledForHarley.subject).toBe("Booking rescheduled");
    expect(JSON.parse(bookingRescheduledForHarley.payload)).toMatchObject({
      title: "Harley Seat",
      startsAt: new Date(newStart).toISOString(),
      endsAt: new Date(newStart + HOUR).toISOString(),
    });
    const occurrenceRescheduled = notifications.find(
      (n) =>
        n.templateKey === "occurrence.rescheduled" &&
        n.recipientProfileId === dana.id,
    );
    if (!occurrenceRescheduled) {
      throw new Error("occurrence.rescheduled notification missing");
    }
    expect(occurrenceRescheduled.body).toContain("Flat Workshop");
    expect(occurrenceRescheduled.subject).toBe("Occurrence rescheduled");

    const messages = await ctx.t.run(async (c) =>
      c.db.query("commsMessages").collect(),
    );
    expect(
      messages.some(
        (m) =>
          m.senderKind === "system" &&
          m.content.includes(
            `Occurrence rescheduled to ${new Date(newStart).toISOString()}`,
          ),
      ),
    ).toBe(true);

    const reminders = await ctx.t.run(async (c) =>
      c.db.query("reminders").collect(),
    );
    const bookingReminders = reminders.filter(
      (r) =>
        r.aggregateType === "booking" && r.aggregateId === booking.bookingId,
    );
    expect(
      bookingReminders.some(
        (r) => r.status === "scheduled" && r.referenceTime === newStart,
      ),
    ).toBe(true);
    expect(
      bookingReminders.some(
        (r) => r.status === "cancelled" && r.referenceTime === start,
      ),
    ).toBe(true);

    // Time-based linked bookings block occurrence reschedules.
    const { priceBookId: timeBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Time Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId: timeBookId,
      itemId: "fab",
      kind: "time",
      setupFeeCents: 10_000,
      timeRateCents: 20_000,
      unitName: "hour",
    });
    const { eventTypeId: timeTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Time Workshop",
        slug: "time-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: timeBookId,
      },
    );
    const { occurrenceId: timeOccId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: timeTypeId,
        startsAt: start + 7 * DAY,
        endsAt: start + 7 * DAY + HOUR,
      },
    );
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "event",
      eventTypeId: timeTypeId,
      occurrenceId: timeOccId,
      title: "Time Seat",
      description: "x",
      lines: [
        {
          itemId: "fab",
          startsAt: start + 7 * DAY,
          endsAt: start + 7 * DAY + HOUR,
        },
      ],
    });
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId: timeOccId,
        startsAt: start + 7 * DAY + HOUR,
        endsAt: start + 7 * DAY + 2 * HOUR,
      }),
    ).rejects.toThrow(/time-based bookings/);
    void danaReg;
    await flushScheduledFunctions(ctx.t);
  });

  test("cancelOccurrence: payment/link guards, cascade, notifications, outbox cancellation and webhook sanitization", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Cancel Lab");
    const dana = await createExtraUser(
      ctx,
      "dana-cancel",
      "Dana Cancel",
      "delivered+danacancel@resend.dev",
    );
    const eve = await createExtraUser(
      ctx,
      "eve-cancel",
      "Eve Attended",
      "delivered+evecancel@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+danacancel@resend.dev",
      "member",
      dana.t,
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+evecancel@resend.dev",
      "member",
      eve.t,
    );

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Cancel Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Cancel Class",
        slug: "cancel-class",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 10,
        priceBookId,
      },
    );
    const start = nextMonday9am();
    const makeOccurrence = async (offsetDays: number) =>
      await ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId,
        startsAt: start + offsetDays * DAY,
        endsAt: start + offsetDays * DAY + HOUR,
      });

    // Guard 1: linked booking with a recorded payment blocks cancellation.
    const paidOcc = await makeOccurrence(0);
    const paidBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId: paidOcc.occurrenceId,
        title: "Paid seat",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
      organizationId,
      bookingId: paidBooking.bookingId,
      amountCents: 1000,
      mode: "cash",
      reference: "paid-deposit",
    });
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
        organizationId,
        occurrenceId: paidOcc.occurrenceId,
      }),
    ).rejects.toThrow(/Refund\/void linked payments/);

    // Guard 2: fully paid booking blocks cancellation.
    const fullyPaidOcc = await makeOccurrence(1);
    const fullyPaidStart = start + DAY;
    const fullyPaidBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId: fullyPaidOcc.occurrenceId,
        title: "Fully paid seat",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: fullyPaidStart,
            endsAt: fullyPaidStart + HOUR,
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.payments.markBookingPaid, {
      organizationId,
      bookingId: fullyPaidBooking.bookingId,
      receiptString: "FULL-1",
      paymentMode: "cash",
      proof: "receipt",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: fullyPaidBooking.bookingId,
      to: "approved",
    });
    const paidStatus = await ctx.t.run((c) =>
      c.db.get("bookings", fullyPaidBooking.bookingId),
    );
    expect(paidStatus?.status).toBe("paid");
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
        organizationId,
        occurrenceId: fullyPaidOcc.occurrenceId,
      }),
    ).rejects.toThrow(/Refund\/void linked payments/);

    // Guard 3: completed occurrence cannot be cancelled.
    const completedOcc = await makeOccurrence(2);
    await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
      organizationId,
      occurrenceId: completedOcc.occurrenceId,
    });
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
        organizationId,
        occurrenceId: completedOcc.occurrenceId,
      }),
    ).rejects.toThrow(/completed occurrence/);

    // Main cancellation cascade occurrence.
    const targetStart = start + 3 * DAY;
    const targetEnd = targetStart + HOUR;
    const target = await makeOccurrence(3);
    const linkedBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId: target.occurrenceId,
        title: "Pending linked seat",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: targetStart,
            endsAt: targetEnd,
          },
        ],
      },
    );
    const danaReg = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: target.occurrenceId },
    );
    const eveReg = await eve.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: target.occurrenceId },
    );
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: eveReg.registrationId,
    });
    await ctx.tMaker.mutation(
      api.events.registrations.markAttendedRegistration,
      { organizationId, registrationId: eveReg.registrationId },
    );

    // A queued notification for the occurrence is cancelled atomically.
    const preExisting = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: dana.id,
        channel: "email",
        templateKey: "occurrence.cancelled",
        eventType: "occurrence.cancelled",
        aggregateType: "occurrence",
        aggregateId: target.occurrenceId,
        payload: {
          eventTypeName: "Cancel Class",
          startsAt: new Date(targetStart).toISOString(),
        },
        idempotencyKey: "pre-cancel-notification",
      },
    );

    await ctx.tMaker.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
      organizationId,
      url: "https://example.org/cancel-hook",
      events: ["occurrence.cancelled"],
      secret: "cancel-webhook-secret-0123456789abcdefghij",
    });

    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: target.occurrenceId,
    });
    const occurrenceAfter = await ctx.t.run((c) =>
      c.db.get("occurrences", target.occurrenceId),
    );
    expect(occurrenceAfter).toMatchObject({
      status: "cancelled",
      registeredCount: 1,
    });
    expect(
      (
        await ctx.t.run((c) =>
          c.db.get("registrations", danaReg.registrationId),
        )
      )?.status,
    ).toBe("cancelled");
    expect(
      (await ctx.t.run((c) => c.db.get("registrations", eveReg.registrationId)))
        ?.status,
    ).toBe("attended");
    expect(
      (
        await ctx.t.run((c) =>
          c.db.get("notifications", preExisting.notificationId),
        )
      )?.status,
    ).toBe("cancelled");

    // Idempotent repeat does not emit another event.
    const eventsBeforeRepeat = await eventsFor(
      ctx.t,
      organizationId,
      "occurrence.cancelled",
    );
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: target.occurrenceId,
    });
    expect(
      await eventsFor(ctx.t, organizationId, "occurrence.cancelled"),
    ).toHaveLength(eventsBeforeRepeat.length);

    const cancelledEvent = eventsBeforeRepeat.find(
      (e) => e.aggregateId === target.occurrenceId,
    );
    if (!cancelledEvent) throw new Error("occurrence.cancelled missing");
    expect(cancelledEvent.parsed).toMatchObject({
      occurrenceId: target.occurrenceId,
      eventTypeId,
      actorProfileId: ctx.makerId,
      notifyProfileIds: [dana.id],
    });

    // Process outbox: cancels linked pending booking, notifies direct
    // registrant, and enqueues sanitized webhook delivery.
    const firstProcess = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(firstProcess.failed).toBe(0);
    const linkedAfter = await ctx.t.run((c) =>
      c.db.get("bookings", linkedBooking.bookingId),
    );
    expect(linkedAfter?.status).toBe("cancelled");
    expect(linkedAfter?.archivalDeadline).toBeGreaterThan(Date.now());

    const notifications = await ctx.t.run(async (c) =>
      c.db.query("notifications").collect(),
    );
    const occurrenceNotifications = notifications.filter(
      (n) =>
        n.templateKey === "occurrence.cancelled" &&
        n.recipientProfileId === dana.id,
    );
    expect(occurrenceNotifications).toHaveLength(2); // pre-cancelled + new pending
    const pendingOccurrenceNotif = occurrenceNotifications.find(
      (n) => n.idempotencyKey !== "pre-cancel-notification",
    );
    if (!pendingOccurrenceNotif) {
      throw new Error("occurrence.cancelled notification missing");
    }
    expect(pendingOccurrenceNotif).toMatchObject({
      status: "pending",
      recipientProfileId: dana.id,
      aggregateType: "occurrence",
      aggregateId: target.occurrenceId,
    });
    expect(pendingOccurrenceNotif.subject).toBe("Occurrence cancelled");
    expect(pendingOccurrenceNotif.body).toContain("Cancel Class");
    expect(pendingOccurrenceNotif.body).toContain(
      new Date(targetStart).toISOString(),
    );
    const harleyId = await profileIdBySubject(ctx.t, "1");
    expect(
      notifications.some(
        (n) =>
          n.templateKey === "occurrence.cancelled" &&
          n.recipientProfileId === harleyId,
      ),
    ).toBe(false);
    expect(
      notifications.some(
        (n) =>
          n.templateKey === "occurrence.cancelled" &&
          n.recipientProfileId === eve.id,
      ),
    ).toBe(false);

    const deliveries = await ctx.t.run(async (c) =>
      c.db.query("webhookDeliveries").collect(),
    );
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      eventType: "occurrence.cancelled",
      status: "pending",
    });
    expect(deliveries[0]?.payload).not.toContain("notifyProfileIds");
    expect(JSON.parse(deliveries[0]?.payload ?? "{}")).toMatchObject({
      occurrenceId: target.occurrenceId,
      eventTypeId,
      actorProfileId: ctx.makerId,
    });

    // Next pass delivers linked-booking cancellation notifications.
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const afterSecond = await ctx.t.run(async (c) =>
      c.db.query("notifications").collect(),
    );
    expect(
      afterSecond.some(
        (n) =>
          n.templateKey === "booking.cancelled" &&
          n.recipientProfileId === harleyId,
      ),
    ).toBe(true);
    expect(
      afterSecond.some(
        (n) =>
          n.templateKey === "booking.statusChanged" &&
          n.recipientProfileId === harleyId,
      ),
    ).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 7.2 workshop events + booked time slots", () => {
  test("listWorkshopEvents privacy/shape/filters", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Workshop View Lab");
    const dana = await createExtraUser(
      ctx,
      "dana-workshop",
      "Dana Workshop",
      "delivered+danaworkshop@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+danaworkshop@resend.dev",
      "member",
      dana.t,
    );

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Workshop Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Kiln",
        category: "machine",
        type: "kiln",
        description: "x",
        quantityTotal: 2,
      },
    );
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Clay",
        category: "Material",
        unit: "kg",
        initialStockMilli: 5000,
        costPerUnitCents: 50,
      },
    );
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Pottery",
        slug: "pottery",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [resourceId],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId,
      materialIds: [materialId],
    });
    const { eventTypeId: privateTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Secret Pottery",
        slug: "secret-pottery",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "private",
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
        materialIds: [materialId],
      },
    );
    const { occurrenceId: privateOccId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: privateTypeId,
        startsAt: start + 2 * HOUR,
        endsAt: start + 3 * HOUR,
      },
    );
    const pastStart = Date.now() - 2 * DAY;
    const { occurrenceId: pastOccId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: pastStart,
        endsAt: pastStart + HOUR,
      },
    );

    const harleyBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId,
        title: "Harley Pottery",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const danaBooking = await dana.t.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId,
        title: "Dana Pottery",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    await dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: danaBooking.bookingId,
      to: "cancelled",
    });

    const staffView = await ctx.tMaker.query(
      api.events.workshopEvents.listWorkshopEvents,
      { organizationId },
    );
    expect(staffView.upcoming.map((e) => e.sessionId)).toEqual([
      occurrenceId,
      privateOccId,
    ]);
    expect(staffView.past).toEqual([]);
    const publicView = staffView.upcoming.find(
      (e) => e.sessionId === occurrenceId,
    );
    if (!publicView) throw new Error("public workshop event missing");
    expect(publicView).toMatchObject({
      serviceId: eventTypeId,
      serviceName: "Pottery",
      serviceSlug: "pottery",
      date: zonedDayBounds("Asia/Manila", start).startMs,
      startTime: start,
      endTime: start + HOUR,
      maxSlots: 5,
      usedSlots: 1,
      registrationCount: 1,
      cancelledCount: 1,
      statusBreakdown: { cancelled: 1, pending: 1 },
      resources: [{ _id: resourceId, name: "Kiln" }],
      availableMaterials: [{ _id: materialId, name: "Clay" }],
    });
    expect(publicView.attendees).toHaveLength(1);
    const attendee = publicView.attendees[0];
    expect(attendee).toMatchObject({
      projectId: harleyBooking.bookingId,
      bookingId: harleyBooking.bookingId,
      name: "Harley",
      email: "delivered+harley@resend.dev",
      status: "pending",
      pfpUrl: null,
    });
    expect(typeof attendee?.createdAt).toBe("number");
    expect(attendee?.conversationId).toBeTruthy();
    expect(attendee?.roomId).toBe(attendee?.conversationId);
    expect(attendee?.threadId).toBeTruthy();
    expect(
      JSON.stringify(publicView.availableMaterials).includes("costPerUnit"),
    ).toBe(false);

    // Member sees only own attendee rows, own email, and no private events.
    const memberView = await ctx.tHarley.query(
      api.events.workshopEvents.listWorkshopEvents,
      { organizationId },
    );
    expect(memberView.upcoming.map((e) => e.sessionId)).toEqual([occurrenceId]);
    const memberEvent = memberView.upcoming[0];
    if (!memberEvent) throw new Error("member workshop event missing");
    expect(memberEvent.attendees).toHaveLength(1);
    expect(memberEvent.attendees[0]).toMatchObject({
      bookingId: harleyBooking.bookingId,
      email: "delivered+harley@resend.dev",
    });
    expect(memberEvent).toMatchObject({
      registrationCount: 1,
      cancelledCount: 0,
      statusBreakdown: { pending: 1 },
    });
    expect(JSON.stringify(memberEvent)).not.toContain(
      "delivered+danaworkshop@resend.dev",
    );
    expect(JSON.stringify(memberEvent)).not.toContain("Secret Pottery");

    // Past/upcoming/all filters + serviceId/startTime exact filters.
    const pastOnly = await ctx.tMaker.query(
      api.events.workshopEvents.listWorkshopEvents,
      { organizationId, status: "past" },
    );
    expect(pastOnly.upcoming).toEqual([]);
    expect(pastOnly.past.map((e) => e.sessionId)).toEqual([pastOccId]);
    const all = await ctx.tMaker.query(
      api.events.workshopEvents.listWorkshopEvents,
      { organizationId, status: "all" },
    );
    expect(all.upcoming).toHaveLength(2);
    expect(all.past).toHaveLength(1);
    const byService = await ctx.tMaker.query(
      api.events.workshopEvents.listWorkshopEvents,
      { organizationId, serviceId: privateTypeId },
    );
    expect(byService.upcoming.map((e) => e.sessionId)).toEqual([privateOccId]);
    const byStart = await ctx.tMaker.query(
      api.events.workshopEvents.listWorkshopEvents,
      { organizationId, startTime: start },
    );
    expect(byStart.upcoming.map((e) => e.sessionId)).toEqual([occurrenceId]);
    await expect(
      ctx.tMaker.query(api.events.workshopEvents.listWorkshopEvents, {
        organizationId,
        startTime: Number.POSITIVE_INFINITY,
      }),
    ).rejects.toThrow(/finite/);

    // Cancelled occurrences are excluded.
    const { occurrenceId: cancelledOccId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start + 4 * DAY,
        endsAt: start + 4 * DAY + HOUR,
      },
    );
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: cancelledOccId,
    });
    const afterCancel = await ctx.tMaker.query(
      api.events.workshopEvents.listWorkshopEvents,
      { organizationId },
    );
    expect(
      afterCancel.upcoming.some((e) => e.sessionId === cancelledOccId),
    ).toBe(false);
  });

  test("getBookedTimeSlots: day bounds, filters, overlap, dedupe, privacy", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Slots Lab");
    const otherOrg = await createOrg(ctx, "Slots Other Lab");

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Slot Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Slot Class",
        slug: "slot-class",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const { eventTypeId: otherTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: otherOrg,
        name: "Other Event",
        slug: "other-event",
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
        name: "Room R",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 2,
      },
    );

    const start = nextMonday9am();
    const bounds = zonedDayBounds("Asia/Manila", start);

    const { occurrenceId: occ1 } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start + HOUR,
        endsAt: start + 2 * HOUR,
        resourceIds: [resourceId],
      },
    );
    const { occurrenceId: occ2 } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start + 6 * HOUR,
        endsAt: start + 7 * HOUR,
      },
    );
    const { occurrenceId: cancelledOcc } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: bounds.endMs,
        endsAt: bounds.endMs + HOUR,
      },
    );
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: cancelledOcc,
    });

    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Secret booking title",
        description: "x",
        lines: [
          { itemId: "ticket", startsAt: start, endsAt: start + HOUR },
          {
            itemId: "ticket",
            startsAt: start + 2 * HOUR,
            endsAt: start + 3 * HOUR,
            resourceId,
          },
          {
            itemId: "ticket",
            startsAt: start + 6 * HOUR,
            endsAt: start + 7 * HOUR,
          },
          {
            itemId: "ticket",
            startsAt: bounds.startMs - HOUR,
            endsAt: bounds.startMs,
          },
          {
            itemId: "ticket",
            startsAt: bounds.endMs,
            endsAt: bounds.endMs + HOUR,
          },
        ],
      },
    );
    const cancelledBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Cancelled booking",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 4 * HOUR,
            endsAt: start + 5 * HOUR,
          },
        ],
      },
    );
    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: cancelledBooking.bookingId,
      to: "cancelled",
    });
    const bookingDoc = await ctx.t.run((c) =>
      c.db.get("bookings", booking.bookingId),
    );
    const lines = await ctx.t.run(async (c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking.bookingId))
        .collect(),
    );
    const lineAt9 = lines.find(
      (l) => l.startsAt === start && l.endsAt === start + HOUR,
    );
    if (!lineAt9 || !bookingDoc) throw new Error("booking lines missing");

    const slots = await ctx.t.query(
      api.bookings.availability.getBookedTimeSlots,
      { eventTypeId, date: start },
    );
    // Edge windows (ending at start / starting at end), cancelled items, and
    // the duplicate 6h-7h window collapse as expected.
    expect(slots.map((s) => [s.startTime, s.endTime, s.source])).toEqual([
      [start, start + HOUR, "bookingLine"],
      [start + HOUR, start + 2 * HOUR, "occurrence"],
      [start + 2 * HOUR, start + 3 * HOUR, "bookingLine"],
      [start + 6 * HOUR, start + 7 * HOUR, "bookingLine"],
    ]);
    expect(slots[0]).toMatchObject({
      usageId: lineAt9._id,
      startTime: start,
      endTime: start + HOUR,
      source: "bookingLine",
    });
    expect(slots[1]).toMatchObject({
      usageId: occ1,
      source: "occurrence",
    });
    expect(slots[3]?.usageId).not.toBe(occ2);
    for (const slot of slots) {
      expect(Object.keys(slot).sort()).toEqual(
        ["endTime", "source", "startTime", "usageId"].sort(),
      );
    }
    expect(JSON.stringify(slots)).not.toContain("Secret booking title");
    expect(JSON.stringify(slots)).not.toContain("Harley");

    const byResource = await ctx.t.query(
      api.bookings.availability.getBookedTimeSlots,
      { eventTypeId, date: start, resourceId },
    );
    expect(byResource.map((s) => [s.usageId, s.source])).toEqual([
      [occ1, "occurrence"],
      [
        lines.find(
          (l) =>
            l.startsAt === start + 2 * HOUR && l.endsAt === start + 3 * HOUR,
        )?._id,
        "bookingLine",
      ],
    ]);

    const excluded = await ctx.t.query(
      api.bookings.availability.getBookedTimeSlots,
      { eventTypeId, date: start, excludeLineId: lineAt9._id },
    );
    expect(excluded.some((s) => s.usageId === lineAt9._id)).toBe(false);
    expect(
      await ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
        orgSlug: "missing-org",
        eventTypeId,
        date: start,
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
        eventTypeId: otherTypeId,
        date: start,
      }),
    ).toEqual([]);
    await expect(
      ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
        eventTypeId,
        date: Number.NaN,
      }),
    ).rejects.toThrow();

    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId,
    });
    expect(
      await ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
        eventTypeId,
        date: start,
      }),
    ).toEqual([]);
    await flushScheduledFunctions(ctx.t);
  });

  test("availability guard on registration/transfer/booking creation and org-scoped getMyRegistrations", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Availability Guard Lab");
    const dana = await createExtraUser(
      ctx,
      "dana-availability",
      "Dana Availability",
      "delivered+danaavailability@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+danaavailability@resend.dev",
      "member",
      dana.t,
    );
    const otherOrg = await createOrg(ctx, "Availability Other Lab");
    await inviteMember(
      ctx,
      otherOrg,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Flat Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 1000,
    });
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Available Workshop",
        slug: "available-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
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
      },
    );
    const reg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );

    // getMyRegistrations resolves default org and returns org-scoped rows.
    const mine = await ctx.tHarley.query(
      api.events.registrations.getMyRegistrations,
      {},
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      _id: reg.registrationId,
      organizationId,
      eventTypeName: "Available Workshop",
    });

    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId,
      eventTypeId,
      availability: "unavailable",
    });
    await expect(
      ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
        organizationId,
        occurrenceId,
      }),
    ).rejects.toThrow(/unavailable/);
    await expect(
      ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: reg.registrationId,
        targetProfileId: dana.id,
      }),
    ).rejects.toThrow(/unavailable/);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId,
        title: "Direct unavailable booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      }),
    ).rejects.toThrow(/unavailable/);

    // Remove Harley's membership from the registration org; registration is
    // no longer visible via the remaining org, and explicit org access fails.
    const members = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId },
    );
    const harleyMembership = members.find(
      (m) => m.email === "delivered+harley@resend.dev",
    );
    if (!harleyMembership) throw new Error("harley membership missing");
    await ctx.tMaker.mutation(api.identity.memberships.removeMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    const afterRemoval = await ctx.tHarley.query(
      api.events.registrations.getMyRegistrations,
      {},
    );
    expect(afterRemoval).toEqual([]);
    await expect(
      ctx.tHarley.query(api.events.registrations.getMyRegistrations, {
        organizationId,
      }),
    ).rejects.toThrow(/Not a member/);
    const lonely = await createExtraUser(
      ctx,
      "lonely-reg",
      "Lonely Reg",
      "lonelyreg@example.test",
    );
    await expect(
      lonely.t.query(api.events.registrations.getMyRegistrations, {}),
    ).rejects.toThrow(/Organization required/);
    await flushScheduledFunctions(ctx.t);
  });

  test("bookingLine resource usage blocks create/update occurrence capacity", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Booking Capacity Lab");
    const start = nextMonday9am();
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Time Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "fab",
      kind: "time",
      setupFeeCents: 1000,
      timeRateCents: 1000,
      unitName: "hour",
    });
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Single Laser",
        category: "machine",
        type: "laser",
        description: "x",
        quantityTotal: 1,
      },
    );
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Laser Machine",
        slug: "laser-machine",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "service_job",
      eventTypeId,
      title: "Booked machine slot",
      description: "x",
      lines: [
        {
          itemId: "fab",
          startsAt: start,
          endsAt: start + HOUR,
          resourceId,
        },
      ],
    });
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId,
        startsAt: start + 15 * 60_000,
        endsAt: start + HOUR + 15 * 60_000,
        resourceIds: [resourceId],
      }),
    ).rejects.toThrow(/over capacity/);

    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start + 3 * HOUR,
        endsAt: start + 4 * HOUR,
        resourceIds: [resourceId],
      },
    );
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId,
        startsAt: start + 15 * 60_000,
        endsAt: start + HOUR + 15 * 60_000,
      }),
    ).rejects.toThrow(/over capacity/);
    await flushScheduledFunctions(ctx.t);
  });

  test("archiveEventType reuses cancel guards/cascades atomically and emits occurrence.cancelled", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Archive Guard Lab");
    const dana = await createExtraUser(
      ctx,
      "dana-archive",
      "Dana Archive",
      "delivered+danaarchive@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+danaarchive@resend.dev",
      "member",
      dana.t,
    );
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Archive Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 5000,
    });
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Archive Guard Workshop",
        slug: "archive-guard-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const start = nextMonday9am();
    const occNoPay = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const occPaid = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start + DAY,
        endsAt: start + DAY + HOUR,
      },
    );
    const reg = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      {
        organizationId,
        occurrenceId: occNoPay.occurrenceId,
      },
    );
    const paidBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId: occPaid.occurrenceId,
        title: "Paid archive seat",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + DAY,
            endsAt: start + DAY + HOUR,
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
      organizationId,
      bookingId: paidBooking.bookingId,
      amountCents: 1000,
      mode: "cash",
      reference: "archive-paid",
    });

    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
        organizationId,
        eventTypeId,
      }),
    ).rejects.toThrow(/Refund\/void linked payments/);
    const rolledBack = await ctx.t.run(async (c) => ({
      eventType: await c.db.get("eventTypes", eventTypeId),
      occNoPay: await c.db.get("occurrences", occNoPay.occurrenceId),
      reg: await c.db.get("registrations", reg.registrationId),
      paid: await c.db.get("bookings", paidBooking.bookingId),
    }));
    expect(rolledBack.eventType?.status).toBe("active");
    expect(rolledBack.occNoPay?.status).toBe("scheduled");
    expect(rolledBack.reg?.status).toBe("registered");
    expect(rolledBack.paid?.status).toBe("pending");

    // Second event type (no paid links) archives with full cancellation.
    const { eventTypeId: cleanTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Clean Archive Workshop",
        slug: "clean-archive-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const clean = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: cleanTypeId,
        startsAt: start + 2 * DAY,
        endsAt: start + 2 * DAY + HOUR,
      },
    );
    const cleanReg = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      {
        organizationId,
        occurrenceId: clean.occurrenceId,
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId: cleanTypeId,
    });
    const cleanAfter = await ctx.t.run(async (c) => ({
      eventType: await c.db.get("eventTypes", cleanTypeId),
      occurrence: await c.db.get("occurrences", clean.occurrenceId),
      reg: await c.db.get("registrations", cleanReg.registrationId),
    }));
    expect(cleanAfter.eventType?.status).toBe("archived");
    expect(cleanAfter.occurrence?.status).toBe("cancelled");
    expect(cleanAfter.reg?.status).toBe("cancelled");
    const cancelledEvents = await eventsFor(
      ctx.t,
      organizationId,
      "occurrence.cancelled",
    );
    expect(
      cancelledEvents.some((event) => event.aggregateId === clean.occurrenceId),
    ).toBe(true);
    const audits = await auditActions(ctx.t, organizationId);
    expect(audits.some((row) => row.action === "occurrence.cancelled")).toBe(
      true,
    );
    await flushScheduledFunctions(ctx.t);
  });
});
