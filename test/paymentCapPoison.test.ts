import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { transitionBooking } from "../convex/bookings/service/lifecycle";
import { updateBookingLinePricing } from "../convex/bookings/service/lines";
import {
  assertReferenceNotReservedByIntent,
  listOpenPaymentIntentsForOrg,
  listPaymentIntentDocsByBooking,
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
  markBookingPaid,
  recordPayment,
  refundPayment,
  voidPayment,
} from "../convex/bookings/service/payments";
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

    // The documented listing helper still fails closed past its cap; only
    // internal aggregates stream.
    await expect(
      ctx.t.run((c) => listPaymentsByBooking(c, { organizationId, bookingId })),
    ).rejects.toThrow(/exceeds the maximum of 1000 rows/);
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

    // The capped listing helpers still fail closed on this history (the old
    // recompute path bricked on both), while the streamed aggregates the
    // line helpers now use exclude void/terminal/expired rows.
    await expect(
      ctx.t.run((c) => listPaymentsByBooking(c, { organizationId, bookingId })),
    ).rejects.toThrow(/exceeds the maximum of 1000 rows/);
    await expect(
      ctx.t.run((c) =>
        listPaymentIntentDocsByBooking(c, { organizationId, bookingId }),
      ),
    ).rejects.toThrow(/exceeds the maximum of 1000 rows/);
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
});
