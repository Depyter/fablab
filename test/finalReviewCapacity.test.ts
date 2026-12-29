import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Final review capacity regressions: occurrence resource credit accounting,
// multi-resource service occupancy persistence, resource-bearing service_job
// timeslot exclusivity on reactivation, and per-booking occurrence reschedule
// credit. Benign fixtures use the unmoderated-text opt-in.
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
type Actor = ReturnType<Ctx["t"]["withIdentity"]>;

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
  role: "member" | "staff" | "admin" = "member",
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

async function createExtraMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  suffix: string,
  role: "member" | "staff" | "admin" = "member",
): Promise<{ id: Id<"userProfile">; t: Actor }> {
  const userId = `final-review-${suffix}`;
  const email = `delivered+${suffix}@resend.dev`;
  const id = await ctx.t.run(async (c) => {
    const profileId = await c.db.insert("userProfile", {
      userId,
      name: `Final Review ${suffix}`,
      email,
      privileges: [],
      accountStatus: "active",
    });
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: profileId,
      role,
      status: "active",
    });
    return profileId;
  });
  return { id, t: ctx.t.withIdentity({ subject: userId, name: email }) };
}

async function createTimeBook(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
): Promise<Id<"priceBooks">> {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name, currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId,
    itemId: "fab",
    kind: "time",
    setupFeeCents: 15_000,
    timeRateCents: 30_000,
    unitName: "hour",
  });
  return priceBookId as Id<"priceBooks">;
}

async function createFlatBook(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
): Promise<Id<"priceBooks">> {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name, currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId,
    itemId: "ticket",
    kind: "flat",
    amountCents: 1000,
  });
  return priceBookId as Id<"priceBooks">;
}

async function createEventType(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    name: string;
    slug: string;
    priceBookId: Id<"priceBooks">;
  },
): Promise<Id<"eventTypes">> {
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId: args.organizationId,
      name: args.name,
      slug: args.slug,
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: args.priceBookId,
    },
  );
  return eventTypeId as Id<"eventTypes">;
}

async function createResource(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  quantityTotal: number,
): Promise<Id<"catalogResources">> {
  const { resourceId } = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId,
      name,
      category: "machine",
      type: "tool",
      description: "x",
      quantityTotal,
    },
  );
  return resourceId as Id<"catalogResources">;
}

async function bookingLinesFor(ctx: Ctx, bookingId: Id<"bookings">) {
  return await ctx.t.run(async (c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
      .collect(),
  );
}

async function setupFlatOrg(ctx: Ctx, name: string) {
  const organizationId = await createOrg(ctx, name);
  await addMember(ctx, organizationId, ctx.harleyId);
  const dana = await createExtraMember(ctx, organizationId, `${name}-dana`);
  const priceBookId = await createFlatBook(ctx, organizationId, `${name} book`);
  const eventTypeId = await createEventType(ctx, {
    organizationId,
    name: `${name} service`,
    slug: `${name}-service`,
    priceBookId,
  });
  return { organizationId, dana, priceBookId, eventTypeId };
}

describe("final review capacity regressions", () => {
  test("P1 occurrence credit is absorbed once per booking, not per line, on creation", async () => {
    const ctx = await setupUsers();
    const shop = await setupFlatOrg(ctx, "Credit Create");
    const resourceId = await createResource(
      ctx,
      shop.organizationId,
      "Credit Bench",
      2,
    );
    const start = nextMonday9am();
    const end = start + HOUR;
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.eventTypeId,
        startsAt: start,
        endsAt: end,
        resourceIds: [resourceId],
      },
    );

    // B1's first line uses the occurrence's single unit; its second qty-1
    // line consumes the remaining capacity unit.
    const b1 = await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.eventTypeId,
      occurrenceId,
      title: "Two qty-1 lines",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start,
          endsAt: end,
          resourceId,
          quantity: 1,
        },
        {
          itemId: "ticket",
          startsAt: start,
          endsAt: end,
          resourceId,
          quantity: 1,
        },
      ],
    });
    expect(b1.bookingId).toBeTypeOf("string");

    // B2 needs occurrence credit (1) plus one extra unit, but B1's second
    // line must not be discounted; total would be 3 over capacity 2.
    await expect(
      shop.dana.t.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.eventTypeId,
        occurrenceId,
        title: "Qty 2 overbook",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: end,
            resourceId,
            quantity: 2,
          },
        ],
      }),
    ).rejects.toThrow(/over capacity/);

    await flushScheduledFunctions(ctx.t);
  });

  test("P1 reactivation absorbs occurrence credit once per booking, not per line", async () => {
    const ctx = await setupUsers();
    const shop = await setupFlatOrg(ctx, "Credit Reactivate");
    const resourceId = await createResource(
      ctx,
      shop.organizationId,
      "Reactivation Bench",
      2,
    );
    const start = nextMonday9am();
    const end = start + HOUR;
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.eventTypeId,
        startsAt: start,
        endsAt: end,
        resourceIds: [resourceId],
      },
    );

    // C holds the occurrence unit plus one extra unit (qty 2 total).
    const c = await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.eventTypeId,
      occurrenceId,
      title: "Cancelled qty 2",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start,
          endsAt: end,
          resourceId,
          quantity: 2,
        },
      ],
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: c.bookingId,
      to: "cancelled",
    });

    // While C is cancelled, B1 takes both units via two qty-1 lines.
    await shop.dana.t.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.eventTypeId,
      occurrenceId,
      title: "Two active qty-1 lines",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start,
          endsAt: end,
          resourceId,
          quantity: 1,
        },
        {
          itemId: "ticket",
          startsAt: start,
          endsAt: end,
          resourceId,
          quantity: 1,
        },
      ],
    });

    // Reactivating C would need 3 units; B1's second line must count.
    await expect(
      ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: c.bookingId,
        to: "pending",
      }),
    ).rejects.toThrow(/over capacity/);
    const stillCancelled = await ctx.t.run((c2) =>
      c2.db.get("bookings", c.bookingId),
    );
    expect(stillCancelled?.status).toBe("cancelled");

    await flushScheduledFunctions(ctx.t);
  });

  test("P1 createBookingFromService persists occupancy for every attached resource and enforces it everywhere", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Multi Resource Service");
    await addMember(ctx, organizationId, ctx.harleyId);
    const dana = await createExtraMember(ctx, organizationId, "mr-dana");
    const priceBookId = await createTimeBook(
      ctx,
      organizationId,
      "Multi Resource Book",
    );
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Multi Resource Fab",
      slug: "multi-resource-fab",
      priceBookId,
    });
    const secondEventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Secondary Resource Fab",
      slug: "secondary-resource-fab",
      priceBookId,
    });
    const primaryId = await createResource(
      ctx,
      organizationId,
      "Primary Printer",
      1,
    );
    const secondaryId = await createResource(
      ctx,
      organizationId,
      "Secondary Laser",
      1,
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      eventTypeId,
      resourceIds: [primaryId, secondaryId],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      eventTypeId: secondEventTypeId,
      resourceIds: [secondaryId],
    });

    const start = nextMonday9am();
    const end = start + HOUR;
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId,
        eventTypeId,
        name: "Multi resource job",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "Default",
        booking: { startTime: start, endTime: end },
      },
    );
    // self-service setup 0 + 1h * 30000.
    expect(created.totalCents).toBe(30_000);

    const lines = await bookingLinesFor(ctx, created.bookingId);
    expect(lines).toHaveLength(2);
    const primaryLine = lines.find((line) => line.resourceId === primaryId);
    const secondaryLine = lines.find((line) => line.resourceId === secondaryId);
    expect(primaryLine).toMatchObject({
      quantity: 1,
      kind: "time",
      lineTotalCents: 30_000,
      durationMinutes: 60,
    });
    expect(secondaryLine).toMatchObject({
      quantity: 1,
      resourceId: secondaryId,
      startsAt: start,
      endsAt: end,
      setupFeeCents: 0,
      timeCostCents: 0,
      materialCostCents: 0,
      lineTotalCents: 0,
      rateCents: 0,
      unitName: "unit",
      durationMinutes: 0,
    });
    expect(secondaryLine?.kind).toBeUndefined();
    expect(secondaryLine?.description).toContain("Resource occupancy");
    expect(lines.reduce((sum, line) => sum + line.lineTotalCents, 0)).toBe(
      created.totalCents,
    );

    // Detail DTO keeps the priced total/pricing and hides the internal
    // occupancy row from customer-visible lines and resource usages.
    const details = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      { organizationId, bookingId: created.bookingId },
    );
    expect(details.totalCents).toBe(30_000);
    expect(details.type).toBe("FABRICATION");
    expect(details.pricingSnapshot.totalCents).toBe(30_000);
    expect(details.pricingSnapshot.durationMinutes).toBe(60);
    expect(details.lines).toHaveLength(1);
    expect(details.lines[0]?.resourceId).toBe(primaryId);
    expect(
      details.lines.reduce((sum, line) => sum + line.lineTotalCents, 0),
    ).toBe(30_000);
    expect(
      details.lines.find((line) => line.resourceId === secondaryId),
    ).toBeUndefined();
    expect(
      details.resourceUsages.find((usage) => usage.resource === secondaryId),
    ).toBeUndefined();
    const legacyDetail = await ctx.tHarley.query(
      api.bookings.bookings.getBooking,
      { organizationId, bookingId: created.bookingId },
    );
    expect(legacyDetail.lines).toHaveLength(1);
    expect(legacyDetail.lines[0]?.resourceId).toBe(primaryId);

    // Secondary resource is occupied for another service booking.
    await expect(
      dana.t.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId,
        eventTypeId: secondEventTypeId,
        name: "Competing secondary service",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "Default",
        booking: { startTime: start, endTime: end },
      }),
    ).rejects.toThrow(/over capacity/);

    // Direct booking targeting the secondary resource sees the occupancy row.
    await expect(
      dana.t.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "resource_booking",
        eventTypeId,
        title: "Direct secondary booking",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: end,
            resourceId: secondaryId,
            quantity: 1,
          },
        ],
      }),
    ).rejects.toThrow(/over capacity/);

    // Occurrence capacity scanning sees the secondary occupancy row.
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId: secondEventTypeId,
        startsAt: start,
        endsAt: end,
        resourceIds: [secondaryId],
      }),
    ).rejects.toThrow(/over capacity/);

    // Resource availability sees the secondary occupancy row.
    const slots = await ctx.t.query(
      api.bookings.availability.getBookedTimeSlots,
      { eventTypeId, resourceId: secondaryId, date: start },
    );
    expect(
      slots.some(
        (slot) =>
          slot.startTime === start &&
          slot.endTime === end &&
          slot.source === "bookingLine",
      ),
    ).toBe(true);

    // Cancellation releases occupancy; reactivation re-checks every attached
    // resource, including the secondary one.
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: created.bookingId,
      to: "cancelled",
    });
    const competitor = await dana.t.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId,
        eventTypeId: secondEventTypeId,
        name: "Secondary competitor after cancel",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "Default",
        booking: { startTime: start, endTime: end },
      },
    );
    expect(competitor.bookingId).toBeTypeOf("string");
    await expect(
      ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId,
        bookingId: created.bookingId,
        to: "pending",
      }),
    ).rejects.toThrow(/over capacity/);
    const afterRejectedReactivation = await ctx.t.run((c) =>
      c.db.get("bookings", created.bookingId),
    );
    expect(afterRejectedReactivation?.status).toBe("cancelled");

    await flushScheduledFunctions(ctx.t);
  });

  test("P1 assertReactivationCapacity enforces service_job timeslot exclusivity for resource-bearing time lines", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Resource Timeslot");
    await addMember(ctx, organizationId, ctx.harleyId);
    const priceBookId = await createTimeBook(
      ctx,
      organizationId,
      "Resource Timeslot Book",
    );
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Resource Timeslot Fab",
      slug: "resource-timeslot-fab",
      priceBookId,
    });
    const resourceId = await createResource(
      ctx,
      organizationId,
      "Timeslot Resource",
      5,
    );
    const start = nextMonday9am();
    const end = start + HOUR;

    const first = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Resource time booking",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: end,
            resourceId,
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: first.bookingId,
      to: "cancelled",
    });

    // Same-eventType time booking takes the timeslot without touching the
    // cancelled booking's resource, so only timeslot exclusivity can block.
    const second = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Competing slot booking",
        description: "x",
        lines: [{ itemId: "fab", startsAt: start, endsAt: end }],
      },
    );
    await expect(
      ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId,
        bookingId: first.bookingId,
        to: "pending",
      }),
    ).rejects.toThrow(/already booked/);
    const stillCancelled = await ctx.t.run((c) =>
      c.db.get("bookings", first.bookingId),
    );
    expect(stillCancelled?.status).toBe("cancelled");

    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: second.bookingId,
      to: "cancelled",
    });
    const reactivated = await ctx.tMaker.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId,
        bookingId: first.bookingId,
        to: "pending",
      },
    );
    expect(reactivated.changed).toBe(true);

    await flushScheduledFunctions(ctx.t);
  });

  test("P2 updateOccurrence credits occurrence unit per booking and keeps excess quantities counted", async () => {
    const ctx = await setupUsers();
    const shop = await setupFlatOrg(ctx, "Reschedule Credit");
    const sharedResource = await createResource(
      ctx,
      shop.organizationId,
      "Shared Occurrence Resource",
      1,
    );
    const start = nextMonday9am();
    const end = start + HOUR;
    const newStart = start + DAY;
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.eventTypeId,
        startsAt: start,
        endsAt: end,
        resourceIds: [sharedResource],
      },
    );
    const first = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.eventTypeId,
        occurrenceId,
        title: "Occurrence booking one",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: end,
            resourceId: sharedResource,
            quantity: 1,
          },
        ],
      },
    );
    const second = await shop.dana.t.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.eventTypeId,
        occurrenceId,
        title: "Occurrence booking two",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: end,
            resourceId: sharedResource,
            quantity: 1,
          },
        ],
      },
    );

    // Multiple qty-1 linked bookings each get their own occurrence credit at
    // creation, so rescheduling must accept the same occupancy.
    const moved = await ctx.tMaker.mutation(
      api.events.occurrences.updateOccurrence,
      {
        organizationId: shop.organizationId,
        occurrenceId,
        startsAt: newStart,
        endsAt: newStart + HOUR,
      },
    );
    expect(moved.changed).toBe(true);
    for (const booking of [first, second]) {
      const lines = await bookingLinesFor(ctx, booking.bookingId);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        startsAt: newStart,
        endsAt: newStart + HOUR,
      });
    }

    // Excess quantity beyond the single occurrence unit still counts.
    const capTwoResource = await createResource(
      ctx,
      shop.organizationId,
      "Cap Two Occurrence Resource",
      2,
    );
    const startTwo = start + 2 * DAY;
    const newStartTwo = startTwo + DAY;
    const { occurrenceId: occurrenceTwo } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.eventTypeId,
        startsAt: startTwo,
        endsAt: startTwo + HOUR,
        resourceIds: [capTwoResource],
      },
    );
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.eventTypeId,
      occurrenceId: occurrenceTwo,
      title: "Occurrence excess qty two",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: startTwo,
          endsAt: startTwo + HOUR,
          resourceId: capTwoResource,
          quantity: 2,
        },
      ],
    });
    await shop.dana.t.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.eventTypeId,
      title: "Competing new-window booking",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: newStartTwo,
          endsAt: newStartTwo + HOUR,
          resourceId: capTwoResource,
          quantity: 1,
        },
      ],
    });
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId: shop.organizationId,
        occurrenceId: occurrenceTwo,
        startsAt: newStartTwo,
        endsAt: newStartTwo + HOUR,
      }),
    ).rejects.toThrow(/over capacity/);

    await flushScheduledFunctions(ctx.t);
  });

  test("P1 public createBooking cannot bypass attached service resource occupancy", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Public Resource Join");
    await addMember(ctx, organizationId, ctx.harleyId);
    const priceBookId = await createTimeBook(
      ctx,
      organizationId,
      "Public Resource Join Book",
    );
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Public Resource Join Fab",
      slug: "public-resource-join-fab",
      priceBookId,
    });
    const primaryId = await createResource(
      ctx,
      organizationId,
      "Public Join Printer",
      1,
    );
    const secondaryId = await createResource(
      ctx,
      organizationId,
      "Public Join Laser",
      1,
    );
    const unjoinedId = await createResource(
      ctx,
      organizationId,
      "Unjoined Resource",
      1,
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      eventTypeId,
      resourceIds: [primaryId, secondaryId],
    });
    const start = nextMonday9am();
    const baseArgs = {
      organizationId,
      kind: "service_job" as const,
      eventTypeId,
      title: "Manual service job",
      description: "x",
    };
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        ...baseArgs,
        lines: [{ itemId: "fab", startsAt: start, endsAt: start + HOUR }],
      }),
    ).rejects.toThrow(/attached resources/i);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        ...baseArgs,
        kind: "resource_booking",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            resourceId: primaryId,
          },
        ],
      }),
    ).rejects.toThrow(/every attached resource/i);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        ...baseArgs,
        kind: "event",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            resourceId: primaryId,
          },
        ],
      }),
    ).rejects.toThrow(/every attached resource/i);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        ...baseArgs,
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            resourceId: primaryId,
          },
        ],
      }),
    ).rejects.toThrow(/every attached resource/i);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        ...baseArgs,
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            resourceId: primaryId,
          },
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            resourceId: unjoinedId,
          },
        ],
      }),
    ).rejects.toThrow(/not available for this service/i);
    const valid = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        ...baseArgs,
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            resourceId: primaryId,
          },
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            resourceId: secondaryId,
          },
        ],
      },
    );
    const lines = await bookingLinesFor(ctx, valid.bookingId);
    expect(
      lines
        .map((line) => line.resourceId)
        .sort((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(
      [primaryId, secondaryId].sort((a, b) =>
        String(a).localeCompare(String(b)),
      ),
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("P2 addBookingLine credits occurrence-owned units for the booking", async () => {
    const ctx = await setupUsers();
    const shop = await setupFlatOrg(ctx, "Occurrence Credit Line Add");
    const resourceId = await createResource(
      ctx,
      shop.organizationId,
      "Credit Add Bench",
      2,
    );
    const start = nextMonday9am();
    const end = start + HOUR;
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.eventTypeId,
        startsAt: start,
        endsAt: end,
        resourceIds: [resourceId],
      },
    );
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.eventTypeId,
        occurrenceId,
        title: "Occurrence-linked booking",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: end,
            resourceId,
            quantity: 1,
          },
        ],
      },
    );
    // Adding one excess line should fit: occurrence unit (1) + excess line (1)
    // = capacity 2 after the existing linked line's occurrence credit.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.addBookingLine, {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        startsAt: start,
        endsAt: end,
        resourceId,
      }),
    ).resolves.toMatchObject({ resourceId });
    // A second excess line would exceed capacity 2.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.addBookingLine, {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        startsAt: start,
        endsAt: end,
        resourceId,
      }),
    ).rejects.toThrow(/over capacity/);
    await flushScheduledFunctions(ctx.t);
  });

  test("P1 internal occupancy rows are immutable, hidden, cascade with source edits, and delete with the source line", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Occupancy Lifecycle");
    await addMember(ctx, organizationId, ctx.harleyId);
    const priceBookId = await createTimeBook(
      ctx,
      organizationId,
      "Occupancy Lifecycle Book",
    );
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Occupancy Lifecycle Fab",
      slug: "occupancy-lifecycle-fab",
      priceBookId,
    });
    const primaryId = await createResource(
      ctx,
      organizationId,
      "Lifecycle Printer",
      1,
    );
    const secondaryId = await createResource(
      ctx,
      organizationId,
      "Lifecycle Laser",
      1,
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      eventTypeId,
      resourceIds: [primaryId, secondaryId],
    });
    const start = nextMonday9am();
    const movedStart = start + DAY;
    const conflictStart = start + 2 * DAY;
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId,
        eventTypeId,
        name: "Occupancy lifecycle job",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "Default",
        booking: { startTime: start, endTime: start + HOUR },
      },
    );
    const lines = await bookingLinesFor(ctx, created.bookingId);
    const sourceLine = lines.find((line) => line.resourceId === primaryId);
    const occupancyLine = lines.find((line) => line.resourceId === secondaryId);
    if (!sourceLine || !occupancyLine) {
      throw new Error("expected source and occupancy lines");
    }
    expect(occupancyLine.occupancySourceLineId).toBe(sourceLine._id);

    // Internal occupancy rows cannot be repriced, moved, or deleted directly.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId,
        bookingId: created.bookingId,
        lineId: occupancyLine._id,
        setupFeeCents: 100,
        rateCents: 100,
        unitName: "hour",
      }),
    ).rejects.toThrow(/cannot be edited directly/);
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLine, {
        organizationId,
        bookingId: created.bookingId,
        lineId: occupancyLine._id,
        startsAt: movedStart,
        endsAt: movedStart + HOUR,
      }),
    ).rejects.toThrow(/cannot be edited directly/);
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.deleteBookingLine, {
        organizationId,
        bookingId: created.bookingId,
        lineId: occupancyLine._id,
      }),
    ).rejects.toThrow(/cannot be edited directly/);

    // Retargeting a source line that owns hidden occupancy rows is rejected.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLine, {
        organizationId,
        bookingId: created.bookingId,
        lineId: sourceLine._id,
        resourceId: secondaryId,
      }),
    ).rejects.toThrow(/Cannot change the resource/);

    // Moving the priced source line moves its secondary occupancy row too.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLine, {
        organizationId,
        bookingId: created.bookingId,
        lineId: sourceLine._id,
        startsAt: movedStart,
        endsAt: movedStart + HOUR,
      }),
    ).resolves.toMatchObject({
      startsAt: movedStart,
      endsAt: movedStart + HOUR,
    });
    const afterMove = await bookingLinesFor(ctx, created.bookingId);
    expect(
      afterMove.find((line) => line._id === occupancyLine._id),
    ).toMatchObject({
      startsAt: movedStart,
      endsAt: movedStart + HOUR,
    });

    // Deleting the only source line while attached resources are still joined
    // would leave the active service booking without its required resources.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.deleteBookingLine, {
        organizationId,
        bookingId: created.bookingId,
        lineId: sourceLine._id,
      }),
    ).rejects.toThrow(/every attached resource/i);
    // Detach event-type resources so a separate resource_booking fixture can
    // target the secondary resource for the conflict test below.
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      eventTypeId,
      resourceIds: [],
    });

    // A competing booking on the secondary resource blocks moving the source
    // line back into conflict, and no partial move is persisted.
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "resource_booking",
      eventTypeId,
      title: "Conflict on secondary",
      description: "x",
      lines: [
        {
          itemId: "fab",
          startsAt: conflictStart,
          endsAt: conflictStart + HOUR,
          resourceId: secondaryId,
          quantity: 1,
        },
      ],
    });
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLine, {
        organizationId,
        bookingId: created.bookingId,
        lineId: sourceLine._id,
        startsAt: conflictStart,
        endsAt: conflictStart + HOUR,
      }),
    ).rejects.toThrow(/over capacity/);
    const afterReject = await bookingLinesFor(ctx, created.bookingId);
    expect(
      afterReject.find((line) => line._id === sourceLine._id),
    ).toMatchObject({
      startsAt: movedStart,
      endsAt: movedStart + HOUR,
    });
    expect(
      afterReject.find((line) => line._id === occupancyLine._id),
    ).toMatchObject({
      startsAt: movedStart,
      endsAt: movedStart + HOUR,
    });

    // Once the event type no longer attaches resources, deleting the source
    // line also removes its hidden occupancy row.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.deleteBookingLine, {
        organizationId,
        bookingId: created.bookingId,
        lineId: sourceLine._id,
      }),
    ).resolves.toMatchObject({ deleted: true });
    const afterDelete = await bookingLinesFor(ctx, created.bookingId);
    expect(afterDelete).toEqual([]);

    await flushScheduledFunctions(ctx.t);
  });
});
