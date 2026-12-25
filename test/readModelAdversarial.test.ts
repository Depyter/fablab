// Adversarial read-model truncation/overflow contracts for calendar,
// reporting, admin inbox, outbox, and publishing discovery.
//
// Public rate-limiting residual (investigated, intentionally not faked):
// `convex/publishing/discovery.ts` endpoints use `publicQuery` (the plain
// Convex `query` in lib/authz) with no authenticated identity, and a Convex
// query/action ctx exposes no client IP or request headers. The
// `@convex-dev/rate-limiter` buckets in this repo are keyed by profile id in
// the authz wrappers, so there is no clean per-IP key available to a public
// query; a single global bucket would throttle all anonymous readers
// collectively (a self-inflicted denial of service). Until an HTTP/edge
// layer can supply a trustworthy client IP, the mitigation for public reads
// is the bounded scans + explicit `truncated` flags exercised below, and
// the residual unauthenticated-request-cost risk is accepted/documented here
// rather than papered over with a fake limiter.
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  isDeadLetteredDomainEvent,
  listDomainEventFailureProjectionForOrg,
} from "../convex/outbox/service/read";
import { setupUsers } from "./helper";

const HOUR = 3_600_000;
const DAY = 86_400_000;

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function insertOrg(
  ctx: Ctx,
  args: { name: string; slug: string },
): Promise<Id<"organizations">> {
  return await ctx.t.run(async (c) => {
    const organizationId = await c.db.insert("organizations", {
      name: args.name,
      slug: args.slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    });
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: ctx.makerId,
      role: "owner",
      status: "active",
    });
    return organizationId;
  });
}

async function insertEventType(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  args: {
    name: string;
    slug: string;
    moderationStatus?: "clean" | "pending";
    priceBookId?: Id<"priceBooks">;
  },
): Promise<Id<"eventTypes">> {
  return await ctx.t.run((c) =>
    c.db.insert("eventTypes", {
      organizationId,
      name: args.name,
      slug: args.slug,
      description: "adversarial fixture",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: "public",
      status: "active",
      moderationStatus: args.moderationStatus ?? "clean",
      ...(args.priceBookId ? { priceBookId: args.priceBookId } : {}),
    }),
  );
}

describe("read-model adversarial contracts", () => {
  test("calendar resources tab fails closed when one occurrence expands past the item cap", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, {
      name: "Calendar Placeholder Cap Lab",
      slug: "calendar-placeholder-cap-lab",
    });
    const base = Date.now() + 2 * DAY;
    await ctx.t.run(async (c) => {
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: org,
        name: "Placeholder Workshop",
        slug: "placeholder-workshop",
        description: "cap fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId: org,
        eventTypeId,
        firstStartTime: base,
        firstEndTime: base + HOUR,
        mode: "single",
        status: "active",
      });
      const resourceIds: Array<Id<"catalogResources">> = [];
      for (let index = 0; index < 1001; index += 1) {
        resourceIds.push(
          await c.db.insert("catalogResources", {
            organizationId: org,
            name: `Placeholder Resource ${index}`,
            category: "room",
            type: "space",
            description: "cap fixture",
            status: "available",
            quantityTotal: 1,
            imageFileIds: [],
          }),
        );
      }
      await c.db.insert("occurrences", {
        organizationId: org,
        eventSeriesId,
        eventTypeId,
        startsAt: base,
        endsAt: base + HOUR,
        capacity: 5,
        registeredCount: 0,
        status: "scheduled",
        resourceIds,
        materialIds: [],
      });
    });

    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: base - DAY,
        endTime: base + DAY,
        tab: "resources",
      }),
    ).rejects.toThrow(/Calendar range has too many items/);
  }, 60_000);

  test("calendar services tab counts bookings plus placeholders against the item cap", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, {
      name: "Calendar Services Cap Lab",
      slug: "calendar-services-cap-lab",
    });
    const base = Date.now() + 2 * DAY;
    await ctx.t.run(async (c) => {
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: org,
        name: "Services Cap Workshop",
        slug: "services-cap-workshop",
        description: "cap fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId: org,
        eventTypeId,
        firstStartTime: base,
        firstEndTime: base + HOUR,
        mode: "single",
        status: "active",
      });
      const occurrenceIds: Array<Id<"occurrences">> = [];
      for (let index = 0; index < 501; index += 1) {
        const startsAt = base + index * 1_000;
        occurrenceIds.push(
          await c.db.insert("occurrences", {
            organizationId: org,
            eventSeriesId,
            eventTypeId,
            startsAt,
            endsAt: startsAt + HOUR,
            capacity: 5,
            registeredCount: 0,
            status: "scheduled",
            resourceIds: [],
            materialIds: [],
          }),
        );
      }
      // 500 bookings + 501 staff placeholders = 1001 output items, while
      // every individual candidate scan stays under its own 1000 cap.
      for (let index = 0; index < 500; index += 1) {
        const occurrenceId = occurrenceIds[index];
        if (!occurrenceId) throw new Error("missing occurrence fixture");
        await c.db.insert("bookings", {
          organizationId: org,
          kind: "event",
          eventTypeId,
          occurrenceId,
          participantProfileId: ctx.makerId,
          title: `Services Cap Booking ${index}`,
          description: "cap fixture",
          notes: "",
          status: "pending",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
          moderationStatus: "clean",
        });
      }
    });

    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: base - DAY,
        endTime: base + DAY,
        tab: "services",
      }),
    ).rejects.toThrow(/Calendar range has too many items/);
  }, 60_000);

  test("calendar frame succeeds with truncated=true when a price book exceeds 500 rows", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, {
      name: "Calendar Price Book Lab",
      slug: "calendar-price-book-lab",
    });
    const priceBookId = await ctx.t.run(async (c) => {
      const bookId = await c.db.insert("priceBooks", {
        organizationId: org,
        name: "Overflow Book",
        currency: "PHP",
        version: 1,
        status: "active",
      });
      for (let index = 0; index < 501; index += 1) {
        await c.db.insert("priceItems", {
          priceBookId: bookId,
          itemId: `item-${index}`,
          kind: "flat",
          amountCents: 100,
        });
      }
      return bookId;
    });
    await insertEventType(ctx, org, {
      name: "Overflow Workshop",
      slug: "overflow-workshop",
      priceBookId,
    });

    const frame = await ctx.tMaker.query(
      api.calendar.booking.getCalendarFrame,
      {
        organizationId: org,
      },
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
    const seedMaxPayments = async (
      slug: string,
      kind: "payment" | "refund",
      count: number,
    ): Promise<Id<"organizations">> => {
      const org = await insertOrg(ctx, {
        name: `Reporting Overflow ${kind}`,
        slug,
      });
      await ctx.t.run(async (c) => {
        const bookingId = await c.db.insert("bookings", {
          organizationId: org,
          kind: "service_job",
          participantProfileId: ctx.makerId,
          title: "Overflow Booking",
          description: "overflow fixture",
          notes: "",
          status: "pending",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
          moderationStatus: "clean",
        });
        for (let index = 0; index < count; index += 1) {
          await c.db.insert("payments", {
            organizationId: org,
            bookingId,
            kind,
            amountCents: Number.MAX_SAFE_INTEGER,
            mode: "cash",
            reference: `MAX-${kind}-${index}`,
            status: "recorded",
            proofFileIds: [],
            recordedBy: ctx.makerId,
          });
        }
      });
      return org;
    };

    const paymentOrg = await seedMaxPayments(
      "reporting-overflow-payments",
      "payment",
      3,
    );
    await expect(
      ctx.tMaker.query(api.reporting.exports.getOrgAnalyticsSummary, {
        organizationId: paymentOrg,
      }),
    ).rejects.toThrow(/safe integer/);

    const refundOrg = await seedMaxPayments(
      "reporting-overflow-refunds",
      "refund",
      2,
    );
    await expect(
      ctx.tMaker.query(api.reporting.exports.getOrgAnalyticsSummary, {
        organizationId: refundOrg,
      }),
    ).rejects.toThrow(/safe integer/);
  }, 60_000);

  test("admin inbox delivery countsCapped has no exact-cap false positives", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, {
      name: "Inbox Exact Cap Lab",
      slug: "inbox-exact-cap-lab",
    });
    const now = Date.now();
    await ctx.t.run(async (c) => {
      const endpointId = await c.db.insert("webhookEndpoints", {
        organizationId: org,
        url: "https://example.com/hook",
        secret: "s".repeat(32),
        active: true,
        events: ["booking.created"],
      });
      // Exactly the 200-row webhook scan cap, all delivered (no 201st row).
      for (let index = 0; index < 200; index += 1) {
        await c.db.insert("webhookDeliveries", {
          organizationId: org,
          endpointId,
          eventId: `exact-delivery-${index}`,
          eventType: "booking.created",
          payload: "{}",
          status: "delivered",
          attempts: 1,
          nextAttemptAt: now,
        });
      }
      // Exactly the 100-row notification dead-letter scan cap.
      for (let index = 0; index < 100; index += 1) {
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
          idempotencyKey: `exact-dead-${index}`,
          fireAt: now,
          nextAttemptAt: now,
          attempts: 5,
          lastError: "dead",
        });
      }
      // Exactly the 200-row domain-event scan cap, none dead-lettered.
      for (let index = 0; index < 200; index += 1) {
        await c.db.insert("domainEvents", {
          organizationId: org,
          aggregateType: "booking",
          aggregateId: `exact-event-${index}`,
          eventType: "booking.created",
          payload: "{}",
          consumedAt: now,
          attempts: 1,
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
    // Section truncation stays honest: the recent notification window cuts.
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
    const org = await insertOrg(ctx, {
      name: "Dead Letter Consistency Lab",
      slug: "dead-letter-consistency-lab",
    });
    const now = Date.now();
    const fixture = await ctx.t.run(async (c) => {
      const insertEvent = async (args: {
        eventType: string;
        consumedAt: number;
        attempts: number;
        deadLetteredAt?: number;
        lastError?: string;
      }) =>
        await c.db.insert("domainEvents", {
          organizationId: org,
          aggregateType: "booking",
          aggregateId: args.eventType,
          eventType: args.eventType,
          payload: "{}",
          consumedAt: args.consumedAt,
          attempts: args.attempts,
          ...(args.deadLetteredAt !== undefined
            ? { deadLetteredAt: args.deadLetteredAt }
            : {}),
          ...(args.lastError !== undefined
            ? { lastError: args.lastError }
            : {}),
        });
      const malformedId = await insertEvent({
        eventType: "malformed.dead",
        consumedAt: 0,
        attempts: 5,
        deadLetteredAt: now,
        lastError: "looks dead but never consumed",
      });
      const genuineId = await insertEvent({
        eventType: "genuine.dead",
        consumedAt: now,
        attempts: 5,
        deadLetteredAt: now,
        lastError: "genuinely dead",
      });
      return { malformedId, genuineId };
    });

    const projection = await ctx.t.run((c) =>
      listDomainEventFailureProjectionForOrg(c, {
        organizationId: org,
        scanLimit: 10,
        recentLimit: 10,
      }),
    );
    const projectedIds = projection.items.map((row) => row.eventId);
    expect(projectedIds).toContain(fixture.genuineId);
    expect(projectedIds).not.toContain(fixture.malformedId);

    await expect(
      ctx.tMaker.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
        eventId: fixture.malformedId,
      }),
    ).rejects.toThrow(/Domain event is not dead-lettered/);

    const requeued = await ctx.tMaker.mutation(
      api.bookings.outbox.requeueDeadLetterEvent,
      { eventId: fixture.genuineId },
    );
    expect(requeued).toEqual({ eventId: fixture.genuineId, requeued: true });
  }, 60_000);

  test("public organization count agrees with list when 500 hidden types precede one visible", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, {
      name: "Discovery Count Lab",
      slug: "discovery-count-lab",
    });
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 500; index += 1) {
        await c.db.insert("eventTypes", {
          organizationId: org,
          name: `Hidden Public ${String(index).padStart(3, "0")}`,
          slug: `hidden-public-${index}`,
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
    await insertEventType(ctx, org, {
      name: "Visible Last",
      slug: "visible-last",
      moderationStatus: "clean",
    });

    const orgDto = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "discovery-count-lab" },
    );
    expect(orgDto?.truncated).toBe(true);
    expect(orgDto?.publicEventTypeCount).toBe(1);

    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-count-lab" },
    );
    expect(listed.map((row) => row.slug)).toEqual(["visible-last"]);
    expect(listed).toHaveLength(orgDto?.publicEventTypeCount ?? -1);
  }, 60_000);
});
