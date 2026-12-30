import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../convex/_generated/server";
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
import { addMember, insertBooking, insertOrg } from "./fixtures";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Db = MutationCtx["db"];

const POISON_ROWS = 1001;
const getBooking = (ctx: Ctx, id: Id<"bookings">) =>
  ctx.t.run((c) => c.db.get("bookings", id));

async function insertOrgAndBooking(
  ctx: Ctx,
  args: {
    slug: string;
    totalCents: number;
    title: string;
    status?: Doc<"bookings">["status"];
  },
) {
  const organizationId = await insertOrg(
    ctx,
    "Payment Cap Poison Org",
    args.slug,
  );
  const bookingId = await insertBooking(ctx, {
    organizationId,
    participantProfileId: ctx.harleyId,
    title: args.title,
    description: "cap poison fixture",
    status: args.status ?? "pending",
    totalCents: args.totalCents,
  });
  return { organizationId, bookingId };
}

const insertPayment = (
  c: { db: Db },
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    amountCents: number;
    mode: "cash" | "gcash";
    reference: string;
    status: Doc<"payments">["status"];
    recordedBy: Id<"userProfile">;
  },
) =>
  c.db.insert("payments", {
    ...args,
    kind: "payment",
    proofFileIds: [],
  });

const insertIntent = (
  c: { db: Db },
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    amountCents: number;
    status: Doc<"paymentIntents">["status"];
    createdBy: Id<"userProfile">;
    expiresAt: number;
  },
) =>
  c.db.insert("paymentIntents", {
    ...args,
    provider: "manual",
  });

async function seedPoisonPayments(
  c: { db: Db },
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    recordedBy: Id<"userProfile">;
    prefix: string;
    voidEvery: 2 | 3;
    start?: number;
  },
) {
  let unverifiedCents = 0;
  for (let i = args.start ?? 0; i < POISON_ROWS; i += 1) {
    const isVoid = i % args.voidEvery === 0;
    await insertPayment(c, {
      organizationId: args.organizationId,
      bookingId: args.bookingId,
      amountCents: isVoid ? 999_999 : 1,
      mode: isVoid ? "cash" : "gcash",
      reference: `${args.prefix}-${i}`,
      status: isVoid ? "void" : "unverified",
      recordedBy: args.recordedBy,
    });
    if (!isVoid) unverifiedCents += 1;
  }
  return unverifiedCents;
}

async function seedPoisonIntents(
  c: { db: Db },
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    createdBy: Id<"userProfile">;
    expiresAt: number;
  },
) {
  const terminalStatuses = ["cancelled", "failed", "succeeded"] as const;
  for (let i = 0; i < POISON_ROWS; i += 1) {
    await insertIntent(c, {
      organizationId: args.organizationId,
      bookingId: args.bookingId,
      amountCents: 999_999,
      status: terminalStatuses[i % terminalStatuses.length] ?? "cancelled",
      createdBy: args.createdBy,
      expiresAt: args.expiresAt,
    });
  }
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
    for (const bad of [0, 1.5]) {
      expect(() => resolvePaymentScanLimit(bad)).toThrow(
        /limit must be a positive integer/,
      );
    }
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

    const seed = await ctx.t.run(async (c) => {
      const confirmTargetId = await insertPayment(c, {
        organizationId,
        bookingId,
        amountCents: 500,
        mode: "gcash",
        reference: "poison-confirm-target",
        status: "unverified",
        recordedBy: ctx.harleyId,
      });
      const voidTargetId = await insertPayment(c, {
        organizationId,
        bookingId,
        amountCents: 7,
        mode: "gcash",
        reference: "poison-void-target",
        status: "unverified",
        recordedBy: ctx.harleyId,
      });
      const unverifiedPoison = await seedPoisonPayments(c, {
        organizationId,
        bookingId,
        recordedBy: ctx.harleyId,
        prefix: "poison",
        voidEvery: 3,
        start: 2,
      });
      const recordedId = await insertPayment(c, {
        organizationId,
        bookingId,
        amountCents: 2000,
        mode: "cash",
        reference: "poison-recorded-refundable",
        status: "recorded",
        recordedBy: ctx.harleyId,
      });
      return {
        confirmTargetId,
        voidTargetId,
        recordedId,
        expectedCommittedCents: 500 + 7 + unverifiedPoison + 2000,
      };
    });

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

    const confirmed = await ctx.t.run((c) =>
      confirmPayment(c, {
        organizationId,
        actorProfileId,
        paymentId: seed.confirmTargetId,
      }),
    );
    expect(confirmed.totalPaidCents).toBe(2500);
    expect(confirmed.bookingStatus).toBe("pending");

    const voided = await ctx.t.run((c) =>
      voidPayment(c, {
        organizationId,
        actorProfileId,
        paymentId: seed.voidTargetId,
      }),
    );
    expect(voided.totalPaidCents).toBe(2500);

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

    const refundArgs = {
      organizationId,
      actorProfileId,
      paymentId: seed.recordedId,
      amountCents: 300,
      reference: "poison-refund-1",
    };
    const refunded = await ctx.t.run((c) => refundPayment(c, refundArgs));
    expect(refunded.totalPaidCents).toBe(3200);
    const refundReplay = await ctx.t.run((c) => refundPayment(c, refundArgs));
    expect(refundReplay.refundId).toBe(refunded.refundId);
    expect(refundReplay.totalPaidCents).toBe(3200);

    const remainingBeforeMarkPaid =
      10_000 - (seed.expectedCommittedCents - 7 + 1000 - 300);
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
    expect((await getBooking(ctx, bookingId))?.totalPaidCents).toBe(
      marked.totalPaidCents,
    );
  }, 60_000);

  test("markBookingPaid amend branch finds latest recorded payment past poison history", async () => {
    const ctx = await setupUsers();
    const { organizationId, bookingId } = await insertOrgAndBooking(ctx, {
      slug: "payment-cap-poison-b",
      totalCents: 2000,
      title: "Cap poison booking B",
    });

    const recordedId = await ctx.t.run(async (c) => {
      await seedPoisonPayments(c, {
        organizationId,
        bookingId,
        recordedBy: ctx.harleyId,
        prefix: "poison-b",
        voidEvery: 2,
      });
      return await insertPayment(c, {
        organizationId,
        bookingId,
        amountCents: 2000,
        mode: "cash",
        reference: "poison-b-recorded",
        status: "recorded",
        recordedBy: ctx.harleyId,
      });
    });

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
    expect(
      await ctx.t.run((c) => c.db.get("payments", recordedId)),
    ).toMatchObject({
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
    await addMember(ctx, organizationId, ctx.harleyId, "member");

    const seed = await ctx.t.run(async (c) => {
      await seedPoisonIntents(c, {
        organizationId,
        bookingId,
        createdBy: ctx.harleyId,
        expiresAt: now + 60_000,
      });
      const openReservedId = await insertIntent(c, {
        organizationId,
        bookingId,
        amountCents: 700,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: now + 60_000,
      });
      await insertIntent(c, {
        organizationId,
        bookingId,
        amountCents: 8888,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: now - 1000,
      });
      const settleTargetId = await insertIntent(c, {
        organizationId,
        bookingId,
        amountCents: 600,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: now + 60_000,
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

    const settled = await ctx.t.mutation(
      internal.bookings.paymentIntents.settlePaymentIntent,
      { intentId: seed.settleTargetId },
    );
    expect(settled.status).toBe("succeeded");
    expect(settled.totalPaidCents).toBe(600);
    expect(
      await ctx.t.run((c) => c.db.get("payments", settled.paymentId)),
    ).toMatchObject({
      amountCents: 600,
      status: "recorded",
      paymentIntentId: seed.settleTargetId,
    });

    const created = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      { organizationId, bookingId, amountCents: 100, provider: "stub" },
    );
    expect(created.status).toBe("requiresAction");
    expect(
      await ctx.t.run((c) =>
        reservedIntentCents(c, { organizationId, bookingId }),
      ),
    ).toBe(800);
  }, 60_000);

  test("lifecycle paid gate and prepaid auto-advance survive 1001 void/unverified payments", async () => {
    const ctx = await setupUsers();
    const { organizationId, bookingId } = await insertOrgAndBooking(ctx, {
      slug: "payment-cap-poison-d",
      totalCents: 2000,
      title: "Cap poison booking D",
      status: "completed",
    });

    await ctx.t.run((c) =>
      seedPoisonPayments(c, {
        organizationId,
        bookingId,
        recordedBy: ctx.harleyId,
        prefix: "poison-d",
        voidEvery: 2,
      }),
    );

    const transitionViaLifecycle = (
      to: "paid" | "completed",
      actorKind: "system" | "staff",
    ) =>
      ctx.t.run(async (c) => {
        const booking = await c.db.get("bookings", bookingId);
        if (!booking) throw new Error("booking missing");
        return await transitionBooking(c, {
          booking,
          to,
          actorKind,
          actorProfileId: ctx.aeraId,
        });
      });

    await expect(transitionViaLifecycle("paid", "system")).rejects.toThrow(
      /Booking is not fully paid/,
    );
    expect((await getBooking(ctx, bookingId))?.status).toBe("completed");

    await ctx.t.run((c) =>
      insertPayment(c, {
        organizationId,
        bookingId,
        amountCents: 2000,
        mode: "cash",
        reference: "poison-d-recorded",
        status: "recorded",
        recordedBy: ctx.harleyId,
      }),
    );

    expect(await transitionViaLifecycle("paid", "system")).toEqual({
      from: "completed",
      to: "paid",
      changed: true,
      registrationStatus: null,
    });
    expect((await getBooking(ctx, bookingId))?.status).toBe("paid");

    expect(await transitionViaLifecycle("completed", "staff")).toMatchObject({
      from: "paid",
      to: "paid",
      changed: true,
    });
    expect((await getBooking(ctx, bookingId))?.status).toBe("paid");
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
      const unverifiedPoison = await seedPoisonPayments(c, {
        organizationId,
        bookingId,
        recordedBy: ctx.harleyId,
        prefix: "poison-e",
        voidEvery: 3,
      });
      await insertPayment(c, {
        organizationId,
        bookingId,
        amountCents: 1333,
        mode: "cash",
        reference: "poison-e-recorded",
        status: "recorded",
        recordedBy: ctx.harleyId,
      });
      await seedPoisonIntents(c, {
        organizationId,
        bookingId,
        createdBy: ctx.harleyId,
        expiresAt: nowInTx + 60_000,
      });
      await insertIntent(c, {
        organizationId,
        bookingId,
        amountCents: 700,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: nowInTx + 60_000,
      });
      await insertIntent(c, {
        organizationId,
        bookingId,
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
      return { lineId, expectedCommittedCents: unverifiedPoison + 1333 };
    });
    expect(seed.expectedCommittedCents).toBe(2000);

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
    expect(
      await ctx.t.run(async (c) => ({
        committed: await sumCommittedPaymentsByBooking(c, {
          bookingId,
          organizationId,
        }),
        reserved: await sumReservedIntentCentsByBooking(c, {
          bookingId,
          organizationId,
          now,
        }),
      })),
    ).toEqual({ committed: 2000, reserved: 700 });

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
    const bookingDoc = await getBooking(ctx, bookingId);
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
        await insertPayment(c, {
          organizationId,
          bookingId,
          amountCents: 100,
          mode: "cash",
          reference: `cursor-pay-${i}`,
          status: "recorded",
          recordedBy: ctx.harleyId,
        });
      }
      const addIntents = async (
        count: number,
        status: Doc<"paymentIntents">["status"],
      ) => {
        let last!: Id<"paymentIntents">;
        for (let i = 0; i < count; i += 1) {
          last = await insertIntent(c, {
            organizationId,
            bookingId,
            amountCents: 100,
            status,
            createdBy: ctx.harleyId,
            expiresAt: now + 60_000,
          });
        }
        return last;
      };
      const open1 = await addIntents(1, "requiresAction");
      await addIntents(8, "cancelled");
      const open2 = await addIntents(1, "requiresAction");
      await addIntents(5, "cancelled");
      return { open1, open2 };
    });

    const runPayPage = (
      opts: Partial<Parameters<typeof listPaymentDocsPageByBooking>[1]>,
    ) =>
      ctx.t.run((c) =>
        listPaymentDocsPageByBooking(c, { organizationId, bookingId, ...opts }),
      );
    const runIntentPage = (
      opts: Partial<Parameters<typeof listPaymentIntentDocsPageByBooking>[1]>,
    ) =>
      ctx.t.run((c) =>
        listPaymentIntentDocsPageByBooking(c, {
          organizationId,
          bookingId,
          ...opts,
        }),
      );

    const payAsc = await runPayPage({ order: "asc", limit: 1 });
    expect(payAsc.nextCursor).toBeDefined();
    await expect(
      runPayPage({ order: "desc", limit: 1, cursor: payAsc.nextCursor }),
    ).rejects.toThrow(/Invalid payment page cursor/);

    const intentAscFiltered = await runIntentPage({
      order: "asc",
      status: "requiresAction",
      limit: 1,
    });
    expect(intentAscFiltered.items.map((i) => i._id)).toEqual([seeded.open1]);
    expect(intentAscFiltered.hasMore).toBe(true);
    expect(intentAscFiltered.nextCursor).toBeDefined();

    for (const opts of [
      { order: "desc" as const, status: "requiresAction" as const },
      { order: "asc" as const, status: "cancelled" as const },
      { order: "asc" as const },
    ]) {
      await expect(
        runIntentPage({
          limit: 1,
          cursor: intentAscFiltered.nextCursor,
          ...opts,
        }),
      ).rejects.toThrow(/Invalid payment intent page cursor/);
    }

    const intentAscFilteredP2 = await runIntentPage({
      order: "asc",
      status: "requiresAction",
      limit: 1,
      cursor: intentAscFiltered.nextCursor,
    });
    expect(intentAscFilteredP2.items.map((i) => i._id)).toEqual([seeded.open2]);
    expect(intentAscFilteredP2.hasMore).toBe(false);
    expect(intentAscFilteredP2.truncated).toBe(false);
    expect(intentAscFilteredP2.nextCursor).toBeUndefined();

    for (const cursor of [
      "not-json",
      "null",
      "[]",
      "{}",
      JSON.stringify({ order: "asc", creationTime: 1, id: "" }),
      JSON.stringify({ order: "asc", status: null, creationTime: 1, id: "" }),
    ]) {
      await expect(runPayPage({ cursor })).rejects.toThrow(
        /Invalid payment page cursor/,
      );
      await expect(runIntentPage({ cursor })).rejects.toThrow(
        /Invalid payment intent page cursor/,
      );
    }
    for (const limit of [0, -1, 1.5, 5001]) {
      await expect(runPayPage({ limit })).rejects.toThrow(
        /limit must be an integer/,
      );
    }
    for (const limit of [0, -1, 1.5, MAX_BOOKING_CHILD_ROWS + 1]) {
      await expect(runIntentPage({ limit })).rejects.toThrow(
        /limit must be an integer/,
      );
    }
  });

  test("equal-timestamp tie-breaking traverses listPaymentDocsPageByBooking and listPaymentIntentDocsPageByBooking with zero skips/duplicates", async () => {
    type Op = "eq" | "gt" | "gte" | "lt" | "lte";
    type Val = string | number;
    type FVal = { kind: "field"; name: string } | Val | boolean;
    type FExpr =
      | { kind: "compare"; op: Op; left: FVal; right: FVal }
      | { kind: "and" | "or"; expressions: Array<FExpr> };

    const cmpVals = (a: unknown, b: unknown): number => {
      if (a === b) return 0;
      if (typeof a === "number" && typeof b === "number") return a < b ? -1 : 1;
      const sa = String(a);
      const sb = String(b);
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    };
    const matchOp = (op: Op, c: number) =>
      ({ eq: c === 0, gt: c > 0, gte: c >= 0, lt: c < 0, lte: c <= 0 })[op];
    const evalExpr = (
      doc: Record<string, unknown>,
      expr: FExpr | boolean,
    ): boolean => {
      if (typeof expr === "boolean") return expr;
      if (expr.kind !== "compare") {
        const fn = (e: FExpr) => evalExpr(doc, e);
        return expr.kind === "and"
          ? expr.expressions.every(fn)
          : expr.expressions.some(fn);
      }
      const val = (v: FVal) => (typeof v === "object" ? doc[v.name] : v);
      return matchOp(expr.op, cmpVals(val(expr.left), val(expr.right)));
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
    const cmp =
      (op: Op) =>
      (left: FVal, right: FVal): FExpr => ({
        kind: "compare",
        op,
        left,
        right,
      });

    const fakeCtx = {
      db: {
        query(table: string) {
          return {
            withIndex(_indexName: string, rangeFn: (q: unknown) => unknown) {
              const filters: Array<{ op: Op; field: string; value: Val }> = [];
              const addRange = (op: Op) => (field: string, value: Val) => {
                filters.push({ op, field, value });
                return rb;
              };
              const rb = {
                eq: addRange("eq"),
                gt: addRange("gt"),
                gte: addRange("gte"),
                lt: addRange("lt"),
                lte: addRange("lte"),
              };
              rangeFn(rb);
              const fb = {
                field: (name: string): FVal => ({ kind: "field", name }),
                eq: cmp("eq"),
                gt: cmp("gt"),
                gte: cmp("gte"),
                lt: cmp("lt"),
                lte: cmp("lte"),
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
                order: (dir: "asc" | "desc") => makeQ(dir, pred),
                filter: (fn: (q: typeof fb) => FExpr | boolean) => {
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

    const drain = async <T extends { _id: string }>(
      fetchPage: (cursor?: string) => Promise<{
        items: T[];
        hasMore: boolean;
        nextCursor?: string;
      }>,
    ) => {
      const ids: string[] = [];
      for (let cursor: string | undefined; ; ) {
        const page = await fetchPage(cursor);
        ids.push(...page.items.map((r) => r._id));
        if (!page.hasMore) {
          expect(page.nextCursor).toBeUndefined();
          return ids;
        }
        cursor = page.nextCursor;
      }
    };

    for (const order of ["asc", "desc"] as const) {
      const expectedPay = [1, 2, 3, 4, 5].map((n) => `pay_00${n}`);
      const expectedPi = [1, 2, 3, 4, 5].map((n) => `pi_00${n}`);
      if (order === "desc") {
        expectedPay.reverse();
        expectedPi.reverse();
      }
      for (const limit of [1, 2]) {
        expect(
          await drain(async (cursor) => {
            const p = await listPaymentDocsPageByBooking(fakeCtx, {
              organizationId: orgId,
              bookingId,
              order,
              limit,
              cursor,
            });
            return {
              items: p.rows,
              hasMore: p.truncated,
              nextCursor: p.nextCursor,
            };
          }),
        ).toEqual(expectedPay);
        expect(
          await drain((cursor) =>
            listPaymentIntentDocsPageByBooking(fakeCtx, {
              organizationId: orgId,
              bookingId,
              order,
              status: "requiresAction",
              limit,
              cursor,
            }),
          ),
        ).toEqual(expectedPi);
      }
    }
  });
});
