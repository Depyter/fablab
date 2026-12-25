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

// Bookings tests exercise benign content; text moderation itself is covered
// fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3600_000;
const DAY = 86_400_000;

function nextMonday9am(): number {
  const today = startOfDayWithOffset(Date.now(), 480);
  const dow = weekdayWithOffset(today, 480);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function setupOrg(ctx: Ctx) {
  const { organizationId } = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name: "Booking Lab" },
  );
  await ctx.t.run(async (c) => {
    const profile = await c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(ctx.t, "1")),
      )
      .first();
    if (!profile) throw new Error("harley profile missing");
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: profile._id,
      role: "member",
      status: "active",
    });
  });
  return organizationId;
}

async function setupShop(ctx: Ctx, organizationId: Id<"organizations">) {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: "Shop", currency: "PHP" },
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
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId,
    itemId: "ticket",
    kind: "flat",
    amountCents: 10_000,
  });
  const { materialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId,
      name: "PLA",
      category: "Filament",
      unit: "grams",
      initialStockMilli: 10_000,
      unitPriceCents: 200,
      costPerUnitCents: 100,
    },
  );
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Fabrication",
      slug: "fab",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId,
    },
  );
  return { priceBookId, materialId, eventTypeId };
}

describe("Phase 3 bookings core", () => {
  test("service job: frozen pricing, maker guard, stock allocation, payment auto-paid, claim", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const { materialId, eventTypeId } = await setupShop(ctx, organizationId);

    const start = nextMonday9am();
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Print a bracket",
        description: "PLA bracket",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            materials: [{ materialId, quantityMilli: 2000 }],
          },
        ],
      },
    );
    // setup 15000 + 1h*30000 + materials 2*200=400
    expect(created.totalCents).toBe(45_400);

    const booking = await ctx.tHarley.query(api.bookings.bookings.getBooking, {
      organizationId,
      bookingId: created.bookingId,
    });
    expect(booking.totalCents).toBe(45_400);
    expect(booking.lines[0]).toMatchObject({
      setupFeeCents: 15_000,
      timeCostCents: 30_000,
      materialCostCents: 400,
      lineTotalCents: 45_400,
    });
    // Participant view: price snapshot visible, internal cost hidden.
    expect(booking.lines[0]?.materials[0]).toMatchObject({
      unitPriceCents: 200,
      lineCostCents: 400,
    });
    const memberMaterial = booking.lines[0]?.materials[0] as
      | Record<string, unknown>
      | undefined;
    expect(memberMaterial?.costPerUnitCents).toBeUndefined();
    const staffView = await ctx.tMaker.query(api.bookings.bookings.getBooking, {
      organizationId,
      bookingId: created.bookingId,
    });
    expect(staffView.lines[0]?.materials[0]).toMatchObject({
      costPerUnitCents: 100,
    });

    // Participant cannot approve own booking.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId,
        bookingId: created.bookingId,
        to: "approved",
      }),
    ).rejects.toThrow(/Forbidden: participants cannot approve/);

    // Staff approval blocked by makerAssigned guard until assignment.
    await expect(
      ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId,
        bookingId: created.bookingId,
        to: "approved",
      }),
    ).rejects.toThrow(/guard-failed:makerAssigned/);

    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId,
      bookingId: created.bookingId,
      staffProfileId: ctx.makerId,
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: created.bookingId,
      to: "approved",
    });

    const materialAfterApprove = await ctx.tMaker.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId },
    );
    expect(materialAfterApprove).toMatchObject({ currentStockMilli: 8000 });

    const partial = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: created.bookingId,
        amountCents: 10_000,
        mode: "cash",
        reference: "partial-1",
      },
    );
    expect(partial.bookingStatus).toBe("approved");
    expect(partial.totalPaidCents).toBe(10_000);

    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: created.bookingId,
      to: "completed",
    });
    const full = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: created.bookingId,
        amountCents: 35_400,
        mode: "gcash",
        reference: "full-1",
      },
    );
    // Self-recorded participant payments are unverified until staff confirms.
    expect(full.paymentStatus).toBe("unverified");
    expect(full.bookingStatus).toBe("completed");
    expect(full.totalPaidCents).toBe(10_000);
    const confirmed = await ctx.tMaker.mutation(
      api.bookings.payments.confirmPayment,
      { organizationId, paymentId: full.paymentId },
    );
    expect(confirmed.bookingStatus).toBe("paid");
    expect(confirmed.totalPaidCents).toBe(45_400);

    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: created.bookingId,
      to: "claimed",
    });

    const payments = await ctx.tMaker.query(
      api.bookings.payments.listPayments,
      {
        organizationId,
        bookingId: created.bookingId,
      },
    );
    expect(payments).toHaveLength(2);
    await flushScheduledFunctions(ctx.t);
  });

  test("event booking reserves occurrence seat; cancelling promotes waitlist", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const { eventTypeId } = await setupShop(ctx, organizationId);

    // Capacity-1 event type sharing the shop price book's ticket item.
    const { eventTypeId: tinyTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Tiny Event",
        slug: "tiny-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 1,
        priceBookId: (
          await ctx.tMaker.query(api.catalog.priceBooks.listPriceBooks, {
            organizationId,
          })
        )[0]?._id,
      },
    );
    void eventTypeId;

    const firstStart = nextMonday9am();
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId: tinyTypeId,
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

    const harleyBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        occurrenceId: occ._id,
        title: "Seat",
        description: "x",
        lines: [
          { itemId: "ticket", startsAt: firstStart, endsAt: firstStart + HOUR },
        ],
      },
    );
    expect(harleyBooking.registrationStatus).toBe("registered");
    expect(harleyBooking.totalCents).toBe(10_000);

    const makerBooking = await ctx.tMaker.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        occurrenceId: occ._id,
        title: "Seat 2",
        description: "x",
        lines: [
          { itemId: "ticket", startsAt: firstStart, endsAt: firstStart + HOUR },
        ],
      },
    );
    expect(makerBooking.registrationStatus).toBe("waitlisted");

    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: harleyBooking.bookingId,
      to: "cancelled",
    });

    const registrations = await ctx.tMaker.query(
      api.events.registrations.listRegistrationsForOccurrence,
      { organizationId, occurrenceId: occ._id },
    );
    const makerReg = registrations.find(
      (r) => r.participantProfileId === ctx.makerId,
    );
    expect(makerReg?.status).toBe("registered");
  });

  test("cancel from approved releases allocated stock", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const { materialId, eventTypeId } = await setupShop(ctx, organizationId);
    const start = nextMonday9am();
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Stock test",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            materials: [{ materialId, quantityMilli: 3000 }],
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId,
      bookingId: created.bookingId,
      staffProfileId: ctx.makerId,
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: created.bookingId,
      to: "approved",
    });
    const afterApprove = await ctx.tMaker.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId },
    );
    expect(afterApprove).toMatchObject({ currentStockMilli: 7000 });

    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: created.bookingId,
      to: "cancelled",
    });
    const afterCancel = await ctx.tMaker.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId },
    );
    expect(afterCancel).toMatchObject({ currentStockMilli: 10_000 });
  });

  test("outbox: events emitted in-tx and consumed idempotently", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const { eventTypeId } = await setupShop(ctx, organizationId);
    const start = nextMonday9am();
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "service_job",
      eventTypeId,
      title: "Outbox test",
      description: "x",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
    });

    const first = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(first.processed).toBeGreaterThanOrEqual(1);
    expect(first.failed).toBe(0);

    const second = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(second.processed).toBe(0);

    const events = await ctx.tMaker.query(
      api.bookings.outbox.listDomainEvents,
      { organizationId },
    );
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events.every((e) => e.consumedAt > 0)).toBe(true);
  });

  test("validation: maintenance resource and overlapping capacity rejected; refund recorded", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const { eventTypeId } = await setupShop(ctx, organizationId);

    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Printer",
        category: "machine",
        type: "3d-printer",
        description: "x",
        quantityTotal: 1,
        status: "maintenance",
      },
    );
    const start = nextMonday9am();
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Blocked",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            resourceId,
          },
        ],
      }),
    ).rejects.toThrow(/maintenance/);

    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId,
      status: "available",
    });
    const first = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "First",
        description: "x",
        lines: [
          { itemId: "fab", startsAt: start, endsAt: start + HOUR, resourceId },
        ],
      },
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Overlap",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 30 * 60_000,
            endsAt: start + 90 * 60_000,
            resourceId,
          },
        ],
      }),
    ).rejects.toThrow(/over capacity/);

    const payment = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: first.bookingId,
        amountCents: 5000,
        mode: "cash",
        reference: "r1",
      },
    );
    const refund = await ctx.tMaker.mutation(
      api.bookings.payments.refundPayment,
      { organizationId, paymentId: payment.paymentId, amountCents: 2000 },
    );
    expect(refund.totalPaidCents).toBe(3000);
    await flushScheduledFunctions(ctx.t);
  });
});
