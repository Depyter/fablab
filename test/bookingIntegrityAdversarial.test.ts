// Adversarial regression tests for two booking-integrity P1s:
//
// 1. Seat-sync ownership: `syncOccurrenceSeat`'s occurrence/participant
//    fallback must only adopt/cancel legacy (unlinked, `bookingId` undefined)
//    registrations. It must never cancel or adopt a registration explicitly
//    owned by a different booking (B1 cancelled -> B2 created R2 -> B1
//    reactivated and cancelled/reserved must leave R2 untouched).
// 2. Refund idempotency: replaying `refundPayment` with the same explicit
//    reference (or the same `clientRequestId`) must return the original
//    refund marked `deduplicated: true` instead of double-inserting a ledger
//    row, while reusing the key with a conflicting amount/payment is
//    rejected. Keyless calls with a repeated amount on the same payment are
//    rejected as accidental double-refunds; distinct amounts (or explicit
//    references) still create sequential partial refunds.
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Booking fixtures create benign text; moderation fail-closed behavior is
// covered separately.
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
type Actor = ReturnType<Ctx["t"]["withIdentity"]>;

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
  role: "staff" | "member",
): Promise<void> {
  await ctx.t.run(async (c) => {
    await c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status: "active",
    });
  });
}

async function createStaffUser(
  ctx: Ctx,
  suffix: string,
): Promise<{ id: Id<"userProfile">; t: Actor }> {
  const userId = `adv-dana-staff${suffix}`;
  const name = `Adv Dana Staff${suffix}`;
  const id = await ctx.t.run(async (c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email: `delivered+advdana${suffix}@resend.dev`,
      privileges: [],
      accountStatus: "active",
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: userId, name }) };
}

interface Shop {
  organizationId: Id<"organizations">;
  dana: { id: Id<"userProfile">; t: Actor };
  dana2: { id: Id<"userProfile">; t: Actor };
  dana3: { id: Id<"userProfile">; t: Actor };
  eventTypeId: Id<"eventTypes">;
  occurrenceId: Id<"occurrences">;
  startsAt: number;
}

async function setupShop(ctx: Ctx): Promise<Shop> {
  const organizationId = await createOrg(ctx, "Booking Integrity Lab");
  await addMember(ctx, organizationId, ctx.harleyId, "member");
  // Three staff actors so per-actor refundPayment rate-limit buckets do not
  // bleed across the many calls in the refund adversarial test.
  const dana = await createStaffUser(ctx, "");
  const dana2 = await createStaffUser(ctx, "2");
  const dana3 = await createStaffUser(ctx, "3");
  await addMember(ctx, organizationId, dana.id, "staff");
  await addMember(ctx, organizationId, dana2.id, "staff");
  await addMember(ctx, organizationId, dana3.id, "staff");

  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: "Adv Flat Book", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId,
    itemId: "ticket",
    kind: "flat",
    amountCents: 12_000,
  });
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Adv Workshop",
      slug: "adv-workshop",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId,
    },
  );
  const startsAt = nextMonday9am();
  const { occurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId,
      eventTypeId,
      startsAt,
      endsAt: startsAt + HOUR,
    },
  );
  return {
    organizationId,
    dana,
    dana2,
    dana3,
    eventTypeId,
    occurrenceId,
    startsAt,
  };
}

async function createScenarioOccurrence(
  ctx: Ctx,
  shop: Shop,
  startsAt: number,
): Promise<Id<"occurrences">> {
  const { occurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.eventTypeId,
      startsAt,
      endsAt: startsAt + HOUR,
    },
  );
  return occurrenceId;
}

async function createEventBooking(
  ctx: Ctx,
  shop: Shop,
  occurrenceId: Id<"occurrences">,
  startsAt: number,
  title: string,
): Promise<Id<"bookings">> {
  const created = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.eventTypeId,
      occurrenceId,
      title,
      description: "x",
      lines: [{ itemId: "ticket", startsAt, endsAt: startsAt + HOUR }],
    },
  );
  expect(created.registrationStatus).toBe("registered");
  return created.bookingId;
}

async function transition(
  ctx: Ctx,
  shop: Shop,
  bookingId: Id<"bookings">,
  to: "approved" | "pending" | "cancelled" | "completed",
) {
  return await ctx.tMaker.mutation(
    api.bookings.bookings.transitionBookingStatus,
    { organizationId: shop.organizationId, bookingId, to },
  );
}

async function registrationsForOccurrence(
  ctx: Ctx,
  occurrenceId: Id<"occurrences">,
): Promise<Array<Doc<"registrations">>> {
  const rows = await ctx.t.run(async (c) =>
    c.db
      .query("registrations")
      .withIndex("by_occurrence_participant", (q) =>
        q
          .eq("occurrenceId", occurrenceId)
          .eq("participantProfileId", ctx.harleyId),
      )
      .collect(),
  );
  return [...rows].sort(
    (a, b) => a._creationTime - b._creationTime || a._id.localeCompare(b._id),
  );
}

async function bookingDoc(
  ctx: Ctx,
  bookingId: Id<"bookings">,
): Promise<Doc<"bookings">> {
  const row = await ctx.t.run((c) => c.db.get("bookings", bookingId));
  if (!row) throw new Error("booking disappeared");
  return row;
}

async function paymentDoc(
  ctx: Ctx,
  paymentId: Id<"payments">,
): Promise<Doc<"payments">> {
  const row = await ctx.t.run((c) => c.db.get("payments", paymentId));
  if (!row) throw new Error("payment disappeared");
  return row;
}

async function paymentsForBooking(
  ctx: Ctx,
  bookingId: Id<"bookings">,
): Promise<Array<Doc<"payments">>> {
  const rows = await ctx.t.run(async (c) =>
    c.db
      .query("payments")
      .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
      .collect(),
  );
  return [...rows].sort(
    (a, b) => a._creationTime - b._creationTime || a._id.localeCompare(b._id),
  );
}

async function auditRefundedCount(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  refundId: Id<"payments">,
): Promise<number> {
  const rows = await ctx.t.run(async (c) =>
    c.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect(),
  );
  return rows.filter(
    (row) => row.action === "payment.refunded" && row.targetId === refundId,
  ).length;
}

describe("booking integrity adversarial regressions", () => {
  test("seat-sync fallback ownership: B1 reactivated/cancelled or reserved must not touch or adopt B2's registration R2", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx);

    const b1 = await createEventBooking(
      ctx,
      shop,
      shop.occurrenceId,
      shop.startsAt,
      "Adv seat B1",
    );
    await transition(ctx, shop, b1, "approved");
    let regs = await registrationsForOccurrence(ctx, shop.occurrenceId);
    const r1 = regs.find((row) => row.bookingId === b1);
    if (!r1) throw new Error("B1 registration missing");
    expect(r1.status).toBe("registered");

    // Cancel B1: its own registration R1 is released.
    await transition(ctx, shop, b1, "cancelled");
    regs = await registrationsForOccurrence(ctx, shop.occurrenceId);
    expect(
      (await ctx.t.run((c) => c.db.get("registrations", r1._id)))?.status,
    ).toBe("cancelled");

    // B2 for the same participant/occurrence reserves a fresh seat R2.
    const b2 = await createEventBooking(
      ctx,
      shop,
      shop.occurrenceId,
      shop.startsAt,
      "Adv seat B2",
    );
    await transition(ctx, shop, b2, "approved");
    regs = await registrationsForOccurrence(ctx, shop.occurrenceId);
    const r2 = regs.find((row) => row.bookingId === b2);
    if (!r2) throw new Error("B2 registration missing");
    expect(r2.status).toBe("registered");

    // Reactivate B1 (cancelled -> pending), then cancel it again. The
    // release fallback must not cancel R2, which B1 does not own.
    await transition(ctx, shop, b1, "pending");
    await transition(ctx, shop, b1, "cancelled");
    const r2AfterRelease = await ctx.t.run((c) =>
      c.db.get("registrations", r2._id),
    );
    expect(r2AfterRelease).toMatchObject({
      status: "registered",
      bookingId: b2,
    });
    expect((await bookingDoc(ctx, b2)).status).toBe("approved");
    expect(
      (await ctx.t.run((c) => c.db.get("occurrences", shop.occurrenceId)))
        ?.registeredCount,
    ).toBe(1);

    // Reactivate B1 again and try to reserve by approving it. Reserve must
    // fail closed instead of adopting/returning R2 as B1's seat.
    await transition(ctx, shop, b1, "pending");
    await expect(transition(ctx, shop, b1, "approved")).rejects.toThrow(
      /another booking/,
    );
    expect((await bookingDoc(ctx, b1)).status).toBe("pending");
    const r2AfterReserve = await ctx.t.run((c) =>
      c.db.get("registrations", r2._id),
    );
    expect(r2AfterReserve).toMatchObject({
      status: "registered",
      bookingId: b2,
    });
    regs = await registrationsForOccurrence(ctx, shop.occurrenceId);
    expect(regs).toHaveLength(2);
    expect(regs.find((row) => row._id === r1._id)?.status).toBe("cancelled");
    expect(
      (await ctx.t.run((c) => c.db.get("occurrences", shop.occurrenceId)))
        ?.registeredCount,
    ).toBe(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("seat-sync legacy adoption preserved: reserve still adopts a direct (unlinked) registration", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx);
    const startsAt = shop.startsAt + 2 * HOUR;
    const occurrenceId = await createScenarioOccurrence(ctx, shop, startsAt);

    const { bookingId } = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.eventTypeId,
        title: "Adv legacy booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt, endsAt: startsAt + HOUR }],
      },
    );
    await ctx.t.run((c) => c.db.patch("bookings", bookingId, { occurrenceId }));
    // Legacy row written before bookingId linkage: active but unlinked.
    const legacyRegistrationId = await ctx.t.run((c) =>
      c.db.insert("registrations", {
        organizationId: shop.organizationId,
        occurrenceId,
        eventTypeId: shop.eventTypeId,
        participantProfileId: ctx.harleyId,
        status: "registered",
      }),
    );

    const result = await transition(ctx, shop, bookingId, "approved");
    expect(result.registrationStatus).toBe("registered");
    const adopted = await ctx.t.run((c) =>
      c.db.get("registrations", legacyRegistrationId),
    );
    expect(adopted).toMatchObject({
      status: "registered",
      bookingId,
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("lifecycle post-transition seat check ownership: completed->approved must not borrow another booking's registration", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx);

    const b1 = await createEventBooking(
      ctx,
      shop,
      shop.occurrenceId,
      shop.startsAt,
      "Adv completed B1",
    );
    await transition(ctx, shop, b1, "approved");
    await transition(ctx, shop, b1, "completed");
    expect((await bookingDoc(ctx, b1)).status).toBe("completed");
    let regs = await registrationsForOccurrence(ctx, shop.occurrenceId);
    const r1 = regs.find((row) => row.bookingId === b1);
    if (!r1) throw new Error("B1 registration missing");
    expect(r1.status).toBe("registered");

    // Simulate the participant's seat slot being freed externally while B1
    // sits in completed (the public cancel endpoint is booking-managed and
    // would reject R1), then B2 takes the seat with its own registration.
    await ctx.t.run((c) =>
      c.db.patch("registrations", r1._id, { status: "cancelled" }),
    );
    const b2 = await createEventBooking(
      ctx,
      shop,
      shop.occurrenceId,
      shop.startsAt,
      "Adv completed B2",
    );
    await transition(ctx, shop, b2, "approved");
    regs = await registrationsForOccurrence(ctx, shop.occurrenceId);
    const r2 = regs.find((row) => row.bookingId === b2);
    if (!r2) throw new Error("B2 registration missing");
    expect(r2.status).toBe("registered");

    // completed -> approved does not invoke syncOccurrenceSeat reserve
    // (only pending -> approved does), so the lifecycle post-transition
    // seat check is the ownership barrier here: it must reject instead of
    // borrowing R2 as B1's seat.
    await expect(transition(ctx, shop, b1, "approved")).rejects.toThrow(
      /does not hold a seat/,
    );
    expect((await bookingDoc(ctx, b1)).status).toBe("completed");
    expect(
      await ctx.t.run((c) => c.db.get("registrations", r2._id)),
    ).toMatchObject({ status: "registered", bookingId: b2 });
    expect((await bookingDoc(ctx, b2)).status).toBe("approved");
    regs = await registrationsForOccurrence(ctx, shop.occurrenceId);
    expect(regs).toHaveLength(2);

    // Positive path preserved: a booking that still holds its own explicit
    // registration can rewind completed -> approved.
    const ownStartsAt = shop.startsAt + 2 * HOUR;
    const ownOccurrenceId = await createScenarioOccurrence(
      ctx,
      shop,
      ownStartsAt,
    );
    const b3 = await createEventBooking(
      ctx,
      shop,
      ownOccurrenceId,
      ownStartsAt,
      "Adv completed own-seat B3",
    );
    await transition(ctx, shop, b3, "approved");
    await transition(ctx, shop, b3, "completed");
    const ownResult = await transition(ctx, shop, b3, "approved");
    expect(ownResult.registrationStatus).toBe("registered");
    expect((await bookingDoc(ctx, b3)).status).toBe("approved");

    // Legacy path preserved: an unlinked (bookingId undefined) seat-holding
    // registration still counts for this booking in the check. Adoption
    // (linking) remains syncOccurrenceSeat's job on pending -> approved;
    // the post-transition check itself only counts, so the row stays
    // unlinked here.
    const legacyStartsAt = shop.startsAt + 4 * HOUR;
    const legacyOccurrenceId = await createScenarioOccurrence(
      ctx,
      shop,
      legacyStartsAt,
    );
    const { bookingId: b4 } = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.eventTypeId,
        title: "Adv completed legacy B4",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: legacyStartsAt,
            endsAt: legacyStartsAt + HOUR,
          },
        ],
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("bookings", b4, { occurrenceId: legacyOccurrenceId }),
    );
    const legacyRegistrationId = await ctx.t.run((c) =>
      c.db.insert("registrations", {
        organizationId: shop.organizationId,
        occurrenceId: legacyOccurrenceId,
        eventTypeId: shop.eventTypeId,
        participantProfileId: ctx.harleyId,
        status: "registered",
      }),
    );
    await transition(ctx, shop, b4, "approved");
    await transition(ctx, shop, b4, "completed");
    // Drop the link again to exercise the unlinked branch of the check on
    // the completed -> approved edge (where reserve is not invoked).
    await ctx.t.run((c) =>
      c.db.patch("registrations", legacyRegistrationId, {
        bookingId: undefined,
      }),
    );
    const legacyResult = await transition(ctx, shop, b4, "approved");
    expect(legacyResult.registrationStatus).toBe("registered");
    expect((await bookingDoc(ctx, b4)).status).toBe("approved");
    const legacyReg = await ctx.t.run((c) =>
      c.db.get("registrations", legacyRegistrationId),
    );
    expect(legacyReg?.status).toBe("registered");
    expect(legacyReg?.bookingId).toBeUndefined();
    await flushScheduledFunctions(ctx.t);
  });

  test("refund idempotency: explicit reference and clientRequestId replays return the original refund; conflicts reject; distinct/keyless partials still work", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx);
    const bookingId = await createEventBooking(
      ctx,
      shop,
      shop.occurrenceId,
      shop.startsAt,
      "Adv refund booking",
    );

    const pay1 = await shop.dana.t.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId: shop.organizationId,
        bookingId,
        amountCents: 10_000,
        mode: "gcash",
        reference: "ADV-PAY-1",
      },
    );
    expect(pay1.paymentStatus).toBe("recorded");

    const refund1 = await shop.dana.t.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 2000,
        reference: "ADV-REF-1",
      },
    );
    expect(refund1.totalPaidCents).toBe(8000);
    expect(refund1.deduplicated).toBe(false);

    // Identical replay: same refund id, warning flag, ledger and audit
    // unchanged.
    const replay = await shop.dana.t.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 2000,
        reference: "ADV-REF-1",
      },
    );
    expect(replay).toEqual({ ...refund1, deduplicated: true });
    expect(
      (await paymentsForBooking(ctx, bookingId)).filter(
        (row) => row.kind === "refund",
      ),
    ).toHaveLength(1);
    expect(
      await auditRefundedCount(ctx, shop.organizationId, refund1.refundId),
    ).toBe(1);
    expect((await bookingDoc(ctx, bookingId)).totalPaidCents).toBe(8000);

    // Same reference, conflicting amount: rejected, ledger unchanged.
    await expect(
      shop.dana.t.mutation(api.bookings.payments.refundPayment, {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 3000,
        reference: "ADV-REF-1",
      }),
    ).rejects.toThrow(/Duplicate refund/);
    expect((await bookingDoc(ctx, bookingId)).totalPaidCents).toBe(8000);

    // Same reference, different related payment: rejected. (The dedupe key
    // is org+mode+reference, so the second payment uses the same mode.)
    const pay2 = await shop.dana2.t.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId: shop.organizationId,
        bookingId,
        amountCents: 2000,
        mode: "gcash",
        reference: "ADV-PAY-2",
      },
    );
    await expect(
      shop.dana2.t.mutation(api.bookings.payments.refundPayment, {
        organizationId: shop.organizationId,
        paymentId: pay2.paymentId,
        amountCents: 2000,
        reference: "ADV-REF-1",
      }),
    ).rejects.toThrow(/Duplicate refund/);
    expect((await bookingDoc(ctx, bookingId)).totalPaidCents).toBe(10_000);

    // Distinct reference: a sequential partial refund still works.
    const refund2 = await shop.dana2.t.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 1000,
        reference: "ADV-REF-2",
      },
    );
    expect(refund2.refundId).not.toBe(refund1.refundId);
    expect(refund2.totalPaidCents).toBe(9000);

    // clientRequestId (no explicit reference): replay dedupes on the key.
    const refundByClient = await shop.dana3.t.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 500,
        clientRequestId: "adv-client-1",
      },
    );
    expect(refundByClient.totalPaidCents).toBe(8500);
    expect(refundByClient.deduplicated).toBe(false);
    expect((await paymentDoc(ctx, refundByClient.refundId)).reference).toBe(
      "refund-request:adv-client-1",
    );
    const clientReplay = await shop.dana3.t.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 500,
        clientRequestId: "adv-client-1",
      },
    );
    expect(clientReplay).toEqual({
      ...refundByClient,
      deduplicated: true,
    });
    await expect(
      shop.dana3.t.mutation(api.bookings.payments.refundPayment, {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 600,
        clientRequestId: "adv-client-1",
      }),
    ).rejects.toThrow(/Duplicate refund/);
    expect((await bookingDoc(ctx, bookingId)).totalPaidCents).toBe(8500);

    // Both keys supplied: identical replay dedupes too.
    const refundBoth = await shop.dana2.t.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 400,
        reference: "ADV-REF-3",
        clientRequestId: "adv-client-2",
      },
    );
    expect(refundBoth.totalPaidCents).toBe(8100);
    expect(refundBoth.deduplicated).toBe(false);
    const bothReplay = await shop.dana2.t.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 400,
        reference: "ADV-REF-3",
        clientRequestId: "adv-client-2",
      },
    );
    expect(bothReplay).toEqual({ ...refundBoth, deduplicated: true });

    // Keyless calls get a unique generated reference per call, and an
    // accidental repeated keyless amount on the same payment is rejected
    // instead of double-refunding; a distinct amount still works.
    const keyless1 = await shop.dana3.t.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 300,
      },
    );
    expect(keyless1.totalPaidCents).toBe(7800);
    expect(keyless1.deduplicated).toBe(false);
    await expect(
      shop.dana3.t.mutation(api.bookings.payments.refundPayment, {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 300,
      }),
    ).rejects.toThrow(/Duplicate keyless refund/);
    expect((await bookingDoc(ctx, bookingId)).totalPaidCents).toBe(7800);
    const keyless2 = await shop.dana3.t.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 200,
      },
    );
    expect(keyless2.refundId).not.toBe(keyless1.refundId);
    expect(keyless2.totalPaidCents).toBe(7600);
    // A repeated earlier keyless amount is also refused, not only an
    // immediately consecutive duplicate.
    await expect(
      shop.dana3.t.mutation(api.bookings.payments.refundPayment, {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 300,
      }),
    ).rejects.toThrow(/Duplicate keyless refund/);
    expect((await bookingDoc(ctx, bookingId)).totalPaidCents).toBe(7600);
    const keyless1Doc = await paymentDoc(ctx, keyless1.refundId);
    const keyless2Doc = await paymentDoc(ctx, keyless2.refundId);
    expect(keyless1Doc.reference).toMatch(/^refund:ADV-PAY-1:/);
    expect(keyless2Doc.reference).toMatch(/^refund:ADV-PAY-1:/);
    expect(keyless2Doc.reference).not.toBe(keyless1Doc.reference);

    // Over-refund errors are human-readable while preserving the bound.
    await expect(
      shop.dana2.t.mutation(api.bookings.payments.refundPayment, {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 99_999,
        reference: "ADV-REF-TOO-MUCH",
      }),
    ).rejects.toThrow(/remaining refundable balance/);

    // Blank keys are rejected instead of silently becoming keyless.
    await expect(
      shop.dana2.t.mutation(api.bookings.payments.refundPayment, {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 100,
        reference: "   ",
      }),
    ).rejects.toThrow(/reference must not be empty/);
    await expect(
      shop.dana2.t.mutation(api.bookings.payments.refundPayment, {
        organizationId: shop.organizationId,
        paymentId: pay1.paymentId,
        amountCents: 100,
        clientRequestId: "   ",
      }),
    ).rejects.toThrow(/clientRequestId must not be empty/);
    expect((await bookingDoc(ctx, bookingId)).totalPaidCents).toBe(7600);

    // Full-refund replay with omitted amount + explicit reference: the
    // refundable balance is now 0, but the replay must still return the
    // original refund instead of tripping the amount guard.
    const fullStartsAt = shop.startsAt + 3 * HOUR;
    const fullOccurrenceId = await createScenarioOccurrence(
      ctx,
      shop,
      fullStartsAt,
    );
    const fullBookingId = await createEventBooking(
      ctx,
      shop,
      fullOccurrenceId,
      fullStartsAt,
      "Adv refund full booking",
    );
    const fullPay = await shop.dana.t.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId: shop.organizationId,
        bookingId: fullBookingId,
        amountCents: 12_000,
        mode: "cash",
        reference: "ADV-PAY-FULL",
      },
    );
    const fullRefund = await shop.dana3.t.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId: shop.organizationId,
        paymentId: fullPay.paymentId,
        reference: "ADV-REF-FULL",
      },
    );
    expect(fullRefund.totalPaidCents).toBe(0);
    expect(fullRefund.deduplicated).toBe(false);
    const fullReplay = await shop.dana3.t.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId: shop.organizationId,
        paymentId: fullPay.paymentId,
        reference: "ADV-REF-FULL",
      },
    );
    expect(fullReplay).toEqual({ ...fullRefund, deduplicated: true });
    expect(
      (await paymentsForBooking(ctx, fullBookingId)).filter(
        (row) => row.kind === "refund",
      ),
    ).toHaveLength(1);
    await flushScheduledFunctions(ctx.t);
  });
});
