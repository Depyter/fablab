import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { checkInCodeFor } from "../shared/checkin";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests, withEnv } from "./testEnv";

// Event/registration fixtures create benign text; moderation fail-closed
// behavior is exercised explicitly with withEnv below.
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
  role: "member" | "staff" = "member",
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

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
): Promise<{ id: Id<"userProfile">; t: ReturnType<Ctx["t"]["withIdentity"]> }> {
  const id = await ctx.t.run((c) =>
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

async function profileIdBySubject(
  ctx: Ctx,
  subject: string,
): Promise<Id<"userProfile">> {
  const id = await ctx.t.run(async (c) => {
    const p = await c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(ctx.t, subject)),
      )
      .first();
    return p?._id;
  });
  if (!id) throw new Error(`missing profile ${subject}`);
  return id;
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

async function createResource(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  quantityTotal = 1,
): Promise<Id<"catalogResources">> {
  const { resourceId } = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId,
      name,
      category: "room",
      type: "space",
      description: "x",
      quantityTotal,
    },
  );
  return resourceId as Id<"catalogResources">;
}

async function registrationsFor(ctx: Ctx, occurrenceId: Id<"occurrences">) {
  return ctx.t.run((c) =>
    c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrenceId),
      )
      .collect(),
  );
}

async function bookingLinesFor(ctx: Ctx, bookingId: Id<"bookings">) {
  return ctx.t.run((c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
      .collect(),
  );
}

describe("events review regressions", () => {
  test("reschedule validates moving linked booking line resources and rolls back on conflict", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Reschedule Capacity Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await addMember(ctx, organizationId, dana.id);
    const priceBookId = await createFlatBook(ctx, organizationId, "Flat Book");
    const resourceB = await createResource(
      ctx,
      organizationId,
      "Resource B",
      1,
    );
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Reschedule Workshop",
        slug: "reschedule-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const start = nextMonday9am();
    const newStart = start + 2 * DAY;
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
        resourceIds: [],
      },
    );
    const linked = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId,
        title: "Linked seat",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: start + HOUR,
            resourceId: resourceB,
          },
        ],
      },
    );
    await dana.t.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "event",
      eventTypeId,
      title: "Other booking at new window",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: newStart,
          endsAt: newStart + HOUR,
          resourceId: resourceB,
        },
      ],
    });

    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId,
        startsAt: newStart,
        endsAt: newStart + HOUR,
      }),
    ).rejects.toThrow(/over capacity/);
    const occurrenceAfter = await ctx.t.run((c) =>
      c.db.get("occurrences", occurrenceId),
    );
    expect(occurrenceAfter?.startsAt).toBe(start);
    const linesAfter = await bookingLinesFor(ctx, linked.bookingId);
    expect(linesAfter[0]).toMatchObject({
      startsAt: start,
      endsAt: start + HOUR,
    });
  });

  test("reschedule occurrence with its own resource-linked line counts once, moves eagerly, and blocks post-move bookings", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Own Resource Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const priceBookId = await createFlatBook(ctx, organizationId, "Own Book");
    const resourceB = await createResource(ctx, organizationId, "Own B", 1);
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Own Resource Workshop",
        slug: "own-resource-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const start = nextMonday9am();
    const newStart = start + DAY;
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
        resourceIds: [resourceB],
      },
    );
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId,
        title: "Own line seat",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: start + HOUR,
            resourceId: resourceB,
          },
        ],
      },
    );

    const moved = await ctx.tMaker.mutation(
      api.events.occurrences.updateOccurrence,
      {
        organizationId,
        occurrenceId,
        startsAt: newStart,
        endsAt: newStart + HOUR,
      },
    );
    expect(moved.changed).toBe(true);
    const lines = await bookingLinesFor(ctx, booking.bookingId);
    expect(lines[0]).toMatchObject({
      startsAt: newStart,
      endsAt: newStart + HOUR,
      durationMinutes: 60,
    });
    const occ = await ctx.t.run((c) => c.db.get("occurrences", occurrenceId));
    expect(occ?.originalStartsAt).toBe(start);

    // Eager move already occupies B at the new window before outbox runs.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Concurrent new-window booking",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: newStart,
            endsAt: newStart + HOUR,
            resourceId: resourceB,
          },
        ],
      }),
    ).rejects.toThrow(/over capacity/);

    const processed = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(processed.failed).toBe(0);
    const linesAfterOutbox = await bookingLinesFor(ctx, booking.bookingId);
    expect(linesAfterOutbox[0]).toMatchObject({
      startsAt: newStart,
      endsAt: newStart + HOUR,
    });

    // Removing the resource from the occurrence while moving the linked line
    // must still capacity-check the moving line's resource.
    const otherResourceStart = newStart + 2 * HOUR;
    const thirdStart = newStart + 4 * HOUR;
    await ctx.t.run((c) =>
      c.db.patch("occurrences", occurrenceId, {
        resourceIds: [resourceB],
        startsAt: otherResourceStart,
        endsAt: otherResourceStart + HOUR,
      }),
    );
    const movedLine = lines[0];
    if (!movedLine) throw new Error("missing moved line");
    await ctx.t.run(async (c) => {
      await c.db.patch("bookingLines", movedLine._id, {
        startsAt: otherResourceStart,
        endsAt: otherResourceStart + HOUR,
      });
    });
    // Another booking occupies B at thirdStart.
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "event",
      eventTypeId,
      title: "Third window booking",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: thirdStart,
          endsAt: thirdStart + HOUR,
          resourceId: resourceB,
        },
      ],
    });
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId,
        startsAt: thirdStart,
        endsAt: thirdStart + HOUR,
        resourceIds: [],
      }),
    ).rejects.toThrow(/over capacity/);

    // Same-window removal is allowed once the now-independent linked line fits.
    const removed = await ctx.tMaker.mutation(
      api.events.occurrences.updateOccurrence,
      {
        organizationId,
        occurrenceId,
        resourceIds: [],
      },
    );
    expect(removed.changed).toBe(true);
  });

  test("completeOccurrence cancels linked booking reminders and notifications", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Complete Cleanup Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const priceBookId = await createFlatBook(
      ctx,
      organizationId,
      "Complete Book",
    );
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Complete Workshop",
        slug: "complete-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId,
        title: "Reminder seat",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const scheduledReminders = await ctx.t.run((c) =>
      c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", booking.bookingId),
        )
        .collect(),
    );
    expect(scheduledReminders.some((r) => r.status === "scheduled")).toBe(true);
    const notification = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "occurrence.cancelled",
        eventType: "occurrence.cancelled",
        aggregateType: "occurrence",
        aggregateId: occurrenceId,
        payload: {
          eventTypeName: "Complete Workshop",
          startsAt: new Date(start).toISOString(),
        },
        idempotencyKey: "complete-stale-notification",
      },
    );

    await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
      organizationId,
      occurrenceId,
    });
    const remindersAfter = await ctx.t.run((c) =>
      c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", booking.bookingId),
        )
        .collect(),
    );
    expect(remindersAfter.some((r) => r.status === "scheduled")).toBe(false);
    expect(remindersAfter.every((r) => r.status === "cancelled")).toBe(true);
    const notificationAfter = await ctx.t.run((c) =>
      c.db.get("notifications", notification.notificationId),
    );
    expect(notificationAfter?.status).toBe("cancelled");
    const notificationCountBefore = (
      await ctx.t.run((c) => c.db.query("notifications").collect())
    ).length;
    await ctx.t.mutation(internal.notify.reminders.dispatchDueReminders, {
      now: start - 30 * 60_000,
      limit: 50,
    });
    const notificationCountAfter = (
      await ctx.t.run((c) => c.db.query("notifications").collect())
    ).length;
    expect(notificationCountAfter).toBe(notificationCountBefore);
    await flushScheduledFunctions(ctx.t);
  });

  test("booking-owned registrations reject public transfer/cancel/approve/reject and remain managed", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Booking Guard Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await addMember(ctx, organizationId, dana.id);
    const priceBookId = await createFlatBook(ctx, organizationId, "Guard Book");
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Booking Guard Workshop",
        slug: "booking-guard-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 1,
        priceBookId,
      },
    );
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId,
        title: "Managed seat",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const regs = await registrationsFor(ctx, occurrenceId);
    expect(regs).toHaveLength(1);
    const reg = regs[0];
    if (!reg) throw new Error("managed registration missing");
    const managed = /Registration is managed by a linked booking/;
    await expect(
      ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: reg._id,
        targetProfileId: dana.id,
      }),
    ).rejects.toThrow(managed);
    await expect(
      ctx.tHarley.mutation(api.events.registrations.cancelRegistration, {
        organizationId,
        registrationId: reg._id,
      }),
    ).rejects.toThrow(managed);
    await expect(
      ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
        organizationId,
        registrationId: reg._id,
      }),
    ).rejects.toThrow(managed);
    await expect(
      ctx.tMaker.mutation(api.events.registrations.rejectRegistration, {
        organizationId,
        registrationId: reg._id,
      }),
    ).rejects.toThrow(managed);
    const after = await registrationsFor(ctx, occurrenceId);
    expect(after).toHaveLength(1);
    expect(after[0]?.participantProfileId).toBe(harleyId);
    expect(after[0]?.status).toBe("registered");
    // Booking lifecycle remains usable and approves the linked seat.
    const approved = await ctx.tMaker.mutation(
      api.bookings.bookings.transitionBookingStatus,
      { organizationId, bookingId: booking.bookingId, to: "approved" },
    );
    expect(approved.registrationStatus).toBe("registered");
    expect((await registrationsFor(ctx, occurrenceId))[0]?.status).toBe(
      "registered",
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("approval-mode booking registration cannot be approved/rejected through public endpoints", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Approval Guard Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const priceBookId = await createFlatBook(
      ctx,
      organizationId,
      "Approval Book",
    );
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Approval Guard Workshop",
        slug: "approval-guard-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 2,
        priceBookId,
        registrationMode: "approval",
      },
    );
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId,
        eventTypeId,
        name: "Approval service booking",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        occurrenceId,
        booking: { startTime: start, endTime: start + HOUR },
      },
    );
    expect(created.registrationStatus).toBe("pendingApproval");
    const regs = await registrationsFor(ctx, occurrenceId);
    expect(regs[0]?.status).toBe("pendingApproval");
    const pendingReg = regs[0];
    if (!pendingReg) throw new Error("pending approval registration missing");
    const managed = /Registration is managed by a linked booking/;
    await expect(
      ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
        organizationId,
        registrationId: pendingReg._id,
      }),
    ).rejects.toThrow(managed);
    await expect(
      ctx.tMaker.mutation(api.events.registrations.rejectRegistration, {
        organizationId,
        registrationId: pendingReg._id,
      }),
    ).rejects.toThrow(managed);
    expect((await registrationsFor(ctx, occurrenceId))[0]?.status).toBe(
      "pendingApproval",
    );
    const approved = await ctx.tMaker.mutation(
      api.bookings.bookings.transitionBookingStatus,
      { organizationId, bookingId: created.bookingId, to: "approved" },
    );
    expect(approved.registrationStatus).toBe("registered");
    await flushScheduledFunctions(ctx.t);
  });

  test("waitlist promotion skips/cancels suspended or removed members and picks next eligible", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Waitlist Eligibility Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    const eve = await createExtraUser(
      ctx,
      "5",
      "Eve",
      "delivered+eve@resend.dev",
    );
    await addMember(ctx, organizationId, dana.id);
    await addMember(ctx, organizationId, eve.id);
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Waitlist Workshop",
        slug: "waitlist-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 1,
      },
    );
    const makeOccurrence = async (offsetDays: number) => {
      const start = nextMonday9am() + offsetDays * DAY;
      const { occurrenceId } = await ctx.tMaker.mutation(
        api.events.occurrences.createOccurrence,
        {
          organizationId,
          eventTypeId,
          startsAt: start,
          endsAt: start + HOUR,
        },
      );
      return occurrenceId;
    };
    // Scenario 1: suspended waitlisted user skipped, next eligible promoted.
    const occ1 = await makeOccurrence(0);
    const seat1 = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occ1 },
    );
    expect(seat1.status).toBe("registered");
    const danaWait1 = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occ1 },
    );
    const eveWait1 = await eve.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occ1 },
    );
    expect(danaWait1.status).toBe("waitlisted");
    expect(eveWait1.status).toBe("waitlisted");
    await ctx.t.run((c) =>
      c.db.patch("userProfile", dana.id, { accountStatus: "suspended" }),
    );
    const cancel1 = await ctx.tHarley.mutation(
      api.events.registrations.cancelRegistration,
      { organizationId, registrationId: seat1.registrationId },
    );
    expect(cancel1.promotedRegistrationId).toBe(eveWait1.registrationId);
    const regs1 = await registrationsFor(ctx, occ1);
    expect(regs1.find((r) => r._id === danaWait1.registrationId)?.status).toBe(
      "cancelled",
    );
    expect(regs1.find((r) => r._id === eveWait1.registrationId)?.status).toBe(
      "registered",
    );

    // Scenario 2: removed membership (or tombstoned account) skipped.
    await ctx.t.run((c) =>
      c.db.patch("userProfile", dana.id, { accountStatus: "active" }),
    );
    const occ2 = await makeOccurrence(1);
    const seat2 = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occ2 },
    );
    const danaWait2 = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occ2 },
    );
    const eveWait2 = await eve.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occ2 },
    );
    await ctx.t.run(async (c) => {
      const m = await c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", organizationId).eq("userProfileId", dana.id),
        )
        .first();
      if (!m) throw new Error("membership missing");
      await c.db.patch("memberships", m._id, { status: "suspended" });
    });
    const cancel2 = await ctx.tHarley.mutation(
      api.events.registrations.cancelRegistration,
      { organizationId, registrationId: seat2.registrationId },
    );
    expect(cancel2.promotedRegistrationId).toBe(eveWait2.registrationId);
    const regs2 = await registrationsFor(ctx, occ2);
    expect(regs2.find((r) => r._id === danaWait2.registrationId)?.status).toBe(
      "cancelled",
    );
    expect(regs2.find((r) => r._id === eveWait2.registrationId)?.status).toBe(
      "registered",
    );

    // Approval of an ineligible pending registration is rejected.
    await ctx.t.run(async (c) => {
      const m = await c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", organizationId).eq("userProfileId", dana.id),
        )
        .first();
      if (!m) throw new Error("membership missing");
      await c.db.patch("memberships", m._id, { status: "active" });
    });
    const { eventTypeId: approvalType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Eligibility Approval",
        slug: "eligibility-approval",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 2,
        registrationMode: "approval",
      },
    );
    const approvalStart = nextMonday9am() + 2 * DAY;
    const { occurrenceId: approvalOcc } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: approvalType,
        startsAt: approvalStart,
        endsAt: approvalStart + HOUR,
      },
    );
    const pending = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: approvalOcc },
    );
    expect(pending.status).toBe("pendingApproval");
    await ctx.t.run((c) =>
      c.db.patch("userProfile", dana.id, { accountDeletedAt: Date.now() }),
    );
    await expect(
      ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
        organizationId,
        registrationId: pending.registrationId,
      }),
    ).rejects.toThrow(/not an active member/);
    expect((await registrationsFor(ctx, approvalOcc))[0]?.status).toBe(
      "pendingApproval",
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("transferRegistration clears formResponses and blocks a started occurrence", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Transfer Review Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await addMember(ctx, organizationId, dana.id);
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Transfer Review Workshop",
        slug: "transfer-review-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        formFields: [{ key: "meal", label: "Meal", type: "text" }],
      },
    );
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const reg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      {
        organizationId,
        occurrenceId,
        formResponses: JSON.stringify({ meal: "veg" }),
      },
    );
    const before = await ctx.t.run((c) =>
      c.db.get("registrations", reg.registrationId),
    );
    expect(before?.formResponses).toContain("veg");
    const moved = await ctx.tHarley.mutation(
      api.events.registrations.transferRegistration,
      {
        organizationId,
        registrationId: reg.registrationId,
        targetProfileId: dana.id,
      },
    );
    expect(moved.status).toBe("registered");
    const after = await ctx.t.run((c) =>
      c.db.get("registrations", reg.registrationId),
    );
    expect(after?.participantProfileId).toBe(dana.id);
    expect(after?.formResponses).toBeUndefined();
    expect(after?.checkInCode).toBe(
      checkInCodeFor(reg.registrationId, dana.id),
    );

    const startedStart = nextMonday9am() + DAY;
    const { occurrenceId: startedOcc } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: startedStart,
        endsAt: startedStart + HOUR,
      },
    );
    const startedReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: startedOcc },
    );
    await ctx.t.run((c) =>
      c.db.patch("occurrences", startedOcc, {
        startsAt: Date.now() - 1000,
        endsAt: Date.now() + HOUR,
      }),
    );
    await expect(
      ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: startedReg.registrationId,
        targetProfileId: dana.id,
      }),
    ).rejects.toThrow(/already started/);
  });

  test("materializeOccurrences dedupes rescheduled slot, writes audit, is idempotent, and validates ranges/timestamps", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Materialize Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Daily Series",
        slug: "daily-series",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        recurrenceFreq: "daily",
        recurrenceInterval: 1,
        recurrenceCount: 3,
      },
    );
    const firstStart = nextMonday9am();
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + HOUR,
      },
    );
    const occurrencesBefore = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(occurrencesBefore).toHaveLength(3);
    expect(occurrencesBefore.map((o) => o.originalStartsAt)).toEqual(
      occurrencesBefore.map((o) => o.startsAt),
    );
    const first = occurrencesBefore[0];
    if (!first) throw new Error("first occurrence missing");
    const newStart = first.startsAt + DAY + 2 * HOUR;
    await ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
      organizationId,
      occurrenceId: first._id,
      startsAt: newStart,
      endsAt: newStart + HOUR,
    });
    const movedDoc = await ctx.t.run((c) => c.db.get("occurrences", first._id));
    expect(movedDoc?.startsAt).toBe(newStart);
    expect(movedDoc?.originalStartsAt).toBe(first.startsAt);

    const materialized = await ctx.tMaker.mutation(
      api.events.occurrences.materializeOccurrences,
      { organizationId, seriesId },
    );
    expect(materialized).toMatchObject({ inserted: 0, skipped: 3 });
    const occurrencesAfter = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(occurrencesAfter).toHaveLength(3);
    expect(occurrencesAfter.some((o) => o.startsAt === first.startsAt)).toBe(
      false,
    );
    const repeated = await ctx.tMaker.mutation(
      api.events.occurrences.materializeOccurrences,
      { organizationId, seriesId },
    );
    expect(repeated).toMatchObject({ inserted: 0, skipped: 3 });
    const audits = await ctx.t.run(async (c) =>
      (
        await c.db
          .query("auditEvents")
          .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
          .collect()
      ).filter((a) => a.action === "occurrence.materialized"),
    );
    expect(audits.length).toBeGreaterThanOrEqual(2);
    expect(audits[0]?.details).toContain(`eventType=${eventTypeId}`);
    expect(audits[0]?.details).toContain("inserted=0");
    expect(audits[0]?.details).toContain("skipped=3");

    await expect(
      ctx.tMaker.mutation(api.events.occurrences.materializeOccurrences, {
        organizationId,
        seriesId,
        rangeStart: 9e15,
      }),
    ).rejects.toThrow(/Date range|safe-integer/);
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.materializeOccurrences, {
        organizationId,
        seriesId,
        rangeStart: first.startsAt + DAY,
        rangeEndExclusive: first.startsAt,
      }),
    ).rejects.toThrow(/rangeStart must be before rangeEndExclusive/);

    const { eventTypeId: singleTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Single Timestamp",
        slug: "single-timestamp",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId: singleTypeId,
        startsAt: 9e15,
        endsAt: 9e15 + HOUR,
      }),
    ).rejects.toThrow(/Date range|safe-integer/);
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId: first._id,
        startsAt: 9e15,
        endsAt: 9e15 + HOUR,
      }),
    ).rejects.toThrow(/Date range|safe-integer/);
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.createEventSeries, {
        organizationId,
        eventTypeId,
        firstStartTime: 9e15,
        firstEndTime: 9e15 + HOUR,
      }),
    ).rejects.toThrow(/Date range|safe-integer/);
    await expect(
      ctx.tMaker.query(api.events.workshopEvents.listWorkshopEvents, {
        organizationId,
        startTime: 9e15,
      }),
    ).rejects.toThrow(/finite/);
  });

  test("formFields/fileTypes bounds + moderation texts hide pending updates fail-closed", async () => {
    await withEnv(
      { OPENAI_API_KEY: undefined, ALLOW_UNMODERATED_TEXT: undefined },
      async () => {
        const ctx = await setupUsers();
        const organizationId = await createOrg(ctx, "Form Moderation Lab");
        const harleyId = await profileIdBySubject(ctx, "1");
        await addMember(ctx, organizationId, harleyId);
        const { eventTypeId } = await ctx.tMaker.mutation(
          api.events.eventTypes.createEventType,
          {
            organizationId,
            name: "Form Mod Event",
            slug: "form-mod-event",
            description: "x",
            timeZone: "Asia/Manila",
            durationMinutes: 60,
            capacity: 5,
            formFields: [
              {
                key: "meal",
                label: "Meal",
                type: "select",
                options: ["veg", "meat"],
              },
            ],
            fileTypes: ["Images"],
          },
        );
        const tasks = async () =>
          ctx.t.run((c) =>
            c.db
              .query("moderationTasks")
              .withIndex("by_target_status", (q) =>
                q.eq("targetType", "eventType").eq("targetId", eventTypeId),
              )
              .collect(),
          );
        let taskRows = await tasks();
        expect(taskRows).toHaveLength(1);
        expect(taskRows[0]?.texts.join("\n")).toContain("Meal");
        expect(taskRows[0]?.texts.join("\n")).toContain("veg");
        expect(taskRows[0]?.texts.join("\n")).toContain("Images");
        const doc = await ctx.t.run((c) => c.db.get("eventTypes", eventTypeId));
        expect(doc?.moderationStatus).toBe("pending");
        expect(
          await ctx.tHarley.query(api.events.eventTypes.listEventTypes, {
            organizationId,
          }),
        ).toEqual([]);
        await expect(
          ctx.tHarley.query(api.events.eventTypes.getEventType, {
            organizationId,
            eventTypeId,
          }),
        ).rejects.toThrow(/not available/);
        const staffDoc = await ctx.tMaker.query(
          api.events.eventTypes.getEventType,
          { organizationId, eventTypeId },
        );
        expect(staffDoc.moderationStatus).toBe("pending");

        await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          formFields: [
            {
              key: "meal",
              label: "Dinner",
              type: "select",
              options: ["veg", "meat"],
            },
          ],
        });
        taskRows = await tasks();
        expect(taskRows).toHaveLength(2);
        expect(
          taskRows.find((t) => t.status === "pending")?.texts.join("\n"),
        ).toContain("Dinner");
        expect(
          await ctx.tHarley.query(api.events.eventTypes.listEventTypes, {
            organizationId,
          }),
        ).toEqual([]);
        await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          fileTypes: ["Docs"],
        });
        taskRows = await tasks();
        expect(taskRows).toHaveLength(3);
        expect(
          taskRows.find((t) => t.status === "pending")?.texts.join("\n"),
        ).toContain("Docs");

        const tooManyFields = Array.from({ length: 21 }, (_, i) => ({
          key: `field_${i}`,
          label: `Field ${i}`,
          type: "text" as const,
        }));
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
            organizationId,
            eventTypeId,
            formFields: tooManyFields,
          }),
        ).rejects.toThrow(/formFields/);
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
            organizationId,
            eventTypeId,
            formFields: [{ key: "x".repeat(65), label: "X", type: "text" }],
          }),
        ).rejects.toThrow(/formFields key/);
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
            organizationId,
            eventTypeId,
            formFields: [{ key: "bad key", label: "X", type: "text" }],
          }),
        ).rejects.toThrow(/formFields key/);
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
            organizationId,
            eventTypeId,
            formFields: [{ key: "ok", label: "x".repeat(201), type: "text" }],
          }),
        ).rejects.toThrow(/label/);
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
            organizationId,
            eventTypeId,
            formFields: [
              {
                key: "sel",
                label: "Sel",
                type: "select",
                options: Array.from({ length: 21 }, (_, i) => `o${i}`),
              },
            ],
          }),
        ).rejects.toThrow(/options/);
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
            organizationId,
            eventTypeId,
            formFields: [
              {
                key: "sel",
                label: "Sel",
                type: "select",
                options: ["x".repeat(101)],
              },
            ],
          }),
        ).rejects.toThrow(/options/);
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
            organizationId,
            eventTypeId,
            fileTypes: Array.from({ length: 21 }, (_, i) => `Type${i}`),
          }),
        ).rejects.toThrow(/fileTypes/);
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
            organizationId,
            eventTypeId,
            fileTypes: ["x".repeat(101)],
          }),
        ).rejects.toThrow(/fileType/);
      },
    );
  });

  test("workshopEvents includes direct registrations without double counting, scopes members, and hides pending resource names", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Workshop Review Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await addMember(ctx, organizationId, dana.id);
    const priceBookId = await createFlatBook(
      ctx,
      organizationId,
      "Workshop Book",
    );
    const resourceId = await createResource(
      ctx,
      organizationId,
      "Secret Kiln",
      2,
    );
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Secret Clay",
        category: "Material",
        unit: "kg",
        initialStockMilli: 5000,
      },
    );
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Workshop Review Pottery",
        slug: "workshop-review-pottery",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
        resourceIds: [resourceId],
        materialIds: [materialId],
      },
    );
    const booking = await dana.t.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "event",
      eventTypeId,
      occurrenceId,
      title: "Dana booking",
      description: "x",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
    });
    const directReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );

    const staffView = await ctx.tMaker.query(
      api.events.workshopEvents.listWorkshopEvents,
      { organizationId, status: "all" },
    );
    const staffEvent = staffView.upcoming.find(
      (e) => e.sessionId === occurrenceId,
    );
    if (!staffEvent) throw new Error("staff workshop event missing");
    expect(staffEvent.registrationCount).toBe(2);
    expect(staffEvent.statusBreakdown).toEqual({ pending: 1, registered: 1 });
    expect(staffEvent.attendees).toHaveLength(2);
    const staffDirect = staffEvent.attendees.find(
      (a) => a.registrationId === directReg.registrationId,
    );
    expect(staffDirect).toMatchObject({
      bookingId: null,
      projectId: null,
      userId: harleyId,
      status: "registered",
    });
    expect(
      staffEvent.attendees.filter((a) => a.bookingId === booking.bookingId),
    ).toHaveLength(1);
    expect(new Set(staffEvent.attendees.map((a) => a.userId)).size).toBe(2);

    const memberView = await ctx.tHarley.query(
      api.events.workshopEvents.listWorkshopEvents,
      { organizationId, status: "all" },
    );
    const memberEvent = memberView.upcoming.find(
      (e) => e.sessionId === occurrenceId,
    );
    if (!memberEvent) throw new Error("member workshop event missing");
    expect(memberEvent.registrationCount).toBe(1);
    expect(memberEvent.statusBreakdown).toEqual({ registered: 1 });
    expect(memberEvent.attendees).toHaveLength(1);
    expect(memberEvent.attendees[0]).toMatchObject({
      registrationId: directReg.registrationId,
      userId: harleyId,
      email: "delivered+harley@resend.dev",
    });
    expect(JSON.stringify(memberEvent)).not.toContain(
      "delivered+dana@resend.dev",
    );

    // Pending resource/material moderation hides names from non-staff only.
    await ctx.t.run(async (c) => {
      await c.db.patch("catalogResources", resourceId, {
        moderationStatus: "pending",
      });
      await c.db.patch("catalogMaterials", materialId, {
        moderationStatus: "pending",
      });
    });
    const memberHidden = await ctx.tHarley.query(
      api.events.workshopEvents.listWorkshopEvents,
      { organizationId, status: "all" },
    );
    const hiddenEvent = memberHidden.upcoming.find(
      (e) => e.sessionId === occurrenceId,
    );
    if (!hiddenEvent) throw new Error("hidden member event missing");
    expect(hiddenEvent.resources).toEqual([]);
    expect(hiddenEvent.availableMaterials).toEqual([]);
    expect(JSON.stringify(hiddenEvent)).not.toContain("Secret Kiln");
    expect(JSON.stringify(hiddenEvent)).not.toContain("Secret Clay");
    const staffHidden = await ctx.tMaker.query(
      api.events.workshopEvents.listWorkshopEvents,
      { organizationId, status: "all" },
    );
    const staffVisible = staffHidden.upcoming.find(
      (e) => e.sessionId === occurrenceId,
    );
    expect(staffVisible?.resources).toEqual([
      { _id: resourceId, name: "Secret Kiln" },
    ]);
    expect(staffVisible?.availableMaterials).toEqual([
      { _id: materialId, name: "Secret Clay" },
    ]);
    await flushScheduledFunctions(ctx.t);
  });

  test("capacity floor uses live seated count; formResponses bounded; register rate-limited; legacy missing check-in code stays consistent", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Ops Review Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await addMember(ctx, organizationId, dana.id);
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Capacity Review",
        slug: "capacity-review",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 2,
      },
    );
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const regA = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );
    const regB = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );
    expect(regA.status).toBe("registered");
    expect(regB.status).toBe("registered");
    await ctx.t.run((c) =>
      c.db.patch("occurrences", occurrenceId, { registeredCount: 0 }),
    );
    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        capacity: 1,
      }),
    ).rejects.toThrow(/cannot be below current registrations \(2 seated\)/);
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId,
      eventTypeId,
      capacity: 2,
    });

    await expect(
      ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
        organizationId,
        occurrenceId,
        formResponses: JSON.stringify({ x: "y".repeat(10_001) }),
      }),
    ).rejects.toThrow(/at most 10000/);

    // Rate limit bucket registerForOccurrence (capacity 10) rejects spam.
    // Use distinct occurrences so every call before the limit succeeds (a
    // failed handler rolls back the transactional rate-limit update too).
    const spam = await createExtraUser(
      ctx,
      "7",
      "Spammer",
      "delivered+spammer@resend.dev",
    );
    await addMember(ctx, organizationId, spam.id);
    const spamOccurrences: Array<Id<"occurrences">> = [];
    for (let i = 0; i < 11; i++) {
      const occStart = start + (i + 1) * DAY;
      const { occurrenceId: spamOcc } = await ctx.tMaker.mutation(
        api.events.occurrences.createOccurrence,
        {
          organizationId,
          eventTypeId,
          startsAt: occStart,
          endsAt: occStart + HOUR,
        },
      );
      spamOccurrences.push(spamOcc);
    }
    let rateLimited = 0;
    for (const spamOcc of spamOccurrences) {
      try {
        await spam.t.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId: spamOcc,
        });
      } catch (error) {
        rateLimited++;
        expect(error instanceof Error ? error.message : String(error)).toMatch(
          /RateLimited|rate|limit/i,
        );
      }
    }
    expect(rateLimited).toBe(1);

    // Missing legacy checkInCode is exported blank, not as an unusable derived code.
    await ctx.t.run((c) =>
      c.db.patch("registrations", regA.registrationId, {
        checkInCode: undefined,
      }),
    );
    const exported = await ctx.tMaker.query(
      api.events.registrations.exportOccurrenceCsv,
      { organizationId, occurrenceId },
    );
    const lines = exported.csv.trimEnd().split("\r\n");
    const harleyRow = lines.find((line) =>
      line.startsWith(`${regA.registrationId},`),
    );
    if (!harleyRow) throw new Error("Harley CSV row missing");
    expect(harleyRow).toContain(",registered,,");
    expect(harleyRow).not.toContain(
      checkInCodeFor(regA.registrationId, harleyId),
    );
    await expect(
      ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
        organizationId,
        code: checkInCodeFor(regA.registrationId, harleyId),
      }),
    ).rejects.toThrow(/not found/);
    await flushScheduledFunctions(ctx.t);
  });

  test("setEventTypeResources/Materials audit deduplicated link counts", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Join Audit Dedupe Lab");
    const resourceA = await createResource(ctx, organizationId, "Dedupe A");
    const resourceB = await createResource(ctx, organizationId, "Dedupe B");
    const { materialId: materialA } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Dedupe Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      },
    );
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Dedupe Audit Workshop",
        slug: "dedupe-audit-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [resourceA, resourceA, resourceB, resourceA],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId,
      materialIds: [materialA, materialA, materialA],
    });
    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    expect(
      audits.find(
        (row) =>
          row.action === "eventType.resourcesUpdated" &&
          row.targetId === eventTypeId,
      )?.details,
    ).toBe("resources=2");
    expect(
      audits.find(
        (row) =>
          row.action === "eventType.materialsUpdated" &&
          row.targetId === eventTypeId,
      )?.details,
    ).toBe("materials=1");
  });

  test("materializeOccurrences scales to 60 recurring occurrences with an attached resource under transactionLimits and detects conflicts", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Materialize 60 Scale Lab");
    const resourceId = await createResource(
      ctx,
      organizationId,
      "Shared Laser",
      1,
    );
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Weekly 60 Lab",
        slug: "weekly-60-lab",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 4,
        recurrenceFreq: "weekly",
        recurrenceInterval: 1,
        recurrenceCount: 60,
        byWeekday: [1],
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [resourceId],
    });

    const firstStart = nextMonday9am();
    const conflictWeekStart = firstStart + 9 * 7 * DAY;
    const { eventTypeId: blockerTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Conflict Blocker",
        slug: "conflict-blocker",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 2,
      },
    );
    const { occurrenceId: blockerOccId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: blockerTypeId,
        startsAt: conflictWeekStart,
        endsAt: conflictWeekStart + HOUR,
        resourceIds: [resourceId],
      },
    );

    const created = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + HOUR,
      },
    );
    expect(created.inserted).toBe(59);
    expect(created.skipped).toBe(1);
    expect(created.conflicts).toHaveLength(1);
    expect(created.conflicts[0]).toContain("over capacity");

    // Cancel the conflicting occurrence and materialize the missing slot.
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: blockerOccId,
    });
    const rematerialized = await ctx.tMaker.mutation(
      api.events.occurrences.materializeOccurrences,
      {
        organizationId,
        seriesId: created.seriesId,
      },
    );
    expect(rematerialized).toMatchObject({
      inserted: 1,
      skipped: 59,
      conflicts: [],
    });

    // Self-overlapping windows in the same batch (25h daily occurrence with
    // quantityTotal=1) must still be caught in memory.
    const { eventTypeId: overlapTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Self Overlap 25h",
        slug: "self-overlap-25h",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 25 * 60,
        capacity: 2,
        recurrenceFreq: "daily",
        recurrenceInterval: 1,
        recurrenceCount: 4,
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId: overlapTypeId,
      resourceIds: [resourceId],
    });
    const overlapStart = firstStart + 450 * DAY;
    const selfOverlap = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId: overlapTypeId,
        firstStartTime: overlapStart,
        firstEndTime: overlapStart + 25 * HOUR,
      },
    );
    // Day 1 (0..25h) inserts; Day 2 (24..49h) conflicts with Day 1; Day 3
    // (48..73h) inserts; Day 4 (72..97h) conflicts with Day 3.
    expect(selfOverlap.inserted).toBe(2);
    expect(selfOverlap.skipped).toBe(2);
    expect(selfOverlap.conflicts).toHaveLength(2);
    await flushScheduledFunctions(ctx.t);
  });

  test("updateOccurrence accounts for excess quantity and multiple linked moving lines on an owned resource", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(
      ctx,
      "Owned Resource Moving Excess Lab",
    );
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const dana = await createExtraUser(
      ctx,
      "p2-6-dana",
      "Dana Excess",
      "delivered+p2-6-dana@resend.dev",
    );
    await addMember(ctx, organizationId, dana.id);
    const priceBookId = await createFlatBook(
      ctx,
      organizationId,
      "Excess Book",
    );
    const resourceTwo = await createResource(
      ctx,
      organizationId,
      "Two Unit Mill",
      2,
    );
    const resourceOne = await createResource(
      ctx,
      organizationId,
      "One Unit Lathe",
      1,
    );
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Excess Quantity Workshop",
        slug: "excess-quantity-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const start = nextMonday9am();
    const newStart = start + 2 * DAY;

    // Case A: single linked moving line with quantity=2 on a 2-unit owned
    // resource (total 2 units), moved to a window already using 1 unit.
    const { occurrenceId: occA } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
        resourceIds: [resourceTwo],
      },
    );
    const bookingA = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId: occA,
        title: "Qty 2 booking",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: start + HOUR,
            resourceId: resourceTwo,
            quantity: 2,
          },
        ],
      },
    );
    await dana.t.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "event",
      eventTypeId,
      title: "Competing booking at newStart",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: newStart,
          endsAt: newStart + HOUR,
          resourceId: resourceTwo,
          quantity: 1,
        },
      ],
    });
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId: occA,
        startsAt: newStart,
        endsAt: newStart + HOUR,
      }),
    ).rejects.toThrow(/over capacity/);
    const linesA = await bookingLinesFor(ctx, bookingA.bookingId);
    expect(linesA[0]).toMatchObject({
      startsAt: start,
      endsAt: start + HOUR,
    });

    // Case B: two separate linked moving lines (qty=1 each) on a 1-unit owned resource.
    const startB = start + 4 * DAY;
    const newStartB = start + 5 * DAY;
    const { occurrenceId: occB } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: startB,
        endsAt: startB + HOUR,
        resourceIds: [resourceOne],
      },
    );
    const bookingB1 = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId: occB,
        title: "Line 1",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: startB,
            endsAt: startB + HOUR,
            resourceId: resourceOne,
            quantity: 1,
          },
        ],
      },
    );
    const bookingB2 = await dana.t.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId: occB,
        title: "Line 2",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: startB,
            endsAt: startB + HOUR,
            resourceId: resourceOne,
            quantity: 1,
          },
        ],
      },
    );
    // Regression: each booking absorbs the occurrence-owned unit independently;
    // two qty-1 bookings must not be mistaken for excess pool occupancy.
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId: occB,
        startsAt: newStartB,
        endsAt: newStartB + HOUR,
      }),
    ).resolves.toMatchObject({ changed: true });
    for (const bookingId of [bookingB1.bookingId, bookingB2.bookingId]) {
      const lines = await bookingLinesFor(ctx, bookingId);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        startsAt: newStartB,
        endsAt: newStartB + HOUR,
      });
    }
    await flushScheduledFunctions(ctx.t);
  });

  test("regression: empty-string formResponses is treated as absent (validates {} when configured, stores undefined otherwise)", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Empty Form Responses Lab");
    const harleyId = await profileIdBySubject(ctx, "1");
    await addMember(ctx, organizationId, harleyId);
    const start = nextMonday9am();

    const { eventTypeId: plainTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Plain Form Response Event",
        slug: "plain-form-response-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    const { occurrenceId: plainOccurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: plainTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const plain = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      {
        organizationId,
        occurrenceId: plainOccurrenceId,
        formResponses: "",
      },
    );
    const plainRow = await ctx.t.run((c) =>
      c.db.get("registrations", plain.registrationId),
    );
    expect(plainRow?.formResponses).toBeUndefined();

    const { eventTypeId: formTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Configured Form Response Event",
        slug: "configured-form-response-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        formFields: [{ key: "meal", label: "Meal", type: "text" }],
      },
    );
    const { occurrenceId: formOccurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: formTypeId,
        startsAt: start + DAY,
        endsAt: start + DAY + HOUR,
      },
    );
    const configured = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      {
        organizationId,
        occurrenceId: formOccurrenceId,
        formResponses: "",
      },
    );
    const configuredRow = await ctx.t.run((c) =>
      c.db.get("registrations", configured.registrationId),
    );
    expect(configuredRow?.formResponses).toBe("{}");
  });
});
