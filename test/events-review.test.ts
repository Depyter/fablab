import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { listFeedbackForOccurrencePage } from "../convex/events/service/feedback";
import { listOccurrenceDocsByOrgWindow } from "../convex/events/service/occurrences";
import {
  getMyRegistrationsPage,
  listRegistrationsForOccurrencePage,
} from "../convex/events/service/registrations";
import { checkInCodeFor } from "../shared/checkin";
import {
  addMember,
  createEventType,
  createExtraUser,
  createOrg,
  DAY_MS,
  HOUR_MS,
  nextMonday9am,
  profileIdBySubject,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers, type TestActor } from "./helper";
import { enableUnmoderatedTextForTests, withEnv } from "./testEnv";

enableUnmoderatedTextForTests();

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function setupLab(
  name: string,
  opts: { withDana?: boolean; withBook?: boolean } = {},
) {
  const ctx = await setupUsers();
  const organizationId = await createOrg(ctx, name);
  const harleyId = await profileIdBySubject(ctx, "1");
  await addMember(ctx, organizationId, harleyId);
  const dana = opts.withDana
    ? await createExtraUser(ctx, "4", "Dana", "delivered+dana@resend.dev")
    : undefined;
  if (dana) await addMember(ctx, organizationId, dana.id);
  const priceBookId = opts.withBook
    ? await createFlatBook(ctx, organizationId, `${name} Book`)
    : undefined;
  return { ctx, organizationId, harleyId, dana, priceBookId };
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

async function createOcc(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  startsAt: number,
  extra: {
    endsAt?: number;
    resourceIds?: Array<Id<"catalogResources">>;
    materialIds?: Array<Id<"catalogMaterials">>;
  } = {},
) {
  const { occurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId,
      eventTypeId,
      startsAt,
      endsAt: extra.endsAt ?? startsAt + HOUR_MS,
      ...(extra.resourceIds ? { resourceIds: extra.resourceIds } : {}),
      ...(extra.materialIds ? { materialIds: extra.materialIds } : {}),
    },
  );
  return occurrenceId;
}

function bookTicket(
  actor: TestActor,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  startsAt: number,
  opts: {
    occurrenceId?: Id<"occurrences">;
    title?: string;
    resourceId?: Id<"catalogResources">;
    quantity?: number;
  } = {},
) {
  return actor.mutation(api.bookings.bookings.createBooking, {
    organizationId,
    kind: "event",
    eventTypeId,
    ...(opts.occurrenceId ? { occurrenceId: opts.occurrenceId } : {}),
    title: opts.title ?? "Ticket booking",
    description: "x",
    lines: [
      {
        itemId: "ticket",
        startsAt,
        endsAt: startsAt + HOUR_MS,
        ...(opts.resourceId ? { resourceId: opts.resourceId } : {}),
        ...(opts.quantity !== undefined ? { quantity: opts.quantity } : {}),
      },
    ],
  });
}

const registerOcc = (
  actor: TestActor,
  organizationId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
  formResponses?: string,
) =>
  actor.mutation(api.events.registrations.registerForOccurrence, {
    organizationId,
    occurrenceId,
    ...(formResponses !== undefined ? { formResponses } : {}),
  });

const registrationsFor = (ctx: Ctx, occurrenceId: Id<"occurrences">) =>
  ctx.t.run((c) =>
    c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrenceId),
      )
      .collect(),
  );

const bookingLinesFor = (ctx: Ctx, bookingId: Id<"bookings">) =>
  ctx.t.run((c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
      .collect(),
  );

describe("events review regressions", () => {
  test("reschedule validates moving linked booking line resources and rolls back on conflict", async () => {
    const { ctx, organizationId, dana, priceBookId } = await setupLab(
      "Reschedule Capacity Lab",
      { withDana: true, withBook: true },
    );
    if (!dana || !priceBookId) throw new Error("setup missing");
    const resourceB = await createResource(
      ctx,
      organizationId,
      "Resource B",
      1,
    );
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Reschedule Workshop",
      slug: "reschedule-workshop",
      priceBookId,
    });
    const start = nextMonday9am();
    const newStart = start + 2 * DAY_MS;
    const occurrenceId = await createOcc(
      ctx,
      organizationId,
      eventTypeId,
      start,
      {
        resourceIds: [],
      },
    );
    const linked = await bookTicket(
      ctx.tHarley,
      organizationId,
      eventTypeId,
      start,
      { occurrenceId, title: "Linked seat", resourceId: resourceB },
    );
    await bookTicket(dana.t, organizationId, eventTypeId, newStart, {
      title: "Other booking at new window",
      resourceId: resourceB,
    });

    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId,
        startsAt: newStart,
        endsAt: newStart + HOUR_MS,
      }),
    ).rejects.toThrow(/over capacity/);
    expect(
      (await ctx.t.run((c) => c.db.get("occurrences", occurrenceId)))?.startsAt,
    ).toBe(start);
    expect((await bookingLinesFor(ctx, linked.bookingId))[0]).toMatchObject({
      startsAt: start,
      endsAt: start + HOUR_MS,
    });
  });

  test("reschedule occurrence with its own resource-linked line counts once, moves eagerly, and blocks post-move bookings", async () => {
    const { ctx, organizationId, priceBookId } = await setupLab(
      "Own Resource Lab",
      { withBook: true },
    );
    if (!priceBookId) throw new Error("setup missing");
    const resourceB = await createResource(ctx, organizationId, "Own B", 1);
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Own Resource Workshop",
      slug: "own-resource-workshop",
      priceBookId,
    });
    const start = nextMonday9am();
    const newStart = start + DAY_MS;
    const occurrenceId = await createOcc(
      ctx,
      organizationId,
      eventTypeId,
      start,
      {
        resourceIds: [resourceB],
      },
    );
    const booking = await bookTicket(
      ctx.tHarley,
      organizationId,
      eventTypeId,
      start,
      { occurrenceId, title: "Own line seat", resourceId: resourceB },
    );

    const moved = await ctx.tMaker.mutation(
      api.events.occurrences.updateOccurrence,
      {
        organizationId,
        occurrenceId,
        startsAt: newStart,
        endsAt: newStart + HOUR_MS,
      },
    );
    expect(moved.changed).toBe(true);
    const lines = await bookingLinesFor(ctx, booking.bookingId);
    expect(lines[0]).toMatchObject({
      startsAt: newStart,
      endsAt: newStart + HOUR_MS,
      durationMinutes: 60,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("occurrences", occurrenceId)))
        ?.originalStartsAt,
    ).toBe(start);

    await expect(
      bookTicket(ctx.tHarley, organizationId, eventTypeId, newStart, {
        title: "Concurrent new-window booking",
        resourceId: resourceB,
      }),
    ).rejects.toThrow(/over capacity/);

    const processed = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(processed.failed).toBe(0);
    expect((await bookingLinesFor(ctx, booking.bookingId))[0]).toMatchObject({
      startsAt: newStart,
      endsAt: newStart + HOUR_MS,
    });

    const otherResourceStart = newStart + 2 * HOUR_MS;
    const thirdStart = newStart + 4 * HOUR_MS;
    const movedLine = lines[0];
    if (!movedLine) throw new Error("missing moved line");
    await ctx.t.run(async (c) => {
      await c.db.patch("occurrences", occurrenceId, {
        resourceIds: [resourceB],
        startsAt: otherResourceStart,
        endsAt: otherResourceStart + HOUR_MS,
      });
      await c.db.patch("bookingLines", movedLine._id, {
        startsAt: otherResourceStart,
        endsAt: otherResourceStart + HOUR_MS,
      });
    });
    await bookTicket(ctx.tHarley, organizationId, eventTypeId, thirdStart, {
      title: "Third window booking",
      resourceId: resourceB,
    });
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId,
        startsAt: thirdStart,
        endsAt: thirdStart + HOUR_MS,
        resourceIds: [],
      }),
    ).rejects.toThrow(/over capacity/);

    expect(
      (
        await ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId,
          resourceIds: [],
        })
      ).changed,
    ).toBe(true);
  });

  test("completeOccurrence cancels linked booking reminders and notifications", async () => {
    const { ctx, organizationId, harleyId, priceBookId } = await setupLab(
      "Complete Cleanup Lab",
      { withBook: true },
    );
    if (!priceBookId) throw new Error("setup missing");
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Complete Workshop",
      slug: "complete-workshop",
      priceBookId,
    });
    const start = nextMonday9am();
    const occurrenceId = await createOcc(
      ctx,
      organizationId,
      eventTypeId,
      start,
    );
    const booking = await bookTicket(
      ctx.tHarley,
      organizationId,
      eventTypeId,
      start,
      { occurrenceId, title: "Reminder seat" },
    );
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const remindersByBooking = () =>
      ctx.t.run((c) =>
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
    expect(
      (await remindersByBooking()).some((r) => r.status === "scheduled"),
    ).toBe(true);
    const notification = await ctx.t.run(async (c) => ({
      notificationId: await c.db.insert("notifications", {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "occurrence.cancelled",
        eventType: "occurrence.cancelled",
        aggregateType: "occurrence",
        aggregateId: occurrenceId,
        subject: "Occurrence cancelled",
        body: "The occurrence was cancelled.",
        payload: JSON.stringify({
          eventTypeName: "Complete Workshop",
          startsAt: new Date(start).toISOString(),
        }),
        status: "pending",
        idempotencyKey: "complete-stale-notification",
        fireAt: start,
        nextAttemptAt: start,
        attempts: 0,
      }),
    }));

    await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
      organizationId,
      occurrenceId,
    });
    const remindersAfter = await remindersByBooking();
    expect(remindersAfter.some((r) => r.status === "scheduled")).toBe(false);
    expect(remindersAfter.every((r) => r.status === "cancelled")).toBe(true);
    expect(
      (
        await ctx.t.run((c) =>
          c.db.get("notifications", notification.notificationId),
        )
      )?.status,
    ).toBe("cancelled");

    const countBefore = (
      await ctx.t.run((c) => c.db.query("notifications").collect())
    ).length;
    for (const reminder of remindersAfter) {
      expect(
        await ctx.t.mutation(internal.notify.reminders.fireReminder, {
          reminderId: reminder._id,
          now: start - 30 * 60_000,
        }),
      ).toEqual({ status: "skipped" });
    }
    expect(
      (await ctx.t.run((c) => c.db.query("notifications").collect())).length,
    ).toBe(countBefore);
    await flushScheduledFunctions(ctx.t);
  });

  test("booking-owned registrations reject public transfer/cancel/approve/reject and remain managed", async () => {
    const { ctx, organizationId, harleyId, dana, priceBookId } = await setupLab(
      "Booking Guard Lab",
      { withDana: true, withBook: true },
    );
    if (!dana || !priceBookId) throw new Error("setup missing");
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Booking Guard Workshop",
      slug: "booking-guard-workshop",
      capacity: 1,
      priceBookId,
    });
    const start = nextMonday9am();
    const occurrenceId = await createOcc(
      ctx,
      organizationId,
      eventTypeId,
      start,
    );
    const booking = await bookTicket(
      ctx.tHarley,
      organizationId,
      eventTypeId,
      start,
      { occurrenceId, title: "Managed seat" },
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
    const { ctx, organizationId, priceBookId } = await setupLab(
      "Approval Guard Lab",
      { withBook: true },
    );
    if (!priceBookId) throw new Error("setup missing");
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Approval Guard Workshop",
      slug: "approval-guard-workshop",
      capacity: 2,
      priceBookId,
      registrationMode: "approval",
    });
    const start = nextMonday9am();
    const occurrenceId = await createOcc(
      ctx,
      organizationId,
      eventTypeId,
      start,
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
        booking: { startTime: start, endTime: start + HOUR_MS },
      },
    );
    expect(created.registrationStatus).toBe("pendingApproval");
    const regs = await registrationsFor(ctx, occurrenceId);
    const pendingReg = regs[0];
    if (!pendingReg) throw new Error("pending approval registration missing");
    expect(pendingReg.status).toBe("pendingApproval");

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
    const { ctx, organizationId, dana } = await setupLab(
      "Waitlist Eligibility Lab",
      { withDana: true },
    );
    if (!dana) throw new Error("setup missing");
    const eve = await createExtraUser(
      ctx,
      "5",
      "Eve",
      "delivered+eve@resend.dev",
    );
    await addMember(ctx, organizationId, eve.id);
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Waitlist Workshop",
      slug: "waitlist-workshop",
      capacity: 1,
    });
    const makeOccurrence = (offsetDays: number) =>
      createOcc(
        ctx,
        organizationId,
        eventTypeId,
        nextMonday9am() + offsetDays * DAY_MS,
      );

    const occ1 = await makeOccurrence(0);
    const seat1 = await registerOcc(ctx.tHarley, organizationId, occ1);
    expect(seat1.status).toBe("registered");
    const danaWait1 = await registerOcc(dana.t, organizationId, occ1);
    const eveWait1 = await registerOcc(eve.t, organizationId, occ1);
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

    await ctx.t.run((c) =>
      c.db.patch("userProfile", dana.id, { accountStatus: "active" }),
    );
    const occ2 = await makeOccurrence(1);
    const seat2 = await registerOcc(ctx.tHarley, organizationId, occ2);
    const danaWait2 = await registerOcc(dana.t, organizationId, occ2);
    const eveWait2 = await registerOcc(eve.t, organizationId, occ2);
    const setDanaMembership = (status: "active" | "suspended") =>
      ctx.t.run(async (c) => {
        const m = await c.db
          .query("memberships")
          .withIndex("by_org_user", (q) =>
            q.eq("organizationId", organizationId).eq("userProfileId", dana.id),
          )
          .first();
        if (!m) throw new Error("membership missing");
        await c.db.patch("memberships", m._id, { status });
      });
    await setDanaMembership("suspended");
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

    await setDanaMembership("active");
    const approvalType = await createEventType(ctx, {
      organizationId,
      name: "Eligibility Approval",
      slug: "eligibility-approval",
      capacity: 2,
      registrationMode: "approval",
    });
    const approvalOcc = await createOcc(
      ctx,
      organizationId,
      approvalType,
      nextMonday9am() + 2 * DAY_MS,
    );
    const pending = await registerOcc(dana.t, organizationId, approvalOcc);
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
    const { ctx, organizationId, dana } = await setupLab(
      "Transfer Review Lab",
      { withDana: true },
    );
    if (!dana) throw new Error("setup missing");
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Transfer Review Workshop",
      slug: "transfer-review-workshop",
      formFields: [{ key: "meal", label: "Meal", type: "text" }],
    });
    const start = nextMonday9am();
    const occurrenceId = await createOcc(
      ctx,
      organizationId,
      eventTypeId,
      start,
    );
    const reg = await registerOcc(
      ctx.tHarley,
      organizationId,
      occurrenceId,
      JSON.stringify({ meal: "veg" }),
    );
    expect(
      (await ctx.t.run((c) => c.db.get("registrations", reg.registrationId)))
        ?.formResponses,
    ).toContain("veg");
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

    const startedOcc = await createOcc(
      ctx,
      organizationId,
      eventTypeId,
      nextMonday9am() + DAY_MS,
    );
    const startedReg = await registerOcc(
      ctx.tHarley,
      organizationId,
      startedOcc,
    );
    await ctx.t.run((c) =>
      c.db.patch("occurrences", startedOcc, {
        startsAt: Date.now() - 1000,
        endsAt: Date.now() + HOUR_MS,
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
    const { ctx, organizationId } = await setupLab("Materialize Lab");
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Daily Series",
      slug: "daily-series",
      recurrenceFreq: "daily",
      recurrenceInterval: 1,
      recurrenceCount: 3,
    });
    const firstStart = nextMonday9am();
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + HOUR_MS,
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
    const newStart = first.startsAt + DAY_MS + 2 * HOUR_MS;
    await ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
      organizationId,
      occurrenceId: first._id,
      startsAt: newStart,
      endsAt: newStart + HOUR_MS,
    });
    expect(
      await ctx.t.run((c) => c.db.get("occurrences", first._id)),
    ).toMatchObject({
      startsAt: newStart,
      originalStartsAt: first.startsAt,
    });

    expect(
      await ctx.tMaker.mutation(api.events.occurrences.materializeOccurrences, {
        organizationId,
        seriesId,
      }),
    ).toMatchObject({ inserted: 0, skipped: 3 });
    const occurrencesAfter = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(occurrencesAfter).toHaveLength(3);
    expect(occurrencesAfter.some((o) => o.startsAt === first.startsAt)).toBe(
      false,
    );
    expect(
      await ctx.tMaker.mutation(api.events.occurrences.materializeOccurrences, {
        organizationId,
        seriesId,
      }),
    ).toMatchObject({ inserted: 0, skipped: 3 });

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
        rangeStart: first.startsAt + DAY_MS,
        rangeEndExclusive: first.startsAt,
      }),
    ).rejects.toThrow(/rangeStart must be before rangeEndExclusive/);

    const singleTypeId = await createEventType(ctx, {
      organizationId,
      name: "Single Timestamp",
      slug: "single-timestamp",
    });
    for (const call of [
      () =>
        ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
          organizationId,
          eventTypeId: singleTypeId,
          startsAt: 9e15,
          endsAt: 9e15 + HOUR_MS,
        }),
      () =>
        ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: first._id,
          startsAt: 9e15,
          endsAt: 9e15 + HOUR_MS,
        }),
      () =>
        ctx.tMaker.mutation(api.events.occurrences.createEventSeries, {
          organizationId,
          eventTypeId,
          firstStartTime: 9e15,
          firstEndTime: 9e15 + HOUR_MS,
        }),
    ]) {
      await expect(call()).rejects.toThrow(/Date range|safe-integer/);
    }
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
        const { ctx, organizationId } = await setupLab("Form Moderation Lab");
        const eventTypeId = await createEventType(ctx, {
          organizationId,
          name: "Form Mod Event",
          slug: "form-mod-event",
          formFields: [
            {
              key: "meal",
              label: "Meal",
              type: "select",
              options: ["veg", "meat"],
            },
          ],
          fileTypes: ["Images"],
        });
        const tasks = () =>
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
        const firstTexts = taskRows[0]?.texts.join("\n");
        expect(firstTexts).toContain("Meal");
        expect(firstTexts).toContain("veg");
        expect(firstTexts).toContain("Images");
        expect(
          (await ctx.t.run((c) => c.db.get("eventTypes", eventTypeId)))
            ?.moderationStatus,
        ).toBe("pending");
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
        expect(
          (
            await ctx.tMaker.query(api.events.eventTypes.getEventType, {
              organizationId,
              eventTypeId,
            })
          ).moderationStatus,
        ).toBe("pending");

        const updateType = (
          patch: Omit<
            Parameters<
              typeof ctx.tMaker.mutation<
                typeof api.events.eventTypes.updateEventType
              >
            >[1],
            "organizationId" | "eventTypeId"
          >,
        ) =>
          ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
            organizationId,
            eventTypeId,
            ...patch,
          });

        await updateType({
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

        await updateType({ fileTypes: ["Docs"] });
        taskRows = await tasks();
        expect(taskRows).toHaveLength(3);
        expect(
          taskRows.find((t) => t.status === "pending")?.texts.join("\n"),
        ).toContain("Docs");

        const invalidPatches: Array<
          [
            Omit<
              Parameters<
                typeof ctx.tMaker.mutation<
                  typeof api.events.eventTypes.updateEventType
                >
              >[1],
              "organizationId" | "eventTypeId"
            >,
            RegExp,
          ]
        > = [
          [
            {
              formFields: Array.from({ length: 21 }, (_, i) => ({
                key: `field_${i}`,
                label: `Field ${i}`,
                type: "text",
              })),
            },
            /formFields/,
          ],
          [
            { formFields: [{ key: "x".repeat(65), label: "X", type: "text" }] },
            /formFields key/,
          ],
          [
            { formFields: [{ key: "bad key", label: "X", type: "text" }] },
            /formFields key/,
          ],
          [
            {
              formFields: [{ key: "ok", label: "x".repeat(201), type: "text" }],
            },
            /label/,
          ],
          [
            {
              formFields: [
                {
                  key: "sel",
                  label: "Sel",
                  type: "select",
                  options: Array.from({ length: 21 }, (_, i) => `o${i}`),
                },
              ],
            },
            /options/,
          ],
          [
            {
              formFields: [
                {
                  key: "sel",
                  label: "Sel",
                  type: "select",
                  options: ["x".repeat(101)],
                },
              ],
            },
            /options/,
          ],
          [
            { fileTypes: Array.from({ length: 21 }, (_, i) => `Type${i}`) },
            /fileTypes/,
          ],
          [{ fileTypes: ["x".repeat(101)] }, /fileType/],
        ];
        for (const [patch, pattern] of invalidPatches) {
          await expect(updateType(patch)).rejects.toThrow(pattern);
        }
      },
    );
  });

  test("workshopEvents includes direct registrations without double counting, scopes members, and hides pending resource names", async () => {
    const { ctx, organizationId, harleyId, dana, priceBookId } = await setupLab(
      "Workshop Review Lab",
      { withDana: true, withBook: true },
    );
    if (!dana || !priceBookId) throw new Error("setup missing");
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
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Workshop Review Pottery",
      slug: "workshop-review-pottery",
      priceBookId,
    });
    const start = nextMonday9am();
    const occurrenceId = await createOcc(
      ctx,
      organizationId,
      eventTypeId,
      start,
      {
        resourceIds: [resourceId],
        materialIds: [materialId],
      },
    );
    const booking = await bookTicket(
      dana.t,
      organizationId,
      eventTypeId,
      start,
      {
        occurrenceId,
        title: "Dana booking",
      },
    );
    const directReg = await registerOcc(
      ctx.tHarley,
      organizationId,
      occurrenceId,
    );

    const listWorkshop = (actor: TestActor) =>
      actor
        .query(api.events.workshopEvents.listWorkshopEvents, {
          organizationId,
          status: "all",
        })
        .then((res) => res.upcoming.find((e) => e.sessionId === occurrenceId));

    const staffEvent = await listWorkshop(ctx.tMaker);
    if (!staffEvent) throw new Error("staff workshop event missing");
    expect(staffEvent.registrationCount).toBe(2);
    expect(staffEvent.statusBreakdown).toEqual({ pending: 1, registered: 1 });
    expect(staffEvent.attendees).toHaveLength(2);
    expect(
      staffEvent.attendees.find(
        (a) => a.registrationId === directReg.registrationId,
      ),
    ).toMatchObject({
      bookingId: null,
      projectId: null,
      userId: harleyId,
      status: "registered",
    });
    expect(
      staffEvent.attendees.filter((a) => a.bookingId === booking.bookingId),
    ).toHaveLength(1);
    expect(new Set(staffEvent.attendees.map((a) => a.userId)).size).toBe(2);

    const memberEvent = await listWorkshop(ctx.tHarley);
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

    await ctx.t.run(async (c) => {
      await c.db.patch("catalogResources", resourceId, {
        moderationStatus: "pending",
      });
      await c.db.patch("catalogMaterials", materialId, {
        moderationStatus: "pending",
      });
    });
    const hiddenEvent = await listWorkshop(ctx.tHarley);
    if (!hiddenEvent) throw new Error("hidden member event missing");
    expect(hiddenEvent.resources).toEqual([]);
    expect(hiddenEvent.availableMaterials).toEqual([]);
    expect(JSON.stringify(hiddenEvent)).not.toContain("Secret Kiln");
    expect(JSON.stringify(hiddenEvent)).not.toContain("Secret Clay");

    const staffVisible = await listWorkshop(ctx.tMaker);
    expect(staffVisible?.resources).toEqual([
      { _id: resourceId, name: "Secret Kiln" },
    ]);
    expect(staffVisible?.availableMaterials).toEqual([
      { _id: materialId, name: "Secret Clay" },
    ]);
    await flushScheduledFunctions(ctx.t);
  });

  test("capacity floor uses live seated count; formResponses bounded; register rate-limited; legacy missing check-in code stays consistent", async () => {
    const { ctx, organizationId, harleyId, dana } = await setupLab(
      "Ops Review Lab",
      { withDana: true },
    );
    if (!dana) throw new Error("setup missing");
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Capacity Review",
      slug: "capacity-review",
      capacity: 2,
    });
    const start = nextMonday9am();
    const occurrenceId = await createOcc(
      ctx,
      organizationId,
      eventTypeId,
      start,
    );
    const regA = await registerOcc(ctx.tHarley, organizationId, occurrenceId);
    const regB = await registerOcc(dana.t, organizationId, occurrenceId);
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
      registerOcc(
        ctx.tHarley,
        organizationId,
        occurrenceId,
        JSON.stringify({ x: "y".repeat(10_001) }),
      ),
    ).rejects.toThrow(/at most 10000/);

    const spam = await createExtraUser(
      ctx,
      "7",
      "Spammer",
      "delivered+spammer@resend.dev",
    );
    await addMember(ctx, organizationId, spam.id);
    const spamOccurrences: Array<Id<"occurrences">> = [];
    for (let i = 0; i < 11; i++) {
      spamOccurrences.push(
        await createOcc(
          ctx,
          organizationId,
          eventTypeId,
          start + (i + 1) * DAY_MS,
        ),
      );
    }
    let rateLimited = 0;
    for (const spamOcc of spamOccurrences) {
      try {
        await registerOcc(spam.t, organizationId, spamOcc);
      } catch (error) {
        rateLimited++;
        expect(error instanceof Error ? error.message : String(error)).toMatch(
          /RateLimited|rate|limit/i,
        );
      }
    }
    expect(rateLimited).toBe(1);

    await ctx.t.run((c) =>
      c.db.patch("registrations", regA.registrationId, {
        checkInCode: undefined,
      }),
    );
    const exported = await ctx.tMaker.query(
      api.events.registrations.exportOccurrenceCsv,
      { organizationId, occurrenceId },
    );
    const harleyRow = exported.csv
      .trimEnd()
      .split("\r\n")
      .find((line) => line.startsWith(`${regA.registrationId},`));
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
    const { ctx, organizationId } = await setupLab("Join Audit Dedupe Lab");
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
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Dedupe Audit Workshop",
      slug: "dedupe-audit-workshop",
    });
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
    const { ctx, organizationId } = await setupLab("Materialize 60 Scale Lab");
    const resourceId = await createResource(
      ctx,
      organizationId,
      "Shared Laser",
      1,
    );
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Weekly 60 Lab",
      slug: "weekly-60-lab",
      capacity: 4,
      recurrenceFreq: "weekly",
      recurrenceInterval: 1,
      recurrenceCount: 60,
      byWeekday: [1],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [resourceId],
    });

    const firstStart = nextMonday9am();
    const conflictWeekStart = firstStart + 9 * 7 * DAY_MS;
    const blockerTypeId = await createEventType(ctx, {
      organizationId,
      name: "Conflict Blocker",
      slug: "conflict-blocker",
      capacity: 2,
    });
    const blockerOccId = await createOcc(
      ctx,
      organizationId,
      blockerTypeId,
      conflictWeekStart,
      { resourceIds: [resourceId] },
    );

    const created = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: firstStart,
        firstEndTime: firstStart + HOUR_MS,
      },
    );
    expect(created.inserted).toBe(59);
    expect(created.skipped).toBe(1);
    expect(created.conflicts).toHaveLength(1);
    expect(created.conflicts[0]).toContain("over capacity");

    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: blockerOccId,
    });
    expect(
      await ctx.tMaker.mutation(api.events.occurrences.materializeOccurrences, {
        organizationId,
        seriesId: created.seriesId,
      }),
    ).toMatchObject({ inserted: 1, skipped: 59, conflicts: [] });

    const overlapTypeId = await createEventType(ctx, {
      organizationId,
      name: "Self Overlap 25h",
      slug: "self-overlap-25h",
      durationMinutes: 25 * 60,
      capacity: 2,
      recurrenceFreq: "daily",
      recurrenceInterval: 1,
      recurrenceCount: 4,
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId: overlapTypeId,
      resourceIds: [resourceId],
    });
    const overlapStart = firstStart + 450 * DAY_MS;
    const selfOverlap = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId: overlapTypeId,
        firstStartTime: overlapStart,
        firstEndTime: overlapStart + 25 * HOUR_MS,
      },
    );
    expect(selfOverlap.inserted).toBe(2);
    expect(selfOverlap.skipped).toBe(2);
    expect(selfOverlap.conflicts).toHaveLength(2);
    await flushScheduledFunctions(ctx.t);
  });

  test("updateOccurrence accounts for excess quantity and multiple linked moving lines on an owned resource", async () => {
    const { ctx, organizationId, priceBookId } = await setupLab(
      "Owned Resource Moving Excess Lab",
      { withBook: true },
    );
    if (!priceBookId) throw new Error("setup missing");
    const dana = await createExtraUser(
      ctx,
      "p2-6-dana",
      "Dana Excess",
      "delivered+p2-6-dana@resend.dev",
    );
    await addMember(ctx, organizationId, dana.id);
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
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Excess Quantity Workshop",
      slug: "excess-quantity-workshop",
      priceBookId,
    });
    const start = nextMonday9am();
    const newStart = start + 2 * DAY_MS;

    const occA = await createOcc(ctx, organizationId, eventTypeId, start, {
      resourceIds: [resourceTwo],
    });
    const bookingA = await bookTicket(
      ctx.tHarley,
      organizationId,
      eventTypeId,
      start,
      {
        occurrenceId: occA,
        title: "Qty 2 booking",
        resourceId: resourceTwo,
        quantity: 2,
      },
    );
    await bookTicket(dana.t, organizationId, eventTypeId, newStart, {
      title: "Competing booking at newStart",
      resourceId: resourceTwo,
      quantity: 1,
    });
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId: occA,
        startsAt: newStart,
        endsAt: newStart + HOUR_MS,
      }),
    ).rejects.toThrow(/over capacity/);
    expect((await bookingLinesFor(ctx, bookingA.bookingId))[0]).toMatchObject({
      startsAt: start,
      endsAt: start + HOUR_MS,
    });

    const startB = start + 4 * DAY_MS;
    const newStartB = start + 5 * DAY_MS;
    const occB = await createOcc(ctx, organizationId, eventTypeId, startB, {
      resourceIds: [resourceOne],
    });
    const bookingB1 = await bookTicket(
      ctx.tHarley,
      organizationId,
      eventTypeId,
      startB,
      {
        occurrenceId: occB,
        title: "Line 1",
        resourceId: resourceOne,
        quantity: 1,
      },
    );
    const bookingB2 = await bookTicket(
      dana.t,
      organizationId,
      eventTypeId,
      startB,
      {
        occurrenceId: occB,
        title: "Line 2",
        resourceId: resourceOne,
        quantity: 1,
      },
    );
    await expect(
      ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
        organizationId,
        occurrenceId: occB,
        startsAt: newStartB,
        endsAt: newStartB + HOUR_MS,
      }),
    ).resolves.toMatchObject({ changed: true });
    for (const bookingId of [bookingB1.bookingId, bookingB2.bookingId]) {
      const lines = await bookingLinesFor(ctx, bookingId);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        startsAt: newStartB,
        endsAt: newStartB + HOUR_MS,
      });
    }
    await flushScheduledFunctions(ctx.t);
  });

  test("regression: empty-string formResponses is treated as absent (validates {} when configured, stores undefined otherwise)", async () => {
    const { ctx, organizationId } = await setupLab("Empty Form Responses Lab");
    const start = nextMonday9am();

    const plainTypeId = await createEventType(ctx, {
      organizationId,
      name: "Plain Form Response Event",
      slug: "plain-form-response-event",
    });
    const plainOccurrenceId = await createOcc(
      ctx,
      organizationId,
      plainTypeId,
      start,
    );
    const plain = await registerOcc(
      ctx.tHarley,
      organizationId,
      plainOccurrenceId,
      "",
    );
    expect(
      (await ctx.t.run((c) => c.db.get("registrations", plain.registrationId)))
        ?.formResponses,
    ).toBeUndefined();

    const formTypeId = await createEventType(ctx, {
      organizationId,
      name: "Configured Form Response Event",
      slug: "configured-form-response-event",
      formFields: [{ key: "meal", label: "Meal", type: "text" }],
    });
    const formOccurrenceId = await createOcc(
      ctx,
      organizationId,
      formTypeId,
      start + DAY_MS,
    );
    const configured = await registerOcc(
      ctx.tHarley,
      organizationId,
      formOccurrenceId,
      "",
    );
    expect(
      (
        await ctx.t.run((c) =>
          c.db.get("registrations", configured.registrationId),
        )
      )?.formResponses,
    ).toBe("{}");
  });
});

describe("WS-I2 events cursor compatibility and fail-closed identity checks (T04-01/T04-03)", () => {
  test("legacy raw-float cursors resume occurrences, feedback, staff/participant registration, and myRegistrations pages", async () => {
    const { ctx, organizationId, harleyId } = await setupLab(
      "Legacy Events Cursor Lab",
    );
    const start = nextMonday9am();
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Legacy Cursor Event Type",
      slug: "legacy-cursor-event-type",
    });
    const firstOccurrenceId = await createOcc(
      ctx,
      organizationId,
      eventTypeId,
      start,
    );
    const secondOccurrenceId = await createOcc(
      ctx,
      organizationId,
      eventTypeId,
      start,
    );
    const seeded = await ctx.t.run(async (c) => {
      const firstOccurrence = await c.db.get("occurrences", firstOccurrenceId);
      const secondOccurrence = await c.db.get(
        "occurrences",
        secondOccurrenceId,
      );
      if (!firstOccurrence || !secondOccurrence) {
        throw new Error("missing occurrences");
      }
      const occDelta =
        secondOccurrence._creationTime - firstOccurrence._creationTime;
      const occCursorTime =
        firstOccurrence._creationTime + Math.min(occDelta / 2, 0.0005);
      expect(occDelta).toBeGreaterThan(0);
      expect(Number.isInteger(occCursorTime)).toBe(false);

      const registrationId = await c.db.insert("registrations", {
        organizationId,
        occurrenceId: firstOccurrenceId,
        eventTypeId,
        participantProfileId: harleyId,
        status: "registered",
      });
      const olderRegistration = await c.db.get("registrations", registrationId);
      const newerRegistrationId = await c.db.insert("registrations", {
        organizationId,
        occurrenceId: firstOccurrenceId,
        eventTypeId,
        participantProfileId: harleyId,
        status: "registered",
      });
      const newerRegistration = await c.db.get(
        "registrations",
        newerRegistrationId,
      );
      if (!olderRegistration || !newerRegistration) {
        throw new Error("missing registrations");
      }
      const regDelta =
        newerRegistration._creationTime - olderRegistration._creationTime;
      const regCursorTime =
        olderRegistration._creationTime + Math.min(regDelta / 2, 0.0005);
      expect(regDelta).toBeGreaterThan(0);
      expect(Number.isInteger(regCursorTime)).toBe(false);

      const olderRegistrationId = olderRegistration._id;
      const olderFeedbackId = await c.db.insert("eventFeedback", {
        organizationId,
        occurrenceId: firstOccurrenceId,
        registrationId: olderRegistrationId,
        participantProfileId: harleyId,
        rating: 4,
        comment: "older feedback",
      });
      const newerFeedbackId = await c.db.insert("eventFeedback", {
        organizationId,
        occurrenceId: firstOccurrenceId,
        registrationId: olderRegistrationId,
        participantProfileId: harleyId,
        rating: 5,
        comment: "newer feedback",
      });
      const olderFeedback = await c.db.get("eventFeedback", olderFeedbackId);
      const newerFeedback = await c.db.get("eventFeedback", newerFeedbackId);
      if (!olderFeedback || !newerFeedback) {
        throw new Error("missing feedback");
      }
      const feedbackDelta =
        newerFeedback._creationTime - olderFeedback._creationTime;
      const feedbackCursorTime =
        olderFeedback._creationTime + Math.min(feedbackDelta / 2, 0.0005);
      expect(feedbackDelta).toBeGreaterThan(0);
      expect(Number.isInteger(feedbackCursorTime)).toBe(false);

      return {
        firstOccurrence,
        secondOccurrence,
        occCursorTime,
        olderRegistrationId,
        newerRegistrationId,
        regCursorTime,
        olderFeedbackId,
        newerFeedbackId,
        newerFeedbackIdForCursor: newerFeedback._id,
        feedbackCursorTime,
      };
    });

    const occurrencePage = await ctx.t.run((c) =>
      listOccurrenceDocsByOrgWindow(c, {
        organizationId,
        rangeStart: start - HOUR_MS,
        rangeEndExclusive: start + 2 * HOUR_MS,
        limit: 1,
        cursor: JSON.stringify({
          startsAt: seeded.firstOccurrence.startsAt,
          creationTime: seeded.occCursorTime,
          id: seeded.firstOccurrence._id,
        }),
      }),
    );
    expect(occurrencePage.rows.map((row) => row._id)).toEqual([
      seeded.secondOccurrence._id,
    ]);

    const feedbackPage = await ctx.t.run((c) =>
      listFeedbackForOccurrencePage(c, {
        organizationId,
        occurrenceId: seeded.firstOccurrence._id,
        limit: 1,
        cursor: JSON.stringify({
          scope: "occurrenceFeedback",
          creationTime: seeded.feedbackCursorTime,
          id: seeded.newerFeedbackIdForCursor,
        }),
      }),
    );
    expect(feedbackPage.items.map((row) => row._id)).toEqual([
      seeded.olderFeedbackId,
    ]);

    const staffPage = await ctx.t.run((c) =>
      listRegistrationsForOccurrencePage(c, {
        organizationId,
        occurrenceId: seeded.firstOccurrence._id,
        viewerProfileId: harleyId,
        viewerIsStaff: true,
        limit: 1,
        cursor: JSON.stringify({
          scope: "staff",
          status: "registered",
          creationTime: seeded.regCursorTime,
          id: seeded.olderRegistrationId,
        }),
      }),
    );
    expect(staffPage.items.map((row) => row._id)).toEqual([
      seeded.newerRegistrationId,
    ]);

    const participantPage = await ctx.t.run((c) =>
      listRegistrationsForOccurrencePage(c, {
        organizationId,
        occurrenceId: seeded.firstOccurrence._id,
        viewerProfileId: harleyId,
        viewerIsStaff: false,
        limit: 1,
        cursor: JSON.stringify({
          scope: "participant",
          creationTime: seeded.regCursorTime,
          id: seeded.olderRegistrationId,
        }),
      }),
    );
    expect(participantPage.items.map((row) => row._id)).toEqual([
      seeded.newerRegistrationId,
    ]);

    const myRegistrationsPage = await ctx.t.run((c) =>
      getMyRegistrationsPage(c, {
        organizationId,
        participantProfileId: harleyId,
        limit: 1,
        cursor: JSON.stringify({
          scope: "myRegistrations",
          creationTime: seeded.regCursorTime,
          id: seeded.newerRegistrationId,
        }),
      }),
    );
    expect(myRegistrationsPage.items.map((row) => row._id)).toEqual([
      seeded.olderRegistrationId,
    ]);
    await flushScheduledFunctions(ctx.t);
  });

  test("occurrence, feedback, and registration decoders reject forged cursors and missing-normalizeId fakes with ConvexError", async () => {
    const { ctx, organizationId, harleyId } = await setupLab(
      "Fail Closed Events Cursor Lab",
    );
    const start = nextMonday9am();
    const eventTypeId = await createEventType(ctx, {
      organizationId,
      name: "Fail Closed Event Type",
      slug: "fail-closed-event-type",
    });
    const occurrenceId = await createOcc(
      ctx,
      organizationId,
      eventTypeId,
      start,
    );
    const missingCtx = { db: {} };
    const nullingCtx = {
      db: { normalizeId: () => null, get: async () => null },
    };
    const occurrenceCursor = JSON.stringify({
      startsAt: start,
      creationTime: 1,
      id: "forged-occurrence-id",
    });
    const feedbackCursor = JSON.stringify({
      scope: "occurrenceFeedback",
      creationTime: 1,
      id: "forged-feedback-id",
    });
    const staffCursor = JSON.stringify({
      scope: "staff",
      status: "registered",
      creationTime: 1,
      id: "forged-registration-id",
    });
    const participantCursor = JSON.stringify({
      scope: "participant",
      creationTime: 1,
      id: "forged-registration-id",
    });
    const myCursor = JSON.stringify({
      scope: "myRegistrations",
      creationTime: 1,
      id: "forged-registration-id",
    });

    await expect(
      listOccurrenceDocsByOrgWindow(
        missingCtx as unknown as Parameters<
          typeof listOccurrenceDocsByOrgWindow
        >[0],
        {
          organizationId,
          rangeStart: start - HOUR_MS,
          rangeEndExclusive: start + HOUR_MS,
          limit: 1,
          cursor: occurrenceCursor,
        },
      ),
    ).rejects.toThrow(/Invalid occurrence page cursor/);
    await expect(
      listFeedbackForOccurrencePage(
        missingCtx as unknown as Parameters<
          typeof listFeedbackForOccurrencePage
        >[0],
        {
          organizationId,
          occurrenceId,
          limit: 1,
          cursor: feedbackCursor,
        },
      ),
    ).rejects.toThrow(/Invalid feedback page cursor/);
    await expect(
      listRegistrationsForOccurrencePage(
        missingCtx as unknown as Parameters<
          typeof listRegistrationsForOccurrencePage
        >[0],
        {
          organizationId,
          occurrenceId,
          viewerProfileId: harleyId,
          viewerIsStaff: true,
          limit: 1,
          cursor: staffCursor,
        },
      ),
    ).rejects.toThrow(/Invalid registration page cursor/);
    await expect(
      listRegistrationsForOccurrencePage(
        missingCtx as unknown as Parameters<
          typeof listRegistrationsForOccurrencePage
        >[0],
        {
          organizationId,
          occurrenceId,
          viewerProfileId: harleyId,
          viewerIsStaff: false,
          limit: 1,
          cursor: participantCursor,
        },
      ),
    ).rejects.toThrow(/Invalid registration page cursor/);
    await expect(
      getMyRegistrationsPage(
        missingCtx as unknown as Parameters<typeof getMyRegistrationsPage>[0],
        {
          organizationId,
          participantProfileId: harleyId,
          limit: 1,
          cursor: myCursor,
        },
      ),
    ).rejects.toThrow(/Invalid participant registration page cursor/);

    await expect(
      listOccurrenceDocsByOrgWindow(
        nullingCtx as unknown as Parameters<
          typeof listOccurrenceDocsByOrgWindow
        >[0],
        {
          organizationId,
          rangeStart: start - HOUR_MS,
          rangeEndExclusive: start + HOUR_MS,
          limit: 1,
          cursor: occurrenceCursor,
        },
      ),
    ).rejects.toThrow(/Invalid occurrence page cursor/);
    await expect(
      listFeedbackForOccurrencePage(
        nullingCtx as unknown as Parameters<
          typeof listFeedbackForOccurrencePage
        >[0],
        {
          organizationId,
          occurrenceId,
          limit: 1,
          cursor: feedbackCursor,
        },
      ),
    ).rejects.toThrow(/Invalid feedback page cursor/);
    await expect(
      listRegistrationsForOccurrencePage(
        nullingCtx as unknown as Parameters<
          typeof listRegistrationsForOccurrencePage
        >[0],
        {
          organizationId,
          occurrenceId,
          viewerProfileId: harleyId,
          viewerIsStaff: true,
          limit: 1,
          cursor: staffCursor,
        },
      ),
    ).rejects.toThrow(/Invalid registration page cursor/);

    await expect(
      ctx.t.run((c) =>
        listRegistrationsForOccurrencePage(c, {
          organizationId,
          occurrenceId,
          viewerProfileId: harleyId,
          viewerIsStaff: true,
          limit: 1,
          cursor: JSON.stringify({
            scope: "staff",
            status: "registered",
            creationTime: 1,
            id: "forged-registration-id",
          }),
        }),
      ),
    ).rejects.toThrow(/Invalid registration page cursor/);
    await expect(
      ctx.t.run((c) =>
        getMyRegistrationsPage(c, {
          organizationId,
          participantProfileId: harleyId,
          limit: 1,
          cursor: myCursor,
        }),
      ),
    ).rejects.toThrow(/Invalid participant registration page cursor/);
    await flushScheduledFunctions(ctx.t);
  });
});
