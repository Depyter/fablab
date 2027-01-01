import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  confirmPayment,
  markBookingPaid,
  refundPayment,
  voidPayment,
} from "../convex/bookings/service/payments";
import { addMember, insertBooking, insertOrg } from "./fixtures";
import { setupUsers, type TestSetup } from "./helper";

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

  test("remaining daily crons avoid minute 0 and wire expected internal targets", async () => {
    const { default: crons } = await import("../convex/crons");
    expect(crons.isCrons).toBe(true);
    const jobs = crons.crons;
    expect(Object.keys(jobs).sort()).toEqual(
      ["gateway purge orphaned files", "purge expired moderation tasks"].sort(),
    );
    for (const [name, job] of Object.entries(jobs)) {
      expect(job.schedule.type, name).toBe("daily");
      if (job.schedule.type === "daily") {
        expect(job.schedule.minuteUTC, name).toBeTypeOf("number");
        expect(job.schedule.minuteUTC, name).toBeGreaterThan(0);
        expect(job.schedule.minuteUTC, name).toBeLessThanOrEqual(59);
        expect(job.schedule.hourUTC, name).toBeGreaterThanOrEqual(0);
        expect(job.schedule.hourUTC, name).toBeLessThanOrEqual(23);
      }
    }
    expect(jobs["gateway purge orphaned files"]).toMatchObject({
      name: "filesGateway/files:purgeOrphanedFiles",
      schedule: { type: "daily", hourUTC: 3, minuteUTC: 5 },
    });
    expect(jobs["purge expired moderation tasks"]).toMatchObject({
      name: "content/moderationQueue:purgeModerationTasks",
      args: [{ maxAgeMs: 30 * 24 * 60 * 60 * 1000, limit: 200 }],
      schedule: { type: "daily", hourUTC: 4, minuteUTC: 15 },
    });
  });
});
