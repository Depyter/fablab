import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  assertReferenceNotReservedByIntent,
  isPaymentIntentExpired,
  listIntentsByBooking,
  listOpenPaymentIntentsForOrg,
  listPaymentIntentDocsByBooking,
  listPaymentIntentDocsByOrg,
  reservedIntentCents,
} from "../convex/bookings/service/paymentIntents";
import {
  getPaymentById,
  listPaymentDocsByBooking,
  listPaymentDocsByOrg,
  listPaymentDocsByOrgStatusKind,
  listPaymentsByBooking,
  listUnverifiedPaymentDocsForOrg,
  sumCommittedPayments,
  sumRecordedPayments,
} from "../convex/bookings/service/payments";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function insertOrg(
  ctx: Ctx,
  name: string,
  slug: string,
): Promise<Id<"organizations">> {
  return await ctx.t.run((c) =>
    c.db.insert("organizations", {
      name,
      slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    }),
  );
}

async function insertBooking(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
    title: string;
  },
): Promise<Id<"bookings">> {
  return await ctx.t.run((c) =>
    c.db.insert("bookings", {
      organizationId: args.organizationId,
      kind: "event",
      participantProfileId: args.participantProfileId,
      title: args.title,
      description: "Boundary fixture",
      notes: "",
      status: "pending",
      totalCents: 10_000,
      totalPaidCents: 0,
      stockAllocated: false,
    }),
  );
}

describe("bookings payment boundary read APIs", () => {
  test("payment read helpers scope by org/booking, preserve order/filters, and summarize ledger", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Payment Boundary A", "pay-boundary-a");
    const orgB = await insertOrg(ctx, "Payment Boundary B", "pay-boundary-b");
    const bookingA = await insertBooking(ctx, {
      organizationId: orgA,
      participantProfileId: ctx.harleyId,
      title: "Booking A",
    });
    const bookingB = await insertBooking(ctx, {
      organizationId: orgA,
      participantProfileId: ctx.harleyId,
      title: "Booking B",
    });
    const bookingOrgB = await insertBooking(ctx, {
      organizationId: orgB,
      participantProfileId: ctx.harleyId,
      title: "Booking Org B",
    });

    const inserted = await ctx.t.run(async (c) => {
      const base = {
        bookingId: bookingA,
        mode: "cash" as const,
        proofFileIds: [],
        recordedBy: ctx.harleyId,
      };
      const p1 = await c.db.insert("payments", {
        ...base,
        organizationId: orgA,
        kind: "payment",
        amountCents: 1000,
        reference: "ref-1",
        status: "recorded",
      });
      const p2 = await c.db.insert("payments", {
        ...base,
        organizationId: orgA,
        kind: "refund",
        relatedPaymentId: p1,
        amountCents: 200,
        reference: "refund-1",
        status: "recorded",
      });
      const p3 = await c.db.insert("payments", {
        ...base,
        organizationId: orgA,
        kind: "payment",
        amountCents: 500,
        reference: "ref-3",
        status: "unverified",
      });
      const p4 = await c.db.insert("payments", {
        ...base,
        organizationId: orgB,
        bookingId: bookingOrgB,
        kind: "payment",
        amountCents: 300,
        reference: "ref-4",
        status: "recorded",
      });
      const p5 = await c.db.insert("payments", {
        ...base,
        organizationId: orgA,
        kind: "payment",
        amountCents: 700,
        reference: "ref-5",
        status: "void",
      });
      const p6 = await c.db.insert("payments", {
        ...base,
        organizationId: orgA,
        bookingId: bookingB,
        kind: "payment",
        amountCents: 400,
        reference: "ref-6",
        status: "recorded",
      });
      return { p1, p2, p3, p4, p5, p6 };
    });

    const allDocs = await ctx.t.run(async (c) => {
      const asc = await listPaymentDocsByOrg(c, {
        organizationId: orgA,
        limit: 10,
      });
      const desc = await listPaymentDocsByOrg(c, {
        organizationId: orgA,
        order: "desc",
        limit: 10,
      });
      const limited = await listPaymentDocsByOrg(c, {
        organizationId: orgA,
        limit: 2,
      });
      const unverified = await listUnverifiedPaymentDocsForOrg(c, {
        organizationId: orgA,
        limit: 10,
      });
      const recordedPayments = await listPaymentDocsByOrgStatusKind(c, {
        organizationId: orgA,
        status: "recorded",
        kind: "payment",
        limit: 10,
      });
      const recordedRefunds = await listPaymentDocsByOrgStatusKind(c, {
        organizationId: orgA,
        status: "recorded",
        kind: "refund",
        limit: 10,
      });
      const bookingPayments = await listPaymentDocsByBooking(c, {
        organizationId: orgA,
        bookingId: bookingA,
      });
      const bookingLimited = await listPaymentDocsByBooking(c, {
        organizationId: orgA,
        bookingId: bookingA,
        limit: 2,
      });
      const legacyBooking = await listPaymentsByBooking(c, {
        organizationId: orgA,
        bookingId: bookingA,
      });
      const crossOrgBooking = await listPaymentDocsByBooking(c, {
        organizationId: orgB,
        bookingId: bookingA,
        limit: 10,
      });
      return {
        asc,
        desc,
        limited,
        unverified,
        recordedPayments,
        recordedRefunds,
        bookingPayments,
        bookingLimited,
        legacyBooking,
        crossOrgBooking,
        p1SameOrg: await getPaymentById(c, {
          organizationId: orgA,
          paymentId: inserted.p1,
        }),
        p4WrongOrg: await getPaymentById(c, {
          organizationId: orgA,
          paymentId: inserted.p4,
        }),
        p4RightOrg: await getPaymentById(c, {
          organizationId: orgB,
          paymentId: inserted.p4,
        }),
      };
    });

    const orgAIds = [
      inserted.p1,
      inserted.p2,
      inserted.p3,
      inserted.p5,
      inserted.p6,
    ];
    expect(allDocs.asc).toHaveLength(5);
    expect(allDocs.asc.every((row) => row.organizationId === orgA)).toBe(true);
    expect(allDocs.asc.map((row) => row._id).sort()).toEqual(
      [...orgAIds].sort(),
    );
    expect(allDocs.desc.map((row) => row._id)).toEqual(
      allDocs.asc.map((row) => row._id).reverse(),
    );
    expect(allDocs.limited.map((row) => row._id)).toEqual(
      allDocs.asc.slice(0, 2).map((row) => row._id),
    );
    expect(allDocs.unverified.map((row) => row._id)).toEqual([inserted.p3]);
    expect(allDocs.recordedPayments.map((row) => row._id)).toEqual([
      inserted.p1,
      inserted.p6,
    ]);
    expect(allDocs.recordedRefunds.map((row) => row._id)).toEqual([
      inserted.p2,
    ]);

    const bookingAIds = [inserted.p1, inserted.p2, inserted.p3, inserted.p5];
    expect(allDocs.bookingPayments.map((row) => row._id)).toEqual(bookingAIds);
    expect(allDocs.legacyBooking.map((row) => row._id)).toEqual(bookingAIds);
    expect(allDocs.bookingLimited.map((row) => row._id)).toEqual(
      bookingAIds.slice(0, 2),
    );
    expect(allDocs.crossOrgBooking).toEqual([]);

    expect(allDocs.p1SameOrg?._id).toBe(inserted.p1);
    expect(allDocs.p4WrongOrg).toBeNull();
    expect(allDocs.p4RightOrg?._id).toBe(inserted.p4);

    expect(
      sumRecordedPayments(allDocs.bookingPayments as Array<Doc<"payments">>),
    ).toBe(800);
    expect(
      sumCommittedPayments(allDocs.bookingPayments as Array<Doc<"payments">>),
    ).toBe(1300);

    await expect(
      ctx.t.run((c) =>
        listPaymentDocsByOrg(c, {
          organizationId: orgA,
          limit: 0,
        }),
      ),
    ).rejects.toThrow(/limit must be a positive integer/);
  });

  test("payment intent read helpers are org/booking scoped, bounded, and preserve reservation rules", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Intent Boundary A", "intent-boundary-a");
    const orgB = await insertOrg(ctx, "Intent Boundary B", "intent-boundary-b");
    const bookingA = await insertBooking(ctx, {
      organizationId: orgA,
      participantProfileId: ctx.harleyId,
      title: "Intent Booking A",
    });
    const bookingB = await insertBooking(ctx, {
      organizationId: orgA,
      participantProfileId: ctx.harleyId,
      title: "Intent Booking B",
    });
    const bookingOrgB = await insertBooking(ctx, {
      organizationId: orgB,
      participantProfileId: ctx.harleyId,
      title: "Intent Booking Org B",
    });
    const now = 1_800_000_000_000;

    const inserted = await ctx.t.run(async (c) => {
      const base = {
        bookingId: bookingA,
        provider: "manual" as const,
        createdBy: ctx.harleyId,
      };
      const i1 = await c.db.insert("paymentIntents", {
        ...base,
        organizationId: orgA,
        amountCents: 1000,
        status: "requiresAction",
        expiresAt: now + 60_000,
      });
      const i2 = await c.db.insert("paymentIntents", {
        ...base,
        organizationId: orgA,
        amountCents: 200,
        status: "requiresAction",
        expiresAt: now - 60_000,
      });
      const i3 = await c.db.insert("paymentIntents", {
        ...base,
        organizationId: orgA,
        amountCents: 300,
        status: "succeeded",
        expiresAt: now - 60_000,
      });
      const i4 = await c.db.insert("paymentIntents", {
        ...base,
        organizationId: orgB,
        bookingId: bookingOrgB,
        amountCents: 50,
        status: "requiresAction",
        expiresAt: now + 60_000,
      });
      const i5 = await c.db.insert("paymentIntents", {
        ...base,
        organizationId: orgA,
        bookingId: bookingB,
        amountCents: 70,
        status: "requiresAction",
        expiresAt: now + 60_000,
      });
      return { i1, i2, i3, i4, i5 };
    });

    const result = await ctx.t.run(async (c) => {
      const openForOrgAsc = await listPaymentIntentDocsByOrg(c, {
        organizationId: orgA,
        status: "requiresAction",
        limit: 10,
      });
      const openForOrgDesc = await listPaymentIntentDocsByOrg(c, {
        organizationId: orgA,
        status: "requiresAction",
        order: "desc",
        limit: 10,
      });
      const allForOrg = await listPaymentIntentDocsByOrg(c, {
        organizationId: orgA,
        limit: 10,
      });
      const limitedForOrg = await listPaymentIntentDocsByOrg(c, {
        organizationId: orgA,
        status: "requiresAction",
        limit: 2,
      });
      const openHelper = await listOpenPaymentIntentsForOrg(c, {
        organizationId: orgA,
        limit: 10,
      });
      const bookingIntents = await listPaymentIntentDocsByBooking(c, {
        organizationId: orgA,
        bookingId: bookingA,
      });
      const bookingRequiresAction = await listPaymentIntentDocsByBooking(c, {
        organizationId: orgA,
        bookingId: bookingA,
        status: "requiresAction",
      });
      const bookingDescLimited = await listPaymentIntentDocsByBooking(c, {
        organizationId: orgA,
        bookingId: bookingA,
        order: "desc",
        limit: 2,
      });
      const legacyBooking = await listIntentsByBooking(c, {
        organizationId: orgA,
        bookingId: bookingA,
        status: "requiresAction",
      });
      const crossOrgBooking = await listPaymentIntentDocsByBooking(c, {
        organizationId: orgB,
        bookingId: bookingA,
      });
      const reservedNow = await reservedIntentCents(c, {
        organizationId: orgA,
        bookingId: bookingA,
        now,
      });
      const reservedExcluding = await reservedIntentCents(c, {
        organizationId: orgA,
        bookingId: bookingA,
        now,
        excludeIntentId: inserted.i1,
      });
      const reservedBeforeExpiry = await reservedIntentCents(c, {
        organizationId: orgA,
        bookingId: bookingA,
        now: now - 120_000,
      });
      return {
        openForOrgAsc,
        openForOrgDesc,
        allForOrg,
        limitedForOrg,
        openHelper,
        bookingIntents,
        bookingRequiresAction,
        bookingDescLimited,
        legacyBooking,
        crossOrgBooking,
        reservedNow,
        reservedExcluding,
        reservedBeforeExpiry,
      };
    });

    expect(result.allForOrg.every((row) => row.organizationId === orgA)).toBe(
      true,
    );
    expect(result.allForOrg.map((row) => row._id).sort()).toEqual(
      [inserted.i1, inserted.i2, inserted.i3, inserted.i5].sort(),
    );
    expect(result.openForOrgAsc.map((row) => row._id)).toEqual([
      inserted.i1,
      inserted.i2,
      inserted.i5,
    ]);
    expect(result.openForOrgDesc.map((row) => row._id)).toEqual(
      result.openForOrgAsc.map((row) => row._id).reverse(),
    );
    expect(result.limitedForOrg.map((row) => row._id)).toEqual([
      inserted.i1,
      inserted.i2,
    ]);
    expect(result.openHelper.map((row) => row._id)).toEqual(
      result.openForOrgDesc.map((row) => row._id),
    );

    const bookingAIds = [inserted.i1, inserted.i2, inserted.i3];
    expect(result.bookingIntents.map((row) => row._id)).toEqual(bookingAIds);
    expect(result.bookingRequiresAction.map((row) => row._id)).toEqual([
      inserted.i1,
      inserted.i2,
    ]);
    expect(result.legacyBooking.map((row) => row._id)).toEqual([
      inserted.i1,
      inserted.i2,
    ]);
    expect(result.bookingDescLimited.map((row) => row._id)).toEqual([
      inserted.i3,
      inserted.i2,
    ]);
    expect(result.crossOrgBooking).toEqual([]);

    expect(result.reservedNow).toBe(1000);
    expect(result.reservedExcluding).toBe(0);
    expect(result.reservedBeforeExpiry).toBe(1200);
    expect(
      isPaymentIntentExpired({ status: "requiresAction", expiresAt: now }, now),
    ).toBe(true);
    expect(
      isPaymentIntentExpired({ status: "succeeded", expiresAt: now - 1 }, now),
    ).toBe(false);

    await expect(
      ctx.t.run((c) =>
        assertReferenceNotReservedByIntent(c, {
          organizationId: orgA,
          bookingId: bookingA,
          reference: `manual:${inserted.i1}`,
        }),
      ),
    ).rejects.toThrow(/matches a reserved payment intent reference/);
    await expect(
      ctx.t.run((c) =>
        assertReferenceNotReservedByIntent(c, {
          organizationId: orgA,
          bookingId: bookingA,
          reference: `manual:${inserted.i1}`,
          allowedIntentId: inserted.i1,
        }),
      ),
    ).resolves.toBeNull();
    await expect(
      ctx.t.run((c) =>
        assertReferenceNotReservedByIntent(c, {
          organizationId: orgA,
          bookingId: bookingA,
          reference: `manual:${inserted.i4}`,
        }),
      ),
    ).resolves.toBeNull();
  });
});
