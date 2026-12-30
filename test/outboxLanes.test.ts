import { describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  addMember,
  createEventType,
  createExtraUser,
  createOrg,
  DAY_MS,
  HOUR_MS,
  nextMonday9am,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type DomainEventInsert = Omit<Doc<"domainEvents">, "_id" | "_creationTime">;

async function createLaneShop(ctx: Ctx, name: string) {
  const organizationId = await createOrg(ctx, name);
  await addMember(ctx, organizationId, ctx.harleyId, "member");
  const eve = await createExtraUser(
    ctx,
    "outbox-lane-eve",
    "Eve Lane",
    "delivered+outboxlane-eve@resend.dev",
  );
  await addMember(ctx, organizationId, eve.id, "member");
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
  const eventTypeId = await createEventType(ctx, {
    organizationId,
    name: `${name} Event`,
    slug: "outbox-lane-event",
    capacity: 10,
    priceBookId,
  });
  return { organizationId, priceBookId, eventTypeId, eve };
}

type LaneShop = Awaited<ReturnType<typeof createLaneShop>>;

async function createOccurrence(ctx: Ctx, shop: LaneShop, startsAt: number) {
  const { occurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.eventTypeId,
      startsAt,
      endsAt: startsAt + HOUR_MS,
    },
  );
  return occurrenceId;
}

async function createBooking(
  ctx: Ctx,
  shop: LaneShop,
  args: {
    title: string;
    startsAt: number;
    endsAt?: number;
    occurrenceId?: Id<"occurrences">;
  },
) {
  const { bookingId } = await ctx.tHarley.mutation(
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
          endsAt: args.endsAt ?? args.startsAt + HOUR_MS,
        },
      ],
    },
  );
  return bookingId;
}

const seedEvent = (
  ctx: Ctx,
  args: Partial<DomainEventInsert> &
    Pick<DomainEventInsert, "aggregateType" | "aggregateId" | "eventType">,
) =>
  ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      payload: "{}",
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
      ...args,
    }),
  );

const getEvent = (ctx: Ctx, id: Id<"domainEvents">) =>
  ctx.t.run((c) => c.db.get("domainEvents", id));

const processOutbox = (ctx: Ctx, args: { limit?: number; now?: number } = {}) =>
  ctx.t.action(internal.bookings.outbox.processDomainEvents, args);

const applyEvent = (ctx: Ctx, eventId: Id<"domainEvents">, now: number) =>
  ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
    eventId,
    now,
  });

const eventsForAggregate = (
  ctx: Ctx,
  aggregateType: string,
  aggregateId: string,
) =>
  ctx.t.run((c) =>
    c.db
      .query("domainEvents")
      .withIndex("by_aggregate_sequence", (q) =>
        q.eq("aggregateType", aggregateType).eq("aggregateId", aggregateId),
      )
      .order("asc")
      .collect(),
  );

const updatedMessageCount = async (
  ctx: Ctx,
  organizationId?: Id<"organizations">,
) => {
  const rows = await ctx.t.run((c) =>
    organizationId
      ? c.db
          .query("commsMessages")
          .filter((q) => q.eq(q.field("organizationId"), organizationId))
          .collect()
      : c.db.query("commsMessages").collect(),
  );
  return rows.filter((m) => m.content === "Booking details updated.").length;
};

const cancelNotifCount = async (
  ctx: Ctx,
  recipientProfileId?: Id<"userProfile">,
) =>
  (await ctx.t.run((c) => c.db.query("notifications").collect())).filter(
    (n) =>
      n.templateKey === "occurrence.cancelled" &&
      (recipientProfileId === undefined ||
        n.recipientProfileId === recipientProfileId),
  ).length;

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

    const occurrenceStart = start + DAY_MS;
    const occurrenceId = await createOccurrence(ctx, shop, occurrenceStart);
    await ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
      organizationId: shop.organizationId,
      occurrenceId,
      startsAt: occurrenceStart + HOUR_MS,
      endsAt: occurrenceStart + 2 * HOUR_MS,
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
    const bookingId = await createBooking(ctx, shop, {
      title: "Ordered effect booking",
      startsAt: nextMonday9am(),
    });
    await processOutbox(ctx);

    const payload = JSON.stringify({ bookingId });
    const olderId = await seedEvent(ctx, {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: bookingId,
      eventType: "booking.statusChanged",
      payload,
      sequence: 2,
      lane: "effect",
    });
    const newerId = await seedEvent(ctx, {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: bookingId,
      eventType: "booking.updated",
      payload,
      sequence: 3,
      lane: "effect",
    });
    expect((await processOutbox(ctx)).failed).toBeGreaterThanOrEqual(1);
    const olderAfterFirst = await getEvent(ctx, olderId);
    const newerAfterFirst = await getEvent(ctx, newerId);
    expect(olderAfterFirst).toMatchObject({ attempts: 1, consumedAt: 0 });
    expect(newerAfterFirst).toMatchObject({ attempts: 0, consumedAt: 0 });
    expect(newerAfterFirst?.lastError).toBeUndefined();
    expect(await updatedMessageCount(ctx)).toBe(0);

    const retryNow = olderAfterFirst?.nextAttemptAt ?? Date.now() + 1000;
    await ctx.t.run((c) =>
      c.db.patch("domainEvents", olderId, {
        eventType: "booking.updated",
        payload,
        nextAttemptAt: retryNow,
      }),
    );
    expect(await processOutbox(ctx, { now: retryNow })).toMatchObject({
      processed: 2,
      failed: 0,
      deadLettered: 0,
      pending: 0,
    });
    expect((await getEvent(ctx, olderId))?.consumedAt).toBeGreaterThan(0);
    const newerAfterRetry = await getEvent(ctx, newerId);
    expect(newerAfterRetry?.consumedAt).toBeGreaterThan(0);
    expect(newerAfterRetry?.attempts).toBe(1);
    expect(await updatedMessageCount(ctx)).toBe(2);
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
    await ctx.t.run((c) =>
      c.db.insert("registrations", {
        organizationId: shop.organizationId,
        occurrenceId,
        eventTypeId: shop.eventTypeId,
        participantProfileId: shop.eve.id,
        status: "registered",
      }),
    );
    await processOutbox(ctx);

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
      (r) => r.eventType === "occurrence.cancelled" && r.lane === "state",
    );
    const effectRow = occurrenceRows.find(
      (r) => r.eventType === "occurrence.cancelled" && r.lane === "effect",
    );
    if (!stateRow || !effectRow) throw new Error("missing split cancel rows");

    expect((await processOutbox(ctx)).failed).toBeGreaterThanOrEqual(1);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", linkedBookingId)))?.status,
    ).toBe("cancelled");
    const stateAfterFirst = await getEvent(ctx, stateRow._id);
    const effectAfterFirst = await getEvent(ctx, effectRow._id);
    expect(stateAfterFirst).toMatchObject({ attempts: 1 });
    expect(stateAfterFirst?.consumedAt).toBeGreaterThan(0);
    expect(effectAfterFirst).toMatchObject({ attempts: 1, consumedAt: 0 });
    expect(effectAfterFirst?.lastError).toMatch(/unknownVar|Invalid|missing/i);
    expect(await cancelNotifCount(ctx, shop.eve.id)).toBe(0);

    let effectLatest = effectAfterFirst;
    let deadNow = effectLatest?.nextAttemptAt ?? Date.now() + 1000;
    for (let attempt = 2; attempt <= 5; attempt++) {
      const retryRun = await processOutbox(ctx, { now: deadNow });
      expect(retryRun.failed).toBeGreaterThanOrEqual(1);
      if (attempt < 5) expect(retryRun.deadLettered).toBe(0);
      else expect(retryRun.deadLettered).toBeGreaterThanOrEqual(1);
      effectLatest = await getEvent(ctx, effectRow._id);
      deadNow = effectLatest?.nextAttemptAt ?? deadNow + 1_000_000;
    }
    expect(effectLatest).toMatchObject({ attempts: 5 });
    expect(effectLatest?.deadLetteredAt).toBeTypeOf("number");
    expect(effectLatest?.consumedAt).toBeGreaterThan(0);
    expect(effectLatest?.lastError).toMatch(/dead-lettered after 5 attempts/);
    expect(await getEvent(ctx, stateRow._id)).toMatchObject({ attempts: 1 });
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", linkedBookingId)))?.status,
    ).toBe("cancelled");

    await ctx.t.run((c) => c.db.delete("notificationTemplates", badTemplateId));
    expect(
      await ctx.tMaker.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
        eventId: effectRow._id,
      }),
    ).toEqual({ eventId: effectRow._id, requeued: true });
    const requeuedRow = await getEvent(ctx, effectRow._id);
    expect(requeuedRow).toMatchObject({
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    });
    expect(requeuedRow?.deadLetteredAt).toBeUndefined();
    expect(requeuedRow?.lastError).toBeUndefined();

    expect(
      (await processOutbox(ctx, { now: Date.now() + 60_000 })).failed,
    ).toBe(0);
    const effectFinal = await getEvent(ctx, effectRow._id);
    expect(effectFinal?.consumedAt).toBeGreaterThan(0);
    expect(effectFinal?.attempts).toBe(1);
    expect(await cancelNotifCount(ctx, shop.eve.id)).toBe(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("state failure blocks dependent effect lane until state succeeds", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox State Failure Lab");
    const occurrenceId = await createOccurrence(ctx, shop, nextMonday9am());
    await ctx.t.run((c) =>
      c.db.patch("occurrences", occurrenceId, { status: "cancelled" }),
    );
    const basePayload = {
      occurrenceId,
      eventTypeId: shop.eventTypeId,
      notifyProfileIds: [shop.eve.id],
    };
    const stateId = await seedEvent(ctx, {
      organizationId: shop.organizationId,
      aggregateType: "occurrence",
      aggregateId: occurrenceId,
      eventType: "occurrence.cancelled",
      payload: JSON.stringify({ ...basePayload, actorProfileId: "not-an-id" }),
      sequence: 1,
      lane: "state",
    });
    const effectId = await seedEvent(ctx, {
      organizationId: shop.organizationId,
      aggregateType: "occurrence",
      aggregateId: occurrenceId,
      eventType: "occurrence.cancelled",
      payload: JSON.stringify({ ...basePayload, actorProfileId: ctx.makerId }),
      sequence: 1,
      lane: "effect",
    });

    expect((await processOutbox(ctx)).failed).toBeGreaterThanOrEqual(1);
    const stateAfterFirst = await getEvent(ctx, stateId);
    const effectAfterFirst = await getEvent(ctx, effectId);
    expect(stateAfterFirst).toMatchObject({ attempts: 1, consumedAt: 0 });
    expect(stateAfterFirst?.lastError).toMatch(/Invalid actorProfileId/);
    expect(effectAfterFirst).toMatchObject({ attempts: 0, consumedAt: 0 });
    expect(effectAfterFirst?.lastError).toBeUndefined();
    expect(await cancelNotifCount(ctx)).toBe(0);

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
    expect(await processOutbox(ctx, { now: retryNow })).toMatchObject({
      processed: 2,
      failed: 0,
      deadLettered: 0,
      pending: 0,
    });
    expect(await getEvent(ctx, stateId)).toMatchObject({ attempts: 2 });
    expect((await getEvent(ctx, stateId))?.consumedAt).toBeGreaterThan(0);
    expect(await getEvent(ctx, effectId)).toMatchObject({ attempts: 1 });
    expect((await getEvent(ctx, effectId))?.consumedAt).toBeGreaterThan(0);
    expect(await cancelNotifCount(ctx, shop.eve.id)).toBe(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("dead-lettered state failure keeps dependent effect blocked until state is requeued and succeeds", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox State Dead Letter Lab");
    const occurrenceId = await createOccurrence(ctx, shop, nextMonday9am());
    await ctx.t.run((c) =>
      c.db.patch("occurrences", occurrenceId, { status: "cancelled" }),
    );
    const basePayload = {
      occurrenceId,
      eventTypeId: shop.eventTypeId,
      notifyProfileIds: [shop.eve.id],
    };
    const stateId = await seedEvent(ctx, {
      organizationId: shop.organizationId,
      aggregateType: "occurrence",
      aggregateId: occurrenceId,
      eventType: "occurrence.cancelled",
      payload: JSON.stringify({ ...basePayload, actorProfileId: "not-an-id" }),
      sequence: 1,
      lane: "state",
    });
    const effectId = await seedEvent(ctx, {
      organizationId: shop.organizationId,
      aggregateType: "occurrence",
      aggregateId: occurrenceId,
      eventType: "occurrence.cancelled",
      payload: JSON.stringify({ ...basePayload, actorProfileId: ctx.makerId }),
      sequence: 1,
      lane: "effect",
    });

    let now = Date.now() + 1000;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const run = await processOutbox(ctx, { now });
      expect(run.failed).toBeGreaterThanOrEqual(1);
      expect(run.deadLettered).toBe(attempt === 5 ? 1 : 0);
      const stateRow = await getEvent(ctx, stateId);
      const effectRow = await getEvent(ctx, effectId);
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

    expect(await processOutbox(ctx, { now: now + 1000 })).toMatchObject({
      processed: 0,
      failed: 0,
      deadLettered: 0,
    });
    const effectAfterDeadLetter = await getEvent(ctx, effectId);
    expect(effectAfterDeadLetter).toMatchObject({ attempts: 0, consumedAt: 0 });
    expect(effectAfterDeadLetter?.deadLetteredAt).toBeUndefined();
    expect(await cancelNotifCount(ctx)).toBe(0);

    await ctx.t.run((c) =>
      c.db.patch("domainEvents", stateId, {
        payload: JSON.stringify({
          ...basePayload,
          actorProfileId: ctx.makerId,
        }),
      }),
    );
    expect(
      await ctx.tMaker.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
        eventId: stateId,
      }),
    ).toEqual({ eventId: stateId, requeued: true });
    const requeuedState = await getEvent(ctx, stateId);
    expect(requeuedState).toMatchObject({
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    });
    expect(requeuedState?.deadLetteredAt).toBeUndefined();
    expect(requeuedState?.lastError).toBeUndefined();

    expect(await processOutbox(ctx, { now: now + 60_000 })).toMatchObject({
      processed: 2,
      failed: 0,
      deadLettered: 0,
      pending: 0,
    });
    expect(await getEvent(ctx, stateId)).toMatchObject({ attempts: 1 });
    expect((await getEvent(ctx, stateId))?.consumedAt).toBeGreaterThan(0);
    expect(await getEvent(ctx, effectId)).toMatchObject({ attempts: 1 });
    expect((await getEvent(ctx, effectId))?.consumedAt).toBeGreaterThan(0);
    expect(await cancelNotifCount(ctx, shop.eve.id)).toBe(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("ordering finds an unconsumed blocker beyond 500 consumed aggregate rows", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox Large Aggregate Lab");
    const bookingId = await createBooking(ctx, shop, {
      title: "Large aggregate booking",
      startsAt: nextMonday9am(),
    });
    await processOutbox(ctx);
    const payload = JSON.stringify({ bookingId });
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i++) {
        await c.db.insert("domainEvents", {
          organizationId: shop.organizationId,
          aggregateType: "booking",
          aggregateId: bookingId,
          eventType: "booking.updated",
          payload,
          consumedAt: 1,
          attempts: 1,
          nextAttemptAt: 0,
          sequence: i + 2,
          lane: "effect",
        });
      }
    });
    const blockerId = await seedEvent(ctx, {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: bookingId,
      eventType: "booking.updated",
      payload,
      sequence: 503,
      lane: "effect",
    });
    const targetId = await seedEvent(ctx, {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: bookingId,
      eventType: "booking.updated",
      payload,
      sequence: 504,
      lane: "effect",
    });

    const now = Date.now() + 1000;
    expect(await applyEvent(ctx, targetId, now)).toEqual({ status: "skipped" });
    const targetAfterBlocked = await getEvent(ctx, targetId);
    expect(targetAfterBlocked).toMatchObject({ attempts: 0, consumedAt: 0 });
    expect(targetAfterBlocked?.lastError).toBeUndefined();
    expect(await updatedMessageCount(ctx)).toBe(0);

    expect(await applyEvent(ctx, blockerId, now)).toEqual({
      status: "processed",
    });
    expect(await applyEvent(ctx, targetId, now)).toEqual({
      status: "processed",
    });
    expect(await updatedMessageCount(ctx)).toBe(2);
    await flushScheduledFunctions(ctx.t);
  });

  test("legacy rows behind more than 201 due lane rows are still discovered", async () => {
    const ctx = await setupUsers();
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 205; i++) {
        await c.db.insert("domainEvents", {
          aggregateType: "booking",
          aggregateId: `lane-starvation-${i}`,
          eventType: "booking.updated",
          payload: "{}",
          consumedAt: 0,
          attempts: 0,
          nextAttemptAt: 0,
          sequence: 1,
          lane: "effect",
        });
      }
    });
    const legacyId = await seedEvent(ctx, {
      aggregateType: "occurrence",
      aggregateId: "legacy-starvation",
      eventType: "occurrence.cancelled",
    });
    const now = Date.now() + 1000;
    for (const limit of [200, 5]) {
      const dueIds: Array<Id<"domainEvents">> = await ctx.t.query(
        internal.bookings.outbox.listDueDomainEventIds,
        { limit, now },
      );
      expect(dueIds).toHaveLength(limit);
      expect(dueIds).toContain(legacyId);
    }
  });

  test("fair lane reservations prevent state backlog from starving effect and legacy rows", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 1000;
    const stateIdSet = new Set<Id<"domainEvents">>();

    const seedBatch = (
      count: number,
      prefix: string,
      lane?: "state" | "effect",
    ) =>
      ctx.t.run(async (c) => {
        const inserted: Array<Id<"domainEvents">> = [];
        for (let i = 0; i < count; i++) {
          inserted.push(
            await c.db.insert("domainEvents", {
              aggregateType: "occurrence",
              aggregateId: `${prefix}-${i}`,
              eventType: "occurrence.cancelled",
              payload: "{}",
              consumedAt: 0,
              attempts: 0,
              nextAttemptAt: 0,
              ...(lane ? { sequence: 1, lane } : {}),
            }),
          );
        }
        return inserted;
      });

    for (const id of await seedBatch(30, "initial-state", "state")) {
      stateIdSet.add(id);
    }
    const effectIdSet = new Set(await seedBatch(5, "fair-effect", "effect"));
    const legacyIdSet = new Set(await seedBatch(5, "fair-legacy"));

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
    for (const id of await seedBatch(30, "inflow-state", "state")) {
      stateIdSet.add(id);
    }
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
    const bookingId = await createBooking(ctx, shop, {
      title: "Retry livelock booking",
      startsAt: nextMonday9am(),
    });
    await processOutbox(ctx);

    const limit = 4;
    const baseNow = Date.now() + 1000;
    const payload = JSON.stringify({ bookingId });
    const blockerId = await seedEvent(ctx, {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: bookingId,
      eventType: "booking.updated",
      payload,
      attempts: 1,
      nextAttemptAt: baseNow - 1000,
      sequence: 2,
      lane: "effect",
    });
    const freshIds: Array<Id<"domainEvents">> = [];
    for (let i = 0; i < 8; i++) {
      freshIds.push(
        await seedEvent(ctx, {
          organizationId: shop.organizationId,
          aggregateType: "booking",
          aggregateId: bookingId,
          eventType: "booking.updated",
          payload,
          sequence: i + 3,
          lane: "effect",
        }),
      );
    }
    const allIds = [blockerId, ...freshIds];

    const dueIds: Array<Id<"domainEvents">> = await ctx.t.query(
      internal.bookings.outbox.listDueDomainEventIds,
      { limit, now: baseNow },
    );
    expect(dueIds).toHaveLength(limit);
    expect(dueIds).toContain(blockerId);

    let blockerConsumedRun = -1;
    let runs = 0;
    for (let runIndex = 0; runIndex < 3; runIndex++) {
      runs += 1;
      await processOutbox(ctx, { limit, now: baseNow + runIndex * 1000 });
      if (
        blockerConsumedRun < 0 &&
        ((await getEvent(ctx, blockerId))?.consumedAt ?? 0) > 0
      ) {
        blockerConsumedRun = runIndex;
      }
      const rows = await Promise.all(allIds.map((id) => getEvent(ctx, id)));
      if (rows.every((r) => (r?.consumedAt ?? 0) > 0)) break;
    }
    expect(blockerConsumedRun).toBeGreaterThanOrEqual(0);
    expect(blockerConsumedRun).toBeLessThanOrEqual(1);
    expect(runs).toBeLessThanOrEqual(3);
    const finalRows = await Promise.all(allIds.map((id) => getEvent(ctx, id)));
    expect(finalRows.every((r) => (r?.consumedAt ?? 0) > 0)).toBe(true);
    expect(finalRows[0]?.attempts).toBe(2);
    expect(finalRows.slice(1).every((r) => r?.attempts === 1)).toBe(true);
    expect(await updatedMessageCount(ctx)).toBe(9);
    await flushScheduledFunctions(ctx.t);
  });

  test("sustained fresh inflow between runs does not starve a due retry beyond bounded runs", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox Retry Inflow Lab");
    const bookingId = await createBooking(ctx, shop, {
      title: "Retry inflow booking",
      startsAt: nextMonday9am(),
    });
    await processOutbox(ctx);

    const limit = 4;
    const baseNow = Date.now() + 1000;
    const payload = JSON.stringify({ bookingId });
    const blockerId = await seedEvent(ctx, {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: bookingId,
      eventType: "booking.updated",
      payload,
      attempts: 1,
      nextAttemptAt: baseNow - 1000,
      sequence: 2,
      lane: "effect",
    });
    const freshIds: Array<Id<"domainEvents">> = [];
    let nextSequence = 3;
    let blockerConsumedRun = -1;
    for (let runIndex = 0; runIndex < 3; runIndex++) {
      for (let i = 0; i < 6; i++) {
        freshIds.push(
          await seedEvent(ctx, {
            organizationId: shop.organizationId,
            aggregateType: "booking",
            aggregateId: bookingId,
            eventType: "booking.updated",
            payload,
            sequence: nextSequence++,
            lane: "effect",
          }),
        );
      }
      await processOutbox(ctx, { limit, now: baseNow + runIndex * 1000 });
      if (
        blockerConsumedRun < 0 &&
        ((await getEvent(ctx, blockerId))?.consumedAt ?? 0) > 0
      ) {
        blockerConsumedRun = runIndex;
      }
    }
    expect(freshIds).toHaveLength(18);
    expect(blockerConsumedRun).toBeGreaterThanOrEqual(0);
    expect(blockerConsumedRun).toBeLessThanOrEqual(1);

    const allIds = [blockerId, ...freshIds];
    for (let drainRun = 0; drainRun < 20; drainRun++) {
      const rows = await Promise.all(allIds.map((id) => getEvent(ctx, id)));
      if (rows.every((r) => (r?.consumedAt ?? 0) > 0)) break;
      await processOutbox(ctx, {
        limit,
        now: baseNow + 10_000 + drainRun * 1000,
      });
    }
    const finalRows = await Promise.all(allIds.map((id) => getEvent(ctx, id)));
    expect(finalRows.every((r) => (r?.consumedAt ?? 0) > 0)).toBe(true);
    expect(finalRows[0]?.attempts).toBe(2);
    expect(finalRows.slice(1).every((r) => r?.attempts === 1)).toBe(true);
    expect(await updatedMessageCount(ctx)).toBe(19);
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
    await processOutbox(ctx);
    await ctx.t.run((c) =>
      c.db.patch("occurrences", occurrenceId, { status: "cancelled" }),
    );
    const legacyId = await seedEvent(ctx, {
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
    });
    expect(await processOutbox(ctx)).toMatchObject({
      processed: 1,
      failed: 0,
      deadLettered: 0,
    });
    const legacyRow = await getEvent(ctx, legacyId);
    expect(legacyRow?.consumedAt).toBeGreaterThan(0);
    expect(legacyRow?.attempts).toBe(1);
    expect(legacyRow?.lane).toBeUndefined();
    expect(legacyRow?.sequence).toBeUndefined();
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", linkedBookingId)))?.status,
    ).toBe("cancelled");
    expect(await cancelNotifCount(ctx, shop.eve.id)).toBe(1);
    await processOutbox(ctx);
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
        const make = (organizationId: Id<"organizations">) =>
          c.db.insert("domainEvents", {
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
        const missingEventId = await make(missingOrgId);
        const archivedEventId = await make(archivedOrgId);
        await c.db.delete("organizations", missingOrgId);
        return { missingOrgId, archivedOrgId, missingEventId, archivedEventId };
      });

    expect(await applyEvent(ctx, missingEventId, now)).toEqual({
      status: "skipped",
    });
    expect(await applyEvent(ctx, archivedEventId, now)).toEqual({
      status: "skipped",
    });

    expect(await getEvent(ctx, missingEventId)).toMatchObject({
      consumedAt: now,
      lastError: "organization not found (skipped)",
    });
    expect(await getEvent(ctx, archivedEventId)).toMatchObject({
      consumedAt: now,
      lastError: "organization archived (skipped)",
    });
    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    const missingAudit = audits.find(
      (r) =>
        r.action === "domainEvent.skipped" && r.targetId === missingEventId,
    );
    expect(missingAudit).toMatchObject({ organizationId: missingOrgId });
    expect(missingAudit?.details).toBe(
      "booking.updated: organization not found (skipped)",
    );
    const archivedAudit = audits.find(
      (r) =>
        r.action === "domainEvent.skipped" && r.targetId === archivedEventId,
    );
    expect(archivedAudit).toMatchObject({ organizationId: archivedOrgId });
    expect(archivedAudit?.details).toBe(
      "booking.updated: organization archived (skipped)",
    );
  });

  test("P0: dead-lettered state aggregate parks blocked effect rows so other orgs are not starved, and requeue unparks them", async () => {
    const ctx = await setupUsers();
    const shopA = await createLaneShop(ctx, "Outbox Starvation Org A");
    const orgBId = await createOrg(ctx, "Outbox Starvation Org B");
    const occA = await createOccurrence(ctx, shopA, nextMonday9am());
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
        for (let i = 0; i < 55; i++) {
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
              sequence: i + 1,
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
        for (let i = 0; i < 3; i++) {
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
              sequence: i + 1,
              lane: "effect",
            }),
          );
        }
        return { deadStateId, blockedEffectIds, orgBEffectIds };
      },
    );

    expect(await processOutbox(ctx, { now })).toMatchObject({
      processed: 0,
      failed: 0,
      deadLettered: 0,
    });
    expect(await processOutbox(ctx, { now })).toMatchObject({
      processed: 3,
      failed: 0,
      deadLettered: 0,
      pending: 0,
    });

    const orgBRows = await Promise.all(
      orgBEffectIds.map((id) => getEvent(ctx, id)),
    );
    expect(
      orgBRows.every((r) => (r?.consumedAt ?? 0) > 0 && r?.attempts === 1),
    ).toBe(true);
    expect(await updatedMessageCount(ctx, orgBId)).toBe(3);

    const orgARowsParked = await Promise.all(
      blockedEffectIds.map((id) => getEvent(ctx, id)),
    );
    expect(
      orgARowsParked.every(
        (r) =>
          r?.consumedAt === 0 &&
          r.attempts === 0 &&
          r.deadLetteredAt === undefined &&
          r.nextAttemptAt === now + 60 * 60 * 1000,
      ),
    ).toBe(true);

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

    const orgARowsUnparked = await Promise.all(
      blockedEffectIds.map((id) => getEvent(ctx, id)),
    );
    expect(orgARowsUnparked.every((r) => r?.nextAttemptAt === 0)).toBe(true);

    expect(await processOutbox(ctx, { now: now + 2_000 })).toMatchObject({
      processed: 50,
      failed: 0,
      deadLettered: 0,
      pending: 6,
    });
    expect(await processOutbox(ctx, { now: now + 3_000 })).toMatchObject({
      processed: 6,
      failed: 0,
      deadLettered: 0,
      pending: 0,
    });

    const orgAStateFinal = await getEvent(ctx, deadStateId);
    expect(orgAStateFinal?.consumedAt).toBeGreaterThan(0);
    expect(orgAStateFinal?.attempts).toBe(1);
    const orgAEffectsFinal = await Promise.all(
      blockedEffectIds.map((id) => getEvent(ctx, id)),
    );
    expect(
      orgAEffectsFinal.every(
        (r) => (r?.consumedAt ?? 0) > 0 && r?.attempts === 1,
      ),
    ).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });

  test("P0: transient deferral parks forward and unparks immediately when blocker completes", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox Transient Defer Lab");
    const bookingId = await createBooking(ctx, shop, {
      title: "Transient defer booking",
      startsAt: nextMonday9am(),
    });
    await processOutbox(ctx);

    const now = Date.now() + 1_000;
    const payload = JSON.stringify({ bookingId });
    const blockerId = await seedEvent(ctx, {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: bookingId,
      eventType: "booking.updated",
      payload,
      sequence: 2,
      lane: "effect",
    });
    const deferredId = await seedEvent(ctx, {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: bookingId,
      eventType: "booking.updated",
      payload,
      sequence: 3,
      lane: "effect",
    });

    expect(await applyEvent(ctx, deferredId, now)).toEqual({
      status: "skipped",
    });
    expect(await getEvent(ctx, deferredId)).toMatchObject({
      attempts: 0,
      consumedAt: 0,
      nextAttemptAt: now + 15_000,
    });

    expect(await applyEvent(ctx, blockerId, now)).toEqual({
      status: "processed",
    });
    expect((await getEvent(ctx, deferredId))?.nextAttemptAt).toBe(0);
    expect(await applyEvent(ctx, deferredId, now)).toEqual({
      status: "processed",
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("P1: occurrence.cancelled and occurrence.rescheduled succeed with 505 linked bookings", async () => {
    const ctx = await setupUsers();
    const shop = await createLaneShop(ctx, "Outbox 505 Linked Bookings Lab");
    const start = nextMonday9am();
    const occCancelId = await createOccurrence(ctx, shop, start);
    const occReschedId = await createOccurrence(ctx, shop, start + DAY_MS);

    const { approvedCancelIds, reschedPayload } = await ctx.t.run(async (c) => {
      const seedLinked = async (
        occurrenceId: Id<"occurrences">,
        label: string,
        approvedFirst: number,
      ) => {
        const approved: Array<Id<"bookings">> = [];
        for (let i = 0; i < 505; i++) {
          const isApproved = i < approvedFirst;
          const bookingId = await c.db.insert("bookings", {
            organizationId: shop.organizationId,
            kind: "event",
            eventTypeId: shop.eventTypeId,
            occurrenceId,
            participantProfileId: ctx.harleyId,
            title: `Linked ${label} booking ${i}`,
            description: "x",
            notes: "",
            status: isApproved ? "approved" : "cancelled",
            totalCents: 0,
            totalPaidCents: 0,
            stockAllocated: false,
            moderationStatus: "clean",
          });
          if (isApproved) approved.push(bookingId);
        }
        return approved;
      };
      const approvedCancelIds = await seedLinked(occCancelId, "cancel", 5);
      await seedLinked(occReschedId, "reschedule", 0);

      const newStart = start + DAY_MS + HOUR_MS;
      const newEnd = start + DAY_MS + 2 * HOUR_MS;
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
          previousStartsAt: start + DAY_MS,
          previousEndsAt: start + DAY_MS + HOUR_MS,
          changed: ["startsAt", "endsAt"],
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 1,
        lane: "effect",
      });
      return { approvedCancelIds, reschedPayload: { newStart, newEnd } };
    });
    expect(reschedPayload.newEnd).toBeGreaterThan(reschedPayload.newStart);

    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: shop.organizationId,
      occurrenceId: occCancelId,
    });

    expect(await processOutbox(ctx)).toMatchObject({
      failed: 0,
      deadLettered: 0,
    });
    await processOutbox(ctx);

    const cancelEvents = await eventsForAggregate(
      ctx,
      "occurrence",
      occCancelId,
    );
    expect(cancelEvents).toHaveLength(2);
    expect(
      cancelEvents.every(
        (r) => (r.consumedAt ?? 0) > 0 && r.deadLetteredAt === undefined,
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
    await processOutbox(ctx);

    vi.useFakeTimers();
    try {
      await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId: shop.organizationId,
        bookingId,
        notes: "fake-timer wakeup check",
      });
      await ctx.t.finishAllScheduledFunctions(() => {});
      expect(
        (await eventsForAggregate(ctx, "booking", bookingId))[1]?.consumedAt,
      ).toBe(0);

      await ctx.t.finishAllScheduledFunctions(() => {
        vi.runAllTimers();
      });
      expect(
        (await eventsForAggregate(ctx, "booking", bookingId))[1]?.consumedAt,
      ).toBeGreaterThan(0);

      const bulkIds = await ctx.t.run(async (c) => {
        const ids: Array<Id<"domainEvents">> = [];
        for (let i = 0; i < 55; i++) {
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
              sequence: i + 3,
              lane: "effect",
            }),
          );
        }
        return ids;
      });
      expect(await processOutbox(ctx)).toMatchObject({
        processed: 50,
        failed: 0,
        pending: 5,
      });
      await ctx.t.finishAllScheduledFunctions(() => {
        vi.runAllTimers();
      });
      const bulkRows = await Promise.all(
        bulkIds.map((id) => getEvent(ctx, id)),
      );
      expect(bulkRows.every((r) => (r?.consumedAt ?? 0) > 0)).toBe(true);

      const failingId = await seedEvent(ctx, {
        organizationId: shop.organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.statusChanged",
        payload: JSON.stringify({ bookingId }),
        sequence: 58,
        lane: "effect",
      });
      await processOutbox(ctx);
      expect((await getEvent(ctx, failingId))?.attempts).toBe(1);

      await ctx.t.finishAllScheduledFunctions(() => {
        vi.runAllTimers();
      });
      const deadRow = await getEvent(ctx, failingId);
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
      const requeuedFinal = await getEvent(ctx, failingId);
      expect(requeuedFinal?.consumedAt).toBeGreaterThan(0);
      expect(requeuedFinal?.attempts).toBe(1);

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
      expect(await processOutbox(ctx, { limit: 1, now })).toMatchObject({
        processed: 0,
        failed: 0,
        pending: 1,
      });
      await ctx.t.finishAllScheduledFunctions(() => {
        vi.advanceTimersByTime(5_000);
      });
      expect(
        (await getEvent(ctx, secondBlockedId))?.nextAttemptAt,
      ).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
