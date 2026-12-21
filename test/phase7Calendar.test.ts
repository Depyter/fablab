import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { flushScheduledFunctions, setupUsers } from "./helper";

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

describe("Phase 7.2 calendar read model", () => {
  test("getCalendarFrame + getCalendarBookings role visibility, placeholders, redaction, sorting, validation", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Calendar Gap Lab");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const sofia = await createExtraUser(
      ctx,
      "sofia-staff",
      "Sofia Staff",
      "delivered+sofia@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+sofia@resend.dev",
      "staff",
      sofia.t,
    );
    const dana = await createExtraUser(
      ctx,
      "dana-cal",
      "Dana Calendar",
      "delivered+danacal@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+danacal@resend.dev",
      "member",
      dana.t,
    );
    const carl = await createExtraUser(
      ctx,
      "carl-cal",
      "Carl Calendar",
      "delivered+carlcal@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+carlcal@resend.dev",
      "member",
      carl.t,
    );
    const { priceBookId: flatBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Cal Flat", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId: flatBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const { priceBookId: timeBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Cal Time", currency: "PHP" },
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
    const { eventTypeId: alphaTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Alpha Workshop",
        slug: "alpha-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: flatBookId,
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
      organizationId,
      name: "Beta Fab",
      slug: "beta-fab",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: timeBookId,
    });
    await ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
      organizationId,
      name: "Gamma Unavailable",
      slug: "gamma-unavailable",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      availability: "unavailable",
    });

    const { resourceId: r1 } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Room One",
        category: "room",
        type: "space",
        description: "first",
        quantityTotal: 3,
      },
    );
    const { resourceId: r2 } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Room Two",
        category: "room",
        type: "space",
        description: "second",
        quantityTotal: 1,
        status: "unavailable",
      },
    );
    const { resourceId: r3 } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Laser Three",
        category: "machine",
        type: "laser",
        description: "third",
        quantityTotal: 1,
        status: "maintenance",
      },
    );

    // Frame: role mapping + serviceCategoryType + staff-only resources.
    const ownerFrame = await ctx.tMaker.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId },
    );
    expect(ownerFrame.role).toBe("admin");
    expect(ownerFrame.services.map((s) => s.name)).toEqual([
      "Alpha Workshop",
      "Beta Fab",
      "Gamma Unavailable",
    ]);
    expect(ownerFrame.services).toEqual([
      expect.objectContaining({
        name: "Alpha Workshop",
        status: "Available",
        serviceCategoryType: "WORKSHOP",
      }),
      expect.objectContaining({
        name: "Beta Fab",
        status: "Available",
        serviceCategoryType: "FABRICATION",
      }),
      expect.objectContaining({
        name: "Gamma Unavailable",
        status: "Unavailable",
        serviceCategoryType: "WORKSHOP",
      }),
    ]);
    expect(ownerFrame.resources).toEqual([
      {
        _id: r3,
        name: "Laser Three",
        category: "machine",
        description: "third",
        status: "Under Maintenance",
      },
      {
        _id: r1,
        name: "Room One",
        category: "room",
        description: "first",
        status: "Available",
      },
      {
        _id: r2,
        name: "Room Two",
        category: "room",
        description: "second",
        status: "Unavailable",
      },
    ]);
    const staffFrame = await sofia.t.query(
      api.calendar.booking.getCalendarFrame,
      {
        organizationId,
      },
    );
    expect(staffFrame.role).toBe("maker");
    expect(staffFrame.resources).toHaveLength(3);
    const memberFrame = await ctx.tHarley.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId },
    );
    expect(memberFrame.role).toBe("client");
    expect(memberFrame.resources).toEqual([]);
    expect(memberFrame.services).toHaveLength(3);

    // Range validation.
    await expect(
      ctx.tHarley.query(api.calendar.booking.getCalendarBookings, {
        organizationId,
        startTime: 1000,
        endTime: 1000,
        tab: "services",
      }),
    ).rejects.toThrow(/endTime must be after startTime/);
    await expect(
      ctx.tHarley.query(api.calendar.booking.getCalendarBookings, {
        organizationId,
        startTime: 0,
        endTime: 400 * DAY,
        tab: "services",
      }),
    ).rejects.toThrow(/must not exceed 366 days/);
    await expect(
      ctx.tHarley.query(api.calendar.booking.getCalendarBookings, {
        organizationId,
        startTime: 1.5,
        endTime: 1000,
        tab: "services",
      }),
    ).rejects.toThrow(/safe integer/);

    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: alphaTypeId,
        startsAt: start,
        endsAt: start + HOUR,
        resourceIds: [r1],
      },
    );

    const bookA = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: alphaTypeId,
        occurrenceId,
        title: "Harley Booking A",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const bookB = await dana.t.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "event",
      eventTypeId: alphaTypeId,
      occurrenceId,
      title: "Dana Booking B",
      description: "x",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
    });
    const bookC = await carl.t.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "event",
      eventTypeId: alphaTypeId,
      occurrenceId,
      title: "Carl Booking C",
      description: "x",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
    });
    for (const bookingId of [bookA.bookingId, bookB.bookingId]) {
      await ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
        organizationId,
        bookingId,
        makerId: sofia.id,
      });
    }
    // Cancelled booking excluded from calendar.
    const bookCancelled = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: alphaTypeId,
        title: "Harley Cancelled",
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
    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: bookCancelled.bookingId,
      to: "cancelled",
    });

    const rangeStart = start - HOUR;
    const rangeEnd = start + 5 * DAY;
    const ownerServices = await ctx.tMaker.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "services",
      },
    );
    expect(ownerServices.map((i) => i._id).sort()).toEqual(
      [
        bookA.bookingId,
        bookB.bookingId,
        bookC.bookingId,
        `available-ws-${occurrenceId}`,
      ].sort(),
    );
    const placeholder = ownerServices.find(
      (i) => i._id === `available-ws-${occurrenceId}`,
    );
    expect(placeholder).toEqual({
      _id: `available-ws-${occurrenceId}`,
      startTime: start,
      endTime: start + HOUR,
      projectId: null,
      projectAlias: "Alpha Workshop",
      projectStatus: "approved",
      clientName: "2 slots available",
      serviceId: alphaTypeId,
      resourceId: null,
    });
    const ownerA = ownerServices.find((i) => i._id === bookA.bookingId);
    expect(ownerA).toMatchObject({
      startTime: start,
      endTime: start + HOUR,
      projectId: bookA.bookingId,
      projectAlias: "Harley Booking A",
      projectStatus: "pending",
      clientName: "Harley",
      serviceId: alphaTypeId,
      resourceId: null,
    });
    expect(ownerServices.some((i) => i._id === bookCancelled.bookingId)).toBe(
      false,
    );
    // Deterministic sort by startTime then _id.
    for (let i = 1; i < ownerServices.length; i++) {
      const prev = ownerServices[i - 1];
      const cur = ownerServices[i];
      if (!prev || !cur) continue;
      expect(
        prev.startTime < cur.startTime ||
          (prev.startTime === cur.startTime && prev._id < cur._id),
      ).toBe(true);
    }

    // Staff (maker) services tab: all bookings + placeholder (staff tier
    // sees the full lab calendar, same as owner/admin).
    const staffServices = await sofia.t.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "services",
      },
    );
    expect(staffServices.map((i) => i._id).sort()).toEqual(
      [
        bookA.bookingId,
        bookB.bookingId,
        bookC.bookingId,
        `available-ws-${occurrenceId}`,
      ].sort(),
    );
    // Member services tab: own bookings only, no placeholders.
    const harleyServices = await ctx.tHarley.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "services",
      },
    );
    expect(harleyServices.map((i) => i._id)).toEqual([bookA.bookingId]);
    expect(JSON.stringify(harleyServices)).not.toContain("Dana");
    const danaServices = await dana.t.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "services",
      },
    );
    expect(danaServices.map((i) => i._id)).toEqual([bookB.bookingId]);
    expect(JSON.stringify(danaServices)).not.toContain("Harley Booking A");
    expect(JSON.stringify(danaServices)).not.toContain("Carl Booking C");

    // Resources tab: resource-usage bookings + staff occurrence placeholders.
    const resDana = await dana.t.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "event",
      eventTypeId: alphaTypeId,
      title: "Dana Resource Booking",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + 2 * DAY,
          endsAt: start + 2 * DAY + HOUR,
          resourceId: r1,
        },
      ],
    });
    const resHarley = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: alphaTypeId,
        title: "Harley Resource Booking",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 3 * DAY,
            endsAt: start + 3 * DAY + HOUR,
            resourceId: r1,
          },
        ],
      },
    );
    const resCancelled = await dana.t.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: alphaTypeId,
        title: "Dana Cancelled Resource",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 4 * DAY,
            endsAt: start + 4 * DAY + HOUR,
            resourceId: r1,
          },
        ],
      },
    );
    await dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: resCancelled.bookingId,
      to: "cancelled",
    });

    const ownerResources = await ctx.tMaker.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "resources",
      },
    );
    const ownerResDana = ownerResources.find(
      (i) => i.projectId === resDana.bookingId,
    );
    expect(ownerResDana).toMatchObject({
      projectId: resDana.bookingId,
      projectAlias: "Dana Resource Booking",
      projectStatus: "pending",
      clientName: "Dana Calendar",
      serviceId: alphaTypeId,
      resourceId: r1,
    });
    expect(
      ownerResources.some((i) => i.projectId === resCancelled.bookingId),
    ).toBe(false);
    const occResourcePlaceholder = ownerResources.find(
      (i) => i._id === `available-ws-${occurrenceId}-${r1}`,
    );
    expect(occResourcePlaceholder).toEqual({
      _id: `available-ws-${occurrenceId}-${r1}`,
      startTime: start,
      endTime: start + HOUR,
      projectId: null,
      projectAlias: "Alpha Workshop",
      projectStatus: "approved",
      clientName: "2 slots available",
      serviceId: alphaTypeId,
      resourceId: r1,
    });

    const harleyResources = await ctx.tHarley.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "resources",
      },
    );
    const ownResourceItem = harleyResources.find(
      (i) => i.projectId === resHarley.bookingId,
    );
    expect(ownResourceItem).toMatchObject({
      projectAlias: "Harley Resource Booking",
      clientName: "Harley",
      projectStatus: "pending",
      resourceId: r1,
    });
    const redactedDana = harleyResources.find(
      (i) =>
        i.projectId === null &&
        i.resourceId === r1 &&
        i.startTime === start + 2 * DAY,
    );
    expect(redactedDana).toMatchObject({
      projectId: null,
      projectAlias: "Reserved Slot",
      projectStatus: "pending",
      clientName: "Reserved Slot",
      serviceId: null,
      resourceId: r1,
    });
    // Redacted slot uses an opaque synthetic id, never the raw line id.
    expect(redactedDana?._id).toMatch(/^reserved-slot-/);
    const danaResourceLines = await ctx.t.run(async (c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", resDana.bookingId))
        .collect(),
    );
    for (const line of danaResourceLines) {
      expect(redactedDana?._id).not.toBe(line._id);
    }
    expect(harleyResources.some((i) => i._id.startsWith("available-ws-"))).toBe(
      false,
    );
    expect(JSON.stringify(harleyResources)).not.toContain("Dana Resource");
    expect(JSON.stringify(harleyResources)).not.toContain("Dana Calendar");
    expect(
      harleyResources.some((i) => i.projectId === resCancelled.bookingId),
    ).toBe(false);
    await flushScheduledFunctions(ctx.t);
  });

  test("getCalendarFrame hides private types for non-staff and derives platform admin role", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Calendar Visibility Lab");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const platformAdmin = await createExtraUser(
      ctx,
      "platform-cal-admin",
      "Platform Cal Admin",
      "delivered+platformcal@resend.dev",
    );
    await ctx.t.run((c) =>
      c.db.patch("userProfile", platformAdmin.id, {
        privileges: ["platform.admin"],
      }),
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+platformcal@resend.dev",
      "member",
      platformAdmin.t,
    );
    const base = {
      organizationId,
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
    };
    await ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
      ...base,
      name: "Public Type",
      slug: "public-type",
      visibility: "public",
    });
    await ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
      ...base,
      name: "Unlisted Type",
      slug: "unlisted-type",
      visibility: "unlisted",
    });
    await ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
      ...base,
      name: "Private Type",
      slug: "private-type",
      visibility: "private",
    });
    await ctx.tMaker.mutation(api.catalog.resources.createResource, {
      organizationId,
      name: "Visibility Room",
      category: "room",
      type: "space",
      description: "x",
      quantityTotal: 2,
    });

    const memberFrame = await ctx.tHarley.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId },
    );
    expect(memberFrame.role).toBe("client");
    expect(memberFrame.services.map((s) => s.name)).toEqual([
      "Public Type",
      "Unlisted Type",
    ]);
    expect(memberFrame.resources).toEqual([]);

    const adminFrame = await platformAdmin.t.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId },
    );
    expect(adminFrame.role).toBe("admin");
    expect(adminFrame.services.map((s) => s.name)).toEqual([
      "Private Type",
      "Public Type",
      "Unlisted Type",
    ]);
    expect(adminFrame.resources).toHaveLength(1);

    const ownerFrame = await ctx.tMaker.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId },
    );
    expect(ownerFrame.role).toBe("admin");
    expect(ownerFrame.services.map((s) => s.name)).toContain("Private Type");
  });
});
