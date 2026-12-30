// Adversarial regressions: (1) seat-sync fallback must only adopt/cancel unlinked
// registrations, never touch/adopt another booking's registration; (2) refundPayment
// replays deduplicate on reference or clientRequestId while conflicts/keyless repeats reject.
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  addMember,
  auditActions,
  createExtraUser,
  createOrg,
  HOUR_MS,
  nextMonday9am,
} from "./fixtures";
import {
  flushScheduledFunctions,
  setupUsers,
  type TestActor,
  type TestSetup,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

type OId = Id<"organizations">;
type BId = Id<"bookings">;
type OccId = Id<"occurrences">;
type PId = Id<"payments">;

interface Shop {
  organizationId: OId;
  dana: { id: Id<"userProfile">; t: TestActor };
  dana2: { id: Id<"userProfile">; t: TestActor };
  dana3: { id: Id<"userProfile">; t: TestActor };
  eventTypeId: Id<"eventTypes">;
  occurrenceId: OccId;
  startsAt: number;
}

const staffUser = (ctx: TestSetup, s: string) =>
  createExtraUser(
    ctx,
    `adv-dana-staff${s}`,
    `Adv Dana Staff${s}`,
    `delivered+advdana${s}@resend.dev`,
    { privileges: [] },
  );

async function setupShop(ctx: TestSetup): Promise<Shop> {
  const organizationId = await createOrg(ctx, "Booking Integrity Lab");
  await addMember(ctx, organizationId, ctx.harleyId);
  const [dana, dana2, dana3] = await Promise.all([
    staffUser(ctx, ""),
    staffUser(ctx, "2"),
    staffUser(ctx, "3"),
  ]);
  for (const s of [dana, dana2, dana3])
    await addMember(ctx, organizationId, s.id, "staff");

  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    {
      organizationId,
      name: "Adv Flat Book",
      currency: "PHP",
    },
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
      endsAt: startsAt + HOUR_MS,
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

const makeOcc = async (ctx: TestSetup, shop: Shop, startsAt: number) =>
  (
    await ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
      organizationId: shop.organizationId,
      eventTypeId: shop.eventTypeId,
      startsAt,
      endsAt: startsAt + HOUR_MS,
    })
  ).occurrenceId;

async function bookEvent(
  ctx: TestSetup,
  s: Shop,
  occId: OccId,
  startsAt: number,
  title: string,
) {
  const created = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: s.organizationId,
      kind: "event",
      eventTypeId: s.eventTypeId,
      occurrenceId: occId,
      title,
      description: "x",
      lines: [{ itemId: "ticket", startsAt, endsAt: startsAt + HOUR_MS }],
    },
  );
  expect(created.registrationStatus).toBe("registered");
  return created.bookingId;
}

const transition = (
  ctx: TestSetup,
  s: Shop,
  bookingId: BId,
  to: "approved" | "pending" | "cancelled" | "completed",
) =>
  ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: s.organizationId,
    bookingId,
    to,
  });

const regsForOcc = async (ctx: TestSetup, occId: OccId) => {
  const rows = await ctx.t.run((c) =>
    c.db
      .query("registrations")
      .withIndex("by_occurrence_participant", (q) =>
        q.eq("occurrenceId", occId).eq("participantProfileId", ctx.harleyId),
      )
      .collect(),
  );
  return [...rows].sort(
    (a, b) => a._creationTime - b._creationTime || a._id.localeCompare(b._id),
  );
};

const getDoc = async <
  T extends "bookings" | "payments" | "registrations" | "occurrences",
>(
  ctx: TestSetup,
  table: T,
  id: Id<T>,
): Promise<Doc<T>> => {
  const row = await ctx.t.run((c) => c.db.get(table, id));
  if (!row) throw new Error(`${table} disappeared`);
  return row;
};

const paysForBooking = async (ctx: TestSetup, bId: BId) => {
  const rows = await ctx.t.run((c) =>
    c.db
      .query("payments")
      .withIndex("by_booking", (q) => q.eq("bookingId", bId))
      .collect(),
  );
  return [...rows].sort(
    (a, b) => a._creationTime - b._creationTime || a._id.localeCompare(b._id),
  );
};

const insertLegacyBookingAndReg = async (
  ctx: TestSetup,
  shop: Shop,
  occId: OccId,
  startsAt: number,
  title: string,
) => {
  const { bookingId } = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.eventTypeId,
      title,
      description: "x",
      lines: [{ itemId: "ticket", startsAt, endsAt: startsAt + HOUR_MS }],
    },
  );
  const regId = await ctx.t.run(async (c) => {
    await c.db.patch("bookings", bookingId, { occurrenceId: occId });
    return await c.db.insert("registrations", {
      organizationId: shop.organizationId,
      occurrenceId: occId,
      eventTypeId: shop.eventTypeId,
      participantProfileId: ctx.harleyId,
      status: "registered",
    });
  });
  return { bookingId, regId };
};

describe("booking integrity adversarial regressions", () => {
  test("seat-sync fallback ownership: B1 reactivated/cancelled or reserved must not touch or adopt B2's registration R2", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx);

    const b1 = await bookEvent(
      ctx,
      shop,
      shop.occurrenceId,
      shop.startsAt,
      "Adv seat B1",
    );
    await transition(ctx, shop, b1, "approved");
    let regs = await regsForOcc(ctx, shop.occurrenceId);
    const r1 = regs.find((r) => r.bookingId === b1);
    if (!r1) throw new Error("B1 registration missing");
    expect(r1.status).toBe("registered");

    await transition(ctx, shop, b1, "cancelled");
    expect((await getDoc(ctx, "registrations", r1._id)).status).toBe(
      "cancelled",
    );

    const b2 = await bookEvent(
      ctx,
      shop,
      shop.occurrenceId,
      shop.startsAt,
      "Adv seat B2",
    );
    await transition(ctx, shop, b2, "approved");
    regs = await regsForOcc(ctx, shop.occurrenceId);
    const r2 = regs.find((r) => r.bookingId === b2);
    if (!r2) throw new Error("B2 registration missing");
    expect(r2.status).toBe("registered");

    await transition(ctx, shop, b1, "pending");
    await transition(ctx, shop, b1, "cancelled");
    expect(await getDoc(ctx, "registrations", r2._id)).toMatchObject({
      status: "registered",
      bookingId: b2,
    });
    expect((await getDoc(ctx, "bookings", b2)).status).toBe("approved");
    expect(
      (await getDoc(ctx, "occurrences", shop.occurrenceId)).registeredCount,
    ).toBe(1);

    await transition(ctx, shop, b1, "pending");
    await expect(transition(ctx, shop, b1, "approved")).rejects.toThrow(
      /another booking/,
    );
    expect((await getDoc(ctx, "bookings", b1)).status).toBe("pending");
    expect(await getDoc(ctx, "registrations", r2._id)).toMatchObject({
      status: "registered",
      bookingId: b2,
    });
    regs = await regsForOcc(ctx, shop.occurrenceId);
    expect(regs).toHaveLength(2);
    expect(regs.find((r) => r._id === r1._id)?.status).toBe("cancelled");
    expect(
      (await getDoc(ctx, "occurrences", shop.occurrenceId)).registeredCount,
    ).toBe(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("seat-sync legacy adoption preserved: reserve still adopts a direct (unlinked) registration", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx);
    const startsAt = shop.startsAt + 2 * HOUR_MS;
    const occId = await makeOcc(ctx, shop, startsAt);
    const { bookingId, regId } = await insertLegacyBookingAndReg(
      ctx,
      shop,
      occId,
      startsAt,
      "Adv legacy booking",
    );

    expect(
      (await transition(ctx, shop, bookingId, "approved")).registrationStatus,
    ).toBe("registered");
    expect(await getDoc(ctx, "registrations", regId)).toMatchObject({
      status: "registered",
      bookingId,
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("lifecycle post-transition seat check ownership: completed->approved must not borrow another booking's registration", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx);

    const b1 = await bookEvent(
      ctx,
      shop,
      shop.occurrenceId,
      shop.startsAt,
      "Adv completed B1",
    );
    await transition(ctx, shop, b1, "approved");
    await transition(ctx, shop, b1, "completed");
    expect((await getDoc(ctx, "bookings", b1)).status).toBe("completed");
    let regs = await regsForOcc(ctx, shop.occurrenceId);
    const r1 = regs.find((r) => r.bookingId === b1);
    if (!r1) throw new Error("B1 registration missing");
    expect(r1.status).toBe("registered");

    await ctx.t.run((c) =>
      c.db.patch("registrations", r1._id, { status: "cancelled" }),
    );
    const b2 = await bookEvent(
      ctx,
      shop,
      shop.occurrenceId,
      shop.startsAt,
      "Adv completed B2",
    );
    await transition(ctx, shop, b2, "approved");
    regs = await regsForOcc(ctx, shop.occurrenceId);
    const r2 = regs.find((r) => r.bookingId === b2);
    if (!r2) throw new Error("B2 registration missing");
    expect(r2.status).toBe("registered");

    await expect(transition(ctx, shop, b1, "approved")).rejects.toThrow(
      /does not hold a seat/,
    );
    expect((await getDoc(ctx, "bookings", b1)).status).toBe("completed");
    expect(await getDoc(ctx, "registrations", r2._id)).toMatchObject({
      status: "registered",
      bookingId: b2,
    });
    expect((await getDoc(ctx, "bookings", b2)).status).toBe("approved");
    expect(await regsForOcc(ctx, shop.occurrenceId)).toHaveLength(2);

    const ownStart = shop.startsAt + 2 * HOUR_MS;
    const b3 = await bookEvent(
      ctx,
      shop,
      await makeOcc(ctx, shop, ownStart),
      ownStart,
      "Adv completed own-seat B3",
    );
    await transition(ctx, shop, b3, "approved");
    await transition(ctx, shop, b3, "completed");
    expect(
      (await transition(ctx, shop, b3, "approved")).registrationStatus,
    ).toBe("registered");
    expect((await getDoc(ctx, "bookings", b3)).status).toBe("approved");

    const legStart = shop.startsAt + 4 * HOUR_MS;
    const { bookingId: b4, regId: legRegId } = await insertLegacyBookingAndReg(
      ctx,
      shop,
      await makeOcc(ctx, shop, legStart),
      legStart,
      "Adv completed legacy B4",
    );
    await transition(ctx, shop, b4, "approved");
    await transition(ctx, shop, b4, "completed");
    await ctx.t.run((c) =>
      c.db.patch("registrations", legRegId, { bookingId: undefined }),
    );
    expect(
      (await transition(ctx, shop, b4, "approved")).registrationStatus,
    ).toBe("registered");
    expect((await getDoc(ctx, "bookings", b4)).status).toBe("approved");
    const legReg = await getDoc(ctx, "registrations", legRegId);
    expect(legReg.status).toBe("registered");
    expect(legReg.bookingId).toBeUndefined();
    await flushScheduledFunctions(ctx.t);
  });

  test("refund idempotency: explicit reference and clientRequestId replays return the original refund; conflicts reject; distinct/keyless partials still work", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx);
    const bookingId = await bookEvent(
      ctx,
      shop,
      shop.occurrenceId,
      shop.startsAt,
      "Adv refund booking",
    );

    const pay = (
      actor: TestActor,
      bId: BId,
      amountCents: number,
      mode: "gcash" | "cash",
      reference: string,
    ) =>
      actor.mutation(api.bookings.payments.recordPayment, {
        organizationId: shop.organizationId,
        bookingId: bId,
        amountCents,
        mode,
        reference,
      });
    const ref = (
      actor: TestActor,
      paymentId: PId,
      extra: {
        amountCents?: number;
        reference?: string;
        clientRequestId?: string;
      } = {},
    ) =>
      actor.mutation(api.bookings.payments.refundPayment, {
        organizationId: shop.organizationId,
        paymentId,
        ...extra,
      });
    const paidCents = async (bId = bookingId) =>
      (await getDoc(ctx, "bookings", bId)).totalPaidCents;
    const expectReplay = async (
      actor: TestActor,
      pId: PId,
      extra: Parameters<typeof ref>[2],
      orig: Awaited<ReturnType<typeof ref>>,
    ) =>
      expect(await ref(actor, pId, extra)).toEqual({
        ...orig,
        deduplicated: true,
      });

    const pay1 = await pay(
      shop.dana.t,
      bookingId,
      10_000,
      "gcash",
      "ADV-PAY-1",
    );
    expect(pay1.paymentStatus).toBe("recorded");

    const r1 = await ref(shop.dana.t, pay1.paymentId, {
      amountCents: 2000,
      reference: "ADV-REF-1",
    });
    expect(r1).toMatchObject({ totalPaidCents: 8000, deduplicated: false });
    await expectReplay(
      shop.dana.t,
      pay1.paymentId,
      { amountCents: 2000, reference: "ADV-REF-1" },
      r1,
    );
    expect(
      (await paysForBooking(ctx, bookingId)).filter((x) => x.kind === "refund"),
    ).toHaveLength(1);
    expect(
      (await auditActions(ctx.t, shop.organizationId)).filter(
        (x) => x.action === "payment.refunded" && x.targetId === r1.refundId,
      ),
    ).toHaveLength(1);
    expect(await paidCents()).toBe(8000);

    await expect(
      ref(shop.dana.t, pay1.paymentId, {
        amountCents: 3000,
        reference: "ADV-REF-1",
      }),
    ).rejects.toThrow(/Duplicate refund/);
    expect(await paidCents()).toBe(8000);

    const pay2 = await pay(shop.dana2.t, bookingId, 2000, "gcash", "ADV-PAY-2");
    await expect(
      ref(shop.dana2.t, pay2.paymentId, {
        amountCents: 2000,
        reference: "ADV-REF-1",
      }),
    ).rejects.toThrow(/Duplicate refund/);
    expect(await paidCents()).toBe(10_000);

    const r2 = await ref(shop.dana2.t, pay1.paymentId, {
      amountCents: 1000,
      reference: "ADV-REF-2",
    });
    expect(r2.refundId).not.toBe(r1.refundId);
    expect(r2.totalPaidCents).toBe(9000);

    const rCli = await ref(shop.dana3.t, pay1.paymentId, {
      amountCents: 500,
      clientRequestId: "adv-client-1",
    });
    expect(rCli).toMatchObject({ totalPaidCents: 8500, deduplicated: false });
    expect((await getDoc(ctx, "payments", rCli.refundId)).reference).toBe(
      "refund-request:adv-client-1",
    );
    await expectReplay(
      shop.dana3.t,
      pay1.paymentId,
      { amountCents: 500, clientRequestId: "adv-client-1" },
      rCli,
    );
    await expect(
      ref(shop.dana3.t, pay1.paymentId, {
        amountCents: 600,
        clientRequestId: "adv-client-1",
      }),
    ).rejects.toThrow(/Duplicate refund/);
    expect(await paidCents()).toBe(8500);

    const rBoth = await ref(shop.dana2.t, pay1.paymentId, {
      amountCents: 400,
      reference: "ADV-REF-3",
      clientRequestId: "adv-client-2",
    });
    expect(rBoth).toMatchObject({ totalPaidCents: 8100, deduplicated: false });
    await expectReplay(
      shop.dana2.t,
      pay1.paymentId,
      {
        amountCents: 400,
        reference: "ADV-REF-3",
        clientRequestId: "adv-client-2",
      },
      rBoth,
    );

    const k1 = await ref(shop.dana3.t, pay1.paymentId, { amountCents: 300 });
    expect(k1).toMatchObject({ totalPaidCents: 7800, deduplicated: false });
    await expect(
      ref(shop.dana3.t, pay1.paymentId, { amountCents: 300 }),
    ).rejects.toThrow(/Duplicate keyless refund/);
    expect(await paidCents()).toBe(7800);

    const k2 = await ref(shop.dana3.t, pay1.paymentId, { amountCents: 200 });
    expect(k2.refundId).not.toBe(k1.refundId);
    expect(k2.totalPaidCents).toBe(7600);
    await expect(
      ref(shop.dana3.t, pay1.paymentId, { amountCents: 300 }),
    ).rejects.toThrow(/Duplicate keyless refund/);
    expect(await paidCents()).toBe(7600);

    const ref1 = (await getDoc(ctx, "payments", k1.refundId)).reference;
    const ref2 = (await getDoc(ctx, "payments", k2.refundId)).reference;
    expect(ref1).toMatch(/^refund:ADV-PAY-1:/);
    expect(ref2).toMatch(/^refund:ADV-PAY-1:/);
    expect(ref2).not.toBe(ref1);

    await expect(
      ref(shop.dana2.t, pay1.paymentId, {
        amountCents: 99_999,
        reference: "ADV-REF-TOO-MUCH",
      }),
    ).rejects.toThrow(/remaining refundable balance/);
    await expect(
      ref(shop.dana2.t, pay1.paymentId, { amountCents: 100, reference: "   " }),
    ).rejects.toThrow(/reference must not be empty/);
    await expect(
      ref(shop.dana2.t, pay1.paymentId, {
        amountCents: 100,
        clientRequestId: "   ",
      }),
    ).rejects.toThrow(/clientRequestId must not be empty/);
    expect(await paidCents()).toBe(7600);

    const fullStart = shop.startsAt + 3 * HOUR_MS;
    const fullBId = await bookEvent(
      ctx,
      shop,
      await makeOcc(ctx, shop, fullStart),
      fullStart,
      "Adv refund full booking",
    );
    const fullPay = await pay(
      shop.dana.t,
      fullBId,
      12_000,
      "cash",
      "ADV-PAY-FULL",
    );
    const fullRef = await ref(shop.dana3.t, fullPay.paymentId, {
      reference: "ADV-REF-FULL",
    });
    expect(fullRef).toMatchObject({ totalPaidCents: 0, deduplicated: false });
    await expectReplay(
      shop.dana3.t,
      fullPay.paymentId,
      { reference: "ADV-REF-FULL" },
      fullRef,
    );
    expect(
      (await paysForBooking(ctx, fullBId)).filter((x) => x.kind === "refund"),
    ).toHaveLength(1);
    await flushScheduledFunctions(ctx.t);
  });
});
