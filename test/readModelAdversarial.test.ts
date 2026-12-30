import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  isDeadLetteredDomainEvent,
  listDomainEventFailureProjectionForOrg,
} from "../convex/outbox/service/read";
import {
  addMember,
  DAY_MS,
  HOUR_MS,
  insertBooking,
  insertEventType,
  insertOrg,
  insertPriceBook,
} from "./fixtures";
import { setupUsers, type TestActor } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type DbCtx = Parameters<Parameters<Ctx["t"]["run"]>[0]>[0];

async function labOrg(ctx: Ctx, name: string, slug: string) {
  const org = await insertOrg(ctx, { name, slug });
  await addMember(ctx, org, ctx.makerId, "owner");
  return org;
}

const insertResource = (
  c: DbCtx,
  organizationId: Id<"organizations">,
  name: string,
  overrides: Partial<{
    category: string;
    type: string;
    moderationStatus: "clean";
  }> = {},
) =>
  c.db.insert("catalogResources", {
    organizationId,
    name,
    category: overrides.category ?? "room",
    type: overrides.type ?? "space",
    description: "cap fixture",
    status: "available",
    quantityTotal: 1,
    imageFileIds: [],
    ...(overrides.moderationStatus
      ? { moderationStatus: overrides.moderationStatus }
      : {}),
  });

const insertSeries = (
  c: DbCtx,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  firstStartTime: number,
) =>
  c.db.insert("eventSeries", {
    organizationId,
    eventTypeId,
    firstStartTime,
    firstEndTime: firstStartTime + HOUR_MS,
    mode: "single",
    status: "active",
  });

const insertOccurrence = (
  c: DbCtx,
  organizationId: Id<"organizations">,
  eventSeriesId: Id<"eventSeries">,
  eventTypeId: Id<"eventTypes">,
  startsAt: number,
  resourceIds: Id<"catalogResources">[] = [],
) =>
  c.db.insert("occurrences", {
    organizationId,
    eventSeriesId,
    eventTypeId,
    startsAt,
    endsAt: startsAt + HOUR_MS,
    capacity: 5,
    registeredCount: 0,
    status: "scheduled",
    resourceIds,
    materialIds: [],
  });

const insertLine = (
  c: DbCtx,
  organizationId: Id<"organizations">,
  bookingId: Id<"bookings">,
  resourceId: Id<"catalogResources">,
  startsAt: number,
  durationMinutes = 1,
) =>
  c.db.insert("bookingLines", {
    organizationId,
    bookingId,
    itemId: "ticket",
    description: "fixture line",
    startsAt,
    endsAt: startsAt + durationMinutes * 60_000,
    resourceId,
    quantity: 1,
    setupFeeCents: 0,
    timeCostCents: 0,
    materialCostCents: 0,
    lineTotalCents: 0,
    rateCents: 0,
    unitName: "unit",
    durationMinutes,
  });

const calBookings = (
  actor: TestActor,
  organizationId: Id<"organizations">,
  startTime: number,
  endTime: number,
  tab: "services" | "resources",
) =>
  actor.query(api.calendar.booking.getCalendarBookings, {
    organizationId,
    startTime,
    endTime,
    tab,
  });

describe("read-model adversarial contracts", () => {
  test("calendar resources tab bounds and marks truncated=true when one occurrence expands past the item cap", async () => {
    const ctx = await setupUsers();
    const org = await labOrg(
      ctx,
      "Calendar Placeholder Cap Lab",
      "calendar-placeholder-cap-lab",
    );
    const base = Date.now() + 2 * DAY_MS;
    const eventTypeId = await insertEventType(ctx, {
      organizationId: org,
      name: "Placeholder Workshop",
      slug: "placeholder-workshop",
    });
    const occId = await ctx.t.run(async (c) => {
      const seriesId = await insertSeries(c, org, eventTypeId, base);
      const ids: Id<"catalogResources">[] = [];
      for (let i = 0; i < 1000; i += 1)
        ids.push(await insertResource(c, org, `Placeholder Resource ${i}`));
      return await insertOccurrence(c, org, seriesId, eventTypeId, base, ids);
    });

    const exact = await calBookings(
      ctx.tMaker,
      org,
      base - DAY_MS,
      base + DAY_MS,
      "resources",
    );
    expect(exact.items).toHaveLength(1000);
    expect(exact.truncated).toBe(false);
    expect(exact.items[0]).not.toHaveProperty("truncated");

    await ctx.t.run(async (c) => {
      const extraId = await insertResource(c, org, "Placeholder Resource 1000");
      const occ = await c.db.get("occurrences", occId);
      if (!occ) throw new Error("occurrence missing");
      await c.db.patch("occurrences", occId, {
        resourceIds: [...occ.resourceIds, extraId],
      });
    });
    const capped = await calBookings(
      ctx.tMaker,
      org,
      base - DAY_MS,
      base + DAY_MS,
      "resources",
    );
    expect(capped.items).toHaveLength(1000);
    expect(capped.truncated).toBe(true);
    expect(capped.items[0]).not.toHaveProperty("truncated");
  }, 60_000);

  test("calendar services tab bounds bookings plus placeholders with honest truncation instead of crashing", async () => {
    const ctx = await setupUsers();
    const org = await labOrg(
      ctx,
      "Calendar Services Cap Lab",
      "calendar-services-cap-lab",
    );
    const base = Date.now() + 2 * DAY_MS;
    const eventTypeId = await insertEventType(ctx, {
      organizationId: org,
      name: "Services Cap Workshop",
      slug: "services-cap-workshop",
    });
    await ctx.t.run(async (c) => {
      const seriesId = await insertSeries(c, org, eventTypeId, base);
      for (let i = 0; i < 501; i += 1) {
        const occId = await insertOccurrence(
          c,
          org,
          seriesId,
          eventTypeId,
          base + i * 1_000,
        );
        if (i < 500) {
          await c.db.insert("bookings", {
            organizationId: org,
            kind: "event",
            eventTypeId,
            occurrenceId: occId,
            participantProfileId: ctx.makerId,
            title: `Services Cap Booking ${i}`,
            description: "cap fixture",
            notes: "",
            status: "pending",
            totalCents: 0,
            totalPaidCents: 0,
            stockAllocated: false,
            moderationStatus: "clean",
          });
        }
      }
    });

    const res = await calBookings(
      ctx.tMaker,
      org,
      base - DAY_MS,
      base + DAY_MS,
      "services",
    );
    expect(res.items).toHaveLength(1000);
    expect(res.truncated).toBe(true);
    expect(res.items[0]).not.toHaveProperty("truncated");
  }, 60_000);

  test("calendar returns { items: [], truncated: true } when >1000 hidden/other-participant candidates yield zero visible items", async () => {
    const ctx = await setupUsers();
    const org = await labOrg(
      ctx,
      "Calendar Empty Truncated Lab",
      "calendar-empty-truncated-lab",
    );
    await addMember(ctx, org, ctx.harleyId, "member");
    const eventTypeId = await insertEventType(ctx, {
      organizationId: org,
      name: "Private Hidden Service",
      slug: "private-hidden-service",
      visibility: "private",
    });
    const bookingId = await insertBooking(ctx, {
      organizationId: org,
      kind: "event",
      eventTypeId,
      participantProfileId: ctx.makerId,
      title: "Other Participant Booking",
      totalCents: 0,
    });
    const base = Date.now() + 2 * DAY_MS;
    await ctx.t.run(async (c) => {
      const resourceId = await insertResource(c, org, "Hidden Machine", {
        category: "machine",
        type: "printer",
        moderationStatus: "clean",
      });
      for (let i = 0; i < 1_001; i += 1) {
        await insertLine(c, org, bookingId, resourceId, base + i * 1_000);
      }
    });

    for (const tab of ["services", "resources"] as const) {
      expect(
        await calBookings(ctx.tHarley, org, base - HOUR_MS, base + DAY_MS, tab),
      ).toEqual({
        items: [],
        truncated: true,
      });
    }
  }, 60_000);

  test("calendar frame succeeds with truncated=true when a price book exceeds 500 rows", async () => {
    const ctx = await setupUsers();
    const org = await labOrg(
      ctx,
      "Calendar Price Book Lab",
      "calendar-price-book-lab",
    );
    const priceBookId = await insertPriceBook(ctx, org, "Overflow Book");
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i += 1) {
        await c.db.insert("priceItems", {
          priceBookId,
          itemId: `item-${i}`,
          kind: "flat",
          amountCents: 100,
        });
      }
    });
    await insertEventType(ctx, {
      organizationId: org,
      name: "Overflow Workshop",
      slug: "overflow-workshop",
      priceBookId,
    });

    const frame = await ctx.tMaker.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId: org },
    );
    expect(frame.services).toHaveLength(1);
    expect(frame.services[0]).toMatchObject({
      name: "Overflow Workshop",
      serviceCategoryType: "WORKSHOP",
    });
    expect(frame.resources).toEqual([]);
    expect(frame.truncated).toBe(true);
  }, 60_000);

  test("reporting analytics throws on safe-integer money overflow instead of returning a rounded total", async () => {
    const ctx = await setupUsers();
    for (const [kind, count] of [
      ["payment", 3],
      ["refund", 2],
    ] as const) {
      const org = await labOrg(
        ctx,
        `Reporting Overflow ${kind}`,
        `reporting-overflow-${kind}s`,
      );
      const bookingId = await insertBooking(ctx, {
        organizationId: org,
        participantProfileId: ctx.makerId,
        title: "Overflow Booking",
        totalCents: 0,
      });
      await ctx.t.run(async (c) => {
        for (let i = 0; i < count; i += 1) {
          await c.db.insert("payments", {
            organizationId: org,
            bookingId,
            kind,
            amountCents: Number.MAX_SAFE_INTEGER,
            mode: "cash",
            reference: `MAX-${kind}-${i}`,
            status: "recorded",
            proofFileIds: [],
            recordedBy: ctx.makerId,
          });
        }
      });
      await expect(
        ctx.tMaker.query(api.reporting.exports.getOrgAnalyticsSummary, {
          organizationId: org,
        }),
      ).rejects.toThrow(/safe integer/);
    }
  }, 60_000);

  test("admin inbox delivery countsCapped has no exact-cap false positives", async () => {
    const ctx = await setupUsers();
    const org = await labOrg(ctx, "Inbox Exact Cap Lab", "inbox-exact-cap-lab");
    const now = Date.now();
    await ctx.t.run(async (c) => {
      const endpointId = await c.db.insert("webhookEndpoints", {
        organizationId: org,
        url: "https://example.com/hook",
        secret: "s".repeat(32),
        active: true,
        events: ["booking.created"],
      });
      for (let i = 0; i < 200; i += 1) {
        await c.db.insert("webhookDeliveries", {
          organizationId: org,
          endpointId,
          eventId: `exact-delivery-${i}`,
          eventType: "booking.created",
          payload: "{}",
          status: "delivered",
          attempts: 1,
          nextAttemptAt: now,
        });
        await c.db.insert("domainEvents", {
          organizationId: org,
          aggregateType: "booking",
          aggregateId: `exact-event-${i}`,
          eventType: "booking.created",
          payload: "{}",
          consumedAt: now,
          attempts: 1,
        });
      }
      for (let i = 0; i < 100; i += 1) {
        await c.db.insert("notifications", {
          organizationId: org,
          recipientProfileId: ctx.makerId,
          channel: "email",
          templateKey: "booking.created",
          eventType: "booking.created",
          subject: "Subject",
          body: "Body",
          payload: "{}",
          status: "deadLetter",
          idempotencyKey: `exact-dead-${i}`,
          fireAt: now,
          nextAttemptAt: now,
          attempts: 5,
          lastError: "dead",
        });
      }
    });

    const inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId: org,
    });
    expect(inbox.deliveryFailures.countsCapped).toBe(false);
    expect(inbox.deliveryFailures.domainEvents.count).toBe(0);
    expect(inbox.deliveryFailures.webhooks.count).toBe(0);
    expect(inbox.deliveryFailures.notifications.count).toBe(100);
    expect(inbox.deliveryFailures.notifications.recent).toHaveLength(5);
    expect(inbox.truncated.deliveryFailures).toBe(true);
  }, 60_000);

  test("dead-letter predicate is consistent between read projection and requeue", async () => {
    const malformed = {
      deadLetteredAt: 123,
      consumedAt: 0,
      attempts: 5,
      lastError: "looks dead but never consumed",
    };
    expect(isDeadLetteredDomainEvent(malformed)).toBe(false);
    expect(isDeadLetteredDomainEvent({ ...malformed, consumedAt: 100 })).toBe(
      true,
    );
    expect(
      isDeadLetteredDomainEvent({
        consumedAt: 100,
        attempts: 5,
        lastError: "legacy dead",
      }),
    ).toBe(true);
    expect(
      isDeadLetteredDomainEvent({
        consumedAt: 0,
        attempts: 5,
        lastError: "still retrying",
      }),
    ).toBe(false);

    const ctx = await setupUsers();
    const org = await labOrg(
      ctx,
      "Dead Letter Consistency Lab",
      "dead-letter-consistency-lab",
    );
    const now = Date.now();
    const insertEvent = (
      eventType: string,
      consumedAt: number,
      lastError: string,
    ) =>
      ctx.t.run((c) =>
        c.db.insert("domainEvents", {
          organizationId: org,
          aggregateType: "booking",
          aggregateId: eventType,
          eventType,
          payload: "{}",
          consumedAt,
          attempts: 5,
          deadLetteredAt: now,
          lastError,
        }),
      );
    const malformedId = await insertEvent(
      "malformed.dead",
      0,
      "looks dead but never consumed",
    );
    const genuineId = await insertEvent("genuine.dead", now, "genuinely dead");

    const proj = await ctx.t.run((c) =>
      listDomainEventFailureProjectionForOrg(c, {
        organizationId: org,
        scanLimit: 10,
        recentLimit: 10,
      }),
    );
    const ids = proj.items.map((r) => r.eventId);
    expect(ids).toContain(genuineId);
    expect(ids).not.toContain(malformedId);

    await expect(
      ctx.tMaker.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
        eventId: malformedId,
      }),
    ).rejects.toThrow(/Domain event is not dead-lettered/);
    expect(
      await ctx.tMaker.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
        eventId: genuineId,
      }),
    ).toEqual({ eventId: genuineId, requeued: true });
  }, 60_000);

  test("public organization count agrees with list when 500 hidden types precede one visible", async () => {
    const ctx = await setupUsers();
    const org = await labOrg(ctx, "Discovery Count Lab", "discovery-count-lab");
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 500; i += 1) {
        await c.db.insert("eventTypes", {
          organizationId: org,
          name: `Hidden Public ${String(i).padStart(3, "0")}`,
          slug: `hidden-public-${i}`,
          description: "hidden",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "public",
          status: "active",
          moderationStatus: "pending",
        });
      }
    });
    await insertEventType(ctx, {
      organizationId: org,
      name: "Visible Last",
      slug: "visible-last",
      moderationStatus: "clean",
    });

    const orgDto = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "discovery-count-lab" },
    );
    expect(orgDto?.truncated).toBe(false);
    expect(orgDto?.publicEventTypeCount).toBe(1);

    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-count-lab" },
    );
    expect(listed.map((r) => r.slug)).toEqual(["visible-last"]);
    expect(listed).toHaveLength(orgDto?.publicEventTypeCount ?? -1);
  }, 60_000);

  test("public getBookedTimeSlots rejects cross-tenant and deleted resourceId before scanning bookingLines", async () => {
    const ctx = await setupUsers();
    const orgA = await labOrg(
      ctx,
      "Availability Tenant A",
      "availability-tenant-a",
    );
    const orgB = await labOrg(
      ctx,
      "Availability Tenant B",
      "availability-tenant-b",
    );
    const eventTypeA = await insertEventType(ctx, {
      organizationId: orgA,
      name: "Tenant A Service",
      slug: "tenant-a-service",
    });
    const eventTypeB = await insertEventType(ctx, {
      organizationId: orgB,
      name: "Tenant B Service",
      slug: "tenant-b-service",
    });
    const bookingB = await insertBooking(ctx, {
      organizationId: orgB,
      kind: "event",
      eventTypeId: eventTypeB,
      participantProfileId: ctx.makerId,
      title: "Tenant B Overflow Booking",
      totalCents: 0,
    });
    // Noon in Asia/Manila keeps every fixture line inside the requested day.
    const base =
      Math.floor((Date.now() + 2 * DAY_MS) / DAY_MS) * DAY_MS + 4 * HOUR_MS;
    const { resourceB, deletedResourceId } = await ctx.t.run(async (c) => {
      const resourceB = await insertResource(c, orgB, "Foreign Resource", {
        moderationStatus: "clean",
      });
      const deletedResourceId = await insertResource(
        c,
        orgA,
        "Deleted Resource",
      );
      await c.db.delete("catalogResources", deletedResourceId);
      for (let i = 0; i < 1_001; i += 1) {
        await insertLine(c, orgB, bookingB, resourceB, base + i * 1_000, 60);
      }
      return { resourceB, deletedResourceId };
    });

    for (const resourceId of [resourceB, deletedResourceId]) {
      await expect(
        ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
          orgSlug: "availability-tenant-a",
          eventTypeId: eventTypeA,
          date: base,
          resourceId,
        }),
      ).resolves.toEqual([]);
    }
  }, 60_000);
});
