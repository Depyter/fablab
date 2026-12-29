import { describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Booking/occurrence fixtures create benign text; moderation is covered by
// the dedicated moderation suites.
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

async function createLaneShop(ctx: Ctx, name: string) {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  const organizationId = created.organizationId as Id<"organizations">;
  await ctx.t.run(async (c) => {
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: ctx.harleyId,
      role: "member",
      status: "active",
    });
  });
  const eve = await createExtraUser(
    ctx,
    "outbox-lane-eve",
    "Eve Lane",
    "delivered+outboxlane-eve@resend.dev",
  );
  await ctx.t.run(async (c) => {
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: eve.id,
      role: "member",
      status: "active",
    });
  });
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: `${name} Book`, currency: "PHP" },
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
      name: `${name} Event`,
      slug: "outbox-lane-event",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 10,
      priceBookId,
    },
  );
  return { organizationId, priceBookId, eventTypeId, eve };
}

async function createOccurrence(
  ctx: Ctx,
  shop: Awaited<ReturnType<typeof createLaneShop>>,
  startsAt: number,
): Promise<Id<"occurrences">> {
  const created = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.eventTypeId,
      startsAt,
      endsAt: startsAt + HOUR,
    },
  );
  return created.occurrenceId as Id<"occurrences">;
}

async function createBooking(
  ctx: Ctx,
  shop: Awaited<ReturnType<typeof createLaneShop>>,
  args: {
    title: string;
    startsAt: number;
    endsAt?: number;
    occurrenceId?: Id<"occurrences">;
  },
): Promise<Id<"bookings">> {
  const created = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.eventTypeId,
      ...(args.occurrenceId ? { occurrenceId: args.occurrenceId } : {}),
      title: args.title,
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: args.startsAt,
          endsAt: args.endsAt ?? args.startsAt + HOUR,
        },
      ],
    },
  );
  return created.bookingId as Id<"bookings">;
}

async function eventsForAggregate(
  ctx: Ctx,
  aggregateType: string,
  aggregateId: string,
) {
  return await ctx.t.run((c) =>
    c.db
      .query("domainEvents")
      .withIndex("by_aggregate_sequence", (q) =>
        q.eq("aggregateType", aggregateType).eq("aggregateId", aggregateId),
      )
      .order("asc")
      .collect(),
  );
}

describe("outbox ordered log + lanes", () => {
  test("emitter assigns monotonic per-aggregate sequences and lane-splits occurrence.cancelled", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox Sequence Lab");
    const start = nextMonday9am();

    const bookingId = await createBooking(ctx, shop, {
      title: "Sequence booking",
      startsAt: start,
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId,
      to: "cancelled",
    });
    const bookingEvents = await eventsForAggregate(ctx, "booking", bookingId);
    expect(bookingEvents.map((row) => row.sequence)).toEqual([1, 2, 3]);
    expect(bookingEvents.map((row) => row.eventType)).toEqual([
      "booking.created",
      "booking.statusChanged",
      "booking.cancelled",
    ]);
    expect(bookingEvents.every((row) => row.lane === "effect")).toBe(true);

    const occurrenceStart = start + DAY;
    const occurrenceId = await createOccurrence(ctx, shop, occurrenceStart);
    await ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
      organizationId: shop.organizationId,
      occurrenceId,
      startsAt: occurrenceStart + HOUR,
      endsAt: occurrenceStart + 2 * HOUR,
    });
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: shop.organizationId,
      occurrenceId,
    });
    const occurrenceEvents = await eventsForAggregate(
      ctx,
      "occurrence",
      occurrenceId,
    );
    expect(occurrenceEvents.map((row) => row.sequence)).toEqual([1, 2, 2]);
    expect(occurrenceEvents[0]).toMatchObject({
      eventType: "occurrence.rescheduled",
      lane: "effect",
      sequence: 1,
    });
    const cancelledRows = occurrenceEvents.filter(
      (row) => row.eventType === "occurrence.cancelled",
    );
    expect(cancelledRows).toHaveLength(2);
    expect(cancelledRows.map((row) => row.lane).sort()).toEqual([
      "effect",
      "state",
    ]);
    const firstCancelled = cancelledRows[0];
    if (!firstCancelled) throw new Error("missing cancelled event rows");
    expect(
      cancelledRows.every(
        (row) =>
          row.sequence === 2 &&
          row.payload === firstCancelled.payload &&
          row.aggregateType === "occurrence" &&
          row.aggregateId === occurrenceId,
      ),
    ).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });

  test("out-of-order effect retries are blocked without burning newer attempts", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox Order Lab");
    const start = nextMonday9am();
    const bookingId = await createBooking(ctx, shop, {
      title: "Ordered effect booking",
      startsAt: start,
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});

    const olderId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.statusChanged",
        payload: JSON.stringify({ bookingId }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 2,
        lane: "effect",
      }),
    );
    const newerId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.updated",
        payload: JSON.stringify({ bookingId }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 3,
        lane: "effect",
      }),
    );
    const firstRun = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(firstRun.failed).toBeGreaterThanOrEqual(1);
    const olderAfterFirst = await ctx.t.run((c) =>
      c.db.get("domainEvents", olderId),
    );
    const newerAfterFirst = await ctx.t.run((c) =>
      c.db.get("domainEvents", newerId),
    );
    expect(olderAfterFirst).toMatchObject({ attempts: 1, consumedAt: 0 });
    expect(newerAfterFirst).toMatchObject({ attempts: 0, consumedAt: 0 });
    expect(newerAfterFirst?.lastError).toBeUndefined();
    const messagesBeforeRetry = await ctx.t.run((c) =>
      c.db.query("commsMessages").collect(),
    );
    expect(
      messagesBeforeRetry.some(
        (message) => message.content === "Booking details updated.",
      ),
    ).toBe(false);

    const retryNow = olderAfterFirst?.nextAttemptAt ?? Date.now() + 1000;
    await ctx.t.run((c) =>
      c.db.patch("domainEvents", olderId, {
        eventType: "booking.updated",
        payload: JSON.stringify({ bookingId }),
        nextAttemptAt: retryNow,
      }),
    );
    const retryRun = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: retryNow },
    );
    expect(retryRun).toMatchObject({
      processed: 2,
      failed: 0,
      deadLettered: 0,
      pending: 0,
    });
    const olderAfterRetry = await ctx.t.run((c) =>
      c.db.get("domainEvents", olderId),
    );
    const newerAfterRetry = await ctx.t.run((c) =>
      c.db.get("domainEvents", newerId),
    );
    expect(olderAfterRetry?.consumedAt).toBeGreaterThan(0);
    expect(newerAfterRetry?.consumedAt).toBeGreaterThan(0);
    expect(newerAfterRetry?.attempts).toBe(1);
    const messagesAfterRetry = await ctx.t.run((c) =>
      c.db.query("commsMessages").collect(),
    );
    expect(
      messagesAfterRetry.filter(
        (message) => message.content === "Booking details updated.",
      ),
    ).toHaveLength(2);
    await flushScheduledFunctions(ctx.t);
  });

  test("effect failure retries/dead-letters independently from state; staff requeue works", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox Effect Failure Lab");
    const start = nextMonday9am();
    const occurrenceId = await createOccurrence(ctx, shop, start);
    const linkedBookingId = await createBooking(ctx, shop, {
      title: "Linked pending booking",
      startsAt: start,
      occurrenceId,
    });
    await ctx.t.run(async (c) => {
      await c.db.insert("registrations", {
        organizationId: shop.organizationId,
        occurrenceId,
        eventTypeId: shop.eventTypeId,
        participantProfileId: shop.eve.id,
        status: "registered",
      });
    });
    // Clear booking.created first so only the cancellation rows are due.
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});

    const badTemplateId = await ctx.t.run((c) =>
      c.db.insert("notificationTemplates", {
        organizationId: shop.organizationId,
        key: "occurrence.cancelled",
        channel: "email",
        subjectTemplate: "{{unknownVar}}",
        bodyTemplate: "x",
        status: "active",
      }),
    );
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: shop.organizationId,
      occurrenceId,
    });
    const occurrenceRows = await eventsForAggregate(
      ctx,
      "occurrence",
      occurrenceId,
    );
    const stateRow = occurrenceRows.find(
      (row) => row.eventType === "occurrence.cancelled" && row.lane === "state",
    );
    const effectRow = occurrenceRows.find(
      (row) =>
        row.eventType === "occurrence.cancelled" && row.lane === "effect",
    );
    if (!stateRow || !effectRow) throw new Error("missing split cancel rows");

    const firstRun = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(firstRun.failed).toBeGreaterThanOrEqual(1);
    // Business state projection completed even though the effect failed.
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", linkedBookingId)))?.status,
    ).toBe("cancelled");
    const stateAfterFirst = await ctx.t.run((c) =>
      c.db.get("domainEvents", stateRow._id),
    );
    const effectAfterFirst = await ctx.t.run((c) =>
      c.db.get("domainEvents", effectRow._id),
    );
    expect(stateAfterFirst).toMatchObject({ attempts: 1 });
    expect(stateAfterFirst?.consumedAt).toBeGreaterThan(0);
    expect(effectAfterFirst).toMatchObject({ attempts: 1, consumedAt: 0 });
    expect(effectAfterFirst?.lastError).toMatch(/unknownVar|Invalid|missing/i);
    const notificationsAfterFirst = await ctx.t.run((c) =>
      c.db.query("notifications").collect(),
    );
    expect(
      notificationsAfterFirst.filter(
        (n) =>
          n.templateKey === "occurrence.cancelled" &&
          n.recipientProfileId === shop.eve.id,
      ),
    ).toHaveLength(0);

    let effectLatest = effectAfterFirst;
    let deadNow = effectLatest?.nextAttemptAt ?? Date.now() + 1000;
    for (let attempt = 2; attempt <= 5; attempt++) {
      const retryRun = await ctx.t.action(
        internal.bookings.outbox.processDomainEvents,
        { now: deadNow },
      );
      expect(retryRun.failed).toBeGreaterThanOrEqual(1);
      if (attempt < 5) {
        expect(retryRun.deadLettered).toBe(0);
      } else {
        expect(retryRun.deadLettered).toBeGreaterThanOrEqual(1);
      }
      effectLatest = await ctx.t.run((c) =>
        c.db.get("domainEvents", effectRow._id),
      );
      deadNow = effectLatest?.nextAttemptAt ?? deadNow + 1_000_000;
    }
    expect(effectLatest).toMatchObject({ attempts: 5 });
    expect(effectLatest?.deadLetteredAt).toBeTypeOf("number");
    expect(effectLatest?.consumedAt).toBeGreaterThan(0);
    expect(effectLatest?.lastError).toMatch(/dead-lettered after 5 attempts/);
    // Re-fetch the state row: it was not re-run or modified by effect retries.
    const stateLatest = await ctx.t.run((c) =>
      c.db.get("domainEvents", stateRow._id),
    );
    expect(stateLatest).toMatchObject({ attempts: 1 });
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", linkedBookingId)))?.status,
    ).toBe("cancelled");

    await ctx.t.run((c) => c.db.delete("notificationTemplates", badTemplateId));
    const requeued = await ctx.tMaker.mutation(
      api.bookings.outbox.requeueDeadLetterEvent,
      { eventId: effectRow._id },
    );
    expect(requeued).toEqual({ eventId: effectRow._id, requeued: true });
    const requeuedRow = await ctx.t.run((c) =>
      c.db.get("domainEvents", effectRow._id),
    );
    expect(requeuedRow).toMatchObject({
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    });
    expect(requeuedRow?.deadLetteredAt).toBeUndefined();
    expect(requeuedRow?.lastError).toBeUndefined();

    const finalRun = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: Date.now() + 60_000 },
    );
    expect(finalRun.failed).toBe(0);
    const effectFinal = await ctx.t.run((c) =>
      c.db.get("domainEvents", effectRow._id),
    );
    expect(effectFinal?.consumedAt).toBeGreaterThan(0);
    expect(effectFinal?.attempts).toBe(1);
    const notificationsAfterRequeue = await ctx.t.run((c) =>
      c.db.query("notifications").collect(),
    );
    expect(
      notificationsAfterRequeue.filter(
        (n) =>
          n.templateKey === "occurrence.cancelled" &&
          n.recipientProfileId === shop.eve.id,
      ),
    ).toHaveLength(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("state failure blocks dependent effect lane until state succeeds", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox State Failure Lab");
    const start = nextMonday9am();
    const occurrenceId = await createOccurrence(ctx, shop, start);
    await ctx.t.run((c) =>
      c.db.patch("occurrences", occurrenceId, { status: "cancelled" }),
    );
    const basePayload = {
      occurrenceId,
      eventTypeId: shop.eventTypeId,
      notifyProfileIds: [shop.eve.id],
    };
    const stateId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "occurrence",
        aggregateId: occurrenceId,
        eventType: "occurrence.cancelled",
        payload: JSON.stringify({
          ...basePayload,
          actorProfileId: "not-an-id",
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 1,
        lane: "state",
      }),
    );
    const effectId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "occurrence",
        aggregateId: occurrenceId,
        eventType: "occurrence.cancelled",
        payload: JSON.stringify({
          ...basePayload,
          actorProfileId: ctx.makerId,
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 1,
        lane: "effect",
      }),
    );

    const firstRun = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(firstRun.failed).toBeGreaterThanOrEqual(1);
    const stateAfterFirst = await ctx.t.run((c) =>
      c.db.get("domainEvents", stateId),
    );
    const effectAfterFirst = await ctx.t.run((c) =>
      c.db.get("domainEvents", effectId),
    );
    expect(stateAfterFirst).toMatchObject({ attempts: 1, consumedAt: 0 });
    expect(stateAfterFirst?.lastError).toMatch(/Invalid actorProfileId/);
    expect(effectAfterFirst).toMatchObject({ attempts: 0, consumedAt: 0 });
    expect(effectAfterFirst?.lastError).toBeUndefined();
    const notificationsBefore = await ctx.t.run((c) =>
      c.db.query("notifications").collect(),
    );
    expect(
      notificationsBefore.filter(
        (n) => n.templateKey === "occurrence.cancelled",
      ),
    ).toHaveLength(0);

    const retryNow = stateAfterFirst?.nextAttemptAt ?? Date.now() + 1000;
    await ctx.t.run((c) =>
      c.db.patch("domainEvents", stateId, {
        payload: JSON.stringify({
          ...basePayload,
          actorProfileId: ctx.makerId,
        }),
        nextAttemptAt: retryNow,
      }),
    );
    const retryRun = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: retryNow },
    );
    expect(retryRun).toMatchObject({
      processed: 2,
      failed: 0,
      deadLettered: 0,
      pending: 0,
    });
    const stateAfterRetry = await ctx.t.run((c) =>
      c.db.get("domainEvents", stateId),
    );
    const effectAfterRetry = await ctx.t.run((c) =>
      c.db.get("domainEvents", effectId),
    );
    expect(stateAfterRetry?.consumedAt).toBeGreaterThan(0);
    expect(stateAfterRetry?.attempts).toBe(2);
    expect(effectAfterRetry?.consumedAt).toBeGreaterThan(0);
    expect(effectAfterRetry?.attempts).toBe(1);
    const notificationsAfter = await ctx.t.run((c) =>
      c.db.query("notifications").collect(),
    );
    expect(
      notificationsAfter.filter(
        (n) =>
          n.templateKey === "occurrence.cancelled" &&
          n.recipientProfileId === shop.eve.id,
      ),
    ).toHaveLength(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("dead-lettered state failure keeps dependent effect blocked until state is requeued and succeeds", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox State Dead Letter Lab");
    const start = nextMonday9am();
    const occurrenceId = await createOccurrence(ctx, shop, start);
    await ctx.t.run((c) =>
      c.db.patch("occurrences", occurrenceId, { status: "cancelled" }),
    );
    const basePayload = {
      occurrenceId,
      eventTypeId: shop.eventTypeId,
      notifyProfileIds: [shop.eve.id],
    };
    const stateId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "occurrence",
        aggregateId: occurrenceId,
        eventType: "occurrence.cancelled",
        payload: JSON.stringify({
          ...basePayload,
          actorProfileId: "not-an-id",
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 1,
        lane: "state",
      }),
    );
    const effectId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "occurrence",
        aggregateId: occurrenceId,
        eventType: "occurrence.cancelled",
        payload: JSON.stringify({
          ...basePayload,
          actorProfileId: ctx.makerId,
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 1,
        lane: "effect",
      }),
    );

    let now = Date.now() + 1000;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const run = await ctx.t.action(
        internal.bookings.outbox.processDomainEvents,
        { now },
      );
      expect(run.failed).toBeGreaterThanOrEqual(1);
      expect(run.deadLettered).toBe(attempt === 5 ? 1 : 0);
      const stateRow = await ctx.t.run((c) =>
        c.db.get("domainEvents", stateId),
      );
      const effectRow = await ctx.t.run((c) =>
        c.db.get("domainEvents", effectId),
      );
      expect(effectRow).toMatchObject({ attempts: 0, consumedAt: 0 });
      expect(effectRow?.lastError).toBeUndefined();
      expect(effectRow?.deadLetteredAt).toBeUndefined();
      if (attempt < 5) {
        expect(stateRow?.deadLetteredAt).toBeUndefined();
        now = stateRow?.nextAttemptAt ?? now + 1_000_000;
      } else {
        expect(stateRow).toMatchObject({ attempts: 5, deadLetteredAt: now });
        expect(stateRow?.consumedAt).toBeGreaterThan(0);
      }
    }

    const blockedRun = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: now + 1000 },
    );
    expect(blockedRun).toMatchObject({
      processed: 0,
      failed: 0,
      deadLettered: 0,
    });
    const effectAfterDeadLetter = await ctx.t.run((c) =>
      c.db.get("domainEvents", effectId),
    );
    expect(effectAfterDeadLetter).toMatchObject({ attempts: 0, consumedAt: 0 });
    expect(effectAfterDeadLetter?.deadLetteredAt).toBeUndefined();
    expect(
      (await ctx.t.run((c) => c.db.query("notifications").collect())).filter(
        (n) => n.templateKey === "occurrence.cancelled",
      ),
    ).toHaveLength(0);

    await ctx.t.run((c) =>
      c.db.patch("domainEvents", stateId, {
        payload: JSON.stringify({
          ...basePayload,
          actorProfileId: ctx.makerId,
        }),
      }),
    );
    const requeued = await ctx.tMaker.mutation(
      api.bookings.outbox.requeueDeadLetterEvent,
      { eventId: stateId },
    );
    expect(requeued).toEqual({ eventId: stateId, requeued: true });
    const requeuedState = await ctx.t.run((c) =>
      c.db.get("domainEvents", stateId),
    );
    expect(requeuedState).toMatchObject({
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    });
    expect(requeuedState?.deadLetteredAt).toBeUndefined();
    expect(requeuedState?.lastError).toBeUndefined();

    const finalRun = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: now + 60_000 },
    );
    expect(finalRun).toMatchObject({
      processed: 2,
      failed: 0,
      deadLettered: 0,
      pending: 0,
    });
    const stateFinal = await ctx.t.run((c) =>
      c.db.get("domainEvents", stateId),
    );
    const effectFinal = await ctx.t.run((c) =>
      c.db.get("domainEvents", effectId),
    );
    expect(stateFinal?.consumedAt).toBeGreaterThan(0);
    expect(stateFinal?.attempts).toBe(1);
    expect(effectFinal?.consumedAt).toBeGreaterThan(0);
    expect(effectFinal?.attempts).toBe(1);
    const notifications = await ctx.t.run((c) =>
      c.db.query("notifications").collect(),
    );
    expect(
      notifications.filter(
        (n) =>
          n.templateKey === "occurrence.cancelled" &&
          n.recipientProfileId === shop.eve.id,
      ),
    ).toHaveLength(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("ordering finds an unconsumed blocker beyond 500 consumed aggregate rows", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox Large Aggregate Lab");
    const start = nextMonday9am();
    const bookingId = await createBooking(ctx, shop, {
      title: "Large aggregate booking",
      startsAt: start,
    });
    // Consume the emitted booking.created row so every earlier row in the
    // aggregate scan below is consumed history.
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const payload = JSON.stringify({ bookingId });
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 501; index++) {
        await c.db.insert("domainEvents", {
          organizationId: shop.organizationId,
          aggregateType: "booking",
          aggregateId: bookingId,
          eventType: "booking.updated",
          payload,
          consumedAt: 1,
          attempts: 1,
          nextAttemptAt: 0,
          sequence: index + 2,
          lane: "effect",
        });
      }
    });
    const blockerId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.updated",
        payload,
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 503,
        lane: "effect",
      }),
    );
    const targetId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.updated",
        payload,
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 504,
        lane: "effect",
      }),
    );

    const now = Date.now() + 1000;
    const blocked = await ctx.t.mutation(
      internal.bookings.outbox.applyDomainEventInternal,
      { eventId: targetId, now },
    );
    expect(blocked).toEqual({ status: "skipped" });
    const targetAfterBlocked = await ctx.t.run((c) =>
      c.db.get("domainEvents", targetId),
    );
    expect(targetAfterBlocked).toMatchObject({ attempts: 0, consumedAt: 0 });
    expect(targetAfterBlocked?.lastError).toBeUndefined();
    expect(
      (await ctx.t.run((c) => c.db.query("commsMessages").collect())).filter(
        (m) => m.content === "Booking details updated.",
      ),
    ).toHaveLength(0);

    const blockerApplied = await ctx.t.mutation(
      internal.bookings.outbox.applyDomainEventInternal,
      { eventId: blockerId, now },
    );
    expect(blockerApplied).toEqual({ status: "processed" });
    const targetApplied = await ctx.t.mutation(
      internal.bookings.outbox.applyDomainEventInternal,
      { eventId: targetId, now },
    );
    expect(targetApplied).toEqual({ status: "processed" });
    expect(
      (await ctx.t.run((c) => c.db.query("commsMessages").collect())).filter(
        (m) => m.content === "Booking details updated.",
      ),
    ).toHaveLength(2);
    await flushScheduledFunctions(ctx.t);
  });

  test("legacy rows behind more than 201 due lane rows are still discovered", async () => {
    const ctx = await setupUsers();
    const basePayload = "{}";
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 205; index++) {
        await c.db.insert("domainEvents", {
          aggregateType: "booking",
          aggregateId: `lane-starvation-${index}`,
          eventType: "booking.updated",
          payload: basePayload,
          consumedAt: 0,
          attempts: 0,
          nextAttemptAt: 0,
          sequence: 1,
          lane: "effect",
        });
      }
    });
    const legacyId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        aggregateType: "occurrence",
        aggregateId: "legacy-starvation",
        eventType: "occurrence.cancelled",
        payload: basePayload,
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    const now = Date.now() + 1000;
    const dueIds: Array<Id<"domainEvents">> = await ctx.t.query(
      internal.bookings.outbox.listDueDomainEventIds,
      { limit: 200, now },
    );
    expect(dueIds).toHaveLength(200);
    expect(dueIds).toContain(legacyId);
    const smallDueIds: Array<Id<"domainEvents">> = await ctx.t.query(
      internal.bookings.outbox.listDueDomainEventIds,
      { limit: 5, now },
    );
    expect(smallDueIds).toHaveLength(5);
    expect(smallDueIds).toContain(legacyId);
  });

  test("fair lane reservations prevent state backlog from starving effect and legacy rows", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 1000;
    const stateIdSet = new Set<Id<"domainEvents">>();
    const effectIdSet = new Set<Id<"domainEvents">>();
    const legacyIdSet = new Set<Id<"domainEvents">>();

    const insertStateBacklog = async (prefix: string) => {
      const ids = await ctx.t.run(async (c) => {
        const inserted: Array<Id<"domainEvents">> = [];
        for (let index = 0; index < 30; index++) {
          inserted.push(
            await c.db.insert("domainEvents", {
              aggregateType: "occurrence",
              aggregateId: `${prefix}-${index}`,
              eventType: "occurrence.cancelled",
              payload: "{}",
              consumedAt: 0,
              attempts: 0,
              nextAttemptAt: 0,
              sequence: 1,
              lane: "state",
            }),
          );
        }
        return inserted;
      });
      for (const id of ids) stateIdSet.add(id);
    };

    await insertStateBacklog("initial-state");
    const effectIds = await ctx.t.run(async (c) => {
      const inserted: Array<Id<"domainEvents">> = [];
      for (let index = 0; index < 5; index++) {
        inserted.push(
          await c.db.insert("domainEvents", {
            aggregateType: "occurrence",
            aggregateId: `fair-effect-${index}`,
            eventType: "occurrence.cancelled",
            payload: "{}",
            consumedAt: 0,
            attempts: 0,
            nextAttemptAt: 0,
            sequence: 1,
            lane: "effect",
          }),
        );
      }
      return inserted;
    });
    const legacyIds = await ctx.t.run(async (c) => {
      const inserted: Array<Id<"domainEvents">> = [];
      for (let index = 0; index < 5; index++) {
        inserted.push(
          await c.db.insert("domainEvents", {
            aggregateType: "occurrence",
            aggregateId: `fair-legacy-${index}`,
            eventType: "occurrence.cancelled",
            payload: "{}",
            consumedAt: 0,
            attempts: 0,
            nextAttemptAt: 0,
          }),
        );
      }
      return inserted;
    });
    for (const id of effectIds) effectIdSet.add(id);
    for (const id of legacyIds) legacyIdSet.add(id);

    const limit = 12;
    const firstDueIds: Array<Id<"domainEvents">> = await ctx.t.query(
      internal.bookings.outbox.listDueDomainEventIds,
      { limit, now },
    );
    expect(firstDueIds).toHaveLength(limit);
    expect(firstDueIds.some((id) => stateIdSet.has(id))).toBe(true);
    expect(firstDueIds.some((id) => effectIdSet.has(id))).toBe(true);
    expect(firstDueIds.some((id) => legacyIdSet.has(id))).toBe(true);

    const consumedFirstRun = new Set(firstDueIds);
    await ctx.t.run(async (c) => {
      for (const id of firstDueIds) {
        await c.db.patch("domainEvents", id, { consumedAt: now });
      }
    });
    await insertStateBacklog("inflow-state");
    const secondDueIds: Array<Id<"domainEvents">> = await ctx.t.query(
      internal.bookings.outbox.listDueDomainEventIds,
      { limit, now },
    );
    expect(secondDueIds).toHaveLength(limit);
    expect(secondDueIds.every((id) => !consumedFirstRun.has(id))).toBe(true);
    expect(
      secondDueIds.some(
        (id) => effectIdSet.has(id) && !consumedFirstRun.has(id),
      ),
    ).toBe(true);
    expect(
      secondDueIds.some(
        (id) => legacyIdSet.has(id) && !consumedFirstRun.has(id),
      ),
    ).toBe(true);
    expect(secondDueIds.some((id) => stateIdSet.has(id))).toBe(true);
  });

  test("retry blocker is not starved by fresh deferred inflow across repeated processor runs", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox Retry Livelock Lab");
    const start = nextMonday9am();
    const bookingId = await createBooking(ctx, shop, {
      title: "Retry livelock booking",
      startsAt: start,
    });
    // Consume booking.created so only the seeded rows below are due.
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const getEvent = (id: Id<"domainEvents">) =>
      ctx.t.run((c) => c.db.get("domainEvents", id));

    const limit = 4;
    const baseNow = Date.now() + 1000;
    const payload = JSON.stringify({ bookingId });
    // Older failed effect event, due for retry, blocking its whole aggregate.
    const blockerId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.updated",
        payload,
        consumedAt: 0,
        attempts: 1,
        nextAttemptAt: baseNow - 1000,
        sequence: 2,
        lane: "effect",
      }),
    );
    // At least `limit` newer fresh rows on the same aggregate: under a single
    // nextAttemptAt-ordered scan these (0) would always occupy every slot
    // ahead of the retry blocker (> 0) while deferring behind it forever.
    const freshIds: Array<Id<"domainEvents">> = [];
    for (let index = 0; index < 8; index++) {
      freshIds.push(
        await ctx.t.run((c) =>
          c.db.insert("domainEvents", {
            organizationId: shop.organizationId,
            aggregateType: "booking",
            aggregateId: bookingId,
            eventType: "booking.updated",
            payload,
            consumedAt: 0,
            attempts: 0,
            nextAttemptAt: 0,
            sequence: index + 3,
            lane: "effect",
          }),
        ),
      );
    }
    const allIds = [blockerId, ...freshIds];

    const dueIds: Array<Id<"domainEvents">> = await ctx.t.query(
      internal.bookings.outbox.listDueDomainEventIds,
      { limit, now: baseNow },
    );
    expect(dueIds).toHaveLength(limit);
    expect(dueIds).toContain(blockerId);

    // Repeated processor runs advancing `now`: the blocker must be processed
    // within bounded runs and the deferred fresh rows must then progress.
    let blockerConsumedRun = -1;
    let runs = 0;
    for (let runIndex = 0; runIndex < 3; runIndex++) {
      runs += 1;
      await ctx.t.action(internal.bookings.outbox.processDomainEvents, {
        limit,
        now: baseNow + runIndex * 1000,
      });
      const blocker = await getEvent(blockerId);
      if (blockerConsumedRun < 0 && (blocker?.consumedAt ?? 0) > 0) {
        blockerConsumedRun = runIndex;
      }
      const rows = await Promise.all(allIds.map(getEvent));
      if (rows.every((row) => (row?.consumedAt ?? 0) > 0)) break;
    }
    expect(blockerConsumedRun).toBeGreaterThanOrEqual(0);
    expect(blockerConsumedRun).toBeLessThanOrEqual(1);
    expect(runs).toBeLessThanOrEqual(3);
    const finalRows = await Promise.all(allIds.map(getEvent));
    expect(finalRows.every((row) => (row?.consumedAt ?? 0) > 0)).toBe(true);
    expect(finalRows[0]?.attempts).toBe(2);
    expect(finalRows.slice(1).every((row) => row?.attempts === 1)).toBe(true);
    const messages = await ctx.t.run((c) =>
      c.db.query("commsMessages").collect(),
    );
    expect(
      messages.filter((m) => m.content === "Booking details updated."),
    ).toHaveLength(9);
    await flushScheduledFunctions(ctx.t);
  });

  test("sustained fresh inflow between runs does not starve a due retry beyond bounded runs", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox Retry Inflow Lab");
    const start = nextMonday9am();
    const bookingId = await createBooking(ctx, shop, {
      title: "Retry inflow booking",
      startsAt: start,
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const getEvent = (id: Id<"domainEvents">) =>
      ctx.t.run((c) => c.db.get("domainEvents", id));

    const limit = 4;
    const baseNow = Date.now() + 1000;
    const payload = JSON.stringify({ bookingId });
    const blockerId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.updated",
        payload,
        consumedAt: 0,
        attempts: 1,
        nextAttemptAt: baseNow - 1000,
        sequence: 2,
        lane: "effect",
      }),
    );
    const freshIds: Array<Id<"domainEvents">> = [];
    let nextSequence = 3;
    let blockerConsumedRun = -1;
    // Fresh inflow arrives before every run; the retry blocker must still be
    // selected within bounded runs rather than being crowded out forever.
    for (let runIndex = 0; runIndex < 3; runIndex++) {
      for (let index = 0; index < 6; index++) {
        const sequence = nextSequence;
        nextSequence += 1;
        freshIds.push(
          await ctx.t.run((c) =>
            c.db.insert("domainEvents", {
              organizationId: shop.organizationId,
              aggregateType: "booking",
              aggregateId: bookingId,
              eventType: "booking.updated",
              payload,
              consumedAt: 0,
              attempts: 0,
              nextAttemptAt: 0,
              sequence,
              lane: "effect",
            }),
          ),
        );
      }
      await ctx.t.action(internal.bookings.outbox.processDomainEvents, {
        limit,
        now: baseNow + runIndex * 1000,
      });
      const blocker = await getEvent(blockerId);
      if (blockerConsumedRun < 0 && (blocker?.consumedAt ?? 0) > 0) {
        blockerConsumedRun = runIndex;
      }
    }
    expect(freshIds).toHaveLength(18);
    expect(blockerConsumedRun).toBeGreaterThanOrEqual(0);
    expect(blockerConsumedRun).toBeLessThanOrEqual(1);

    // With inflow stopped, repeated runs drain the deferred backlog.
    const allIds = [blockerId, ...freshIds];
    for (let drainRun = 0; drainRun < 20; drainRun++) {
      const rows = await Promise.all(allIds.map(getEvent));
      if (rows.every((row) => (row?.consumedAt ?? 0) > 0)) break;
      await ctx.t.action(internal.bookings.outbox.processDomainEvents, {
        limit,
        now: baseNow + 10_000 + drainRun * 1000,
      });
    }
    const finalRows = await Promise.all(allIds.map(getEvent));
    expect(finalRows.every((row) => (row?.consumedAt ?? 0) > 0)).toBe(true);
    expect(finalRows[0]?.attempts).toBe(2);
    expect(finalRows.slice(1).every((row) => row?.attempts === 1)).toBe(true);
    const messages = await ctx.t.run((c) =>
      c.db.query("commsMessages").collect(),
    );
    expect(
      messages.filter((m) => m.content === "Booking details updated."),
    ).toHaveLength(19);
    await flushScheduledFunctions(ctx.t);
  });

  test("legacy rows without lane/sequence still process via by_due fallback", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox Legacy Lab");
    const start = nextMonday9am();
    const occurrenceId = await createOccurrence(ctx, shop, start);
    const linkedBookingId = await createBooking(ctx, shop, {
      title: "Legacy linked booking",
      startsAt: start,
      occurrenceId,
    });
    // Clear the linked booking's emitted created event before inserting legacy rows.
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    await ctx.t.run((c) =>
      c.db.patch("occurrences", occurrenceId, { status: "cancelled" }),
    );
    const legacyId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "occurrence",
        aggregateId: occurrenceId,
        eventType: "occurrence.cancelled",
        payload: JSON.stringify({
          occurrenceId,
          eventTypeId: shop.eventTypeId,
          actorProfileId: ctx.makerId,
          notifyProfileIds: [shop.eve.id],
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    const legacyRun = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(legacyRun).toMatchObject({
      processed: 1,
      failed: 0,
      deadLettered: 0,
    });
    const legacyRow = await ctx.t.run((c) =>
      c.db.get("domainEvents", legacyId),
    );
    expect(legacyRow?.consumedAt).toBeGreaterThan(0);
    expect(legacyRow?.attempts).toBe(1);
    expect(legacyRow?.lane).toBeUndefined();
    expect(legacyRow?.sequence).toBeUndefined();
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", linkedBookingId)))?.status,
    ).toBe("cancelled");
    const notifications = await ctx.t.run((c) =>
      c.db.query("notifications").collect(),
    );
    expect(
      notifications.filter(
        (n) =>
          n.templateKey === "occurrence.cancelled" &&
          n.recipientProfileId === shop.eve.id,
      ),
    ).toHaveLength(1);
    // Process the booking cascade events emitted by the legacy state step.
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    await flushScheduledFunctions(ctx.t);
  });

  test("missing organization and archived organization skip events with distinct reasons and audit rows", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 1000;
    const { missingOrgId, archivedOrgId, missingEventId, archivedEventId } =
      await ctx.t.run(async (c) => {
        const missingOrgId = await c.db.insert("organizations", {
          name: "Deleted Outbox Org",
          slug: "deleted-outbox-org",
          timeZone: "Asia/Manila",
          currency: "PHP",
          status: "active",
        });
        const archivedOrgId = await c.db.insert("organizations", {
          name: "Archived Outbox Org",
          slug: "archived-outbox-org",
          timeZone: "Asia/Manila",
          currency: "PHP",
          status: "archived",
        });
        const insertEvent = async (organizationId: Id<"organizations">) =>
          await c.db.insert("domainEvents", {
            organizationId,
            aggregateType: "booking",
            aggregateId: "org-check",
            eventType: "booking.updated",
            payload: "{}",
            consumedAt: 0,
            attempts: 0,
            nextAttemptAt: 0,
            sequence: 1,
            lane: "effect",
          });
        const missingEventId = await insertEvent(missingOrgId);
        const archivedEventId = await insertEvent(archivedOrgId);
        await c.db.delete("organizations", missingOrgId);
        return {
          missingOrgId,
          archivedOrgId,
          missingEventId,
          archivedEventId,
        };
      });

    await expect(
      ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
        eventId: missingEventId,
        now,
      }),
    ).resolves.toEqual({ status: "skipped" });
    await expect(
      ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
        eventId: archivedEventId,
        now,
      }),
    ).resolves.toEqual({ status: "skipped" });

    const rows = await ctx.t.run((c) =>
      Promise.all([
        c.db.get("domainEvents", missingEventId),
        c.db.get("domainEvents", archivedEventId),
      ]),
    );
    expect(rows[0]).toMatchObject({
      consumedAt: now,
      lastError: "organization not found (skipped)",
    });
    expect(rows[1]).toMatchObject({
      consumedAt: now,
      lastError: "organization archived (skipped)",
    });
    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    const missingAudit = audits.find(
      (row) =>
        row.action === "domainEvent.skipped" && row.targetId === missingEventId,
    );
    expect(missingAudit).toMatchObject({ organizationId: missingOrgId });
    expect(missingAudit?.details).toBe(
      "booking.updated: organization not found (skipped)",
    );
    const archivedAudit = audits.find(
      (row) =>
        row.action === "domainEvent.skipped" &&
        row.targetId === archivedEventId,
    );
    expect(archivedAudit).toMatchObject({ organizationId: archivedOrgId });
    expect(archivedAudit?.details).toBe(
      "booking.updated: organization archived (skipped)",
    );
  });

  test("P0: dead-lettered state aggregate parks blocked effect rows so other orgs are not starved, and requeue unparks them", async () => {
    const ctx = await setupUsers();
    const shopA = await createLaneShop(ctx, "Outbox Starvation Org A");
    const createdOrgB = await ctx.tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Outbox Starvation Org B" },
    );
    const orgBId = createdOrgB.organizationId as Id<"organizations">;
    const start = nextMonday9am();
    const occA = await createOccurrence(ctx, shopA, start);
    const now = Date.now() + 1_000;

    const { deadStateId, blockedEffectIds, orgBEffectIds } = await ctx.t.run(
      async (c) => {
        await c.db.patch("occurrences", occA, { status: "cancelled" });
        const deadStateId = await c.db.insert("domainEvents", {
          organizationId: shopA.organizationId,
          aggregateType: "occurrence",
          aggregateId: occA,
          eventType: "occurrence.cancelled",
          payload: JSON.stringify({
            occurrenceId: occA,
            eventTypeId: shopA.eventTypeId,
            actorProfileId: "not-an-id",
            notifyProfileIds: [],
          }),
          consumedAt: now,
          attempts: 5,
          nextAttemptAt: now,
          lastError: "dead-lettered test state",
          deadLetteredAt: now,
          sequence: 1,
          lane: "state",
        });

        const blockedEffectIds: Array<Id<"domainEvents">> = [];
        for (let index = 0; index < 55; index++) {
          blockedEffectIds.push(
            await c.db.insert("domainEvents", {
              organizationId: shopA.organizationId,
              aggregateType: "occurrence",
              aggregateId: occA,
              eventType: "occurrence.cancelled",
              payload: JSON.stringify({
                occurrenceId: occA,
                eventTypeId: shopA.eventTypeId,
                actorProfileId: ctx.makerId,
                notifyProfileIds: [],
              }),
              consumedAt: 0,
              attempts: 0,
              nextAttemptAt: 0,
              sequence: index + 1,
              lane: "effect",
            }),
          );
        }

        const orgBBookingId = await c.db.insert("bookings", {
          organizationId: orgBId,
          kind: "event",
          participantProfileId: ctx.harleyId,
          title: "Org B healthy booking",
          description: "x",
          notes: "",
          status: "pending",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
          moderationStatus: "clean",
        });
        const orgBEffectIds: Array<Id<"domainEvents">> = [];
        for (let index = 0; index < 3; index++) {
          orgBEffectIds.push(
            await c.db.insert("domainEvents", {
              organizationId: orgBId,
              aggregateType: "booking",
              aggregateId: orgBBookingId,
              eventType: "booking.updated",
              payload: JSON.stringify({ bookingId: orgBBookingId }),
              consumedAt: 0,
              attempts: 0,
              nextAttemptAt: 0,
              sequence: index + 1,
              lane: "effect",
            }),
          );
        }
        return { deadStateId, blockedEffectIds, orgBBookingId, orgBEffectIds };
      },
    );

    // Run 1 with default limit (50): parks the first 50 blocked Org A effect rows
    // instead of leaving them at nextAttemptAt === 0.
    const run1 = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now },
    );
    expect(run1).toMatchObject({
      processed: 0,
      failed: 0,
      deadLettered: 0,
    });

    // Run 2 with default limit (50): parks the remaining 5 Org A rows AND
    // processes all 3 fresh Org B effect rows without starvation.
    const run2 = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now },
    );
    expect(run2).toMatchObject({
      processed: 3,
      failed: 0,
      deadLettered: 0,
      pending: 0,
    });

    const orgBRows = await ctx.t.run((c) =>
      Promise.all(orgBEffectIds.map((id) => c.db.get("domainEvents", id))),
    );
    expect(orgBRows.every((row) => (row?.consumedAt ?? 0) > 0)).toBe(true);
    expect(orgBRows.every((row) => row?.attempts === 1)).toBe(true);
    const orgBMessages = await ctx.t.run((c) =>
      c.db
        .query("commsMessages")
        .filter((q) => q.eq(q.field("organizationId"), orgBId))
        .collect(),
    );
    expect(
      orgBMessages.filter((m) => m.content === "Booking details updated."),
    ).toHaveLength(3);

    const orgARowsParked = await ctx.t.run((c) =>
      Promise.all(blockedEffectIds.map((id) => c.db.get("domainEvents", id))),
    );
    expect(
      orgARowsParked.every(
        (row) =>
          row?.consumedAt === 0 &&
          row.attempts === 0 &&
          row.deadLetteredAt === undefined &&
          row.nextAttemptAt === now + 60 * 60 * 1000,
      ),
    ).toBe(true);

    // Repair Org A's dead-lettered state row and requeue it as staff:
    // deferred Org A effect rows must be unparked back to nextAttemptAt === 0.
    await ctx.t.run((c) =>
      c.db.patch("domainEvents", deadStateId, {
        payload: JSON.stringify({
          occurrenceId: occA,
          eventTypeId: shopA.eventTypeId,
          actorProfileId: ctx.makerId,
          notifyProfileIds: [],
        }),
      }),
    );
    await ctx.tMaker.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
      eventId: deadStateId,
    });

    const orgARowsUnparked = await ctx.t.run((c) =>
      Promise.all(blockedEffectIds.map((id) => c.db.get("domainEvents", id))),
    );
    expect(orgARowsUnparked.every((row) => row?.nextAttemptAt === 0)).toBe(
      true,
    );

    const drain1 = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: now + 2_000 },
    );
    expect(drain1).toMatchObject({
      processed: 50,
      failed: 0,
      deadLettered: 0,
      pending: 6,
    });
    const drain2 = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: now + 3_000 },
    );
    expect(drain2).toMatchObject({
      processed: 6,
      failed: 0,
      deadLettered: 0,
      pending: 0,
    });

    const orgAStateFinal = await ctx.t.run((c) =>
      c.db.get("domainEvents", deadStateId),
    );
    const orgAEffectsFinal = await ctx.t.run((c) =>
      Promise.all(blockedEffectIds.map((id) => c.db.get("domainEvents", id))),
    );
    expect(orgAStateFinal?.consumedAt).toBeGreaterThan(0);
    expect(orgAStateFinal?.attempts).toBe(1);
    expect(
      orgAEffectsFinal.every(
        (row) => (row?.consumedAt ?? 0) > 0 && row?.attempts === 1,
      ),
    ).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });

  test("P0: transient deferral parks forward and unparks immediately when blocker completes", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox Transient Defer Lab");
    const start = nextMonday9am();
    const bookingId = await createBooking(ctx, shop, {
      title: "Transient defer booking",
      startsAt: start,
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});

    const now = Date.now() + 1_000;
    const { blockerId, deferredId } = await ctx.t.run(async (c) => {
      const blockerId = await c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.updated",
        payload: JSON.stringify({ bookingId }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 2,
        lane: "effect",
      });
      const deferredId = await c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.updated",
        payload: JSON.stringify({ bookingId }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 3,
        lane: "effect",
      });
      return { blockerId, deferredId };
    });

    const skipped = await ctx.t.mutation(
      internal.bookings.outbox.applyDomainEventInternal,
      { eventId: deferredId, now },
    );
    expect(skipped).toEqual({ status: "skipped" });
    const parked = await ctx.t.run((c) => c.db.get("domainEvents", deferredId));
    expect(parked).toMatchObject({
      attempts: 0,
      consumedAt: 0,
      nextAttemptAt: now + 15_000,
    });

    const blockerProcessed = await ctx.t.mutation(
      internal.bookings.outbox.applyDomainEventInternal,
      { eventId: blockerId, now },
    );
    expect(blockerProcessed).toEqual({ status: "processed" });
    const unparked = await ctx.t.run((c) =>
      c.db.get("domainEvents", deferredId),
    );
    expect(unparked?.nextAttemptAt).toBe(0);

    const followerProcessed = await ctx.t.mutation(
      internal.bookings.outbox.applyDomainEventInternal,
      { eventId: deferredId, now },
    );
    expect(followerProcessed).toEqual({ status: "processed" });
    await flushScheduledFunctions(ctx.t);
  });

  test("P1: occurrence.cancelled and occurrence.rescheduled succeed with 505 linked bookings", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox 505 Linked Bookings Lab");
    const start = nextMonday9am();
    const occCancelId = await createOccurrence(ctx, shop, start);
    const occReschedId = await createOccurrence(ctx, shop, start + DAY);

    const { approvedCancelIds, reschedPayload } = await ctx.t.run(async (c) => {
      const approvedCancelIds: Array<Id<"bookings">> = [];
      for (let index = 0; index < 505; index++) {
        const isApproved = index < 5;
        const bookingId = await c.db.insert("bookings", {
          organizationId: shop.organizationId,
          kind: "event",
          eventTypeId: shop.eventTypeId,
          occurrenceId: occCancelId,
          participantProfileId: ctx.harleyId,
          title: `Linked cancel booking ${index}`,
          description: "x",
          notes: "",
          status: isApproved ? "approved" : "cancelled",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
          moderationStatus: "clean",
        });
        if (isApproved) approvedCancelIds.push(bookingId);
      }

      for (let index = 0; index < 505; index++) {
        await c.db.insert("bookings", {
          organizationId: shop.organizationId,
          kind: "event",
          eventTypeId: shop.eventTypeId,
          occurrenceId: occReschedId,
          participantProfileId: ctx.harleyId,
          title: `Linked reschedule booking ${index}`,
          description: "x",
          notes: "",
          status: "cancelled",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
          moderationStatus: "clean",
        });
      }
      const newStart = start + DAY + HOUR;
      const newEnd = start + DAY + 2 * HOUR;
      await c.db.patch("occurrences", occReschedId, {
        startsAt: newStart,
        endsAt: newEnd,
      });
      await c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "occurrence",
        aggregateId: occReschedId,
        eventType: "occurrence.rescheduled",
        payload: JSON.stringify({
          occurrenceId: occReschedId,
          eventTypeId: shop.eventTypeId,
          startsAt: newStart,
          endsAt: newEnd,
          previousStartsAt: start + DAY,
          previousEndsAt: start + DAY + HOUR,
          changed: ["startsAt", "endsAt"],
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 1,
        lane: "effect",
      });

      return {
        approvedCancelIds,
        reschedPayload: { newStart, newEnd },
      };
    });
    expect(reschedPayload.newEnd).toBeGreaterThan(reschedPayload.newStart);

    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: shop.organizationId,
      occurrenceId: occCancelId,
    });

    const firstPass = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(firstPass).toMatchObject({
      failed: 0,
      deadLettered: 0,
    });
    // Drain cascade booking.statusChanged/booking.cancelled events emitted by state lane.
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});

    const cancelEvents = await eventsForAggregate(
      ctx,
      "occurrence",
      occCancelId,
    );
    expect(cancelEvents).toHaveLength(2);
    expect(
      cancelEvents.every(
        (row) => (row.consumedAt ?? 0) > 0 && row.deadLetteredAt === undefined,
      ),
    ).toBe(true);

    const reschedEvents = await eventsForAggregate(
      ctx,
      "occurrence",
      occReschedId,
    );
    expect(reschedEvents).toHaveLength(1);
    expect(reschedEvents[0]?.consumedAt).toBeGreaterThan(0);
    expect(reschedEvents[0]?.deadLetteredAt).toBeUndefined();

    const approvedAfter = await ctx.t.run((c) =>
      Promise.all(approvedCancelIds.map((id) => c.db.get("bookings", id))),
    );
    expect(approvedAfter.every((b) => b?.status === "cancelled")).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });

  test("event-driven scheduler wakeups trigger after 1000ms, continue backlogs, and retry/requeue without idle loops", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox Scheduler Wakeup Lab");
    const bookingId = await ctx.t.run((c) =>
      c.db.insert("bookings", {
        organizationId: shop.organizationId,
        kind: "event",
        participantProfileId: ctx.harleyId,
        title: "Wakeup booking",
        description: "x",
        notes: "",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
        moderationStatus: "clean",
      }),
    );

    // 1_000ms delay prevents flushScheduledFunctions (no-op advance) from
    // consuming newly emitted events prematurely under real timers.
    await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId: shop.organizationId,
      bookingId,
      notes: "real-timer check",
    });
    await flushScheduledFunctions(ctx.t);
    const beforeManualDrain = await eventsForAggregate(
      ctx,
      "booking",
      bookingId,
    );
    expect(beforeManualDrain).toHaveLength(1);
    expect(beforeManualDrain[0]?.consumedAt).toBe(0);
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});

    vi.useFakeTimers();
    try {
      await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId: shop.organizationId,
        bookingId,
        notes: "fake-timer wakeup check",
      });
      await ctx.t.finishAllScheduledFunctions(() => {});
      const beforeTimer = await eventsForAggregate(ctx, "booking", bookingId);
      expect(beforeTimer[1]?.consumedAt).toBe(0);

      // Advancing fake timers drains the 1_000ms scheduled wakeup automatically.
      await ctx.t.finishAllScheduledFunctions(() => {
        vi.runAllTimers();
      });
      const afterTimer = await eventsForAggregate(ctx, "booking", bookingId);
      expect(afterTimer[1]?.consumedAt).toBeGreaterThan(0);

      // Backlog > 50 (55 events): running processDomainEvents once (limit 50)
      // schedules a 1_000ms continuation wakeup that drains the remaining 5.
      const bulkIds = await ctx.t.run(async (c) => {
        const ids: Array<Id<"domainEvents">> = [];
        for (let index = 0; index < 55; index++) {
          ids.push(
            await c.db.insert("domainEvents", {
              organizationId: shop.organizationId,
              aggregateType: "booking",
              aggregateId: bookingId,
              eventType: "booking.updated",
              payload: JSON.stringify({ bookingId }),
              consumedAt: 0,
              attempts: 0,
              nextAttemptAt: 0,
              sequence: index + 3,
              lane: "effect",
            }),
          );
        }
        return ids;
      });
      const batch1 = await ctx.t.action(
        internal.bookings.outbox.processDomainEvents,
        {},
      );
      expect(batch1).toMatchObject({
        processed: 50,
        failed: 0,
        pending: 5,
      });
      await ctx.t.finishAllScheduledFunctions(() => {
        vi.runAllTimers();
      });
      const bulkRows = await ctx.t.run((c) =>
        Promise.all(bulkIds.map((id) => c.db.get("domainEvents", id))),
      );
      expect(bulkRows.every((row) => (row?.consumedAt ?? 0) > 0)).toBe(true);

      // Retryable failure schedules backoff wakeups until dead-lettering;
      // requeue schedules a 1_000ms wakeup to consume the repaired event.
      const failingId = await ctx.t.run((c) =>
        c.db.insert("domainEvents", {
          organizationId: shop.organizationId,
          aggregateType: "booking",
          aggregateId: bookingId,
          eventType: "booking.statusChanged",
          payload: JSON.stringify({ bookingId }),
          consumedAt: 0,
          attempts: 0,
          nextAttemptAt: 0,
          sequence: 58,
          lane: "effect",
        }),
      );
      await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
      const afterFirstFail = await ctx.t.run((c) =>
        c.db.get("domainEvents", failingId),
      );
      expect(afterFirstFail?.attempts).toBe(1);

      await ctx.t.finishAllScheduledFunctions(() => {
        vi.runAllTimers();
      });
      const deadRow = await ctx.t.run((c) =>
        c.db.get("domainEvents", failingId),
      );
      expect(deadRow?.attempts).toBe(5);
      expect(deadRow?.deadLetteredAt).toBeTypeOf("number");

      await ctx.t.run((c) =>
        c.db.patch("domainEvents", failingId, {
          eventType: "booking.updated",
          payload: JSON.stringify({ bookingId }),
        }),
      );
      await ctx.tMaker.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
        eventId: failingId,
      });
      await ctx.t.finishAllScheduledFunctions(() => {
        vi.runAllTimers();
      });
      const requeuedFinal = await ctx.t.run((c) =>
        c.db.get("domainEvents", failingId),
      );
      expect(requeuedFinal?.consumedAt).toBeGreaterThan(0);
      expect(requeuedFinal?.attempts).toBe(1);

      // Regression: a full batch of order-deferred rows still makes progress,
      // so continuation drains later due rows instead of waiting for the sweep.
      const blockedAggId = "deferred-progress-agg";
      const now = Date.now();
      const { secondBlockedId } = await ctx.t.run(async (c) => {
        await c.db.insert("domainEvents", {
          organizationId: shop.organizationId,
          aggregateType: "occurrence",
          aggregateId: blockedAggId,
          eventType: "occurrence.cancelled",
          payload: "{}",
          consumedAt: now,
          attempts: 5,
          nextAttemptAt: now,
          deadLetteredAt: now,
          sequence: 1,
          lane: "state",
        });
        await c.db.insert("domainEvents", {
          organizationId: shop.organizationId,
          aggregateType: "occurrence",
          aggregateId: blockedAggId,
          eventType: "occurrence.cancelled",
          payload: "{}",
          consumedAt: 0,
          attempts: 0,
          nextAttemptAt: 0,
          sequence: 1,
          lane: "effect",
        });
        const secondBlockedId = await c.db.insert("domainEvents", {
          organizationId: shop.organizationId,
          aggregateType: "occurrence",
          aggregateId: blockedAggId,
          eventType: "occurrence.cancelled",
          payload: "{}",
          consumedAt: 0,
          attempts: 0,
          nextAttemptAt: 0,
          sequence: 2,
          lane: "effect",
        });
        return { secondBlockedId };
      });
      const zeroProcessedRun = await ctx.t.action(
        internal.bookings.outbox.processDomainEvents,
        { limit: 1, now },
      );
      expect(zeroProcessedRun).toMatchObject({
        processed: 0,
        failed: 0,
        pending: 1,
      });
      await ctx.t.finishAllScheduledFunctions(() => {
        vi.advanceTimersByTime(5_000);
      });
      const secondBlockedAfter = await ctx.t.run((c) =>
        c.db.get("domainEvents", secondBlockedId),
      );
      expect(secondBlockedAfter?.nextAttemptAt).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
