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
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function insertOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Date.now()}`;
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
    title: string;
    totalCents: number;
    totalPaidCents: number;
    description?: string;
    notes?: string;
    status?: Doc<"bookings">["status"];
  },
): Promise<Id<"bookings">> {
  return await ctx.t.run((c) =>
    c.db.insert("bookings", {
      organizationId: args.organizationId,
      kind: "service_job",
      participantProfileId: ctx.harleyId,
      title: args.title,
      description: args.description ?? "fixture",
      notes: args.notes ?? "",
      status: args.status ?? "pending",
      totalCents: args.totalCents,
      totalPaidCents: args.totalPaidCents,
      stockAllocated: false,
    }),
  );
}

async function insertPayment(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    kind?: Doc<"payments">["kind"];
    amountCents: number;
    status: Doc<"payments">["status"];
    reference: string;
    mode?: Doc<"payments">["mode"];
    proofNote?: string;
    relatedPaymentId?: Id<"payments">;
  },
): Promise<Id<"payments">> {
  return await ctx.t.run((c) =>
    c.db.insert("payments", {
      organizationId: args.organizationId,
      bookingId: args.bookingId,
      kind: args.kind ?? "payment",
      amountCents: args.amountCents,
      mode: args.mode ?? "cash",
      reference: args.reference,
      status: args.status,
      proofFileIds: [],
      recordedBy: ctx.harleyId,
      ...(args.proofNote !== undefined ? { proofNote: args.proofNote } : {}),
      ...(args.relatedPaymentId !== undefined
        ? { relatedPaymentId: args.relatedPaymentId }
        : {}),
    }),
  );
}

describe("final review reconciliation regressions", () => {
  test("cross-org payment rows under the same bookingId cannot corrupt confirm/void/refund/paid recompute totals", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Cross Org Ledger A");
    const orgB = await insertOrg(ctx, "Cross Org Ledger B");

    // confirmPayment -> recomputeTotalPaid during staff confirmation.
    const confirmBooking = await insertBooking(ctx, {
      organizationId: orgA,
      title: "Cross-org confirm",
      totalCents: 10_000,
      totalPaidCents: 1_000,
    });
    await insertPayment(ctx, {
      organizationId: orgA,
      bookingId: confirmBooking,
      amountCents: 1_000,
      status: "recorded",
      reference: "cross-confirm-owned-recorded",
    });
    const confirmUnverified = await insertPayment(ctx, {
      organizationId: orgA,
      bookingId: confirmBooking,
      amountCents: 500,
      status: "unverified",
      reference: "cross-confirm-owned-unverified",
    });
    await insertPayment(ctx, {
      organizationId: orgB,
      bookingId: confirmBooking,
      amountCents: 4_000,
      status: "recorded",
      reference: "cross-confirm-foreign-recorded",
    });
    const confirmed = await ctx.t.run((c) =>
      confirmPayment(c, {
        organizationId: orgA,
        actorProfileId: ctx.aeraId,
        paymentId: confirmUnverified,
      }),
    );
    expect(confirmed.totalPaidCents).toBe(1_500);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", confirmBooking)))
        ?.totalPaidCents,
    ).toBe(1_500);

    // voidPayment -> recomputeTotalPaid after voiding an unverified payment.
    const voidBooking = await insertBooking(ctx, {
      organizationId: orgA,
      title: "Cross-org void",
      totalCents: 10_000,
      totalPaidCents: 1_000,
    });
    await insertPayment(ctx, {
      organizationId: orgA,
      bookingId: voidBooking,
      amountCents: 1_000,
      status: "recorded",
      reference: "cross-void-owned-recorded",
    });
    const voidUnverified = await insertPayment(ctx, {
      organizationId: orgA,
      bookingId: voidBooking,
      amountCents: 300,
      status: "unverified",
      reference: "cross-void-owned-unverified",
    });
    await insertPayment(ctx, {
      organizationId: orgB,
      bookingId: voidBooking,
      amountCents: 4_000,
      status: "recorded",
      reference: "cross-void-foreign-recorded",
    });
    const voided = await ctx.t.run((c) =>
      voidPayment(c, {
        organizationId: orgA,
        actorProfileId: ctx.aeraId,
        paymentId: voidUnverified,
      }),
    );
    expect(voided.totalPaidCents).toBe(1_000);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", voidBooking)))
        ?.totalPaidCents,
    ).toBe(1_000);

    // refundPayment -> refund guard scan and recomputeTotalPaid must ignore
    // foreign recorded payments and foreign refunds pointing at the owned row.
    const refundBooking = await insertBooking(ctx, {
      organizationId: orgA,
      title: "Cross-org refund",
      totalCents: 1_000,
      totalPaidCents: 1_000,
      status: "approved",
    });
    const refundOwnedPayment = await insertPayment(ctx, {
      organizationId: orgA,
      bookingId: refundBooking,
      amountCents: 1_000,
      status: "recorded",
      reference: "cross-refund-owned-recorded",
    });
    await insertPayment(ctx, {
      organizationId: orgB,
      bookingId: refundBooking,
      amountCents: 4_000,
      status: "recorded",
      reference: "cross-refund-foreign-recorded",
    });
    await insertPayment(ctx, {
      organizationId: orgB,
      bookingId: refundBooking,
      kind: "refund",
      amountCents: 5_000,
      status: "recorded",
      reference: "cross-refund-foreign-refund",
      relatedPaymentId: refundOwnedPayment,
    });
    const refunded = await ctx.t.run((c) =>
      refundPayment(c, {
        organizationId: orgA,
        actorProfileId: ctx.aeraId,
        paymentId: refundOwnedPayment,
        amountCents: 100,
        reference: "cross-refund-owned-request",
      }),
    );
    expect(refunded.totalPaidCents).toBe(900);
    expect(refunded.deduplicated).toBe(false);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", refundBooking)))
        ?.totalPaidCents,
    ).toBe(900);

    // markBookingPaid amend branch recomputes the paid total as well.
    const markPaidBooking = await insertBooking(ctx, {
      organizationId: orgA,
      title: "Cross-org mark paid",
      totalCents: 500,
      totalPaidCents: 0,
      status: "approved",
    });
    await insertPayment(ctx, {
      organizationId: orgA,
      bookingId: markPaidBooking,
      amountCents: 500,
      status: "recorded",
      reference: "cross-mark-paid-owned-recorded",
    });
    await insertPayment(ctx, {
      organizationId: orgB,
      bookingId: markPaidBooking,
      amountCents: 4_000,
      status: "recorded",
      reference: "cross-mark-paid-foreign-recorded",
    });
    const marked = await ctx.t.run((c) =>
      markBookingPaid(c, {
        organizationId: orgA,
        actorProfileId: ctx.aeraId,
        actorIsPlatformAdmin: true,
        bookingId: markPaidBooking,
        receiptString: "cross-mark-paid-amended",
        paymentMode: "cash",
        proof: "cross mark paid proof",
      }),
    );
    expect(marked.totalPaidCents).toBe(500);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", markPaidBooking)))
        ?.totalPaidCents,
    ).toBe(500);

    // createPaymentIntent committed-balance guard must also ignore foreign-org
    // rows: 600 owned recorded + 600 foreign recorded leaves 400 remaining on
    // a 1000 total, so a 500 intent must be rejected and a 400 intent accepted.
    const intentBooking = await insertBooking(ctx, {
      organizationId: orgA,
      title: "Cross-org payment intent",
      totalCents: 1_000,
      totalPaidCents: 600,
      status: "approved",
    });
    await ctx.t.run((c) =>
      c.db.insert("memberships", {
        organizationId: orgA,
        userProfileId: ctx.harleyId,
        role: "member",
        status: "active",
      }),
    );
    await insertPayment(ctx, {
      organizationId: orgA,
      bookingId: intentBooking,
      amountCents: 600,
      status: "recorded",
      reference: "cross-intent-owned-recorded",
    });
    await insertPayment(ctx, {
      organizationId: orgB,
      bookingId: intentBooking,
      amountCents: 600,
      status: "recorded",
      reference: "cross-intent-foreign-recorded",
    });
    await expect(
      ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId: orgA,
        bookingId: intentBooking,
        amountCents: 500,
        provider: "stub",
      }),
    ).rejects.toThrow(/remaining|exceed|balance/i);
    await expect(
      ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId: orgA,
        bookingId: intentBooking,
        amountCents: 400,
        provider: "stub",
      }),
    ).resolves.toMatchObject({ status: "requiresAction" });
  });

  test("near-maximum booking text rows stop at a resumable byte budget instead of exceeding the transaction read limit", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Large Text Booking Budget");
    const description = "x".repeat(900_000);
    const bookingIds: Array<Id<"bookings">> = [];
    // 19 × ~900 KB exceeds Convex's 16 MiB transaction read limit if read as
    // one 50-row booking page; insert in small transactions to stay within the
    // mutation write limit while seeding the fixture.
    for (let start = 0; start < 19; start += 4) {
      const batch = await ctx.t.run(async (c) => {
        const ids: Array<Id<"bookings">> = [];
        for (let index = start; index < Math.min(19, start + 4); index += 1) {
          ids.push(
            await c.db.insert("bookings", {
              organizationId,
              kind: "service_job",
              participantProfileId: ctx.harleyId,
              title: `Large text booking ${index}`,
              description,
              notes: "",
              status: "pending",
              totalCents: 1_000,
              totalPaidCents: 0,
              stockAllocated: false,
            }),
          );
        }
        return ids;
      });
      bookingIds.push(...batch);
    }
    const now = Date.now();

    const first = await ctx.t.mutation(
      internal.reconciliation.runReconciliation,
      {
        organizationId,
        fix: true,
        limit: 500,
        now,
      },
    );
    expect(first.hasMore).toBe(true);
    expect(first.truncated).toBe(true);
    expect(first.truncatedScans).toContain("workBudget");
    expect(first.bookingsChecked).toBeLessThan(bookingIds.length);
    expect(first.nextCursor).toBeDefined();

    let cursor = first.nextCursor;
    let totalChecked = first.bookingsChecked;
    let steps = 1;
    while (cursor && steps < 12) {
      const next = await ctx.t.mutation(
        internal.reconciliation.runReconciliation,
        {
          organizationId,
          fix: false,
          limit: 500,
          now,
          cursor,
        },
      );
      totalChecked += next.bookingsChecked;
      cursor = next.nextCursor;
      steps += 1;
    }
    expect(steps).toBeLessThan(12);
    expect(totalChecked).toBe(bookingIds.length);
  }, 60_000);

  test("large payment-history re-verification is budgeted, resumable, and never patches partial totals", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Budgeted Payment Reverify");
    const bookingId = await insertBooking(ctx, {
      organizationId,
      title: "Budgeted payment reverify",
      totalCents: 1_800,
      totalPaidCents: 0,
      status: "approved",
    });
    const proofNote = "p".repeat(950_000);
    // 18 × ~950 KB ledger rows: a single unbounded re-verification stream
    // reads ~17.1 MiB and aborts the mutation; the paginated path must pause
    // with workBudget and resume without patching partial sums.
    for (let start = 0; start < 18; start += 3) {
      await ctx.t.run(async (c) => {
        for (let index = start; index < Math.min(18, start + 3); index += 1) {
          await c.db.insert("payments", {
            organizationId,
            bookingId,
            kind: "payment",
            amountCents: 100,
            mode: "cash",
            reference: `reverify-large-${index}`,
            status: "recorded",
            proofFileIds: [],
            recordedBy: ctx.harleyId,
            proofNote,
          });
        }
      });
    }
    const firstRowCursor = await ctx.t.run(async (c) => {
      const page = await listPaymentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        limit: 1,
      });
      if (!page.nextCursor) throw new Error("expected first-row cursor");
      return page.nextCursor;
    });
    const initialCursor: ReconciliationCursor = {
      phase: "organizations",
      organizationId,
      stages: ["bookings"],
      paymentBookingId: bookingId,
      paymentCursor: firstRowCursor,
      paymentSum: 0,
      paymentSnapshotTotalPaid: 0,
    };
    const now = Date.now();

    // Chunk 1 resumes mid-ledger and pauses at the byte budget during the
    // initial scan: no re-verification yet, no patch.
    const first = await ctx.t.mutation(
      internal.reconciliation.runReconciliation,
      {
        organizationId,
        fix: true,
        limit: 50,
        now,
        cursor: initialCursor,
      },
    );
    expect(first.hasMore).toBe(true);
    expect(first.truncatedScans).toContain("workBudget");
    expect(first.paidRepaired).toBe(0);
    expect(first.bookingsChecked).toBe(0);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bookingId)))?.totalPaidCents,
    ).toBe(0);

    // Chunk 2 finishes the initial scan (partial rows excluded one stale row),
    // detects drift, restarts a budgeted re-verification pass, and pauses
    // mid-pass: still no patch from the partial re-verified sum.
    const second = await ctx.t.mutation(
      internal.reconciliation.runReconciliation,
      {
        organizationId,
        fix: true,
        limit: 50,
        now,
        cursor: first.nextCursor,
      },
    );
    expect(second.hasMore).toBe(true);
    expect(second.truncatedScans).toContain("workBudget");
    expect(second.paidRepaired).toBe(0);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bookingId)))?.totalPaidCents,
    ).toBe(0);

    // Chunk 3 completes the re-verification pass across the full ledger and
    // only then patches the correct total.
    const third = await ctx.t.mutation(
      internal.reconciliation.runReconciliation,
      {
        organizationId,
        fix: true,
        limit: 50,
        now,
        cursor: second.nextCursor,
      },
    );
    expect(third.paidDrift).toBeGreaterThanOrEqual(1);
    expect(third.paidRepaired).toBe(1);
    expect(third.bookingsChecked).toBeGreaterThanOrEqual(1);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bookingId)))?.totalPaidCents,
    ).toBe(1_800);
  }, 60_000);

  test("large foreign-organization payment rows consume raw scan budget and resume without aborting", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Raw Payment Rows A");
    const orgB = await insertOrg(ctx, "Raw Payment Rows B");
    const bookingId = await insertBooking(ctx, {
      organizationId: orgA,
      title: "Foreign raw rows booking",
      totalCents: 1_000,
      totalPaidCents: 0,
      status: "approved",
    });
    const proofNote = "f".repeat(500_000);
    for (let start = 0; start < 20; start += 4) {
      await ctx.t.run(async (c) => {
        for (let index = start; index < Math.min(20, start + 4); index += 1) {
          await c.db.insert("payments", {
            organizationId: orgB,
            bookingId,
            kind: "payment",
            amountCents: 999,
            mode: "cash",
            reference: `foreign-raw-${index}`,
            status: "recorded",
            proofFileIds: [],
            recordedBy: ctx.harleyId,
            proofNote,
          });
        }
      });
    }
    const now = Date.now();
    const first = await ctx.t.mutation(
      internal.reconciliation.runReconciliation,
      {
        organizationId: orgA,
        fix: false,
        limit: 1,
        now,
      },
    );
    expect(first.hasMore).toBe(true);
    expect(first.truncatedScans).toContain("workBudget");
    expect(first.nextCursor?.paymentBookingId).toBe(bookingId);
    expect(first.nextCursor?.paymentCursor).toBeDefined();
    expect(first.bookingsChecked).toBe(0);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bookingId)))?.totalPaidCents,
    ).toBe(0);

    const second = await ctx.t.mutation(
      internal.reconciliation.runReconciliation,
      {
        organizationId: orgA,
        fix: false,
        limit: 1,
        now,
        cursor: first.nextCursor,
      },
    );
    expect(second.bookingsChecked).toBeGreaterThanOrEqual(1);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bookingId)))?.totalPaidCents,
    ).toBe(0);
  }, 60_000);
});
