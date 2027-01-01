import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { zonedDayBounds } from "../shared/zonedTime";
import {
  auditActions,
  createEventType,
  createExtraUser,
  createOrg,
  DAY_MS,
  HOUR_MS,
  inviteMember,
  nextMonday9am,
  profileIdBySubject,
  setupOrg,
  type TestActor,
  type TestConvex,
  type TestSetup,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Occurrence/workshop fixtures create benign event text; text moderation is
// covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const rejects = (p: Promise<unknown>, pat: RegExp) =>
  expect(p).rejects.toThrow(pat);

const addUser = async (
  ctx: TestSetup,
  orgId: Id<"organizations">,
  userId: string,
  name: string,
  email: string,
) => {
  const user = await createExtraUser(ctx, userId, name, email, {
    privileges: [],
  });
  await inviteMember(ctx, orgId, email, "member", user.t);
  return user;
};

const createRes = async (
  ctx: TestSetup,
  orgId: Id<"organizations">,
  name: string,
  extra: { category?: string; type?: string; quantityTotal?: number } = {},
) =>
  (
    await ctx.tMaker.mutation(api.catalog.resources.createResource, {
      organizationId: orgId,
      name,
      category: extra.category ?? "room",
      type: extra.type ?? "space",
      description: "x",
      quantityTotal: extra.quantityTotal ?? 1,
    })
  ).resourceId;

const createMat = async (
  ctx: TestSetup,
  orgId: Id<"organizations">,
  name: string,
  initialStockMilli: number,
  extra: { category?: string; unit?: string; costPerUnitCents?: number } = {},
) =>
  (
    await ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
      organizationId: orgId,
      name,
      category: extra.category ?? "Filament",
      unit: extra.unit ?? "g",
      initialStockMilli,
      ...(extra.costPerUnitCents !== undefined
        ? { costPerUnitCents: extra.costPerUnitCents }
        : {}),
    })
  ).materialId;

const setupPriceBook = async (
  ctx: TestSetup,
  orgId: Id<"organizations">,
  name: string,
  item:
    | { itemId: string; kind: "flat"; amountCents: number }
    | {
        itemId: string;
        kind: "time";
        setupFeeCents: number;
        timeRateCents: number;
        unitName: "minute" | "hour" | "day";
      },
) => {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId: orgId, name, currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId: orgId,
    priceBookId,
    ...item,
  });
  return priceBookId;
};

const createOcc = (
  ctx: TestSetup,
  orgId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  startsAt: number,
  endsAt: number,
  extra: {
    capacity?: number;
    resourceIds?: Id<"catalogResources">[];
    materialIds?: Id<"catalogMaterials">[];
  } = {},
) =>
  ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
    organizationId: orgId,
    eventTypeId,
    startsAt,
    endsAt,
    ...extra,
  });

const updateOcc = (
  actor: TestActor,
  orgId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
  extra: {
    capacity?: number;
    resourceIds?: Id<"catalogResources">[];
    startsAt?: number;
    endsAt?: number;
  } = {},
) =>
  actor.mutation(api.events.occurrences.updateOccurrence, {
    organizationId: orgId,
    occurrenceId,
    ...extra,
  });

const cancelOcc = (
  ctx: TestSetup,
  orgId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
) =>
  ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
    organizationId: orgId,
    occurrenceId,
  });

const archiveType = (
  ctx: TestSetup,
  orgId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
) =>
  ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
    organizationId: orgId,
    eventTypeId,
  });

const regFor = (
  actor: TestActor,
  orgId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
) =>
  actor.mutation(api.events.registrations.registerForOccurrence, {
    organizationId: orgId,
    occurrenceId,
  });

const listSeries = (
  ctx: TestSetup,
  orgId: Id<"organizations">,
  seriesId: Id<"eventSeries">,
) =>
  ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
    organizationId: orgId,
    seriesId,
  });

const listWorkshops = (
  actor: TestActor,
  orgId: Id<"organizations">,
  extra: {
    status?: "upcoming" | "past" | "all";
    serviceId?: Id<"eventTypes">;
    startTime?: number;
  } = {},
) =>
  actor.query(api.events.workshopEvents.listWorkshopEvents, {
    organizationId: orgId,
    ...extra,
  });

const bookedSlots = (
  ctx: TestSetup,
  args: {
    eventTypeId: Id<"eventTypes">;
    date: number;
    resourceId?: Id<"catalogResources">;
    excludeLineId?: Id<"bookingLines">;
    orgSlug?: string;
  },
) => ctx.t.query(api.bookings.availability.getBookedTimeSlots, args);

const book = (
  actor: TestActor,
  orgId: Id<"organizations">,
  args: {
    kind: "event" | "service_job";
    eventTypeId: Id<"eventTypes">;
    occurrenceId?: Id<"occurrences">;
    title: string;
    lines: Array<{
      itemId: string;
      startsAt: number;
      endsAt: number;
      resourceId?: Id<"catalogResources">;
    }>;
  },
) =>
  actor.mutation(api.bookings.bookings.createBooking, {
    organizationId: orgId,
    description: "x",
    ...args,
  });

const processOutbox = (ctx: TestSetup) =>
  ctx.t.action(internal.bookings.outbox.processDomainEvents, {});

const allRows = <
  T extends
    | "notifications"
    | "commsMessages"
    | "reminders"
    | "webhookDeliveries",
>(
  ctx: TestSetup,
  table: T,
) => ctx.t.run((c) => c.db.query(table).collect());

const eventsFor = (
  t: TestConvex,
  orgId: Id<"organizations">,
  eventType?: string,
) =>
  t.run(async (c) =>
    (
      await c.db
        .query("domainEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", orgId))
        .collect()
    )
      .filter((row) => eventType === undefined || row.eventType === eventType)
      .map((row) => ({
        ...row,
        parsed: JSON.parse(row.payload) as Record<string, unknown>,
      })),
  );

describe("Phase 7.2 occurrences + workshop schedule gaps", () => {
  test("createOccurrence single mode: defaults, joins, resource/material validation, archive", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Events Gap Lab");
    const otherOrg = await createOrg(ctx, "Occurrence Other Org");

    const r1 = await createRes(ctx, orgId, "Room 1");
    const r2 = await createRes(ctx, orgId, "Room 2");
    const otherResource = await createRes(ctx, otherOrg, "Other Room");
    const m1 = await createMat(ctx, orgId, "PLA", 5000);
    const emptyMat = await createMat(ctx, orgId, "Empty PLA", 0);

    const eventTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Single Class",
      slug: "single-class",
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId: orgId,
      eventTypeId,
      resourceIds: [r1],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId: orgId,
      eventTypeId,
      materialIds: [m1],
    });

    const start = nextMonday9am();
    const { occurrenceId, eventSeriesId } = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      start,
      start + HOUR_MS,
    );
    const series = await listSeries(ctx, orgId, eventSeriesId);
    expect(series).toHaveLength(1);
    expect(series[0]).toMatchObject({
      _id: occurrenceId,
      eventTypeId,
      startsAt: start,
      endsAt: start + HOUR_MS,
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

    const override = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      start + DAY_MS,
      start + DAY_MS + 2 * HOUR_MS,
      { capacity: 3, resourceIds: [r2], materialIds: [] },
    );
    expect(
      (await listSeries(ctx, orgId, override.eventSeriesId))[0],
    ).toMatchObject({ capacity: 3, resourceIds: [r2], materialIds: [] });

    const recurringType = await createEventType(ctx, {
      organizationId: orgId,
      name: "Recurring",
      slug: "recurring",
      recurrenceFreq: "weekly",
      byWeekday: [1],
      recurrenceCount: 2,
    });
    await rejects(
      createOcc(ctx, orgId, recurringType, start, start + HOUR_MS),
      /recurrence configured/,
    );

    const invalidOccurrences: Array<
      [
        number,
        number,
        {
          capacity?: number;
          resourceIds?: Id<"catalogResources">[];
          materialIds?: Id<"catalogMaterials">[];
        },
        RegExp,
      ]
    > = [
      [
        start + 3 * DAY_MS + HOUR_MS,
        start + 3 * DAY_MS + HOUR_MS,
        {},
        /endsAt must be after/,
      ],
      [
        start + 3 * DAY_MS,
        start + 3 * DAY_MS + HOUR_MS,
        { capacity: 0 },
        /capacity/,
      ],
      [
        start + 3 * DAY_MS,
        start + 3 * DAY_MS + HOUR_MS,
        { resourceIds: [otherResource] },
        /not found in this organization/,
      ],
      [
        start + 3 * DAY_MS,
        start + 3 * DAY_MS + HOUR_MS,
        { materialIds: [emptyMat] },
        /out of stock/,
      ],
      [
        start + 30 * 60_000,
        start + 90 * 60_000,
        { resourceIds: [r1] },
        /over capacity/,
      ],
    ];
    for (const [s, e, extra, pat] of invalidOccurrences) {
      await rejects(createOcc(ctx, orgId, eventTypeId, s, e, extra), pat);
    }

    await rejects(
      ctx.tHarley.mutation(api.events.occurrences.createOccurrence, {
        organizationId: orgId,
        eventTypeId,
        startsAt: start + 3 * DAY_MS,
        endsAt: start + 3 * DAY_MS + HOUR_MS,
      }),
      /insufficient-role/,
    );

    await cancelOcc(ctx, orgId, override.occurrenceId);
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId: orgId,
      resourceId: r2,
      status: "maintenance",
    });
    await rejects(
      createOcc(
        ctx,
        orgId,
        eventTypeId,
        start + 4 * DAY_MS,
        start + 4 * DAY_MS + HOUR_MS,
        { resourceIds: [r2] },
      ),
      /maintenance/,
    );

    const reg = await regFor(ctx.tHarley, orgId, occurrenceId);
    await archiveType(ctx, orgId, eventTypeId);
    expect(
      (
        await ctx.tMaker.query(api.events.eventTypes.getEventType, {
          organizationId: orgId,
          eventTypeId,
        })
      ).status,
    ).toBe("archived");
    expect((await listSeries(ctx, orgId, eventSeriesId))[0]?.status).toBe(
      "cancelled",
    );
    expect(
      (await ctx.t.run((c) => c.db.get("registrations", reg.registrationId)))
        ?.status,
    ).toBe("cancelled");
    await rejects(
      createOcc(
        ctx,
        orgId,
        eventTypeId,
        start + 5 * DAY_MS,
        start + 5 * DAY_MS + HOUR_MS,
      ),
      /archived/,
    );
    expect(
      (
        await ctx.tMaker.query(api.events.eventTypes.listEventTypes, {
          organizationId: orgId,
        })
      ).some((row) => row._id === eventTypeId),
    ).toBe(false);
  });

  test("updateOccurrence: authz, capacity/seat guard, resource edits, audit, flat reschedule outbox cascade", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Reschedule Lab");
    const dana = await addUser(
      ctx,
      orgId,
      "dana-reschedule",
      "Dana Reschedule",
      "delivered+danareschedule@resend.dev",
    );

    const priceBookId = await setupPriceBook(ctx, orgId, "Flat Book", {
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const r1 = await createRes(ctx, orgId, "Room A");
    const r2 = await createRes(ctx, orgId, "Room B");
    const eventTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Flat Workshop",
      slug: "flat-workshop",
      capacity: 3,
      priceBookId,
    });

    const start = nextMonday9am();
    const { occurrenceId } = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      start,
      start + HOUR_MS,
      { resourceIds: [r1] },
    );

    const booking = await book(ctx.tHarley, orgId, {
      kind: "event",
      eventTypeId,
      occurrenceId,
      title: "Harley Seat",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS }],
    });
    const danaReg = await regFor(dana.t, orgId, occurrenceId);

    await processOutbox(ctx);
    expect(
      (await allRows(ctx, "notifications")).some(
        (n) => n.templateKey === "booking.created",
      ),
    ).toBe(true);

    await rejects(
      updateOcc(ctx.tHarley, orgId, occurrenceId, { capacity: 5 }),
      /insufficient-role/,
    );
    await rejects(
      updateOcc(ctx.tMaker, orgId, occurrenceId, { capacity: 1 }),
      /cannot be below current registrations/,
    );

    const auditsBefore = await auditActions(ctx.t, orgId);
    expect(await updateOcc(ctx.tMaker, orgId, occurrenceId)).toEqual({
      occurrenceId,
      changed: false,
    });
    expect((await auditActions(ctx.t, orgId)).length).toBe(auditsBefore.length);

    expect(
      await updateOcc(ctx.tMaker, orgId, occurrenceId, { capacity: 5 }),
    ).toEqual({ occurrenceId, changed: true });
    expect(
      (await updateOcc(ctx.tMaker, orgId, occurrenceId, { resourceIds: [r2] }))
        .changed,
    ).toBe(true);

    const newStart = start + HOUR_MS;
    expect(
      (
        await updateOcc(ctx.tMaker, orgId, occurrenceId, {
          startsAt: newStart,
          endsAt: newStart + HOUR_MS,
        })
      ).changed,
    ).toBe(true);

    const audits = await auditActions(ctx.t, orgId);
    for (const key of ["capacity", "resourceIds", "startsAt"]) {
      expect(
        audits.some(
          (row) =>
            row.action === "occurrence.updated" && row.details?.includes(key),
        ),
      ).toBe(true);
    }

    const rescheduleEvents = await eventsFor(
      ctx.t,
      orgId,
      "occurrence.rescheduled",
    );
    expect(rescheduleEvents).toHaveLength(2);
    expect(
      rescheduleEvents.some(
        (e) => (e.parsed.changed as string[] | undefined)?.[0] === "capacity",
      ),
    ).toBe(true);
    const windowEvent = rescheduleEvents.find((e) =>
      (e.parsed.changed as string[] | undefined)?.includes("startsAt"),
    );
    expect(windowEvent?.parsed).toMatchObject({
      occurrenceId,
      startsAt: newStart,
      previousStartsAt: start,
      changed: ["startsAt", "endsAt"],
    });

    const processed = await processOutbox(ctx);
    expect(processed.failed).toBe(0);
    expect(processed.processed).toBeGreaterThanOrEqual(1);
    const ownBooking = await ctx.tHarley.query(
      api.bookings.bookings.getBooking,
      { organizationId: orgId, bookingId: booking.bookingId },
    );
    expect(ownBooking.lines[0]).toMatchObject({
      startsAt: newStart,
      endsAt: newStart + HOUR_MS,
    });

    const notifications = await allRows(ctx, "notifications");
    const bookingRescheduled = notifications.find(
      (n) => n.templateKey === "booking.rescheduled",
    );
    if (!bookingRescheduled) {
      throw new Error("booking.rescheduled notification missing");
    }
    expect(bookingRescheduled.body).toContain("Harley Seat");
    expect(bookingRescheduled.body).toContain(new Date(newStart).toISOString());
    expect(bookingRescheduled.subject).toBe("Booking rescheduled");
    expect(JSON.parse(bookingRescheduled.payload)).toMatchObject({
      title: "Harley Seat",
      startsAt: new Date(newStart).toISOString(),
      endsAt: new Date(newStart + HOUR_MS).toISOString(),
    });
    const occRescheduled = notifications.find(
      (n) =>
        n.templateKey === "occurrence.rescheduled" &&
        n.recipientProfileId === dana.id,
    );
    if (!occRescheduled) {
      throw new Error("occurrence.rescheduled notification missing");
    }
    expect(occRescheduled.body).toContain("Flat Workshop");
    expect(occRescheduled.subject).toBe("Occurrence rescheduled");

    const messages = await allRows(ctx, "commsMessages");
    expect(
      messages.some(
        (m) =>
          m.senderKind === "system" &&
          m.content.includes(
            `Occurrence rescheduled to ${new Date(newStart).toISOString()}`,
          ),
      ),
    ).toBe(true);

    const bookingReminders = (await allRows(ctx, "reminders")).filter(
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

    const timeBookId = await setupPriceBook(ctx, orgId, "Time Book", {
      itemId: "fab",
      kind: "time",
      setupFeeCents: 10_000,
      timeRateCents: 20_000,
      unitName: "hour",
    });
    const timeTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Time Workshop",
      slug: "time-workshop",
      priceBookId: timeBookId,
    });
    const { occurrenceId: timeOccId } = await createOcc(
      ctx,
      orgId,
      timeTypeId,
      start + 7 * DAY_MS,
      start + 7 * DAY_MS + HOUR_MS,
    );
    await book(ctx.tHarley, orgId, {
      kind: "event",
      eventTypeId: timeTypeId,
      occurrenceId: timeOccId,
      title: "Time Seat",
      lines: [
        {
          itemId: "fab",
          startsAt: start + 7 * DAY_MS,
          endsAt: start + 7 * DAY_MS + HOUR_MS,
        },
      ],
    });
    await rejects(
      updateOcc(ctx.tMaker, orgId, timeOccId, {
        startsAt: start + 7 * DAY_MS + HOUR_MS,
        endsAt: start + 7 * DAY_MS + 2 * HOUR_MS,
      }),
      /time-based bookings/,
    );
    void danaReg;
    await flushScheduledFunctions(ctx.t);
  });

  test("cancelOccurrence: payment/link guards, cascade, notifications, outbox cancellation and webhook sanitization", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Cancel Lab");
    const dana = await addUser(
      ctx,
      orgId,
      "dana-cancel",
      "Dana Cancel",
      "delivered+danacancel@resend.dev",
    );
    const eve = await addUser(
      ctx,
      orgId,
      "eve-cancel",
      "Eve Attended",
      "delivered+evecancel@resend.dev",
    );

    const priceBookId = await setupPriceBook(ctx, orgId, "Cancel Book", {
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const eventTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Cancel Class",
      slug: "cancel-class",
      capacity: 10,
      priceBookId,
    });
    const start = nextMonday9am();
    const makeOcc = (offsetDays: number) =>
      createOcc(
        ctx,
        orgId,
        eventTypeId,
        start + offsetDays * DAY_MS,
        start + offsetDays * DAY_MS + HOUR_MS,
      );

    const paidOcc = await makeOcc(0);
    const paidBooking = await book(ctx.tHarley, orgId, {
      kind: "event",
      eventTypeId,
      occurrenceId: paidOcc.occurrenceId,
      title: "Paid seat",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS }],
    });
    await ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
      organizationId: orgId,
      bookingId: paidBooking.bookingId,
      amountCents: 1000,
      mode: "cash",
      reference: "paid-deposit",
    });
    await rejects(
      cancelOcc(ctx, orgId, paidOcc.occurrenceId),
      /Refund\/void linked payments/,
    );

    const fullyPaidOcc = await makeOcc(1);
    const fullyPaidStart = start + DAY_MS;
    const fullyPaidBooking = await book(ctx.tHarley, orgId, {
      kind: "event",
      eventTypeId,
      occurrenceId: fullyPaidOcc.occurrenceId,
      title: "Fully paid seat",
      lines: [
        {
          itemId: "ticket",
          startsAt: fullyPaidStart,
          endsAt: fullyPaidStart + HOUR_MS,
        },
      ],
    });
    await ctx.tMaker.mutation(api.bookings.payments.markBookingPaid, {
      organizationId: orgId,
      bookingId: fullyPaidBooking.bookingId,
      receiptString: "FULL-1",
      paymentMode: "cash",
      proof: "receipt",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: orgId,
      bookingId: fullyPaidBooking.bookingId,
      to: "approved",
    });
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", fullyPaidBooking.bookingId)))
        ?.status,
    ).toBe("paid");
    await rejects(
      cancelOcc(ctx, orgId, fullyPaidOcc.occurrenceId),
      /Refund\/void linked payments/,
    );

    const completedOcc = await makeOcc(2);
    await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
      organizationId: orgId,
      occurrenceId: completedOcc.occurrenceId,
    });
    await rejects(
      cancelOcc(ctx, orgId, completedOcc.occurrenceId),
      /completed occurrence/,
    );

    const targetStart = start + 3 * DAY_MS;
    const targetEnd = targetStart + HOUR_MS;
    const target = await makeOcc(3);
    const linkedBooking = await book(ctx.tHarley, orgId, {
      kind: "event",
      eventTypeId,
      occurrenceId: target.occurrenceId,
      title: "Pending linked seat",
      lines: [{ itemId: "ticket", startsAt: targetStart, endsAt: targetEnd }],
    });
    const danaReg = await regFor(dana.t, orgId, target.occurrenceId);
    const eveReg = await regFor(eve.t, orgId, target.occurrenceId);
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId: orgId,
      registrationId: eveReg.registrationId,
    });
    await ctx.tMaker.mutation(
      api.events.registrations.markAttendedRegistration,
      { organizationId: orgId, registrationId: eveReg.registrationId },
    );

    const preExisting = await ctx.t.run(async (c) => ({
      notificationId: await c.db.insert("notifications", {
        organizationId: orgId,
        recipientProfileId: dana.id,
        channel: "email",
        templateKey: "occurrence.cancelled",
        eventType: "occurrence.cancelled",
        aggregateType: "occurrence",
        aggregateId: target.occurrenceId,
        subject: "Occurrence cancelled",
        body: "Cancel Class has been cancelled.",
        payload: JSON.stringify({
          eventTypeName: "Cancel Class",
          startsAt: new Date(targetStart).toISOString(),
        }),
        status: "pending",
        idempotencyKey: "pre-cancel-notification",
        fireAt: targetStart,
        nextAttemptAt: targetStart,
        attempts: 0,
      }),
    }));

    await ctx.tMaker.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
      organizationId: orgId,
      url: "https://example.org/cancel-hook",
      events: ["occurrence.cancelled"],
      secret: "cancel-webhook-secret-0123456789abcdefghij",
    });

    await cancelOcc(ctx, orgId, target.occurrenceId);
    expect(
      await ctx.t.run((c) => c.db.get("occurrences", target.occurrenceId)),
    ).toMatchObject({ status: "cancelled", registeredCount: 1 });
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

    const eventsBeforeRepeat = await eventsFor(
      ctx.t,
      orgId,
      "occurrence.cancelled",
    );
    await cancelOcc(ctx, orgId, target.occurrenceId);
    expect(await eventsFor(ctx.t, orgId, "occurrence.cancelled")).toHaveLength(
      eventsBeforeRepeat.length,
    );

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

    expect((await processOutbox(ctx)).failed).toBe(0);
    const linkedAfter = await ctx.t.run((c) =>
      c.db.get("bookings", linkedBooking.bookingId),
    );
    expect(linkedAfter?.status).toBe("cancelled");
    expect(linkedAfter?.archivalDeadline).toBeGreaterThan(Date.now());

    const notifications = await allRows(ctx, "notifications");
    const occurrenceNotifications = notifications.filter(
      (n) =>
        n.templateKey === "occurrence.cancelled" &&
        n.recipientProfileId === dana.id,
    );
    expect(occurrenceNotifications).toHaveLength(2);
    const pendingNotif = occurrenceNotifications.find(
      (n) => n.idempotencyKey !== "pre-cancel-notification",
    );
    if (!pendingNotif)
      throw new Error("occurrence.cancelled notification missing");
    expect(pendingNotif).toMatchObject({
      status: "sent",
      recipientProfileId: dana.id,
      aggregateType: "occurrence",
      aggregateId: target.occurrenceId,
      subject: "Occurrence cancelled",
    });
    expect(pendingNotif.body).toContain("Cancel Class");
    expect(pendingNotif.body).toContain(new Date(targetStart).toISOString());

    const harleyId = await profileIdBySubject(ctx.t, "1");
    for (const id of [harleyId, eve.id]) {
      expect(
        notifications.some(
          (n) =>
            n.templateKey === "occurrence.cancelled" &&
            n.recipientProfileId === id,
        ),
      ).toBe(false);
    }

    const deliveries = await allRows(ctx, "webhookDeliveries");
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

    await processOutbox(ctx);
    const afterSecond = await allRows(ctx, "notifications");
    for (const templateKey of ["booking.cancelled", "booking.statusChanged"]) {
      expect(
        afterSecond.some(
          (n) =>
            n.templateKey === templateKey && n.recipientProfileId === harleyId,
        ),
      ).toBe(true);
    }
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 7.2 workshop events + booked time slots", () => {
  test("listWorkshopEvents privacy/shape/filters", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Workshop View Lab");
    const dana = await addUser(
      ctx,
      orgId,
      "dana-workshop",
      "Dana Workshop",
      "delivered+danaworkshop@resend.dev",
    );

    const priceBookId = await setupPriceBook(ctx, orgId, "Workshop Book", {
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const resourceId = await createRes(ctx, orgId, "Kiln", {
      category: "machine",
      type: "kiln",
      quantityTotal: 2,
    });
    const materialId = await createMat(ctx, orgId, "Clay", 5000, {
      category: "Material",
      unit: "kg",
      costPerUnitCents: 50,
    });
    const eventTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Pottery",
      slug: "pottery",
      priceBookId,
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId: orgId,
      eventTypeId,
      resourceIds: [resourceId],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId: orgId,
      eventTypeId,
      materialIds: [materialId],
    });
    const privateTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Secret Pottery",
      slug: "secret-pottery",
      visibility: "private",
    });

    const start = nextMonday9am();
    const { occurrenceId } = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      start,
      start + HOUR_MS,
      { resourceIds: [resourceId], materialIds: [materialId] },
    );
    const { occurrenceId: privateOccId } = await createOcc(
      ctx,
      orgId,
      privateTypeId,
      start + 2 * HOUR_MS,
      start + 3 * HOUR_MS,
    );
    const pastStart = Date.now() - 2 * DAY_MS;
    const { occurrenceId: pastOccId } = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      pastStart,
      pastStart + HOUR_MS,
    );

    const harleyBooking = await book(ctx.tHarley, orgId, {
      kind: "event",
      eventTypeId,
      occurrenceId,
      title: "Harley Pottery",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS }],
    });
    const danaBooking = await book(dana.t, orgId, {
      kind: "event",
      eventTypeId,
      occurrenceId,
      title: "Dana Pottery",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS }],
    });
    await processOutbox(ctx);
    await dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: orgId,
      bookingId: danaBooking.bookingId,
      to: "cancelled",
    });

    const staffView = await listWorkshops(ctx.tMaker, orgId);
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
      endTime: start + HOUR_MS,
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

    const memberView = await listWorkshops(ctx.tHarley, orgId);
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

    const pastOnly = await listWorkshops(ctx.tMaker, orgId, { status: "past" });
    expect(pastOnly.upcoming).toEqual([]);
    expect(pastOnly.past.map((e) => e.sessionId)).toEqual([pastOccId]);
    const all = await listWorkshops(ctx.tMaker, orgId, { status: "all" });
    expect(all.upcoming).toHaveLength(2);
    expect(all.past).toHaveLength(1);
    expect(
      (
        await listWorkshops(ctx.tMaker, orgId, { serviceId: privateTypeId })
      ).upcoming.map((e) => e.sessionId),
    ).toEqual([privateOccId]);
    expect(
      (
        await listWorkshops(ctx.tMaker, orgId, { startTime: start })
      ).upcoming.map((e) => e.sessionId),
    ).toEqual([occurrenceId]);
    await rejects(
      listWorkshops(ctx.tMaker, orgId, {
        startTime: Number.POSITIVE_INFINITY,
      }),
      /finite/,
    );

    const { occurrenceId: cancelledOccId } = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      start + 4 * DAY_MS,
      start + 4 * DAY_MS + HOUR_MS,
    );
    await cancelOcc(ctx, orgId, cancelledOccId);
    expect(
      (await listWorkshops(ctx.tMaker, orgId)).upcoming.some(
        (e) => e.sessionId === cancelledOccId,
      ),
    ).toBe(false);
  });

  test("getBookedTimeSlots: day bounds, filters, overlap, dedupe, privacy", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Slots Lab");
    const otherOrg = await createOrg(ctx, "Slots Other Lab");

    const priceBookId = await setupPriceBook(ctx, orgId, "Slot Book", {
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const eventTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Slot Class",
      slug: "slot-class",
      priceBookId,
    });
    const otherTypeId = await createEventType(ctx, {
      organizationId: otherOrg,
      name: "Other Event",
      slug: "other-event",
    });
    const resourceId = await createRes(ctx, orgId, "Room R", {
      quantityTotal: 2,
    });

    const start = nextMonday9am();
    const bounds = zonedDayBounds("Asia/Manila", start);

    const { occurrenceId: occ1 } = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      start + HOUR_MS,
      start + 2 * HOUR_MS,
      { resourceIds: [resourceId] },
    );
    const { occurrenceId: occ2 } = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      start + 6 * HOUR_MS,
      start + 7 * HOUR_MS,
    );
    const { occurrenceId: cancelledOcc } = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      bounds.endMs,
      bounds.endMs + HOUR_MS,
    );
    await cancelOcc(ctx, orgId, cancelledOcc);

    const booking = await book(ctx.tHarley, orgId, {
      kind: "event",
      eventTypeId,
      title: "Secret booking title",
      lines: [
        { itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS },
        {
          itemId: "ticket",
          startsAt: start + 2 * HOUR_MS,
          endsAt: start + 3 * HOUR_MS,
          resourceId,
        },
        {
          itemId: "ticket",
          startsAt: start + 6 * HOUR_MS,
          endsAt: start + 7 * HOUR_MS,
        },
        {
          itemId: "ticket",
          startsAt: bounds.startMs - HOUR_MS,
          endsAt: bounds.startMs,
        },
        {
          itemId: "ticket",
          startsAt: bounds.endMs,
          endsAt: bounds.endMs + HOUR_MS,
        },
      ],
    });
    const cancelledBooking = await book(ctx.tHarley, orgId, {
      kind: "event",
      eventTypeId,
      title: "Cancelled booking",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + 4 * HOUR_MS,
          endsAt: start + 5 * HOUR_MS,
        },
      ],
    });
    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: orgId,
      bookingId: cancelledBooking.bookingId,
      to: "cancelled",
    });
    const bookingDoc = await ctx.t.run((c) =>
      c.db.get("bookings", booking.bookingId),
    );
    const lines = await ctx.t.run((c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking.bookingId))
        .collect(),
    );
    const lineAt9 = lines.find(
      (l) => l.startsAt === start && l.endsAt === start + HOUR_MS,
    );
    if (!lineAt9 || !bookingDoc) throw new Error("booking lines missing");

    const slots = await bookedSlots(ctx, { eventTypeId, date: start });
    expect(slots.map((s) => [s.startTime, s.endTime, s.source])).toEqual([
      [start, start + HOUR_MS, "bookingLine"],
      [start + HOUR_MS, start + 2 * HOUR_MS, "occurrence"],
      [start + 2 * HOUR_MS, start + 3 * HOUR_MS, "bookingLine"],
      [start + 6 * HOUR_MS, start + 7 * HOUR_MS, "bookingLine"],
    ]);
    expect(slots[0]).toMatchObject({
      usageId: lineAt9._id,
      startTime: start,
      endTime: start + HOUR_MS,
      source: "bookingLine",
    });
    expect(slots[1]).toMatchObject({ usageId: occ1, source: "occurrence" });
    expect(slots[3]?.usageId).not.toBe(occ2);
    for (const slot of slots) {
      expect(Object.keys(slot).sort()).toEqual(
        ["endTime", "source", "startTime", "usageId"].sort(),
      );
    }
    expect(JSON.stringify(slots)).not.toContain("Secret booking title");
    expect(JSON.stringify(slots)).not.toContain("Harley");

    const byResource = await bookedSlots(ctx, {
      eventTypeId,
      date: start,
      resourceId,
    });
    expect(byResource.map((s) => [s.usageId, s.source])).toEqual([
      [occ1, "occurrence"],
      [
        lines.find(
          (l) =>
            l.startsAt === start + 2 * HOUR_MS &&
            l.endsAt === start + 3 * HOUR_MS,
        )?._id,
        "bookingLine",
      ],
    ]);

    expect(
      (
        await bookedSlots(ctx, {
          eventTypeId,
          date: start,
          excludeLineId: lineAt9._id,
        })
      ).some((s) => s.usageId === lineAt9._id),
    ).toBe(false);
    expect(
      await bookedSlots(ctx, {
        orgSlug: "missing-org",
        eventTypeId,
        date: start,
      }),
    ).toEqual([]);
    expect(
      await bookedSlots(ctx, { eventTypeId: otherTypeId, date: start }),
    ).toEqual([]);
    await expect(
      bookedSlots(ctx, { eventTypeId, date: Number.NaN }),
    ).rejects.toThrow();

    await archiveType(ctx, orgId, eventTypeId);
    expect(await bookedSlots(ctx, { eventTypeId, date: start })).toEqual([]);
    await flushScheduledFunctions(ctx.t);
  });

  test("availability guard on registration/transfer/booking creation and org-scoped getMyRegistrations", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Availability Guard Lab");
    const dana = await addUser(
      ctx,
      orgId,
      "dana-availability",
      "Dana Availability",
      "delivered+danaavailability@resend.dev",
    );
    const otherOrg = await createOrg(ctx, "Availability Other Lab");
    await inviteMember(
      ctx,
      otherOrg,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );

    const priceBookId = await setupPriceBook(ctx, orgId, "Flat Book", {
      itemId: "ticket",
      kind: "flat",
      amountCents: 1000,
    });
    const eventTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Available Workshop",
      slug: "available-workshop",
      priceBookId,
    });
    const start = nextMonday9am();
    const { occurrenceId } = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      start,
      start + HOUR_MS,
    );
    const reg = await regFor(ctx.tHarley, orgId, occurrenceId);

    const mine = await ctx.tHarley.query(
      api.events.registrations.getMyRegistrations,
      {},
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      _id: reg.registrationId,
      organizationId: orgId,
      eventTypeName: "Available Workshop",
    });

    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: orgId,
      eventTypeId,
      availability: "unavailable",
    });
    for (const call of [
      () => regFor(ctx.tHarley, orgId, occurrenceId),
      () =>
        ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
          organizationId: orgId,
          registrationId: reg.registrationId,
          targetProfileId: dana.id,
        }),
      () =>
        book(ctx.tHarley, orgId, {
          kind: "event",
          eventTypeId,
          occurrenceId,
          title: "Direct unavailable booking",
          lines: [
            { itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS },
          ],
        }),
    ]) {
      await rejects(call(), /unavailable/);
    }

    const members = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId: orgId },
    );
    const harleyMembership = members.find(
      (m) => m.email === "delivered+harley@resend.dev",
    );
    if (!harleyMembership) throw new Error("harley membership missing");
    await ctx.tMaker.mutation(api.identity.memberships.removeMember, {
      organizationId: orgId,
      membershipId: harleyMembership.membershipId,
    });
    expect(
      await ctx.tHarley.query(api.events.registrations.getMyRegistrations, {}),
    ).toEqual([]);
    await rejects(
      ctx.tHarley.query(api.events.registrations.getMyRegistrations, {
        organizationId: orgId,
      }),
      /Not a member/,
    );
    const lonely = await createExtraUser(
      ctx,
      "lonely-reg",
      "Lonely Reg",
      "lonelyreg@example.test",
      { privileges: [] },
    );
    await rejects(
      lonely.t.query(api.events.registrations.getMyRegistrations, {}),
      /Organization required/,
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("bookingLine resource usage blocks create/update occurrence capacity", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Booking Capacity Lab");
    const start = nextMonday9am();
    const priceBookId = await setupPriceBook(ctx, orgId, "Time Book", {
      itemId: "fab",
      kind: "time",
      setupFeeCents: 1000,
      timeRateCents: 1000,
      unitName: "hour",
    });
    const resourceId = await createRes(ctx, orgId, "Single Laser", {
      category: "machine",
      type: "laser",
    });
    const eventTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Laser Machine",
      slug: "laser-machine",
      priceBookId,
    });
    await book(ctx.tHarley, orgId, {
      kind: "service_job",
      eventTypeId,
      title: "Booked machine slot",
      lines: [
        {
          itemId: "fab",
          startsAt: start,
          endsAt: start + HOUR_MS,
          resourceId,
        },
      ],
    });
    await rejects(
      createOcc(
        ctx,
        orgId,
        eventTypeId,
        start + 15 * 60_000,
        start + HOUR_MS + 15 * 60_000,
        { resourceIds: [resourceId] },
      ),
      /over capacity/,
    );

    const { occurrenceId } = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      start + 3 * HOUR_MS,
      start + 4 * HOUR_MS,
      { resourceIds: [resourceId] },
    );
    await rejects(
      updateOcc(ctx.tMaker, orgId, occurrenceId, {
        startsAt: start + 15 * 60_000,
        endsAt: start + HOUR_MS + 15 * 60_000,
      }),
      /over capacity/,
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("archiveEventType reuses cancel guards/cascades atomically and emits occurrence.cancelled", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Archive Guard Lab");
    const dana = await addUser(
      ctx,
      orgId,
      "dana-archive",
      "Dana Archive",
      "delivered+danaarchive@resend.dev",
    );
    const priceBookId = await setupPriceBook(ctx, orgId, "Archive Book", {
      itemId: "ticket",
      kind: "flat",
      amountCents: 5000,
    });
    const eventTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Archive Guard Workshop",
      slug: "archive-guard-workshop",
      priceBookId,
    });
    const start = nextMonday9am();
    const occNoPay = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      start,
      start + HOUR_MS,
    );
    const occPaid = await createOcc(
      ctx,
      orgId,
      eventTypeId,
      start + DAY_MS,
      start + DAY_MS + HOUR_MS,
    );
    const reg = await regFor(dana.t, orgId, occNoPay.occurrenceId);
    const paidBooking = await book(ctx.tHarley, orgId, {
      kind: "event",
      eventTypeId,
      occurrenceId: occPaid.occurrenceId,
      title: "Paid archive seat",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + DAY_MS,
          endsAt: start + DAY_MS + HOUR_MS,
        },
      ],
    });
    await ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
      organizationId: orgId,
      bookingId: paidBooking.bookingId,
      amountCents: 1000,
      mode: "cash",
      reference: "archive-paid",
    });

    await rejects(
      archiveType(ctx, orgId, eventTypeId),
      /Refund\/void linked payments/,
    );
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

    const cleanTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Clean Archive Workshop",
      slug: "clean-archive-workshop",
      priceBookId,
    });
    const clean = await createOcc(
      ctx,
      orgId,
      cleanTypeId,
      start + 2 * DAY_MS,
      start + 2 * DAY_MS + HOUR_MS,
    );
    const cleanReg = await regFor(dana.t, orgId, clean.occurrenceId);
    await archiveType(ctx, orgId, cleanTypeId);
    const cleanAfter = await ctx.t.run(async (c) => ({
      eventType: await c.db.get("eventTypes", cleanTypeId),
      occurrence: await c.db.get("occurrences", clean.occurrenceId),
      reg: await c.db.get("registrations", cleanReg.registrationId),
    }));
    expect(cleanAfter.eventType?.status).toBe("archived");
    expect(cleanAfter.occurrence?.status).toBe("cancelled");
    expect(cleanAfter.reg?.status).toBe("cancelled");
    expect(
      (await eventsFor(ctx.t, orgId, "occurrence.cancelled")).some(
        (e) => e.aggregateId === clean.occurrenceId,
      ),
    ).toBe(true);
    expect(
      (await auditActions(ctx.t, orgId)).some(
        (row) => row.action === "occurrence.cancelled",
      ),
    ).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });
});
