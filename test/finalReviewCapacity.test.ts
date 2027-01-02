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
  type TestActor,
  type TestSetup,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Final review capacity regressions: occurrence resource credit accounting,
// multi-resource service occupancy persistence, resource-bearing service_job
// timeslot exclusivity on reactivation, and per-booking occurrence reschedule
// credit. Benign fixtures use the unmoderated-text opt-in.
enableUnmoderatedTextForTests();

const HOUR = HOUR_MS;
const DAY = DAY_MS;
type Ctx = TestSetup;
type Shop = {
  organizationId: Id<"organizations">;
  eventTypeId: Id<"eventTypes">;
};

async function extraMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  suffix: string,
) {
  const user = await createExtraUser(
    ctx,
    `final-review-${suffix}`,
    `Final Review ${suffix}`,
    `delivered+${suffix}@resend.dev`,
  );
  await addMember(ctx, organizationId, user.id);
  return user;
}

async function mkBook(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  kind: "time" | "flat",
): Promise<Id<"priceBooks">> {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.mutations.createPriceBook,
    { organizationId, name, currency: "PHP" },
  );
  const item =
    kind === "time"
      ? ({
          itemId: "fab",
          kind: "time",
          setupFeeCents: 15_000,
          timeRateCents: 30_000,
          unitName: "hour",
        } as const)
      : ({ itemId: "ticket", kind: "flat", amountCents: 1000 } as const);
  await ctx.tMaker.mutation(api.catalog.mutations.addPriceItem, {
    organizationId,
    priceBookId,
    ...item,
  });
  return priceBookId as Id<"priceBooks">;
}

const eventType = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  slug: string,
  priceBookId: Id<"priceBooks">,
) => createEventType(ctx, { organizationId, name, slug, priceBookId });

async function res(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  quantityTotal: number,
): Promise<Id<"catalogResources">> {
  const { resourceId } = await ctx.tMaker.mutation(
    api.catalog.mutations.createResource,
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

const linesFor = (ctx: Ctx, bookingId: Id<"bookings">) =>
  ctx.t.run((c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
      .collect(),
  );

const occ = async (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  startsAt: number,
  endsAt: number,
  resourceIds: Id<"catalogResources">[],
) =>
  (
    await ctx.tMaker.mutation(api.events.mutations.createOccurrence, {
      organizationId,
      eventTypeId,
      startsAt,
      endsAt,
      resourceIds,
    })
  ).occurrenceId;

const occFor =
  (ctx: Ctx, shop: Shop) =>
  (start: number, end: number, resourceIds: Id<"catalogResources">[]) =>
    occ(ctx, shop.organizationId, shop.eventTypeId, start, end, resourceIds);

const setRes = (
  ctx: Ctx,
  eventTypeId: Id<"eventTypes">,
  resourceIds: Id<"catalogResources">[],
) =>
  ctx.tMaker.mutation(api.events.mutations.setEventTypeResources, {
    eventTypeId,
    resourceIds,
  });

const transition = (
  actor: TestActor,
  organizationId: Id<"organizations">,
  bookingId: Id<"bookings">,
  to: "cancelled" | "pending" | "approved",
) =>
  actor.mutation(api.bookings.mutations.transitionBookingStatus, {
    organizationId,
    bookingId,
    to,
  });

const mtr =
  (ctx: Ctx, organizationId: Id<"organizations">) =>
  (bookingId: Id<"bookings">, to: "cancelled" | "pending" | "approved") =>
    transition(ctx.tMaker, organizationId, bookingId, to);

const ln = (
  startsAt: number,
  endsAt: number,
  opts: {
    itemId?: string;
    resourceId?: Id<"catalogResources">;
    quantity?: number;
  } = {},
) => ({
  itemId: opts.itemId ?? "ticket",
  startsAt,
  endsAt,
  ...(opts.resourceId !== undefined ? { resourceId: opts.resourceId } : {}),
  ...(opts.quantity !== undefined ? { quantity: opts.quantity } : {}),
});

type BookingPayload = {
  organizationId: Id<"organizations">;
  kind: "event" | "service_job" | "resource_booking";
  eventTypeId: Id<"eventTypes">;
  occurrenceId?: Id<"occurrences">;
  title: string;
  lines: ReturnType<typeof ln>[];
};

const book = (actor: TestActor, payload: BookingPayload) =>
  actor.mutation(api.bookings.mutations.createBooking, {
    description: "x",
    ...payload,
  });

const eventBook =
  (shop: Shop) =>
  (
    actor: TestActor,
    occurrenceId: Id<"occurrences">,
    title: string,
    lines: ReturnType<typeof ln>[],
  ) =>
    book(actor, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.eventTypeId,
      occurrenceId,
      title,
      lines,
    });

const svc = (
  actor: TestActor,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  name: string,
  start: number,
  end: number,
) =>
  actor.mutation(api.bookings.mutations.createBookingFromService, {
    organizationId,
    eventTypeId,
    name,
    description: "x",
    notes: "",
    fulfillmentMode: "self-service",
    material: "provide-own",
    pricing: "Default",
    booking: { startTime: start, endTime: end },
  });

async function flatOrg(ctx: Ctx, name: string) {
  const organizationId = await createOrg(ctx, name);
  await addMember(ctx, organizationId, ctx.harleyId);
  const dana = await extraMember(ctx, organizationId, `${name}-dana`);
  const priceBookId = await mkBook(ctx, organizationId, `${name} book`, "flat");
  const eventTypeId = await eventType(
    ctx,
    organizationId,
    `${name} service`,
    `${name}-service`,
    priceBookId,
  );
  return { organizationId, dana, priceBookId, eventTypeId };
}

async function timeOrg(
  ctx: Ctx,
  orgName: string,
  slug: string,
  danaSuffix?: string,
) {
  const organizationId = await createOrg(ctx, orgName);
  await addMember(ctx, organizationId, ctx.harleyId);
  const dana = danaSuffix
    ? await extraMember(ctx, organizationId, danaSuffix)
    : undefined;
  const priceBookId = await mkBook(
    ctx,
    organizationId,
    `${orgName} Book`,
    "time",
  );
  const eventTypeId = await eventType(
    ctx,
    organizationId,
    `${orgName} Fab`,
    slug,
    priceBookId,
  );
  return { organizationId, dana, priceBookId, eventTypeId };
}

describe("final review capacity regressions", () => {
  test("P1 occurrence credit is absorbed once per booking, not per line, on creation", async () => {
    const ctx = await setupUsers();
    const shop = await flatOrg(ctx, "Credit Create");
    const resourceId = await res(ctx, shop.organizationId, "Credit Bench", 2);
    const start = nextMonday9am();
    const end = start + HOUR;
    const occurrenceId = await occFor(ctx, shop)(start, end, [resourceId]);
    const eb = eventBook(shop);
    const b1 = await eb(ctx.tHarley, occurrenceId, "Two qty-1 lines", [
      ln(start, end, { resourceId, quantity: 1 }),
      ln(start, end, { resourceId, quantity: 1 }),
    ]);
    expect(b1.bookingId).toBeTypeOf("string");
    await expect(
      eb(shop.dana.t, occurrenceId, "Qty 2 overbook", [
        ln(start, end, { resourceId, quantity: 2 }),
      ]),
    ).rejects.toThrow(/over capacity/);
    await flushScheduledFunctions(ctx.t);
  });

  test("P1 reactivation absorbs occurrence credit once per booking, not per line", async () => {
    const ctx = await setupUsers();
    const shop = await flatOrg(ctx, "Credit Reactivate");
    const resourceId = await res(
      ctx,
      shop.organizationId,
      "Reactivation Bench",
      2,
    );
    const start = nextMonday9am();
    const end = start + HOUR;
    const occurrenceId = await occFor(ctx, shop)(start, end, [resourceId]);
    const eb = eventBook(shop);
    const toStatus = mtr(ctx, shop.organizationId);
    const c = await eb(ctx.tHarley, occurrenceId, "Cancelled qty 2", [
      ln(start, end, { resourceId, quantity: 2 }),
    ]);
    await toStatus(c.bookingId, "cancelled");
    await eb(shop.dana.t, occurrenceId, "Two active qty-1 lines", [
      ln(start, end, { resourceId, quantity: 1 }),
      ln(start, end, { resourceId, quantity: 1 }),
    ]);
    await expect(toStatus(c.bookingId, "pending")).rejects.toThrow(
      /over capacity/,
    );
    const stillCancelled = await ctx.t.run((c2) =>
      c2.db.get("bookings", c.bookingId),
    );
    expect(stillCancelled?.status).toBe("cancelled");
    await flushScheduledFunctions(ctx.t);
  });

  test("P1 createBookingFromService persists occupancy for every attached resource and enforces it everywhere", async () => {
    const ctx = await setupUsers();
    const { organizationId, dana, priceBookId, eventTypeId } = await timeOrg(
      ctx,
      "Multi Resource Service",
      "multi-resource-fab",
      "mr-dana",
    );
    if (!dana) throw new Error("dana missing");
    const secondEventTypeId = await eventType(
      ctx,
      organizationId,
      "Secondary Resource Fab",
      "secondary-resource-fab",
      priceBookId,
    );
    const resource = (name: string, quantityTotal: number) =>
      res(ctx, organizationId, name, quantityTotal);
    const primaryId = await resource("Primary Printer", 1);
    const secondaryId = await resource("Secondary Laser", 1);
    await setRes(ctx, eventTypeId, [primaryId, secondaryId]);
    await setRes(ctx, secondEventTypeId, [secondaryId]);
    const start = nextMonday9am();
    const end = start + HOUR;
    const created = await svc(
      ctx.tHarley,
      organizationId,
      eventTypeId,
      "Multi resource job",
      start,
      end,
    );
    // self-service setup 0 + 1h * 30000.
    expect(created.totalCents).toBe(30_000);

    const lines = await linesFor(ctx, created.bookingId);
    expect(lines).toHaveLength(2);
    const primaryLine = lines.find((entry) => entry.resourceId === primaryId);
    const secondaryLine = lines.find(
      (entry) => entry.resourceId === secondaryId,
    );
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
    expect(lines.reduce((sum, entry) => sum + entry.lineTotalCents, 0)).toBe(
      created.totalCents,
    );

    const details = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      { organizationId, bookingId: created.bookingId },
    );
    expect(details).toMatchObject({
      totalCents: 30_000,
      type: "FABRICATION",
      pricingSnapshot: { totalCents: 30_000, durationMinutes: 60 },
    });
    expect(details.lines).toHaveLength(1);
    expect(details.lines[0]?.resourceId).toBe(primaryId);
    expect(
      details.lines.reduce((sum, entry) => sum + entry.lineTotalCents, 0),
    ).toBe(30_000);
    expect(
      details.lines.find((entry) => entry.resourceId === secondaryId),
    ).toBeUndefined();
    expect(
      details.resourceUsages.find((usage) => usage.resource === secondaryId),
    ).toBeUndefined();
    const legacyDetail = await ctx.tHarley.query(
      api.bookings.queries.getBooking,
      { organizationId, bookingId: created.bookingId },
    );
    expect(legacyDetail.lines).toHaveLength(1);
    expect(legacyDetail.lines[0]?.resourceId).toBe(primaryId);

    await expect(
      svc(
        dana.t,
        organizationId,
        secondEventTypeId,
        "Competing secondary service",
        start,
        end,
      ),
    ).rejects.toThrow(/over capacity/);
    await expect(
      book(dana.t, {
        organizationId,
        kind: "resource_booking",
        eventTypeId,
        title: "Direct secondary booking",
        lines: [
          ln(start, end, {
            itemId: "fab",
            resourceId: secondaryId,
            quantity: 1,
          }),
        ],
      }),
    ).rejects.toThrow(/over capacity/);
    await expect(
      occ(ctx, organizationId, secondEventTypeId, start, end, [secondaryId]),
    ).rejects.toThrow(/over capacity/);

    const slots = await ctx.t.query(api.bookings.queries.getBookedTimeSlots, {
      eventTypeId,
      resourceId: secondaryId,
      date: start,
    });
    expect(
      slots.some(
        (slot) =>
          slot.startTime === start &&
          slot.endTime === end &&
          slot.source === "bookingLine",
      ),
    ).toBe(true);

    const toStatus = mtr(ctx, organizationId);
    await toStatus(created.bookingId, "cancelled");
    const competitor = await svc(
      dana.t,
      organizationId,
      secondEventTypeId,
      "Secondary competitor after cancel",
      start,
      end,
    );
    expect(competitor.bookingId).toBeTypeOf("string");
    await expect(toStatus(created.bookingId, "pending")).rejects.toThrow(
      /over capacity/,
    );
    const afterRejectedReactivation = await ctx.t.run((c) =>
      c.db.get("bookings", created.bookingId),
    );
    expect(afterRejectedReactivation?.status).toBe("cancelled");
    await flushScheduledFunctions(ctx.t);
  });

  test("P1 assertReactivationCapacity enforces service_job timeslot exclusivity for resource-bearing time lines", async () => {
    const ctx = await setupUsers();
    const { organizationId, eventTypeId } = await timeOrg(
      ctx,
      "Resource Timeslot",
      "resource-timeslot-fab",
    );
    const resourceId = await res(ctx, organizationId, "Timeslot Resource", 5);
    const start = nextMonday9am();
    const end = start + HOUR;
    const toStatus = mtr(ctx, organizationId);

    const first = await book(ctx.tHarley, {
      organizationId,
      kind: "service_job",
      eventTypeId,
      title: "Resource time booking",
      lines: [ln(start, end, { itemId: "fab", resourceId })],
    });
    await toStatus(first.bookingId, "cancelled");
    const second = await book(ctx.tHarley, {
      organizationId,
      kind: "service_job",
      eventTypeId,
      title: "Competing slot booking",
      lines: [ln(start, end, { itemId: "fab" })],
    });
    await expect(toStatus(first.bookingId, "pending")).rejects.toThrow(
      /already booked/,
    );
    const stillCancelled = await ctx.t.run((c) =>
      c.db.get("bookings", first.bookingId),
    );
    expect(stillCancelled?.status).toBe("cancelled");

    await toStatus(second.bookingId, "cancelled");
    const reactivated = await toStatus(first.bookingId, "pending");
    expect(reactivated.changed).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });

  test("P2 updateOccurrence credits occurrence unit per booking and keeps excess quantities counted", async () => {
    const ctx = await setupUsers();
    const shop = await flatOrg(ctx, "Reschedule Credit");
    const resource = (name: string, quantityTotal: number) =>
      res(ctx, shop.organizationId, name, quantityTotal);
    const sharedResource = await resource("Shared Occurrence Resource", 1);
    const start = nextMonday9am();
    const end = start + HOUR;
    const newStart = start + DAY;
    const occurrenceId = await occFor(ctx, shop)(start, end, [sharedResource]);
    const eb = eventBook(shop);
    const first = await eb(
      ctx.tHarley,
      occurrenceId,
      "Occurrence booking one",
      [ln(start, end, { resourceId: sharedResource, quantity: 1 })],
    );
    const second = await eb(
      shop.dana.t,
      occurrenceId,
      "Occurrence booking two",
      [ln(start, end, { resourceId: sharedResource, quantity: 1 })],
    );
    const moved = await ctx.tMaker.mutation(
      api.events.mutations.updateOccurrence,
      {
        organizationId: shop.organizationId,
        occurrenceId,
        startsAt: newStart,
        endsAt: newStart + HOUR,
      },
    );
    expect(moved.changed).toBe(true);
    for (const booking of [first, second]) {
      const lines = await linesFor(ctx, booking.bookingId);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        startsAt: newStart,
        endsAt: newStart + HOUR,
      });
    }

    const capTwoResource = await resource("Cap Two Occurrence Resource", 2);
    const startTwo = start + 2 * DAY;
    const newStartTwo = startTwo + DAY;
    const occurrenceTwo = await occFor(ctx, shop)(startTwo, startTwo + HOUR, [
      capTwoResource,
    ]);
    await eb(ctx.tHarley, occurrenceTwo, "Occurrence excess qty two", [
      ln(startTwo, startTwo + HOUR, {
        resourceId: capTwoResource,
        quantity: 2,
      }),
    ]);
    await book(shop.dana.t, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.eventTypeId,
      title: "Competing new-window booking",
      lines: [
        ln(newStartTwo, newStartTwo + HOUR, {
          resourceId: capTwoResource,
          quantity: 1,
        }),
      ],
    });
    await expect(
      ctx.tMaker.mutation(api.events.mutations.updateOccurrence, {
        organizationId: shop.organizationId,
        occurrenceId: occurrenceTwo,
        startsAt: newStartTwo,
        endsAt: newStartTwo + HOUR,
      }),
    ).rejects.toThrow(/over capacity/);
    await flushScheduledFunctions(ctx.t);
  });

  test("P1 public book cannot bypass attached service resource occupancy", async () => {
    const ctx = await setupUsers();
    const { organizationId, eventTypeId } = await timeOrg(
      ctx,
      "Public Resource Join",
      "public-resource-join-fab",
    );
    const resource = (name: string) => res(ctx, organizationId, name, 1);
    const primaryId = await resource("Public Join Printer");
    const secondaryId = await resource("Public Join Laser");
    const unjoinedId = await resource("Unjoined Resource");
    await setRes(ctx, eventTypeId, [primaryId, secondaryId]);
    const start = nextMonday9am();
    const end = start + HOUR;
    const fabLine = (resourceId?: Id<"catalogResources">) =>
      ln(start, end, { itemId: "fab", resourceId });
    const cases: Array<
      [
        BookingPayload["kind"],
        Array<Id<"catalogResources"> | undefined>,
        RegExp,
      ]
    > = [
      ["service_job", [undefined], /attached resources/i],
      ["resource_booking", [primaryId], /every attached resource/i],
      ["event", [primaryId], /every attached resource/i],
      ["service_job", [primaryId], /every attached resource/i],
      [
        "service_job",
        [primaryId, unjoinedId],
        /not available for this service/i,
      ],
    ];
    for (const [kind, resourceIds, pat] of cases) {
      await expect(
        book(ctx.tHarley, {
          organizationId,
          kind,
          eventTypeId,
          title: "Manual service job",
          lines: resourceIds.map((id) => fabLine(id)),
        }),
      ).rejects.toThrow(pat);
    }
    const valid = await book(ctx.tHarley, {
      organizationId,
      kind: "service_job",
      eventTypeId,
      title: "Manual service job",
      lines: [fabLine(primaryId), fabLine(secondaryId)],
    });
    const lines = await linesFor(ctx, valid.bookingId);
    expect(
      lines
        .map((entry) => entry.resourceId)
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
    const shop = await flatOrg(ctx, "Occurrence Credit Line Add");
    const resourceId = await res(
      ctx,
      shop.organizationId,
      "Credit Add Bench",
      2,
    );
    const start = nextMonday9am();
    const end = start + HOUR;
    const occurrenceId = await occFor(ctx, shop)(start, end, [resourceId]);
    const booking = await eventBook(shop)(
      ctx.tHarley,
      occurrenceId,
      "Occurrence-linked booking",
      [ln(start, end, { resourceId, quantity: 1 })],
    );
    const addLine = () =>
      ctx.tMaker.mutation(api.bookings.mutations.addBookingLine, {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        startsAt: start,
        endsAt: end,
        resourceId,
      });
    await expect(addLine()).resolves.toMatchObject({ resourceId });
    await expect(addLine()).rejects.toThrow(/over capacity/);
    await flushScheduledFunctions(ctx.t);
  });

  test("P1 internal occupancy rows are immutable, hidden, cascade with source edits, and delete with the source line", async () => {
    const ctx = await setupUsers();
    const { organizationId, eventTypeId } = await timeOrg(
      ctx,
      "Occupancy Lifecycle",
      "occupancy-lifecycle-fab",
    );
    const resource = (name: string) => res(ctx, organizationId, name, 1);
    const primaryId = await resource("Lifecycle Printer");
    const secondaryId = await resource("Lifecycle Laser");
    await setRes(ctx, eventTypeId, [primaryId, secondaryId]);
    const start = nextMonday9am();
    const movedStart = start + DAY;
    const conflictStart = start + 2 * DAY;
    const created = await svc(
      ctx.tHarley,
      organizationId,
      eventTypeId,
      "Occupancy lifecycle job",
      start,
      start + HOUR,
    );
    const lines = await linesFor(ctx, created.bookingId);
    const sourceLine = lines.find((entry) => entry.resourceId === primaryId);
    const occupancyLine = lines.find(
      (entry) => entry.resourceId === secondaryId,
    );
    if (!sourceLine || !occupancyLine) {
      throw new Error("expected source and occupancy lines");
    }
    expect(occupancyLine.occupancySourceLineId).toBe(sourceLine._id);

    const updateLine = (
      lineId: Id<"bookingLines">,
      fields: {
        startsAt?: number;
        endsAt?: number;
        resourceId?: Id<"catalogResources">;
      },
    ) =>
      ctx.tMaker.mutation(api.bookings.mutations.updateBookingLine, {
        organizationId,
        bookingId: created.bookingId,
        lineId,
        ...fields,
      });
    const deleteLine = (lineId: Id<"bookingLines">) =>
      ctx.tMaker.mutation(api.bookings.mutations.deleteBookingLine, {
        organizationId,
        bookingId: created.bookingId,
        lineId,
      });
    // Internal occupancy rows cannot be repriced, moved, or deleted directly.
    for (const call of [
      () =>
        ctx.tMaker.mutation(api.bookings.mutations.updateBookingLinePricing, {
          organizationId,
          bookingId: created.bookingId,
          lineId: occupancyLine._id,
          setupFeeCents: 100,
          rateCents: 100,
          unitName: "hour",
        }),
      () =>
        updateLine(occupancyLine._id, {
          startsAt: movedStart,
          endsAt: movedStart + HOUR,
        }),
      () => deleteLine(occupancyLine._id),
    ]) {
      await expect(call()).rejects.toThrow(/cannot be edited directly/);
    }
    await expect(
      updateLine(sourceLine._id, { resourceId: secondaryId }),
    ).rejects.toThrow(/Cannot change the resource/);
    await expect(
      updateLine(sourceLine._id, {
        startsAt: movedStart,
        endsAt: movedStart + HOUR,
      }),
    ).resolves.toMatchObject({
      startsAt: movedStart,
      endsAt: movedStart + HOUR,
    });
    const movedRange = {
      startsAt: movedStart,
      endsAt: movedStart + HOUR,
    };
    const afterMove = await linesFor(ctx, created.bookingId);
    expect(
      afterMove.find((entry) => entry._id === occupancyLine._id),
    ).toMatchObject(movedRange);

    await expect(deleteLine(sourceLine._id)).rejects.toThrow(
      /every attached resource/i,
    );
    await setRes(ctx, eventTypeId, []);
    await book(ctx.tHarley, {
      organizationId,
      kind: "resource_booking",
      eventTypeId,
      title: "Conflict on secondary",
      lines: [
        ln(conflictStart, conflictStart + HOUR, {
          itemId: "fab",
          resourceId: secondaryId,
          quantity: 1,
        }),
      ],
    });
    await expect(
      updateLine(sourceLine._id, {
        startsAt: conflictStart,
        endsAt: conflictStart + HOUR,
      }),
    ).rejects.toThrow(/over capacity/);
    const afterReject = await linesFor(ctx, created.bookingId);
    for (const line of [sourceLine, occupancyLine]) {
      expect(afterReject.find((entry) => entry._id === line._id)).toMatchObject(
        movedRange,
      );
    }
    await expect(deleteLine(sourceLine._id)).resolves.toMatchObject({
      deleted: true,
    });
    const afterDelete = await linesFor(ctx, created.bookingId);
    expect(afterDelete).toEqual([]);
    await flushScheduledFunctions(ctx.t);
  });
});
