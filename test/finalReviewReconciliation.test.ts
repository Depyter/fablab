import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { listPaymentDocsPageByBooking } from "../convex/bookings/service/bookingsManage";
import {
  confirmPayment,
  markBookingPaid,
  refundPayment,
  voidPayment,
} from "../convex/bookings/service/payments";
import type { ReconciliationCursor } from "../convex/reconciliation/service";
import { addMember, insertBooking, insertOrg } from "./fixtures";
import { setupUsers, type TestSetup } from "./helper";

type MutCtx = Parameters<typeof confirmPayment>[0];
type OrgId = Id<"organizations">;
type BId = Id<"bookings">;

const pay = (
  ctx: TestSetup,
  org: OrgId,
  bookingId: BId,
  amountCents: number,
  status: Doc<"payments">["status"],
  reference: string,
  extra: {
    kind?: Doc<"payments">["kind"];
    relatedPaymentId?: Id<"payments">;
  } = {},
) =>
  ctx.t.run((c) =>
    c.db.insert("payments", {
      organizationId: org,
      bookingId,
      kind: extra.kind ?? "payment",
      amountCents,
      mode: "cash",
      reference,
      status,
      proofFileIds: [],
      recordedBy: ctx.harleyId,
      ...(extra.relatedPaymentId
        ? { relatedPaymentId: extra.relatedPaymentId }
        : {}),
    }),
  );

const getPaid = async (ctx: TestSetup, bookingId: BId) =>
  (await ctx.t.run((c) => c.db.get("bookings", bookingId)))?.totalPaidCents;

async function batchInsert<T>(
  ctx: TestSetup,
  total: number,
  batchSize: number,
  insertOne: (c: MutCtx, index: number) => Promise<T>,
) {
  const out: T[] = [];
  for (let start = 0; start < total; start += batchSize) {
    const end = Math.min(total, start + batchSize);
    const batch = await ctx.t.run(async (c) => {
      const ids: T[] = [];
      for (let i = start; i < end; i++) ids.push(await insertOne(c, i));
      return ids;
    });
    out.push(...batch);
  }
  return out;
}

describe("final review reconciliation regressions", () => {
  test("cross-org payment rows under the same bookingId cannot corrupt confirm/void/refund/paid recompute totals", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Cross Org Ledger A");
    const orgB = await insertOrg(ctx, "Cross Org Ledger B");
    const mkB = (
      title: string,
      totalCents: number,
      totalPaidCents: number,
      status: Doc<"bookings">["status"] = "pending",
    ) =>
      insertBooking(ctx, {
        organizationId: orgA,
        participantProfileId: ctx.harleyId,
        title,
        description: "fixture",
        totalCents,
        totalPaidCents,
        status,
      });

    // confirmPayment -> recomputeTotalPaid
    const confirmB = await mkB("Cross-org confirm", 10_000, 1_000);
    await pay(
      ctx,
      orgA,
      confirmB,
      1_000,
      "recorded",
      "cross-confirm-owned-rec",
    );
    const unvConfirm = await pay(
      ctx,
      orgA,
      confirmB,
      500,
      "unverified",
      "cross-confirm-owned-unv",
    );
    await pay(ctx, orgB, confirmB, 4_000, "recorded", "cross-confirm-for-rec");
    const confirmed = await ctx.t.run((c) =>
      confirmPayment(c, {
        organizationId: orgA,
        actorProfileId: ctx.aeraId,
        paymentId: unvConfirm,
      }),
    );
    expect(confirmed.totalPaidCents).toBe(1_500);
    expect(await getPaid(ctx, confirmB)).toBe(1_500);

    // voidPayment -> recomputeTotalPaid
    const voidB = await mkB("Cross-org void", 10_000, 1_000);
    await pay(ctx, orgA, voidB, 1_000, "recorded", "cross-void-owned-rec");
    const unvVoid = await pay(
      ctx,
      orgA,
      voidB,
      300,
      "unverified",
      "cross-void-owned-unv",
    );
    await pay(ctx, orgB, voidB, 4_000, "recorded", "cross-void-for-rec");
    const voided = await ctx.t.run((c) =>
      voidPayment(c, {
        organizationId: orgA,
        actorProfileId: ctx.aeraId,
        paymentId: unvVoid,
      }),
    );
    expect(voided.totalPaidCents).toBe(1_000);
    expect(await getPaid(ctx, voidB)).toBe(1_000);

    // refundPayment -> guard scan & recomputeTotalPaid ignore foreign rows
    const refundB = await mkB("Cross-org refund", 1_000, 1_000, "approved");
    const ownedRefund = await pay(
      ctx,
      orgA,
      refundB,
      1_000,
      "recorded",
      "cross-refund-owned-rec",
    );
    await pay(ctx, orgB, refundB, 4_000, "recorded", "cross-refund-for-rec");
    await pay(ctx, orgB, refundB, 5_000, "recorded", "cross-refund-for-ref", {
      kind: "refund",
      relatedPaymentId: ownedRefund,
    });
    const refunded = await ctx.t.run((c) =>
      refundPayment(c, {
        organizationId: orgA,
        actorProfileId: ctx.aeraId,
        paymentId: ownedRefund,
        amountCents: 100,
        reference: "cross-refund-owned-req",
      }),
    );
    expect(refunded).toMatchObject({
      totalPaidCents: 900,
      deduplicated: false,
    });
    expect(await getPaid(ctx, refundB)).toBe(900);

    // markBookingPaid amend branch
    const paidB = await mkB("Cross-org mark paid", 500, 0, "approved");
    await pay(ctx, orgA, paidB, 500, "recorded", "cross-mark-owned-rec");
    await pay(ctx, orgB, paidB, 4_000, "recorded", "cross-mark-for-rec");
    const marked = await ctx.t.run((c) =>
      markBookingPaid(c, {
        organizationId: orgA,
        actorProfileId: ctx.aeraId,
        actorIsPlatformAdmin: true,
        bookingId: paidB,
        receiptString: "cross-mark-paid-amended",
        paymentMode: "cash",
        proof: "cross mark paid proof",
      }),
    );
    expect(marked.totalPaidCents).toBe(500);
    expect(await getPaid(ctx, paidB)).toBe(500);

    // createPaymentIntent committed-balance guard ignores foreign-org rows
    const intentB = await mkB(
      "Cross-org payment intent",
      1_000,
      600,
      "approved",
    );
    await addMember(ctx, orgA, ctx.harleyId, "member");
    await pay(ctx, orgA, intentB, 600, "recorded", "cross-intent-owned-rec");
    await pay(ctx, orgB, intentB, 600, "recorded", "cross-intent-for-rec");
    await expect(
      ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId: orgA,
        bookingId: intentB,
        amountCents: 500,
        provider: "stub",
      }),
    ).rejects.toThrow(/remaining|exceed|balance/i);
    await expect(
      ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId: orgA,
        bookingId: intentB,
        amountCents: 400,
        provider: "stub",
      }),
    ).resolves.toMatchObject({ status: "requiresAction" });
  });

  test("near-maximum booking text rows stop at a resumable byte budget instead of exceeding the transaction read limit", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, "Large Text Booking Budget");
    const description = "x".repeat(900_000);
    const bookingIds = await batchInsert(ctx, 19, 4, (c, i) =>
      c.db.insert("bookings", {
        organizationId: org,
        kind: "service_job",
        participantProfileId: ctx.harleyId,
        title: `Large text booking ${i}`,
        description,
        notes: "",
        status: "pending",
        totalCents: 1_000,
        totalPaidCents: 0,
        stockAllocated: false,
      }),
    );
    const now = Date.now();
    const run = (fix: boolean, cursor?: ReconciliationCursor) =>
      ctx.t.mutation(internal.reconciliation.runReconciliation, {
        organizationId: org,
        fix,
        limit: 500,
        now,
        cursor,
      });

    const first = await run(true);
    expect(first).toMatchObject({ hasMore: true, truncated: true });
    expect(first.truncatedScans).toContain("workBudget");
    expect(first.bookingsChecked).toBeLessThan(bookingIds.length);
    expect(first.nextCursor).toBeDefined();

    let cursor = first.nextCursor;
    let totalChecked = first.bookingsChecked;
    let steps = 1;
    while (cursor && steps < 12) {
      const next = await run(false, cursor);
      totalChecked += next.bookingsChecked;
      cursor = next.nextCursor;
      steps += 1;
    }
    expect(steps).toBeLessThan(12);
    expect(totalChecked).toBe(bookingIds.length);
  }, 60_000);

  test("large payment-history re-verification is budgeted, resumable, and never patches partial totals", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, "Budgeted Payment Reverify");
    const bookingId = await insertBooking(ctx, {
      organizationId: org,
      participantProfileId: ctx.harleyId,
      title: "Budgeted payment reverify",
      description: "fixture",
      totalCents: 1_800,
      totalPaidCents: 0,
      status: "approved",
    });
    const proofNote = "p".repeat(950_000);
    await batchInsert(ctx, 18, 3, (c, i) =>
      c.db.insert("payments", {
        organizationId: org,
        bookingId,
        kind: "payment",
        amountCents: 100,
        mode: "cash",
        reference: `reverify-large-${i}`,
        status: "recorded",
        proofFileIds: [],
        recordedBy: ctx.harleyId,
        proofNote,
      }),
    );
    const firstRowCursor = await ctx.t.run(async (c) => {
      const page = await listPaymentDocsPageByBooking(c, {
        organizationId: org,
        bookingId,
        limit: 1,
      });
      if (!page.nextCursor) throw new Error("expected first-row cursor");
      return page.nextCursor;
    });
    const now = Date.now();
    const step = (cursor: ReconciliationCursor | undefined) =>
      ctx.t.mutation(internal.reconciliation.runReconciliation, {
        organizationId: org,
        fix: true,
        limit: 50,
        now,
        cursor,
      });

    const first = await step({
      phase: "organizations",
      organizationId: org,
      stages: ["bookings"],
      paymentBookingId: bookingId,
      paymentCursor: firstRowCursor,
      paymentSum: 0,
      paymentSnapshotTotalPaid: 0,
    });
    expect(first.hasMore).toBe(true);
    expect(first.truncatedScans).toContain("workBudget");
    expect(first.paidRepaired).toBe(0);
    expect(first.bookingsChecked).toBe(0);
    expect(await getPaid(ctx, bookingId)).toBe(0);

    const second = await step(first.nextCursor);
    expect(second.hasMore).toBe(true);
    expect(second.truncatedScans).toContain("workBudget");
    expect(second.paidRepaired).toBe(0);
    expect(await getPaid(ctx, bookingId)).toBe(0);

    const third = await step(second.nextCursor);
    expect(third.paidDrift).toBeGreaterThanOrEqual(1);
    expect(third.paidRepaired).toBe(1);
    expect(third.bookingsChecked).toBeGreaterThanOrEqual(1);
    expect(await getPaid(ctx, bookingId)).toBe(1_800);
  }, 60_000);

  test("large foreign-organization payment rows consume raw scan budget and resume without aborting", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Raw Payment Rows A");
    const orgB = await insertOrg(ctx, "Raw Payment Rows B");
    const bookingId = await insertBooking(ctx, {
      organizationId: orgA,
      participantProfileId: ctx.harleyId,
      title: "Foreign raw rows booking",
      description: "fixture",
      totalCents: 1_000,
      totalPaidCents: 0,
      status: "approved",
    });
    const proofNote = "f".repeat(500_000);
    await batchInsert(ctx, 20, 4, (c, i) =>
      c.db.insert("payments", {
        organizationId: orgB,
        bookingId,
        kind: "payment",
        amountCents: 999,
        mode: "cash",
        reference: `foreign-raw-${i}`,
        status: "recorded",
        proofFileIds: [],
        recordedBy: ctx.harleyId,
        proofNote,
      }),
    );
    const now = Date.now();
    const run = (cursor?: ReconciliationCursor) =>
      ctx.t.mutation(internal.reconciliation.runReconciliation, {
        organizationId: orgA,
        fix: false,
        limit: 1,
        now,
        cursor,
      });

    const first = await run();
    expect(first.hasMore).toBe(true);
    expect(first.truncatedScans).toContain("workBudget");
    expect(first.nextCursor?.paymentBookingId).toBe(bookingId);
    expect(first.nextCursor?.paymentCursor).toBeDefined();
    expect(first.bookingsChecked).toBe(0);
    expect(await getPaid(ctx, bookingId)).toBe(0);

    const second = await run(first.nextCursor);
    expect(second.bookingsChecked).toBeGreaterThanOrEqual(1);
    expect(await getPaid(ctx, bookingId)).toBe(0);
  }, 60_000);
});
