import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import {
  createBetterAuthUser,
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Calendar fixtures create benign event/booking content; text moderation is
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

async function bindSetupUser(
  ctx: Ctx,
  subject: string,
  name: string,
  _email: string,
): Promise<ReturnType<Ctx["t"]["withIdentity"]>> {
  return ctx.t.withIdentity({
    subject: resolveTestSubject(ctx.t, subject),
    name,
  });
}

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
) {
  const authId = await createBetterAuthUser(ctx.t, { name, email });
  const id = await ctx.t.run(async (c) =>
    c.db.insert("userProfile", {
      userId: authId,
      name,
      email,
      privileges: [],
      platformAdmin: false,
      accountStatus: "active",
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: authId, name }), userId };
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
    ctx.tHarley = await bindSetupUser(
      ctx,
      "1",
      "Harley",
      "delivered+harley@resend.dev",
    );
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
    const ownerServicesRes = await ctx.tMaker.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "services",
      },
    );
    expect(ownerServicesRes.truncated).toBe(false);
    const ownerServices = ownerServicesRes.items;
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
    const staffServicesRes = await sofia.t.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "services",
      },
    );
    expect(staffServicesRes.truncated).toBe(false);
    const staffServices = staffServicesRes.items;
    expect(staffServices.map((i) => i._id).sort()).toEqual(
      [
        bookA.bookingId,
        bookB.bookingId,
        bookC.bookingId,
        `available-ws-${occurrenceId}`,
      ].sort(),
    );
    // Member services tab: own bookings only, no placeholders.
    const harleyServicesRes = await ctx.tHarley.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "services",
      },
    );
    expect(harleyServicesRes.truncated).toBe(false);
    const harleyServices = harleyServicesRes.items;
    expect(harleyServices.map((i) => i._id)).toEqual([bookA.bookingId]);
    expect(JSON.stringify(harleyServices)).not.toContain("Dana");
    const danaServicesRes = await dana.t.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "services",
      },
    );
    expect(danaServicesRes.truncated).toBe(false);
    const danaServices = danaServicesRes.items;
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

    const ownerResourcesRes = await ctx.tMaker.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "resources",
      },
    );
    expect(ownerResourcesRes.truncated).toBe(false);
    const ownerResources = ownerResourcesRes.items;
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

    const harleyResourcesRes = await ctx.tHarley.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "resources",
      },
    );
    expect(harleyResourcesRes.truncated).toBe(false);
    const harleyResources = harleyResourcesRes.items;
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
    ctx.tHarley = await bindSetupUser(
      ctx,
      "1",
      "Harley",
      "delivered+harley@resend.dev",
    );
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
        platformAdmin: true,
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

  test("calendar authorization ignores org.create for staff tier and hides private/archived/moderated items from members", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Calendar Authz Lab");
    const creator = await createExtraUser(
      ctx,
      "cal-creator",
      "Creator Member",
      "cal-creator@example.test",
    );
    await ctx.t.run((c) =>
      c.db.patch("userProfile", creator.id, {
        privileges: ["org.create"],
        platformAdmin: false,
      }),
    );
    const staff = await createExtraUser(
      ctx,
      "cal-staff",
      "Calendar Staff",
      "cal-staff@example.test",
    );
    const admin = await createExtraUser(
      ctx,
      "cal-admin",
      "Calendar Admin",
      "cal-admin@example.test",
    );
    const platformAdmin = await createExtraUser(
      ctx,
      "cal-platform-admin",
      "Calendar Platform Admin",
      "cal-platform-admin@example.test",
    );
    await ctx.t.run((c) =>
      c.db.patch("userProfile", platformAdmin.id, {
        privileges: ["platform.admin"],
        platformAdmin: true,
      }),
    );
    const addMembership = async (
      profileId: Id<"userProfile">,
      role: "admin" | "staff" | "member",
    ) =>
      await ctx.t.run((c) =>
        c.db.insert("memberships", {
          organizationId,
          userProfileId: profileId,
          role,
          status: "active",
        }),
      );
    await addMembership(creator.id, "member");
    await addMembership(staff.id, "staff");
    await addMembership(admin.id, "admin");
    await addMembership(platformAdmin.id, "member");

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Cal Authz Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const eventBase = {
      organizationId,
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId,
    };
    const { eventTypeId: publicTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        ...eventBase,
        name: "Public Active Service",
        slug: "public-active-service",
        visibility: "public",
      },
    );
    const { eventTypeId: unlistedTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        ...eventBase,
        name: "Unlisted Active Service",
        slug: "unlisted-active-service",
        visibility: "unlisted",
      },
    );
    expect(unlistedTypeId).toBeDefined();
    const { eventTypeId: privateTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        ...eventBase,
        name: "Private Service",
        slug: "private-service",
        visibility: "private",
      },
    );
    const { eventTypeId: archivedTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        ...eventBase,
        name: "Archived Service",
        slug: "archived-service",
        visibility: "public",
      },
    );
    const { eventTypeId: moderatedTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        ...eventBase,
        name: "Moderated Service",
        slug: "moderated-service",
        visibility: "public",
      },
    );
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Authz Room",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 2,
      },
    );

    const start = nextMonday9am();
    const linesAt = (offsetDays: number, withResource: boolean) => [
      {
        itemId: "ticket",
        startsAt: start + offsetDays * DAY,
        endsAt: start + offsetDays * DAY + HOUR,
        ...(withResource ? { resourceId } : {}),
      },
    ];
    const book = async (
      actor: ReturnType<Ctx["t"]["withIdentity"]>,
      eventTypeId: Id<"eventTypes">,
      title: string,
      offsetDays: number,
      options: {
        participantProfileId?: Id<"userProfile">;
        resource?: boolean;
      } = {},
    ) =>
      await actor.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "event" as const,
        eventTypeId,
        title,
        description: "x",
        ...(options.participantProfileId
          ? { participantProfileId: options.participantProfileId }
          : {}),
        lines: linesAt(offsetDays, options.resource ?? false),
      });

    // Member-owned services bookings covering each hidden condition.
    const ownClean = await book(
      creator.t,
      publicTypeId,
      "Own Clean Booking",
      2,
    );
    const ownPending = await book(
      ctx.tMaker,
      publicTypeId,
      "Own Pending Booking",
      3,
      { participantProfileId: creator.id },
    );
    const ownPrivate = await book(
      ctx.tMaker,
      privateTypeId,
      "Own Private Booking",
      4,
      { participantProfileId: creator.id },
    );
    const ownModeratedType = await book(
      ctx.tMaker,
      moderatedTypeId,
      "Own Moderated Type Booking",
      5,
      { participantProfileId: creator.id },
    );
    const ownArchived = await book(
      ctx.tMaker,
      archivedTypeId,
      "Own Archived Booking",
      6,
      { participantProfileId: creator.id },
    );

    // Resource bookings for redaction/hiding coverage.
    const resPublic = await book(
      ctx.tMaker,
      publicTypeId,
      "Public Resource Booking",
      7,
      { resource: true },
    );
    const resPrivate = await book(
      ctx.tMaker,
      privateTypeId,
      "Private Resource Booking",
      8,
      { resource: true },
    );
    const resArchived = await book(
      ctx.tMaker,
      archivedTypeId,
      "Archived Resource Booking",
      9,
      { resource: true },
    );
    const resModeratedType = await book(
      ctx.tMaker,
      moderatedTypeId,
      "Moderated Type Resource Booking",
      10,
      { resource: true },
    );
    const resBookingPending = await book(
      ctx.tMaker,
      publicTypeId,
      "Pending Booking Resource",
      11,
      { resource: true },
    );
    const resBookingFlagged = await book(
      ctx.tMaker,
      publicTypeId,
      "Flagged Booking Resource",
      12,
      { resource: true },
    );
    const resBookingFailed = await book(
      ctx.tMaker,
      publicTypeId,
      "Failed Booking Resource",
      13,
      { resource: true },
    );

    // Apply moderation/archived states after creating bookings.
    await ctx.t.run(async (c) => {
      await c.db.patch("eventTypes", archivedTypeId, { status: "archived" });
      await c.db.patch("eventTypes", moderatedTypeId, {
        moderationStatus: "flagged",
      });
      await c.db.patch("bookings", ownPending.bookingId, {
        moderationStatus: "pending",
      });
      await c.db.patch("bookings", resBookingPending.bookingId, {
        moderationStatus: "pending",
      });
      await c.db.patch("bookings", resBookingFlagged.bookingId, {
        moderationStatus: "flagged",
      });
      await c.db.patch("bookings", resBookingFailed.bookingId, {
        moderationStatus: "failed",
      });
    });

    const rangeStart = start - HOUR;
    const rangeEnd = start + 20 * DAY;

    // org.create privilege with orgRole member is display-only: no staff frame
    // resources, no private/archived/moderated event types.
    const creatorFrame = await creator.t.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId },
    );
    expect(creatorFrame.resources).toEqual([]);
    expect(creatorFrame.services.map((s) => s.name)).toEqual([
      "Public Active Service",
      "Unlisted Active Service",
    ]);

    const creatorServicesRes = await creator.t.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "services",
      },
    );
    expect(creatorServicesRes.truncated).toBe(false);
    const creatorServices = creatorServicesRes.items;
    expect(creatorServices.map((i) => i._id)).toEqual([ownClean.bookingId]);
    expect(JSON.stringify(creatorServices)).not.toContain("Own Pending");
    expect(JSON.stringify(creatorServices)).not.toContain("Own Private");
    expect(JSON.stringify(creatorServices)).not.toContain("Own Archived");

    const creatorResourcesRes = await creator.t.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "resources",
      },
    );
    expect(creatorResourcesRes.truncated).toBe(false);
    const creatorResources = creatorResourcesRes.items;
    // Only the public clean booking yields an opaque redacted slot.
    expect(creatorResources).toHaveLength(1);
    expect(creatorResources[0]).toMatchObject({
      projectId: null,
      projectAlias: "Reserved Slot",
      clientName: "Reserved Slot",
      serviceId: null,
      resourceId,
      startTime: start + 7 * DAY,
    });
    expect(creatorResources[0]?._id).toMatch(/^reserved-slot-/);
    for (const hidden of [
      resPrivate,
      resArchived,
      resModeratedType,
      resBookingPending,
      resBookingFlagged,
      resBookingFailed,
    ]) {
      expect(
        creatorResources.some((i) => i.projectId === hidden.bookingId),
      ).toBe(false);
    }
    const creatorResourceTimes = creatorResources.map((i) => i.startTime);
    for (const offsetDays of [8, 9, 10, 11, 12, 13]) {
      expect(creatorResourceTimes).not.toContain(start + offsetDays * DAY);
    }

    // Staff/admin/owner/platform.admin org member all get the full staff view.
    const staffActors = [staff.t, admin.t, ctx.tMaker, platformAdmin.t];
    for (const actor of staffActors) {
      const frame = await actor.query(api.calendar.booking.getCalendarFrame, {
        organizationId,
      });
      expect(frame.resources).toHaveLength(1);
      expect(frame.services.map((s) => s.name)).toEqual(
        expect.arrayContaining([
          "Public Active Service",
          "Unlisted Active Service",
          "Private Service",
          "Moderated Service",
        ]),
      );
      const servicesRes = await actor.query(
        api.calendar.booking.getCalendarBookings,
        {
          organizationId,
          startTime: rangeStart,
          endTime: rangeEnd,
          tab: "services",
        },
      );
      expect(servicesRes.truncated).toBe(false);
      const services = servicesRes.items;
      expect(services.map((i) => i._id)).toEqual(
        expect.arrayContaining([
          ownClean.bookingId,
          ownPending.bookingId,
          ownPrivate.bookingId,
          ownModeratedType.bookingId,
          ownArchived.bookingId,
        ]),
      );
      const resourcesRes = await actor.query(
        api.calendar.booking.getCalendarBookings,
        {
          organizationId,
          startTime: rangeStart,
          endTime: rangeEnd,
          tab: "resources",
        },
      );
      expect(resourcesRes.truncated).toBe(false);
      const resources = resourcesRes.items;
      for (const visible of [
        resPublic,
        resPrivate,
        resArchived,
        resModeratedType,
        resBookingPending,
        resBookingFlagged,
        resBookingFailed,
      ]) {
        expect(resources.some((i) => i.projectId === visible.bookingId)).toBe(
          true,
        );
      }
    }

    // Nonstaff own resource booking stays detailed when its booking is clean.
    const ownResource = await book(
      creator.t,
      publicTypeId,
      "Own Resource Booking",
      14,
      { resource: true },
    );
    const creatorResourcesAfterOwnRes = await creator.t.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId,
        startTime: rangeStart,
        endTime: rangeEnd,
        tab: "resources",
      },
    );
    expect(creatorResourcesAfterOwnRes.truncated).toBe(false);
    const creatorResourcesAfterOwn = creatorResourcesAfterOwnRes.items;
    const ownDetailed = creatorResourcesAfterOwn.find(
      (i) => i.projectId === ownResource.bookingId,
    );
    expect(ownDetailed).toMatchObject({
      projectAlias: "Own Resource Booking",
      clientName: "Creator Member",
      resourceId,
    });
    await flushScheduledFunctions(ctx.t);
  });
});
