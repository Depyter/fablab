import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type { QueryCtx } from "../convex/_generated/server";
import {
  listPaymentDocsPageByBooking,
  MAX_BOOKING_CHILD_ROWS,
} from "../convex/bookings/service/bookingsManage";
import { transitionBooking } from "../convex/bookings/service/lifecycle";
import { updateBookingLinePricing } from "../convex/bookings/service/lines";
import {
  assertReferenceNotReservedByIntent,
  listOpenPaymentIntentsForOrg,
  listPaymentIntentDocsByBooking,
  listPaymentIntentDocsPageByBooking,
  reservedIntentCents,
} from "../convex/bookings/service/paymentIntents";
import {
  MAX_PAYMENT_SCAN_LIMIT,
  PAYMENT_STREAM_BATCH_SIZE,
  resolvePaymentScanLimit,
  scanBookingPaymentLedger,
  streamPaymentIntentsByBooking,
  streamPaymentsByBooking,
  sumCommittedPaymentsByBooking,
  sumRecordedPaymentsByBooking,
  sumReservedIntentCentsByBooking,
} from "../convex/bookings/service/paymentMath";
import {
  confirmPayment,
  listPaymentDocsByOrg,
  listPaymentsByBooking,
  listPaymentsForBookingPage,
  markBookingPaid,
  recordPayment,
  refundPayment,
  voidPayment,
} from "../convex/bookings/service/payments";
import { getBookingDetailsForViewer } from "../convex/bookings/service/queries";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const POISON_ROWS = 1001;

async function insertOrgAndBooking(
  ctx: Ctx,
  args: {
    slug: string;
    totalCents: number;
    title: string;
    status?: Doc<"bookings">["status"];
  },
): Promise<{
  organizationId: Id<"organizations">;
  bookingId: Id<"bookings">;
}> {
  return await ctx.t.run(async (c) => {
    const organizationId = await c.db.insert("organizations", {
      name: "Payment Cap Poison Org",
      slug: args.slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    });
    const bookingId = await c.db.insert("bookings", {
      organizationId,
      kind: "service_job",
      participantProfileId: ctx.harleyId,
      title: args.title,
      description: "cap poison fixture",
      notes: "",
      status: args.status ?? "pending",
      totalCents: args.totalCents,
      totalPaidCents: 0,
      stockAllocated: false,
    });
    return { organizationId, bookingId };
  });
}

describe("payment scan limit caps", () => {
  test("resolvePaymentScanLimit enforces an explicit maximum", () => {
    expect(MAX_PAYMENT_SCAN_LIMIT).toBe(10_000);
    expect(PAYMENT_STREAM_BATCH_SIZE).toBe(500);
    expect(resolvePaymentScanLimit(undefined)).toBe(200);
    expect(resolvePaymentScanLimit(1)).toBe(1);
    expect(resolvePaymentScanLimit(MAX_PAYMENT_SCAN_LIMIT)).toBe(
      MAX_PAYMENT_SCAN_LIMIT,
    );
    expect(() => resolvePaymentScanLimit(MAX_PAYMENT_SCAN_LIMIT + 1)).toThrow(
      /limit must be at most 10000/,
    );
    expect(() => resolvePaymentScanLimit(0)).toThrow(
      /limit must be a positive integer/,
    );
    expect(() => resolvePaymentScanLimit(1.5)).toThrow(
      /limit must be a positive integer/,
    );
  });
});

describe("payment aggregate cap poison resistance", () => {
  test("1001 void/unverified payments do not brick confirm, void, record, refund, or mark-paid", async () => {
    const ctx = await setupUsers();
    const { organizationId, bookingId } = await insertOrgAndBooking(ctx, {
      slug: "payment-cap-poison-a",
      totalCents: 10_000,
      title: "Cap poison booking A",
    });
    const actorProfileId = ctx.aeraId;

    // Direct inserts only: this represents legacy/poisoned history below
    // the service layer, not 1001 public calls (which would hit rate
    // limits and prove nothing about stored history). One public-path
    // assertion lives in the intent test below.
    const seed = await ctx.t.run(async (c) => {
      let confirmTargetId: Id<"payments"> | undefined;
      let voidTargetId: Id<"payments"> | undefined;
      let expectedCommittedCents = 0;
      for (let i = 0; i < POISON_ROWS; i += 1) {
        if (i === 0) {
          confirmTargetId = await c.db.insert("payments", {
            organizationId,
            bookingId,
            kind: "payment",
            amountCents: 500,
            mode: "gcash",
            reference: "poison-confirm-target",
            status: "unverified",
            proofFileIds: [],
            recordedBy: ctx.harleyId,
          });
          expectedCommittedCents += 500;
        } else if (i === 1) {
          voidTargetId = await c.db.insert("payments", {
            organizationId,
            bookingId,
            kind: "payment",
            amountCents: 7,
            mode: "gcash",
            reference: "poison-void-target",
            status: "unverified",
            proofFileIds: [],
            recordedBy: ctx.harleyId,
          });
          expectedCommittedCents += 7;
        } else if (i % 3 === 0) {
          // Huge void amounts must be ignored by every aggregate.
          await c.db.insert("payments", {
            organizationId,
            bookingId,
            kind: "payment",
            amountCents: 999_999,
            mode: "cash",
            reference: `poison-void-${i}`,
            status: "void",
            proofFileIds: [],
            recordedBy: ctx.harleyId,
          });
        } else {
          await c.db.insert("payments", {
            organizationId,
            bookingId,
            kind: "payment",
            amountCents: 1,
            mode: "gcash",
            reference: `poison-unverified-${i}`,
            status: "unverified",
            proofFileIds: [],
            recordedBy: ctx.harleyId,
          });
          expectedCommittedCents += 1;
        }
      }
      const recordedId = await c.db.insert("payments", {
        organizationId,
        bookingId,
        kind: "payment",
        amountCents: 2000,
        mode: "cash",
        reference: "poison-recorded-refundable",
        status: "recorded",
        proofFileIds: [],
        recordedBy: ctx.harleyId,
      });
      expectedCommittedCents += 2000;
      if (!confirmTargetId || !voidTargetId) {
        throw new Error("seed targets missing");
      }
      return {
        confirmTargetId,
        voidTargetId,
        recordedId,
        expectedCommittedCents,
      };
    });

    // Streaming helpers: full history in keyset order, no row cap.
    const aggregates = await ctx.t.run(async (c) => {
      const visited: Array<[number, string]> = [];
      await streamPaymentsByBooking(c, { bookingId, organizationId }, (row) => {
        visited.push([row._creationTime, row._id]);
      });
      let earlyExitVisited = 0;
      await streamPaymentsByBooking(c, { bookingId }, () => {
        earlyExitVisited += 1;
        return earlyExitVisited < 3;
      });
      return {
        visited,
        earlyExitVisited,
        recordedCents: await sumRecordedPaymentsByBooking(c, { bookingId }),
        committedCents: await sumCommittedPaymentsByBooking(c, { bookingId }),
        ledger: await scanBookingPaymentLedger(c, {
          bookingId,
          organizationId,
        }),
      };
    });
    expect(aggregates.visited).toHaveLength(POISON_ROWS + 1);
    for (let i = 1; i < aggregates.visited.length; i += 1) {
      const [prevTime, prevId] = aggregates.visited[i - 1] as [number, string];
      const [time, id] = aggregates.visited[i] as [number, string];
      expect(time > prevTime || (time === prevTime && id > prevId)).toBe(true);
    }
    expect(aggregates.earlyExitVisited).toBe(3);
    expect(aggregates.recordedCents).toBe(2000);
    expect(aggregates.committedCents).toBe(seed.expectedCommittedCents);
    expect(aggregates.ledger.recordedCents).toBe(2000);
    expect(aggregates.ledger.committedCents).toBe(seed.expectedCommittedCents);
    expect(aggregates.ledger.latestRecordedPayment?._id).toBe(seed.recordedId);

    // Listing helpers return bounded pages without crashing past 1000 rows,
    // cursor pagination traverses every row cleanly, and getBookingDetails
    // never crashes while computing the exact receipt behind poison rows.
    const boundedPayments = await ctx.t.run((c) =>
      listPaymentsByBooking(c, { organizationId, bookingId }),
    );
    expect(boundedPayments).toHaveLength(MAX_BOOKING_CHILD_ROWS);

    const pagedPayments = await ctx.t.run(async (c) => {
      const booking = await c.db.get("bookings", bookingId);
      if (!booking) throw new Error("booking missing");
      const page1 = await listPaymentsForBookingPage(c, {
        organizationId,
        booking,
      });
      const page2 = page1.nextCursor
        ? await listPaymentsForBookingPage(c, {
            organizationId,
            booking,
            cursor: page1.nextCursor,
          })
        : null;
      const details = await getBookingDetailsForViewer(c, {
        organizationId,
        booking,
        viewerProfileId: actorProfileId,
        viewerIsStaff: true,
      });
      return { page1, page2, details };
    });
    expect(pagedPayments.page1.items).toHaveLength(MAX_BOOKING_CHILD_ROWS);
    expect(pagedPayments.page1.truncated).toBe(true);
    expect(pagedPayments.page2?.items).toHaveLength(2);
    expect(pagedPayments.page2?.truncated).toBe(false);
    expect(
      new Set([
        ...pagedPayments.page1.items.map((p) => p._id),
        ...(pagedPayments.page2?.items.map((p) => p._id) ?? []),
      ]).size,
    ).toBe(POISON_ROWS + 1);
    expect(pagedPayments.details.payments).toHaveLength(MAX_BOOKING_CHILD_ROWS);
    expect(pagedPayments.details.truncated).toBe(true);
    expect(pagedPayments.details.truncation.payments).toBe(true);
    expect(pagedPayments.details.receipt?.paymentId).toBe(seed.recordedId);

    await expect(
      ctx.t.run((c) =>
        listPaymentDocsByOrg(c, {
          organizationId,
          limit: MAX_PAYMENT_SCAN_LIMIT + 1,
        }),
      ),
    ).rejects.toThrow(/limit must be at most 10000/);

    // confirm (unverified -> recorded) recomputes the recorded total.
    const confirmed = await ctx.t.run((c) =>
      confirmPayment(c, {
        organizationId,
        actorProfileId,
        paymentId: seed.confirmTargetId,
      }),
    );
    expect(confirmed.totalPaidCents).toBe(2500);
    expect(confirmed.bookingStatus).toBe("pending");

    // void recomputes without changing the recorded total.
    const voided = await ctx.t.run((c) =>
      voidPayment(c, {
        organizationId,
        actorProfileId,
        paymentId: seed.voidTargetId,
      }),
    );
    expect(voided.totalPaidCents).toBe(2500);

    // record a new trusted payment through the service path.
    const recorded = await ctx.t.run(async (c) => {
      const booking = await c.db.get("bookings", bookingId);
      if (!booking) throw new Error("booking missing");
      return await recordPayment(c, {
        organizationId,
        booking,
        actorProfileId,
        actorIsPlatformAdmin: true,
        actorIsTrustedRecorder: true,
        amountCents: 1000,
        mode: "cash",
        reference: "poison-new-recorded",
      });
    });
    expect(recorded.paymentStatus).toBe("recorded");
    expect(recorded.totalPaidCents).toBe(3500);

    // refund guard sums streamed history; exact-key replay is idempotent.
    const refunded = await ctx.t.run((c) =>
      refundPayment(c, {
        organizationId,
        actorProfileId,
        paymentId: seed.recordedId,
        amountCents: 300,
        reference: "poison-refund-1",
      }),
    );
    expect(refunded.totalPaidCents).toBe(3200);
    const refundReplay = await ctx.t.run((c) =>
      refundPayment(c, {
        organizationId,
        actorProfileId,
        paymentId: seed.recordedId,
        amountCents: 300,
        reference: "poison-refund-1",
      }),
    );
    expect(refundReplay.refundId).toBe(refunded.refundId);
    expect(refundReplay.totalPaidCents).toBe(3200);

    // mark-paid records the streamed remaining balance in one pass.
    const committedBeforeMarkPaid =
      seed.expectedCommittedCents - 7 + 1000 - 300;
    const remainingBeforeMarkPaid = 10_000 - committedBeforeMarkPaid;
    const marked = await ctx.t.run((c) =>
      markBookingPaid(c, {
        organizationId,
        actorProfileId,
        actorIsPlatformAdmin: true,
        bookingId,
        receiptString: "poison-mark-paid-ref",
        paymentMode: "cash",
        proof: "poison mark-paid proof",
      }),
    );
    expect(marked.paymentId).not.toBeNull();
    expect(marked.totalPaidCents).toBe(3200 + remainingBeforeMarkPaid);
    expect(marked.bookingStatus).toBe("pending");

    const bookingDoc = await ctx.t.run((c) => c.db.get("bookings", bookingId));
    expect(bookingDoc?.totalPaidCents).toBe(marked.totalPaidCents);
  }, 60_000);

  test("markBookingPaid amend branch finds latest recorded payment past poison history", async () => {
    const ctx = await setupUsers();
    const { organizationId, bookingId } = await insertOrgAndBooking(ctx, {
      slug: "payment-cap-poison-b",
      totalCents: 2000,
      title: "Cap poison booking B",
    });

    const recordedId = await ctx.t.run(async (c) => {
      for (let i = 0; i < POISON_ROWS; i += 1) {
        await c.db.insert("payments", {
          organizationId,
          bookingId,
          kind: "payment",
          amountCents: i % 2 === 0 ? 999_999 : 1,
          mode: i % 2 === 0 ? "cash" : "gcash",
          reference: `poison-b-${i}`,
          status: i % 2 === 0 ? "void" : "unverified",
          proofFileIds: [],
          recordedBy: ctx.harleyId,
        });
      }
      return await c.db.insert("payments", {
        organizationId,
        bookingId,
        kind: "payment",
        amountCents: 2000,
        mode: "cash",
        reference: "poison-b-recorded",
        status: "recorded",
        proofFileIds: [],
        recordedBy: ctx.harleyId,
      });
    });

    // Recorded net (2000) covers the total and committed (2000 + 500
    // unverified singles) >= total, so mark-paid takes the amend branch on
    // the latest recorded payment instead of inserting a new row.
    const marked = await ctx.t.run((c) =>
      markBookingPaid(c, {
        organizationId,
        actorProfileId: ctx.aeraId,
        actorIsPlatformAdmin: true,
        bookingId,
        receiptString: "poison-b-amended-ref",
        paymentMode: "gcash",
        proof: "poison-b amended proof",
      }),
    );
    expect(marked.paymentId).toBe(recordedId);
    expect(marked.totalPaidCents).toBe(2000);
    const amended = await ctx.t.run((c) => c.db.get("payments", recordedId));
    expect(amended).toMatchObject({
      reference: "poison-b-amended-ref",
      mode: "gcash",
      proofNote: "poison-b amended proof",
      status: "recorded",
    });
  }, 60_000);

  test("1001 terminal payment intents do not brick reserved calc, record, settle, or intent creation", async () => {
    const ctx = await setupUsers();
    const { organizationId, bookingId } = await insertOrgAndBooking(ctx, {
      slug: "payment-cap-poison-c",
      totalCents: 10_000,
      title: "Cap poison booking C",
    });
    const now = Date.now();

    const seed = await ctx.t.run(async (c) => {
      const terminalStatuses = ["cancelled", "failed", "succeeded"] as const;
      for (let i = 0; i < POISON_ROWS; i += 1) {
        await c.db.insert("paymentIntents", {
          organizationId,
          bookingId,
          provider: "manual",
          amountCents: 999_999,
          status: terminalStatuses[i % terminalStatuses.length] as
            | "cancelled"
            | "failed"
            | "succeeded",
          createdBy: ctx.harleyId,
          expiresAt: now + 60_000,
        });
      }
      const openReservedId = await c.db.insert("paymentIntents", {
        organizationId,
        bookingId,
        provider: "manual",
        amountCents: 700,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: now + 60_000,
      });
      await c.db.insert("paymentIntents", {
        organizationId,
        bookingId,
        provider: "manual",
        amountCents: 8888,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: now - 1000,
      });
      const settleTargetId = await c.db.insert("paymentIntents", {
        organizationId,
        bookingId,
        provider: "manual",
        amountCents: 600,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: now + 60_000,
      });
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: ctx.harleyId,
        role: "member",
        status: "active",
      });
      return { openReservedId, settleTargetId };
    });

    const streamed = await ctx.t.run(async (c) => {
      let intentCount = 0;
      await streamPaymentIntentsByBooking(c, { bookingId }, () => {
        intentCount += 1;
      });
      return {
        intentCount,
        reserved: await reservedIntentCents(c, {
          organizationId,
          bookingId,
          now,
        }),
        reservedExcludingSettle: await sumReservedIntentCentsByBooking(c, {
          bookingId,
          organizationId,
          now,
          excludeIntentId: seed.settleTargetId,
        }),
        openAtMax: await listOpenPaymentIntentsForOrg(c, {
          organizationId,
          limit: MAX_PAYMENT_SCAN_LIMIT,
        }),
      };
    });
    expect(streamed.intentCount).toBe(POISON_ROWS + 3);
    // Only the two unexpired requiresAction rows reserve (700 + 600);
    // terminal and expired rows are streamed past without amount checks.
    expect(streamed.reserved).toBe(1300);
    expect(streamed.reservedExcludingSettle).toBe(700);
    expect(streamed.openAtMax).toHaveLength(3);
    await expect(
      ctx.t.run((c) =>
        listOpenPaymentIntentsForOrg(c, {
          organizationId,
          limit: MAX_PAYMENT_SCAN_LIMIT + 1,
        }),
      ),
    ).rejects.toThrow(/limit must be at most 10000/);

    // Reference guard streams past 1001 terminal intents to find the
    // settle target's reserved provider reference after the poison block.
    await expect(
      ctx.t.run((c) =>
        assertReferenceNotReservedByIntent(c, {
          organizationId,
          bookingId,
          reference: `manual:${seed.settleTargetId}`,
        }),
      ),
    ).rejects.toThrow(/matches a reserved payment intent reference/);
    await expect(
      ctx.t.run((c) =>
        assertReferenceNotReservedByIntent(c, {
          organizationId,
          bookingId,
          reference: `manual:${seed.settleTargetId}`,
          allowedIntentId: seed.settleTargetId,
        }),
      ),
    ).resolves.toBeNull();
    await expect(
      ctx.t.run((c) =>
        assertReferenceNotReservedByIntent(c, {
          organizationId,
          bookingId,
          reference: "participant-plain-ref",
        }),
      ),
    ).resolves.toBeNull();

    // Public path: participant submits an unverified payment (exercises
    // the streamed reference guard + committed/reserved balance caps).
    const submitted = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId,
        amountCents: 1000,
        mode: "gcash",
        reference: "intent-poison-participant-1",
      },
    );
    expect(submitted.paymentStatus).toBe("unverified");
    expect(submitted.totalPaidCents).toBe(0);

    // Public path: internal settle endpoint records through the shared
    // recordPaymentRecord path with its own reservation excluded.
    const settled = await ctx.t.mutation(
      internal.bookings.paymentIntents.settlePaymentIntent,
      { intentId: seed.settleTargetId },
    );
    expect(settled.status).toBe("succeeded");
    expect(settled.totalPaidCents).toBe(600);
    const settledPayment = await ctx.t.run((c) =>
      c.db.get("payments", settled.paymentId),
    );
    expect(settledPayment).toMatchObject({
      amountCents: 600,
      status: "recorded",
      paymentIntentId: seed.settleTargetId,
    });

    // Public path: the participant creates a new intent; creation reads
    // streamed committed + reserved totals past the poison history.
    const created = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId,
        amountCents: 100,
        provider: "stub",
      },
    );
    expect(created.status).toBe("requiresAction");
    const reservedAfter = await ctx.t.run((c) =>
      reservedIntentCents(c, { organizationId, bookingId }),
    );
    expect(reservedAfter).toBe(800);
  }, 60_000);

  test("lifecycle paid gate and prepaid auto-advance survive 1001 void/unverified payments", async () => {
    const ctx = await setupUsers();
    const { organizationId, bookingId } = await insertOrgAndBooking(ctx, {
      slug: "payment-cap-poison-d",
      totalCents: 2000,
      title: "Cap poison booking D",
      status: "completed",
    });

    await ctx.t.run(async (c) => {
      for (let i = 0; i < POISON_ROWS; i += 1) {
        await c.db.insert("payments", {
          organizationId,
          bookingId,
          kind: "payment",
          amountCents: i % 2 === 0 ? 999_999 : 1,
          mode: i % 2 === 0 ? "cash" : "gcash",
          reference: `poison-d-${i}`,
          status: i % 2 === 0 ? "void" : "unverified",
          proofFileIds: [],
          recordedBy: ctx.harleyId,
        });
      }
    });

    const transitionPaidViaLifecycle = () =>
      ctx.t.run(async (c) => {
        const booking = await c.db.get("bookings", bookingId);
        if (!booking) throw new Error("booking missing");
        return await transitionBooking(c, {
          booking,
          to: "paid",
          actorKind: "system",
          actorProfileId: ctx.aeraId,
        });
      });

    // Coverage gate still enforces payment: with only void/unverified
    // history the transition rejects as not fully paid (not with the old
    // listing-cap error), and the booking is untouched.
    await expect(transitionPaidViaLifecycle()).rejects.toThrow(
      /Booking is not fully paid/,
    );
    const bookingAfterGate = await ctx.t.run((c) =>
      c.db.get("bookings", bookingId),
    );
    expect(bookingAfterGate?.status).toBe("completed");

    await ctx.t.run((c) =>
      c.db.insert("payments", {
        organizationId,
        bookingId,
        kind: "payment",
        amountCents: 2000,
        mode: "cash",
        reference: "poison-d-recorded",
        status: "recorded",
        proofFileIds: [],
        recordedBy: ctx.harleyId,
      }),
    );

    // completed -> paid (system) streams the recorded total past the
    // 1001-row poison history instead of failing closed at the cap.
    const paid = await transitionPaidViaLifecycle();
    expect(paid).toEqual({
      from: "completed",
      to: "paid",
      changed: true,
      registrationStatus: null,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bookingId)))?.status,
    ).toBe("paid");

    // Prepaid auto-advance re-check: reverting paid -> completed (staff)
    // must immediately re-advance to paid through the same streamed gate.
    const reverted = await ctx.t.run(async (c) => {
      const booking = await c.db.get("bookings", bookingId);
      if (!booking) throw new Error("booking missing");
      return await transitionBooking(c, {
        booking,
        to: "completed",
        actorKind: "staff",
        actorProfileId: ctx.aeraId,
      });
    });
    expect(reverted).toMatchObject({
      from: "paid",
      to: "paid",
      changed: true,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bookingId)))?.status,
    ).toBe("paid");
  }, 60_000);

  test("line pricing recompute streams past 1001 void/unverified payments and 1001 terminal intents", async () => {
    const ctx = await setupUsers();
    const { organizationId, bookingId } = await insertOrgAndBooking(ctx, {
      slug: "payment-cap-poison-e",
      totalCents: 5000,
      title: "Cap poison booking E",
    });
    const now = Date.now();

    const seed = await ctx.t.run(async (c) => {
      const nowInTx = Date.now();
      let expectedCommittedCents = 0;
      for (let i = 0; i < POISON_ROWS; i += 1) {
        if (i % 3 === 0) {
          // Huge void amounts must be ignored by the committed aggregate.
          await c.db.insert("payments", {
            organizationId,
            bookingId,
            kind: "payment",
            amountCents: 999_999,
            mode: "cash",
            reference: `poison-e-void-${i}`,
            status: "void",
            proofFileIds: [],
            recordedBy: ctx.harleyId,
          });
        } else {
          await c.db.insert("payments", {
            organizationId,
            bookingId,
            kind: "payment",
            amountCents: 1,
            mode: "gcash",
            reference: `poison-e-unverified-${i}`,
            status: "unverified",
            proofFileIds: [],
            recordedBy: ctx.harleyId,
          });
          expectedCommittedCents += 1;
        }
      }
      await c.db.insert("payments", {
        organizationId,
        bookingId,
        kind: "payment",
        amountCents: 1333,
        mode: "cash",
        reference: "poison-e-recorded",
        status: "recorded",
        proofFileIds: [],
        recordedBy: ctx.harleyId,
      });
      expectedCommittedCents += 1333;

      const terminalStatuses = ["cancelled", "failed", "succeeded"] as const;
      for (let i = 0; i < POISON_ROWS; i += 1) {
        await c.db.insert("paymentIntents", {
          organizationId,
          bookingId,
          provider: "manual",
          amountCents: 999_999,
          status: terminalStatuses[i % terminalStatuses.length] as
            | "cancelled"
            | "failed"
            | "succeeded",
          createdBy: ctx.harleyId,
          expiresAt: nowInTx + 60_000,
        });
      }
      await c.db.insert("paymentIntents", {
        organizationId,
        bookingId,
        provider: "manual",
        amountCents: 700,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: nowInTx + 60_000,
      });
      await c.db.insert("paymentIntents", {
        organizationId,
        bookingId,
        provider: "manual",
        amountCents: 8888,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: nowInTx - 1000,
      });

      const lineId = await c.db.insert("bookingLines", {
        organizationId,
        bookingId,
        itemId: "ticket",
        kind: "flat",
        description: "poison-e line",
        startsAt: nowInTx + 3_600_000,
        endsAt: nowInTx + 7_200_000,
        quantity: 1,
        setupFeeCents: 1000,
        timeCostCents: 0,
        materialCostCents: 0,
        lineTotalCents: 1000,
        rateCents: 0,
        unitName: "unit",
        durationMinutes: 60,
      });
      return { lineId, expectedCommittedCents };
    });
    // 667 unverified singles (1001 rows minus 334 voids) + 1333 recorded.
    expect(seed.expectedCommittedCents).toBe(2000);

    // Listing helpers return bounded pages without crashing past 1000 rows,
    // cursor pagination traverses every payment and intent cleanly, and the
    // streamed aggregates exclude void/terminal/expired rows.
    const boundedCheck = await ctx.t.run(async (c) => {
      const paymentsFirst = await listPaymentsByBooking(c, {
        organizationId,
        bookingId,
      });
      const paymentPage1 = await listPaymentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        limit: MAX_BOOKING_CHILD_ROWS,
      });
      const paymentPage2 = paymentPage1.nextCursor
        ? await listPaymentDocsPageByBooking(c, {
            organizationId,
            bookingId,
            limit: MAX_BOOKING_CHILD_ROWS,
            cursor: paymentPage1.nextCursor,
          })
        : null;
      const intentsFirst = await listPaymentIntentDocsByBooking(c, {
        organizationId,
        bookingId,
      });
      const intentPage1 = await listPaymentIntentDocsPageByBooking(c, {
        organizationId,
        bookingId,
      });
      const intentPage2 = intentPage1.nextCursor
        ? await listPaymentIntentDocsPageByBooking(c, {
            organizationId,
            bookingId,
            cursor: intentPage1.nextCursor,
          })
        : null;
      return {
        paymentsFirst,
        paymentPage1,
        paymentPage2,
        intentsFirst,
        intentPage1,
        intentPage2,
      };
    });
    expect(boundedCheck.paymentsFirst).toHaveLength(MAX_BOOKING_CHILD_ROWS);
    expect(boundedCheck.paymentPage1.truncated).toBe(true);
    expect(boundedCheck.paymentPage2?.rows).toHaveLength(2);
    expect(boundedCheck.paymentPage2?.truncated).toBe(false);
    expect(boundedCheck.intentsFirst).toHaveLength(MAX_BOOKING_CHILD_ROWS);
    expect(boundedCheck.intentPage1.truncated).toBe(true);
    expect(boundedCheck.intentPage2?.rows).toHaveLength(3);
    expect(boundedCheck.intentPage2?.truncated).toBe(false);
    expect(
      new Set([
        ...boundedCheck.intentPage1.rows.map((i) => i._id),
        ...(boundedCheck.intentPage2?.rows.map((i) => i._id) ?? []),
      ]).size,
    ).toBe(POISON_ROWS + 2);
    const streamed = await ctx.t.run(async (c) => ({
      committed: await sumCommittedPaymentsByBooking(c, {
        bookingId,
        organizationId,
      }),
      reserved: await sumReservedIntentCentsByBooking(c, {
        bookingId,
        organizationId,
        now,
      }),
    }));
    expect(streamed.committed).toBe(2000);
    expect(streamed.reserved).toBe(700);

    // Repricing the line recomputes the booking total through the streamed
    // paid/reserved floor (2000 committed + 700 reserved <= 5000) instead of
    // throwing the listing-cap error.
    const repriced = await ctx.t.run((c) =>
      updateBookingLinePricing(c, {
        organizationId,
        actorProfileId: ctx.aeraId,
        bookingId,
        lineId: seed.lineId,
        setupFeeCents: 5000,
        rateCents: 0,
        unitName: "unit",
      }),
    );
    expect(repriced.lineTotalCents).toBe(5000);
    expect(repriced.totalCents).toBe(5000);
    const bookingDoc = await ctx.t.run((c) => c.db.get("bookings", bookingId));
    expect(bookingDoc?.totalCents).toBe(5000);
    expect(bookingDoc?.totalPaidCents).toBe(0);
  }, 60_000);

  test("payment & paymentIntent page helpers reject malformed/mismatched cursors and invalid limits, and advance cursor past skipped rows", async () => {
    const ctx = await setupUsers();
    const { organizationId, bookingId } = await insertOrgAndBooking(ctx, {
      slug: "payment-cursor-validation",
      totalCents: 10_000,
      title: "Cursor validation booking",
    });
    const now = Date.now();
    const seeded = await ctx.t.run(async (c) => {
      for (let i = 0; i < 3; i += 1) {
        await c.db.insert("payments", {
          organizationId,
          bookingId,
          kind: "payment",
          amountCents: 100,
          mode: "cash",
          reference: `cursor-pay-${i}`,
          status: "recorded",
          proofFileIds: [],
          recordedBy: ctx.harleyId,
        });
      }
      const open1 = await c.db.insert("paymentIntents", {
        organizationId,
        bookingId,
        provider: "manual",
        amountCents: 100,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: now + 60_000,
      });
      for (let i = 0; i < 8; i += 1) {
        await c.db.insert("paymentIntents", {
          organizationId,
          bookingId,
          provider: "manual",
          amountCents: 100,
          status: "cancelled",
          createdBy: ctx.harleyId,
          expiresAt: now + 60_000,
        });
      }
      const open2 = await c.db.insert("paymentIntents", {
        organizationId,
        bookingId,
        provider: "manual",
        amountCents: 100,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: now + 60_000,
      });
      // Trailing non-matching cancelled rows after last matching requiresAction.
      for (let i = 0; i < 5; i += 1) {
        await c.db.insert("paymentIntents", {
          organizationId,
          bookingId,
          provider: "manual",
          amountCents: 100,
          status: "cancelled",
          createdBy: ctx.harleyId,
          expiresAt: now + 60_000,
        });
      }
      return { open1, open2 };
    });

    // Cursor order/status mismatch rejection.
    const payAsc = await ctx.t.run((c) =>
      listPaymentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        order: "asc",
        limit: 1,
      }),
    );
    expect(payAsc.nextCursor).toBeDefined();
    await expect(
      ctx.t.run((c) =>
        listPaymentDocsPageByBooking(c, {
          organizationId,
          bookingId,
          order: "desc",
          limit: 1,
          cursor: payAsc.nextCursor,
        }),
      ),
    ).rejects.toThrow(/Invalid payment page cursor/);

    const intentAscFiltered = await ctx.t.run((c) =>
      listPaymentIntentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        order: "asc",
        status: "requiresAction",
        limit: 1,
      }),
    );
    expect(intentAscFiltered.items.map((i) => i._id)).toEqual([seeded.open1]);
    expect(intentAscFiltered.hasMore).toBe(true);
    expect(intentAscFiltered.nextCursor).toBeDefined();

    // Reusing cursor with different order or different/omitted status rejects.
    await expect(
      ctx.t.run((c) =>
        listPaymentIntentDocsPageByBooking(c, {
          organizationId,
          bookingId,
          order: "desc",
          status: "requiresAction",
          limit: 1,
          cursor: intentAscFiltered.nextCursor,
        }),
      ),
    ).rejects.toThrow(/Invalid payment intent page cursor/);
    await expect(
      ctx.t.run((c) =>
        listPaymentIntentDocsPageByBooking(c, {
          organizationId,
          bookingId,
          order: "asc",
          status: "cancelled",
          limit: 1,
          cursor: intentAscFiltered.nextCursor,
        }),
      ),
    ).rejects.toThrow(/Invalid payment intent page cursor/);
    await expect(
      ctx.t.run((c) =>
        listPaymentIntentDocsPageByBooking(c, {
          organizationId,
          bookingId,
          order: "asc",
          limit: 1,
          cursor: intentAscFiltered.nextCursor,
        }),
      ),
    ).rejects.toThrow(/Invalid payment intent page cursor/);

    // Page 2 with matching order + status lands immediately on open2 and sees
    // trailing cancelled rows exhaust cleanly => hasMore: false (no empty page).
    const intentAscFilteredP2 = await ctx.t.run((c) =>
      listPaymentIntentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        order: "asc",
        status: "requiresAction",
        limit: 1,
        cursor: intentAscFiltered.nextCursor,
      }),
    );
    expect(intentAscFilteredP2.items.map((i) => i._id)).toEqual([seeded.open2]);
    expect(intentAscFilteredP2.hasMore).toBe(false);
    expect(intentAscFilteredP2.truncated).toBe(false);
    expect(intentAscFilteredP2.nextCursor).toBeUndefined();

    // Malformed cursors & invalid limits.
    const badCursors = [
      "not-json",
      "null",
      "[]",
      "{}",
      JSON.stringify({ order: "asc", creationTime: 1, id: "" }),
      JSON.stringify({ order: "asc", status: null, creationTime: 1, id: "" }),
    ];
    for (const badCursor of badCursors) {
      await expect(
        ctx.t.run((c) =>
          listPaymentDocsPageByBooking(c, {
            organizationId,
            bookingId,
            cursor: badCursor,
          }),
        ),
      ).rejects.toThrow(/Invalid payment page cursor/);
      await expect(
        ctx.t.run((c) =>
          listPaymentIntentDocsPageByBooking(c, {
            organizationId,
            bookingId,
            cursor: badCursor,
          }),
        ),
      ).rejects.toThrow(/Invalid payment intent page cursor/);
    }
    for (const badLimit of [0, -1, 1.5, 5001]) {
      await expect(
        ctx.t.run((c) =>
          listPaymentDocsPageByBooking(c, {
            organizationId,
            bookingId,
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
    }
    for (const badLimit of [0, -1, 1.5, MAX_BOOKING_CHILD_ROWS + 1]) {
      await expect(
        ctx.t.run((c) =>
          listPaymentIntentDocsPageByBooking(c, {
            organizationId,
            bookingId,
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
    }
  });

  test("equal-timestamp tie-breaking traverses listPaymentDocsPageByBooking and listPaymentIntentDocsPageByBooking with zero skips/duplicates", async () => {
    type Op = "eq" | "gt" | "gte" | "lt" | "lte";
    type Val = string | number;
    type FVal = { kind: "field"; name: string } | Val | boolean;
    type FExpr =
      | { kind: "compare"; op: Op; left: FVal; right: FVal }
      | { kind: "and"; expressions: Array<FExpr> }
      | { kind: "or"; expressions: Array<FExpr> };

    const cmpVals = (a: unknown, b: unknown): number => {
      if (a === b) return 0;
      if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;
      const sa = String(a);
      const sb = String(b);
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    };
    const matchOp = (op: Op, c: number) =>
      op === "eq"
        ? c === 0
        : op === "gt"
          ? c > 0
          : op === "gte"
            ? c >= 0
            : op === "lt"
              ? c < 0
              : c <= 0;
    const evalExpr = (
      doc: Record<string, unknown>,
      expr: FExpr | boolean,
    ): boolean => {
      if (typeof expr === "boolean") return expr;
      if (expr.kind === "and") {
        return expr.expressions.every((e) => evalExpr(doc, e));
      }
      if (expr.kind === "or") {
        return expr.expressions.some((e) => evalExpr(doc, e));
      }
      const r = (v: FVal) => (typeof v === "object" ? doc[v.name] : v);
      return matchOp(expr.op, cmpVals(r(expr.left), r(expr.right)));
    };

    const orgId = "org_pay_tie" as Id<"organizations">;
    const bookingId = "book_pay_tie" as Id<"bookings">;
    const userId = "user_pay_tie" as Id<"userProfile">;
    const payments: Array<Doc<"payments">> = [
      "pay_004",
      "pay_001",
      "pay_005",
      "pay_002",
      "pay_003",
    ].map((id) => ({
      _id: id as Id<"payments">,
      _creationTime: 777,
      organizationId: orgId,
      bookingId,
      kind: "payment",
      amountCents: 100,
      mode: "cash",
      reference: `ref-${id}`,
      status: "recorded",
      proofFileIds: [],
      recordedBy: userId,
    }));
    const intents: Array<Doc<"paymentIntents">> = [
      "pi_003",
      "pi_005",
      "pi_001",
      "pi_004",
      "pi_002",
    ].map((id) => ({
      _id: id as Id<"paymentIntents">,
      _creationTime: 888,
      organizationId: orgId,
      bookingId,
      provider: "manual",
      amountCents: 100,
      status: "requiresAction",
      createdBy: userId,
      expiresAt: 9_999_999,
    }));

    const tables: Record<string, ReadonlyArray<Record<string, unknown>>> = {
      payments,
      paymentIntents: intents,
    };
    const fakeCtx = {
      db: {
        query(table: string) {
          return {
            withIndex(_indexName: string, rangeFn: (q: unknown) => unknown) {
              const filters: Array<{ op: Op; field: string; value: Val }> = [];
              const rb = {
                eq: (f: string, v: Val) => {
                  filters.push({ op: "eq", field: f, value: v });
                  return rb;
                },
                gt: (f: string, v: Val) => {
                  filters.push({ op: "gt", field: f, value: v });
                  return rb;
                },
                gte: (f: string, v: Val) => {
                  filters.push({ op: "gte", field: f, value: v });
                  return rb;
                },
                lt: (f: string, v: Val) => {
                  filters.push({ op: "lt", field: f, value: v });
                  return rb;
                },
                lte: (f: string, v: Val) => {
                  filters.push({ op: "lte", field: f, value: v });
                  return rb;
                },
              };
              rangeFn(rb);
              const fb = {
                field: (name: string): FVal => ({ kind: "field", name }),
                eq: (left: FVal, right: FVal): FExpr => ({
                  kind: "compare",
                  op: "eq",
                  left,
                  right,
                }),
                gt: (left: FVal, right: FVal): FExpr => ({
                  kind: "compare",
                  op: "gt",
                  left,
                  right,
                }),
                gte: (left: FVal, right: FVal): FExpr => ({
                  kind: "compare",
                  op: "gte",
                  left,
                  right,
                }),
                lt: (left: FVal, right: FVal): FExpr => ({
                  kind: "compare",
                  op: "lt",
                  left,
                  right,
                }),
                lte: (left: FVal, right: FVal): FExpr => ({
                  kind: "compare",
                  op: "lte",
                  left,
                  right,
                }),
                and: (...expressions: Array<FExpr>): FExpr => ({
                  kind: "and",
                  expressions,
                }),
                or: (...expressions: Array<FExpr>): FExpr => ({
                  kind: "or",
                  expressions,
                }),
              };
              const makeQ = (
                order: "asc" | "desc",
                pred: ((doc: Record<string, unknown>) => boolean) | null,
              ) => ({
                order(dir: "asc" | "desc") {
                  return makeQ(dir, pred);
                },
                filter(fn: (q: typeof fb) => FExpr | boolean) {
                  const expr = fn(fb);
                  return makeQ(order, (doc) => evalExpr(doc, expr));
                },
                async take(count: number) {
                  const dir = order === "asc" ? 1 : -1;
                  const docs = (tables[table] ?? [])
                    .filter((doc) =>
                      filters.every((f) =>
                        matchOp(f.op, cmpVals(doc[f.field], f.value)),
                      ),
                    )
                    .sort((a, b) => {
                      for (const field of [
                        "bookingId",
                        "_creationTime",
                        "_id",
                      ]) {
                        const c = cmpVals(a[field], b[field]);
                        if (c !== 0) return c * dir;
                      }
                      return 0;
                    });
                  const out: Array<Record<string, unknown>> = [];
                  for (const doc of docs) {
                    if (pred === null || pred(doc)) {
                      out.push(doc);
                      if (out.length >= count) break;
                    }
                  }
                  return out;
                },
              });
              return makeQ("asc", null);
            },
          };
        },
      },
    } as unknown as Pick<QueryCtx, "db">;

    for (const order of ["asc", "desc"] as const) {
      const expectedPay =
        order === "asc"
          ? ["pay_001", "pay_002", "pay_003", "pay_004", "pay_005"]
          : ["pay_005", "pay_004", "pay_003", "pay_002", "pay_001"];
      const expectedPi =
        order === "asc"
          ? ["pi_001", "pi_002", "pi_003", "pi_004", "pi_005"]
          : ["pi_005", "pi_004", "pi_003", "pi_002", "pi_001"];

      for (const pageSize of [1, 2]) {
        const payIds: Array<string> = [];
        let cursor: string | undefined;
        while (true) {
          const page = await listPaymentDocsPageByBooking(fakeCtx, {
            organizationId: orgId,
            bookingId,
            order,
            limit: pageSize,
            cursor,
          });
          payIds.push(...page.rows.map((r) => r._id));
          if (!page.truncated) {
            expect(page.nextCursor).toBeUndefined();
            break;
          }
          cursor = page.nextCursor;
        }
        expect(payIds).toEqual(expectedPay);

        const piIds: Array<string> = [];
        let piCursor: string | undefined;
        while (true) {
          const page = await listPaymentIntentDocsPageByBooking(fakeCtx, {
            organizationId: orgId,
            bookingId,
            order,
            status: "requiresAction",
            limit: pageSize,
            cursor: piCursor,
          });
          piIds.push(...page.items.map((r) => r._id));
          if (!page.hasMore) {
            expect(page.nextCursor).toBeUndefined();
            break;
          }
          piCursor = page.nextCursor;
        }
        expect(piIds).toEqual(expectedPi);
      }
    }
  });
});
