import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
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

const getFrame = (actor: TestActor, organizationId: Id<"organizations">) =>
  actor.query(api.calendar.booking.getCalendarFrame, { organizationId });

async function calQuery(
  actor: TestActor,
  organizationId: Id<"organizations">,
  startTime: number,
  endTime: number,
  tab: "services" | "resources",
) {
  const res = await actor.query(api.calendar.booking.getCalendarBookings, {
    organizationId,
    startTime,
    endTime,
    tab,
  });
  expect(res.truncated).toBe(false);
  return res.items;
}

async function createPriceBookWithTicket(
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  name: string,
) {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name, currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId,
    itemId: "ticket",
    kind: "flat",
    amountCents: 10_000,
  });
  return priceBookId;
}

const addResource = async (
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  name: string,
  extra: Partial<{
    category: string;
    type: string;
    description: string;
    quantityTotal: number;
    status: "unavailable" | "maintenance";
  }> = {},
) =>
  (
    await ctx.tMaker.mutation(api.catalog.resources.createResource, {
      organizationId,
      name,
      category: extra.category ?? "room",
      type: extra.type ?? "space",
      description: extra.description ?? "x",
      quantityTotal: extra.quantityTotal ?? 1,
      ...(extra.status ? { status: extra.status } : {}),
    })
  ).resourceId;

const cancelBooking = (
  actor: TestActor,
  organizationId: Id<"organizations">,
  bookingId: Id<"bookings">,
) =>
  actor.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId,
    bookingId,
    to: "cancelled",
  });

describe("Phase 7.2 calendar read model", () => {
  test("getCalendarFrame + getCalendarBookings role visibility, placeholders, redaction, sorting, validation", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Calendar Gap Lab");
    const sofia = await createExtraUser(
      ctx,
      "sofia-staff",
      "Sofia Staff",
      "delivered+sofia@resend.dev",
    );
    const dana = await createExtraUser(
      ctx,
      "dana-cal",
      "Dana Calendar",
      "delivered+danacal@resend.dev",
    );
    const carl = await createExtraUser(
      ctx,
      "carl-cal",
      "Carl Calendar",
      "delivered+carlcal@resend.dev",
    );
    await addMember(ctx, organizationId, sofia.id, "staff");
    await addMember(ctx, organizationId, dana.id);
    await addMember(ctx, organizationId, carl.id);

    const flatBookId = await createPriceBookWithTicket(
      ctx,
      organizationId,
      "Cal Flat",
    );
    const { priceBookId: timeBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      {
        organizationId,
        name: "Cal Time",
        currency: "PHP",
      },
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

    const alphaTypeId = await createEventType(ctx, organizationId, {
      name: "Alpha Workshop",
      slug: "alpha-workshop",
      priceBookId: flatBookId,
    });
    await createEventType(ctx, organizationId, {
      name: "Beta Fab",
      slug: "beta-fab",
      priceBookId: timeBookId,
    });
    await createEventType(ctx, organizationId, {
      name: "Gamma Unavailable",
      slug: "gamma-unavailable",
      availability: "unavailable",
    });

    const r1 = await addResource(ctx, organizationId, "Room One", {
      description: "first",
      quantityTotal: 3,
    });
    const r2 = await addResource(ctx, organizationId, "Room Two", {
      description: "second",
      status: "unavailable",
    });
    const r3 = await addResource(ctx, organizationId, "Laser Three", {
      category: "machine",
      type: "laser",
      description: "third",
      status: "maintenance",
    });

    const ownerFrame = await getFrame(ctx.tMaker, organizationId);
    expect(ownerFrame.role).toBe("owner");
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
    const staffFrame = await getFrame(sofia.t, organizationId);
    expect(staffFrame.role).toBe("staff");
    expect(staffFrame.resources).toHaveLength(3);
    const memberFrame = await getFrame(ctx.tHarley, organizationId);
    expect(memberFrame.role).toBe("member");
    expect(memberFrame.resources).toEqual([]);
    expect(memberFrame.services).toHaveLength(3);

    for (const [startTime, endTime, pattern] of [
      [1000, 1000, /endTime must be after startTime/],
      [0, 400 * DAY_MS, /must not exceed 366 days/],
      [1.5, 1000, /safe integer/],
    ] as const) {
      await expect(
        calQuery(ctx.tHarley, organizationId, startTime, endTime, "services"),
      ).rejects.toThrow(pattern);
    }

    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: alphaTypeId,
        startsAt: start,
        endsAt: start + HOUR_MS,
        resourceIds: [r1],
      },
    );

    const bookEvent = (
      actor: TestActor,
      title: string,
      startsAt = start,
      extra: {
        occurrenceId?: Id<"occurrences">;
        resourceId?: Id<"catalogResources">;
      } = {},
    ) =>
      actor.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "event",
        eventTypeId: alphaTypeId,
        ...(extra.occurrenceId ? { occurrenceId: extra.occurrenceId } : {}),
        title,
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt,
            endsAt: startsAt + HOUR_MS,
            ...(extra.resourceId ? { resourceId: extra.resourceId } : {}),
          },
        ],
      });

    const bookA = await bookEvent(ctx.tHarley, "Harley Booking A", start, {
      occurrenceId,
    });
    const bookB = await bookEvent(dana.t, "Dana Booking B", start, {
      occurrenceId,
    });
    const bookC = await bookEvent(carl.t, "Carl Booking C", start, {
      occurrenceId,
    });
    for (const bookingId of [bookA.bookingId, bookB.bookingId]) {
      await ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
        organizationId,
        bookingId,
        makerId: sofia.id,
      });
    }
    const bookCancelled = await bookEvent(
      ctx.tHarley,
      "Harley Cancelled",
      start + DAY_MS,
    );
    await cancelBooking(ctx.tHarley, organizationId, bookCancelled.bookingId);

    const rangeStart = start - HOUR_MS;
    const rangeEnd = start + 5 * DAY_MS;
    const expectedStaffIds = [
      bookA.bookingId,
      bookB.bookingId,
      bookC.bookingId,
      `available-ws-${occurrenceId}`,
    ].sort();

    const ownerServices = await calQuery(
      ctx.tMaker,
      organizationId,
      rangeStart,
      rangeEnd,
      "services",
    );
    expect(ownerServices.map((i) => i._id).sort()).toEqual(expectedStaffIds);
    expect(
      ownerServices.find((i) => i._id === `available-ws-${occurrenceId}`),
    ).toEqual({
      _id: `available-ws-${occurrenceId}`,
      startTime: start,
      endTime: start + HOUR_MS,
      projectId: null,
      projectAlias: "Alpha Workshop",
      projectStatus: "approved",
      clientName: "2 slots available",
      serviceId: alphaTypeId,
      resourceId: null,
    });
    expect(ownerServices.find((i) => i._id === bookA.bookingId)).toMatchObject({
      startTime: start,
      endTime: start + HOUR_MS,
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
    for (let i = 1; i < ownerServices.length; i++) {
      const prev = ownerServices[i - 1];
      const cur = ownerServices[i];
      if (prev && cur)
        expect(
          prev.startTime < cur.startTime ||
            (prev.startTime === cur.startTime && prev._id < cur._id),
        ).toBe(true);
    }

    expect(
      (
        await calQuery(
          sofia.t,
          organizationId,
          rangeStart,
          rangeEnd,
          "services",
        )
      )
        .map((i) => i._id)
        .sort(),
    ).toEqual(expectedStaffIds);
    const harleyServices = await calQuery(
      ctx.tHarley,
      organizationId,
      rangeStart,
      rangeEnd,
      "services",
    );
    expect(harleyServices.map((i) => i._id)).toEqual([bookA.bookingId]);
    expect(JSON.stringify(harleyServices)).not.toContain("Dana");
    const danaServices = await calQuery(
      dana.t,
      organizationId,
      rangeStart,
      rangeEnd,
      "services",
    );
    expect(danaServices.map((i) => i._id)).toEqual([bookB.bookingId]);
    expect(JSON.stringify(danaServices)).not.toContain("Harley Booking A");
    expect(JSON.stringify(danaServices)).not.toContain("Carl Booking C");

    const resDana = await bookEvent(
      dana.t,
      "Dana Resource Booking",
      start + 2 * DAY_MS,
      { resourceId: r1 },
    );
    const resHarley = await bookEvent(
      ctx.tHarley,
      "Harley Resource Booking",
      start + 3 * DAY_MS,
      { resourceId: r1 },
    );
    const resCancelled = await bookEvent(
      dana.t,
      "Dana Cancelled Resource",
      start + 4 * DAY_MS,
      { resourceId: r1 },
    );
    await cancelBooking(dana.t, organizationId, resCancelled.bookingId);

    const ownerResources = await calQuery(
      ctx.tMaker,
      organizationId,
      rangeStart,
      rangeEnd,
      "resources",
    );
    expect(
      ownerResources.find((i) => i.projectId === resDana.bookingId),
    ).toMatchObject({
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
    expect(
      ownerResources.find(
        (i) => i._id === `available-ws-${occurrenceId}-${r1}`,
      ),
    ).toEqual({
      _id: `available-ws-${occurrenceId}-${r1}`,
      startTime: start,
      endTime: start + HOUR_MS,
      projectId: null,
      projectAlias: "Alpha Workshop",
      projectStatus: "approved",
      clientName: "2 slots available",
      serviceId: alphaTypeId,
      resourceId: r1,
    });

    const harleyResources = await calQuery(
      ctx.tHarley,
      organizationId,
      rangeStart,
      rangeEnd,
      "resources",
    );
    expect(
      harleyResources.find((i) => i.projectId === resHarley.bookingId),
    ).toMatchObject({
      projectAlias: "Harley Resource Booking",
      clientName: "Harley",
      projectStatus: "pending",
      resourceId: r1,
    });
    const redactedDana = harleyResources.find(
      (i) =>
        i.projectId === null &&
        i.resourceId === r1 &&
        i.startTime === start + 2 * DAY_MS,
    );
    expect(redactedDana).toMatchObject({
      projectId: null,
      projectAlias: "Reserved Slot",
      projectStatus: "pending",
      clientName: "Reserved Slot",
      serviceId: null,
      resourceId: r1,
    });
    expect(redactedDana?._id).toMatch(/^reserved-slot-/);
    const danaLines = await ctx.t.run((c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", resDana.bookingId))
        .collect(),
    );
    for (const line of danaLines) expect(redactedDana?._id).not.toBe(line._id);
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
    const organizationId = await setupOrg(ctx, "Calendar Visibility Lab");
    const platformAdmin = await createExtraUser(
      ctx,
      "platform-cal-admin",
      "Platform Cal Admin",
      "delivered+platformcal@resend.dev",
      {
        privileges: ["platform.admin"],
        platformAdmin: true,
      },
    );
    await addMember(ctx, organizationId, platformAdmin.id);

    for (const [name, slug, visibility] of [
      ["Public Type", "public-type", "public"],
      ["Unlisted Type", "unlisted-type", "unlisted"],
      ["Private Type", "private-type", "private"],
    ] as const) {
      await createEventType(ctx, organizationId, { name, slug, visibility });
    }
    await addResource(ctx, organizationId, "Visibility Room", {
      quantityTotal: 2,
    });

    const memberFrame = await getFrame(ctx.tHarley, organizationId);
    expect(memberFrame.role).toBe("member");
    expect(memberFrame.services.map((s) => s.name)).toEqual([
      "Public Type",
      "Unlisted Type",
    ]);
    expect(memberFrame.resources).toEqual([]);

    const adminFrame = await getFrame(platformAdmin.t, organizationId);
    expect(adminFrame.role).toBe("member");
    expect(adminFrame.services.map((s) => s.name)).toEqual([
      "Private Type",
      "Public Type",
      "Unlisted Type",
    ]);
    expect(adminFrame.resources).toHaveLength(1);

    const ownerFrame = await getFrame(ctx.tMaker, organizationId);
    expect(ownerFrame.role).toBe("owner");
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
      {
        privileges: ["org.create"],
        platformAdmin: false,
      },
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
      {
        privileges: ["platform.admin"],
        platformAdmin: true,
      },
    );
    await addMember(ctx, organizationId, creator.id, "member");
    await addMember(ctx, organizationId, staff.id, "staff");
    await addMember(ctx, organizationId, admin.id, "admin");
    await addMember(ctx, organizationId, platformAdmin.id, "member");

    const priceBookId = await createPriceBookWithTicket(
      ctx,
      organizationId,
      "Cal Authz Book",
    );
    const makeType = (
      name: string,
      slug: string,
      visibility: "public" | "unlisted" | "private" = "public",
    ) =>
      createEventType(ctx, organizationId, {
        name,
        slug,
        visibility,
        priceBookId,
      });

    const publicTypeId = await makeType(
      "Public Active Service",
      "public-active-service",
    );
    expect(
      await makeType(
        "Unlisted Active Service",
        "unlisted-active-service",
        "unlisted",
      ),
    ).toBeDefined();
    const privateTypeId = await makeType(
      "Private Service",
      "private-service",
      "private",
    );
    const archivedTypeId = await makeType(
      "Archived Service",
      "archived-service",
    );
    const moderatedTypeId = await makeType(
      "Moderated Service",
      "moderated-service",
    );
    const resourceId = await addResource(ctx, organizationId, "Authz Room", {
      quantityTotal: 2,
    });

    const start = nextMonday9am();
    const book = (
      actor: TestActor,
      eventTypeId: Id<"eventTypes">,
      title: string,
      offsetDays: number,
      options: {
        participantProfileId?: Id<"userProfile">;
        resource?: boolean;
      } = {},
    ) =>
      actor.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "event" as const,
        eventTypeId,
        title,
        description: "x",
        ...(options.participantProfileId
          ? { participantProfileId: options.participantProfileId }
          : {}),
        lines: [
          {
            itemId: "ticket",
            startsAt: start + offsetDays * DAY_MS,
            endsAt: start + offsetDays * DAY_MS + HOUR_MS,
            ...(options.resource ? { resourceId } : {}),
          },
        ],
      });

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

    const rangeStart = start - HOUR_MS;
    const rangeEnd = start + 20 * DAY_MS;

    const creatorFrame = await getFrame(creator.t, organizationId);
    expect(creatorFrame.resources).toEqual([]);
    expect(creatorFrame.services.map((s) => s.name)).toEqual([
      "Public Active Service",
      "Unlisted Active Service",
    ]);

    const creatorServices = await calQuery(
      creator.t,
      organizationId,
      rangeStart,
      rangeEnd,
      "services",
    );
    expect(creatorServices.map((i) => i._id)).toEqual([ownClean.bookingId]);
    for (const hiddenTitle of ["Own Pending", "Own Private", "Own Archived"]) {
      expect(JSON.stringify(creatorServices)).not.toContain(hiddenTitle);
    }

    const creatorResources = await calQuery(
      creator.t,
      organizationId,
      rangeStart,
      rangeEnd,
      "resources",
    );
    expect(creatorResources).toHaveLength(1);
    expect(creatorResources[0]).toMatchObject({
      projectId: null,
      projectAlias: "Reserved Slot",
      clientName: "Reserved Slot",
      serviceId: null,
      resourceId,
      startTime: start + 7 * DAY_MS,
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
    for (const offsetDays of [8, 9, 10, 11, 12, 13])
      expect(creatorResourceTimes).not.toContain(start + offsetDays * DAY_MS);

    for (const actor of [staff.t, admin.t, ctx.tMaker, platformAdmin.t]) {
      const frame = await getFrame(actor, organizationId);
      expect(frame.resources).toHaveLength(1);
      expect(frame.services.map((s) => s.name)).toEqual(
        expect.arrayContaining([
          "Public Active Service",
          "Unlisted Active Service",
          "Private Service",
          "Moderated Service",
        ]),
      );
      const services = await calQuery(
        actor,
        organizationId,
        rangeStart,
        rangeEnd,
        "services",
      );
      expect(services.map((i) => i._id)).toEqual(
        expect.arrayContaining([
          ownClean.bookingId,
          ownPending.bookingId,
          ownPrivate.bookingId,
          ownModeratedType.bookingId,
          ownArchived.bookingId,
        ]),
      );
      const resources = await calQuery(
        actor,
        organizationId,
        rangeStart,
        rangeEnd,
        "resources",
      );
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

    const ownResource = await book(
      creator.t,
      publicTypeId,
      "Own Resource Booking",
      14,
      { resource: true },
    );
    const creatorResourcesAfterOwn = await calQuery(
      creator.t,
      organizationId,
      rangeStart,
      rangeEnd,
      "resources",
    );
    expect(
      creatorResourcesAfterOwn.find(
        (i) => i.projectId === ownResource.bookingId,
      ),
    ).toMatchObject({
      projectAlias: "Own Resource Booking",
      clientName: "Creator Member",
      resourceId,
    });
    await flushScheduledFunctions(ctx.t);
  });
});
