import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { createEventType, HOUR_MS, nextMonday9am, setupOrg } from "./fixtures";
import { flushScheduledFunctions, setupUsers, type TestActor } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type BookingStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "completed"
  | "cancelled"
  | "paid"
  | "claimed";

async function seedShop(ctx: Ctx, organizationId: Id<"organizations">) {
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
  const eventTypeId = await createEventType(ctx, {
    organizationId,
    name: "Fabrication",
    slug: "fab",
    priceBookId,
  });
  return { priceBookId, materialId, eventTypeId };
}

const transition = (
  actor: TestActor,
  orgId: Id<"organizations">,
  bookingId: Id<"bookings">,
  to: BookingStatus,
) =>
  actor.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: orgId,
    bookingId,
    to,
  });

const assignAndApprove = async (
  ctx: Ctx,
  orgId: Id<"organizations">,
  bookingId: Id<"bookings">,
) => {
  await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
    organizationId: orgId,
    bookingId,
    staffProfileId: ctx.makerId,
  });
  await transition(ctx.tMaker, orgId, bookingId, "approved");
};

const getMaterial = (
  ctx: Ctx,
  orgId: Id<"organizations">,
  materialId: Id<"catalogMaterials">,
) =>
  ctx.tMaker.query(api.catalog.materials.getMaterial, {
    organizationId: orgId,
    materialId,
  });

describe("Phase 3 bookings core", () => {
  test("service job: frozen pricing, maker guard, stock allocation, payment auto-paid, claim", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Booking Lab");
    const { materialId, eventTypeId } = await seedShop(ctx, orgId);
    const start = nextMonday9am();
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: orgId,
        kind: "service_job",
        eventTypeId,
        title: "Print a bracket",
        description: "PLA bracket",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR_MS,
            materials: [{ materialId, quantityMilli: 2000 }],
          },
        ],
      },
    );
    expect(created.totalCents).toBe(45_400);

    const booking = await ctx.tHarley.query(api.bookings.bookings.getBooking, {
      organizationId: orgId,
      bookingId: created.bookingId,
    });
    expect(booking.totalCents).toBe(45_400);
    expect(booking.lines[0]).toMatchObject({
      setupFeeCents: 15_000,
      timeCostCents: 30_000,
      materialCostCents: 400,
      lineTotalCents: 45_400,
    });
    expect(booking.lines[0]?.materials[0]).toMatchObject({
      unitPriceCents: 200,
      lineCostCents: 400,
    });
    expect(
      (booking.lines[0]?.materials[0] as Record<string, unknown> | undefined)
        ?.costPerUnitCents,
    ).toBeUndefined();
    const staffView = await ctx.tMaker.query(api.bookings.bookings.getBooking, {
      organizationId: orgId,
      bookingId: created.bookingId,
    });
    expect(staffView.lines[0]?.materials[0]).toMatchObject({
      costPerUnitCents: 100,
    });

    await expect(
      transition(ctx.tHarley, orgId, created.bookingId, "approved"),
    ).rejects.toThrow(/Forbidden: participants cannot approve/);
    await expect(
      transition(ctx.tMaker, orgId, created.bookingId, "approved"),
    ).rejects.toThrow(/guard-failed:makerAssigned/);

    await assignAndApprove(ctx, orgId, created.bookingId);
    expect(await getMaterial(ctx, orgId, materialId)).toMatchObject({
      currentStockMilli: 8000,
    });

    const partial = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId: orgId,
        bookingId: created.bookingId,
        amountCents: 10_000,
        mode: "cash",
        reference: "partial-1",
      },
    );
    expect(partial).toMatchObject({
      bookingStatus: "approved",
      totalPaidCents: 10_000,
    });

    await transition(ctx.tMaker, orgId, created.bookingId, "completed");
    const full = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId: orgId,
        bookingId: created.bookingId,
        amountCents: 35_400,
        mode: "gcash",
        reference: "full-1",
      },
    );
    expect(full).toMatchObject({
      paymentStatus: "unverified",
      bookingStatus: "completed",
      totalPaidCents: 10_000,
    });

    const confirmed = await ctx.tMaker.mutation(
      api.bookings.payments.confirmPayment,
      {
        organizationId: orgId,
        paymentId: full.paymentId,
      },
    );
    expect(confirmed).toMatchObject({
      bookingStatus: "paid",
      totalPaidCents: 45_400,
    });

    await transition(ctx.tHarley, orgId, created.bookingId, "claimed");
    expect(
      await ctx.tMaker.query(api.bookings.payments.listPayments, {
        organizationId: orgId,
        bookingId: created.bookingId,
      }),
    ).toHaveLength(2);
    await flushScheduledFunctions(ctx.t);
  });

  test("event booking reserves occurrence seat; cancelling promotes waitlist", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Booking Lab");
    const { priceBookId } = await seedShop(ctx, orgId);
    const tinyTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Tiny Event",
      slug: "tiny-event",
      capacity: 1,
      priceBookId,
    });
    const firstStart = nextMonday9am();
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId: orgId,
        eventTypeId: tinyTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + HOUR_MS,
      },
    );
    const occ = (
      await ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
        organizationId: orgId,
        seriesId,
      })
    )[0];
    if (!occ) throw new Error("occurrence missing");

    const bookSeat = (actor: TestActor, title: string) =>
      actor.mutation(api.bookings.bookings.createBooking, {
        organizationId: orgId,
        kind: "event",
        occurrenceId: occ._id,
        title,
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: firstStart,
            endsAt: firstStart + HOUR_MS,
          },
        ],
      });

    const harleyBooking = await bookSeat(ctx.tHarley, "Seat");
    expect(harleyBooking).toMatchObject({
      registrationStatus: "registered",
      totalCents: 10_000,
    });
    expect((await bookSeat(ctx.tMaker, "Seat 2")).registrationStatus).toBe(
      "waitlisted",
    );

    await transition(ctx.tHarley, orgId, harleyBooking.bookingId, "cancelled");
    const regs = await ctx.tMaker.query(
      api.events.registrations.listRegistrationsForOccurrence,
      {
        organizationId: orgId,
        occurrenceId: occ._id,
      },
    );
    expect(
      regs.find((r) => r.participantProfileId === ctx.makerId)?.status,
    ).toBe("registered");
  });

  test("cancel from approved releases allocated stock", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Booking Lab");
    const { materialId, eventTypeId } = await seedShop(ctx, orgId);
    const start = nextMonday9am();
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: orgId,
        kind: "service_job",
        eventTypeId,
        title: "Stock test",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR_MS,
            materials: [{ materialId, quantityMilli: 3000 }],
          },
        ],
      },
    );
    await assignAndApprove(ctx, orgId, created.bookingId);
    expect(await getMaterial(ctx, orgId, materialId)).toMatchObject({
      currentStockMilli: 7000,
    });
    await transition(ctx.tMaker, orgId, created.bookingId, "cancelled");
    expect(await getMaterial(ctx, orgId, materialId)).toMatchObject({
      currentStockMilli: 10_000,
    });
  });

  test("outbox: events emitted in-tx and consumed idempotently", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Booking Lab");
    const { eventTypeId } = await seedShop(ctx, orgId);
    const start = nextMonday9am();
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: orgId,
      kind: "service_job",
      eventTypeId,
      title: "Outbox test",
      description: "x",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS }],
    });

    const first = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(first.processed).toBeGreaterThanOrEqual(1);
    expect(first.failed).toBe(0);
    expect(
      (await ctx.t.action(internal.bookings.outbox.processDomainEvents, {}))
        .processed,
    ).toBe(0);

    const events = await ctx.tMaker.query(
      api.bookings.outbox.listDomainEvents,
      { organizationId: orgId },
    );
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events.every((e) => e.consumedAt > 0)).toBe(true);
  });

  test("validation: maintenance resource and overlapping capacity rejected; refund recorded", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Booking Lab");
    const { eventTypeId } = await seedShop(ctx, orgId);
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId: orgId,
        name: "Printer",
        category: "machine",
        type: "3d-printer",
        description: "x",
        quantityTotal: 1,
        status: "maintenance",
      },
    );
    const start = nextMonday9am();
    const book = (title: string, startsAt: number, endsAt: number) =>
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: orgId,
        kind: "service_job",
        eventTypeId,
        title,
        description: "x",
        lines: [{ itemId: "fab", startsAt, endsAt, resourceId }],
      });

    await expect(book("Blocked", start, start + HOUR_MS)).rejects.toThrow(
      /maintenance/,
    );
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId: orgId,
      resourceId,
      status: "available",
    });
    const first = await book("First", start, start + HOUR_MS);
    await expect(
      book("Overlap", start + 30 * 60_000, start + 90 * 60_000),
    ).rejects.toThrow(/over capacity/);

    const payment = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId: orgId,
        bookingId: first.bookingId,
        amountCents: 5000,
        mode: "cash",
        reference: "r1",
      },
    );
    expect(
      (
        await ctx.tMaker.mutation(api.bookings.payments.refundPayment, {
          organizationId: orgId,
          paymentId: payment.paymentId,
          amountCents: 2000,
        })
      ).totalPaidCents,
    ).toBe(3000);
    await flushScheduledFunctions(ctx.t);
  });
});
