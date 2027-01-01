import { describe, expect, test } from "vitest";
import type { Doc } from "../convex/_generated/dataModel";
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
import { insertBooking, insertOrg } from "./fixtures";
import { setupUsers } from "./helper";

const ids = (rows: Array<{ _id: string }>) => rows.map((row) => row._id);

describe("bookings payment boundary read APIs", () => {
  test("payment read helpers scope by org/booking, preserve order/filters, and summarize ledger", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Payment Boundary A", "pay-boundary-a");
    const orgB = await insertOrg(ctx, "Payment Boundary B", "pay-boundary-b");
    const booking = (organizationId: typeof orgA, title: string) =>
      insertBooking(ctx.t, {
        organizationId,
        participantProfileId: ctx.harleyId,
        title,
        kind: "event",
        description: "Boundary fixture",
      });
    const bookingA = await booking(orgA, "Booking A");
    const bookingB = await booking(orgA, "Booking B");
    const bookingOrgB = await booking(orgB, "Booking Org B");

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
      const orgQuery = { organizationId: orgA, limit: 10 };
      const asc = await listPaymentDocsByOrg(c, orgQuery);
      return {
        asc,
        desc: await listPaymentDocsByOrg(c, { ...orgQuery, order: "desc" }),
        limited: await listPaymentDocsByOrg(c, { ...orgQuery, limit: 2 }),
        unverified: await listUnverifiedPaymentDocsForOrg(c, orgQuery),
        recordedPayments: await listPaymentDocsByOrgStatusKind(c, {
          ...orgQuery,
          status: "recorded",
          kind: "payment",
        }),
        recordedRefunds: await listPaymentDocsByOrgStatusKind(c, {
          ...orgQuery,
          status: "recorded",
          kind: "refund",
        }),
        bookingPayments: await listPaymentDocsByBooking(c, {
          organizationId: orgA,
          bookingId: bookingA,
        }),
        bookingLimited: await listPaymentDocsByBooking(c, {
          organizationId: orgA,
          bookingId: bookingA,
          limit: 2,
        }),
        legacyBooking: await listPaymentsByBooking(c, {
          organizationId: orgA,
          bookingId: bookingA,
        }),
        crossOrgBooking: await listPaymentDocsByBooking(c, {
          organizationId: orgB,
          bookingId: bookingA,
          limit: 10,
        }),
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
    expect(ids(allDocs.asc).sort()).toEqual([...orgAIds].sort());
    expect(ids(allDocs.desc)).toEqual(ids(allDocs.asc).reverse());
    expect(ids(allDocs.limited)).toEqual(ids(allDocs.asc).slice(0, 2));
    expect(ids(allDocs.unverified)).toEqual([inserted.p3]);
    expect(ids(allDocs.recordedPayments)).toEqual([inserted.p1, inserted.p6]);
    expect(ids(allDocs.recordedRefunds)).toEqual([inserted.p2]);

    const bookingAIds = [inserted.p1, inserted.p2, inserted.p3, inserted.p5];
    expect(ids(allDocs.bookingPayments)).toEqual(bookingAIds);
    expect(ids(allDocs.legacyBooking)).toEqual(bookingAIds);
    expect(ids(allDocs.bookingLimited)).toEqual(bookingAIds.slice(0, 2));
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
        listPaymentDocsByOrg(c, { organizationId: orgA, limit: 0 }),
      ),
    ).rejects.toThrow(/limit must be a positive integer/);
  });
});
