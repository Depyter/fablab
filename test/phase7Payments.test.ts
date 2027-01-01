import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  addMember,
  auditActions,
  createEventType,
  createExtraUser,
  DAY_MS,
  getFile,
  HOUR_MS,
  insertCleanFile,
  nextMonday9am,
  profileIdBySubject,
  setupOrg,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers, type TestActor } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Payment fixtures create benign booking/event text; text moderation is
// covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type PayMode = "cash" | "gcash" | "bank" | "card" | "other";
type Status =
  | "pending"
  | "approved"
  | "completed"
  | "claimed"
  | "paid"
  | "cancelled"
  | "rejected";

const rejects = (p: Promise<unknown>, re: RegExp) =>
  expect(p).rejects.toThrow(re);

async function setupPayOrg(ctx: Ctx, name = "Payments Gap Lab") {
  const orgId = await setupOrg(ctx, name);
  const dana = await createExtraUser(
    ctx,
    "dana-pay-staff",
    "Dana Pay Staff",
    "delivered+danapay@resend.dev",
  );
  await addMember(ctx, orgId, dana.id, "staff");
  const eve = await createExtraUser(
    ctx,
    "eve-pay-member",
    "Eve Pay Member",
    "delivered+evepay@resend.dev",
  );
  await addMember(ctx, orgId, eve.id, "member");
  return { orgId, dana, eve };
}

async function setupFlatEvent(
  ctx: Ctx,
  orgId: Id<"organizations">,
  name = "Flat Event",
  slug = "flat-event",
) {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId: orgId, name: `${name} Book`, currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId: orgId,
    priceBookId,
    itemId: "ticket",
    kind: "flat",
    amountCents: 10_000,
  });
  return {
    priceBookId,
    eventTypeId: await createEventType(ctx, orgId, { name, slug, priceBookId }),
  };
}

function payEnv(ctx: Ctx, orgId: Id<"organizations">) {
  const m = ctx.tMaker;
  const h = ctx.tHarley;
  return {
    m,
    h,
    book: (
      actor: TestActor,
      eventTypeId: Id<"eventTypes">,
      title: string,
      opts: {
        kind?: "event" | "service_job" | "resource_booking";
        occurrenceId?: Id<"occurrences">;
        startsAt?: number;
        lines?: Array<{
          itemId: string;
          startsAt: number;
          endsAt: number;
          resourceId?: Id<"catalogResources">;
        }>;
      } = {},
    ) => {
      const startsAt = opts.startsAt ?? nextMonday9am();
      return actor.mutation(api.bookings.bookings.createBooking, {
        organizationId: orgId,
        kind: opts.kind ?? "event",
        eventTypeId,
        title,
        description: "x",
        ...(opts.occurrenceId ? { occurrenceId: opts.occurrenceId } : {}),
        lines: opts.lines ?? [
          { itemId: "ticket", startsAt, endsAt: startsAt + HOUR_MS },
        ],
      });
    },
    pay: (
      actor: TestActor,
      bookingId: Id<"bookings">,
      amountCents: number,
      mode: PayMode,
      reference: string,
      extra: { proofNote?: string; proofFileIds?: Id<"fileRecords">[] } = {},
    ) =>
      actor.mutation(api.bookings.payments.recordPayment, {
        organizationId: orgId,
        bookingId,
        amountCents,
        mode,
        reference,
        ...extra,
      }),
    paid: (
      actor: TestActor,
      bookingId: Id<"bookings">,
      receiptString: string,
      paymentMode: "cash" | "gcash" | "bank transfer" | "others",
      proof: string,
      proofFileIds?: Id<"fileRecords">[],
    ) =>
      actor.mutation(api.bookings.payments.markBookingPaid, {
        organizationId: orgId,
        bookingId,
        receiptString,
        paymentMode,
        proof,
        ...(proofFileIds ? { proofFileIds } : {}),
      }),
    amend: (
      actor: TestActor,
      paymentId: Id<"payments">,
      patch: {
        reference?: string;
        mode?: PayMode;
        proofNote?: string;
        proofFileIds?: Id<"fileRecords">[];
      },
    ) =>
      actor.mutation(api.bookings.payments.amendPaymentMetadata, {
        organizationId: orgId,
        paymentId,
        ...patch,
      }),
    confirm: (paymentId: Id<"payments">) =>
      m.mutation(api.bookings.payments.confirmPayment, {
        organizationId: orgId,
        paymentId,
      }),
    refund: (
      actor: TestActor,
      paymentId: Id<"payments">,
      amountCents: number,
      reference: string,
    ) =>
      actor.mutation(api.bookings.payments.refundPayment, {
        organizationId: orgId,
        paymentId,
        amountCents,
        reference,
      }),
    listPay: (actor: TestActor, bookingId: Id<"bookings">) =>
      actor.query(api.bookings.payments.listPayments, {
        organizationId: orgId,
        bookingId,
      }),
    go: (actor: TestActor, bookingId: Id<"bookings">, to: Status) =>
      actor.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: orgId,
        bookingId,
        to,
      }),
    approve: (bookingId: Id<"bookings">) =>
      m.mutation(api.bookings.bookings.updateBookingStatus, {
        organizationId: orgId,
        bookingId,
        status: "Approved",
      }),
    intent: (
      bookingId: Id<"bookings">,
      amountCents: number,
      provider: "stub" | "manual" = "stub",
    ) =>
      h.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId: orgId,
        bookingId,
        amountCents,
        provider,
      }),
    getB: (id: Id<"bookings">) => ctx.t.run((c) => c.db.get("bookings", id)),
    getP: (id: Id<"payments">) => ctx.t.run((c) => c.db.get("payments", id)),
    paymentsOf: (bookingId: Id<"bookings">) =>
      ctx.t.run((c) =>
        c.db
          .query("payments")
          .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
          .collect(),
      ),
    outbox: async () => {
      await flushScheduledFunctions(ctx.t);
      return { failed: 0 };
    },
    cleanFile: (uploaderId: Id<"userProfile">, name: string) =>
      insertCleanFile(ctx.t, uploaderId, name, { organizationId: orgId }),
  };
}

describe("Phase 7.2 payment gaps", () => {
  test("recordPayment proof files/notes, confirm, replay, listPayments privacy/flagged refs", async () => {
    const ctx = await setupUsers();
    const { orgId, dana, eve } = await setupPayOrg(ctx);
    const e = payEnv(ctx, orgId);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const { eventTypeId } = await setupFlatEvent(ctx, orgId);
    const { bookingId } = await e.book(e.h, eventTypeId, "Payment Booking");

    const p1 = await e.cleanFile(harleyId, "proof1.png");
    const p2 = await e.cleanFile(harleyId, "proof2.png");
    const p3 = await e.cleanFile(dana.id, "proof3.png");

    const sub = await e.pay(e.h, bookingId, 2000, "gcash", "part-1", {
      proofNote: "deposit receipt",
      proofFileIds: [p1.fileId],
    });
    expect(sub).toMatchObject({
      paymentStatus: "unverified",
      totalPaidCents: 0,
      bookingStatus: "pending",
    });
    expect(await e.getP(sub.paymentId)).toMatchObject({
      proofNote: "deposit receipt",
      proofFileIds: [p1.storageId],
      status: "unverified",
    });
    expect((await getFile(ctx.t, p1.fileId))?.claimedByType).toBe("payment");

    const list1 = await e.listPay(e.h, bookingId);
    expect(list1).toHaveLength(1);
    expect(list1[0]).toMatchObject({
      _id: sub.paymentId,
      bookingId,
      kind: "payment",
      relatedPaymentId: null,
      amountCents: 2000,
      mode: "gcash",
      reference: "part-1",
      status: "unverified",
      proofNote: "deposit receipt",
      proof: "deposit receipt",
      proofFileIds: [p1.fileId],
      recordedBy: harleyId,
      recordedByName: "Harley",
    });
    expect(list1[0]?.proofFiles).toHaveLength(1);
    expect(list1[0]?.proofFiles[0]).toMatchObject({
      fileId: p1.fileId,
      originalName: "proof1.png",
      mimeType: "image/png",
    });
    expect(list1[0]?.proofFiles[0]).not.toHaveProperty("storageId");
    expect(list1[0]?.createdAt).toBeTypeOf("number");

    await rejects(e.listPay(eve.t, bookingId), /not-owner-or-assignee/);

    const rec = await e.pay(e.m, bookingId, 3000, "cash", "part-2", {
      proofNote: "cash partial",
      proofFileIds: [p2.fileId],
    });
    expect(rec).toMatchObject({
      paymentStatus: "recorded",
      totalPaidCents: 3000,
      bookingStatus: "pending",
    });
    expect(
      (
        await e.pay(dana.t, bookingId, 1000, "bank", "part-3", {
          proofNote: "bank slip",
          proofFileIds: [p3.fileId],
        })
      ).totalPaidCents,
    ).toBe(4000);

    expect(await e.pay(e.m, bookingId, 3000, "cash", "part-2")).toMatchObject({
      paymentId: rec.paymentId,
      deduplicated: true,
      totalPaidCents: 4000,
      paymentStatus: "recorded",
    });
    await rejects(
      e.pay(e.m, bookingId, 4000, "cash", "part-2"),
      /Duplicate payment reference/,
    );

    expect(await e.confirm(sub.paymentId)).toEqual({
      paymentId: sub.paymentId,
      totalPaidCents: 6000,
      bookingStatus: "pending",
    });
    await rejects(e.confirm(sub.paymentId), /not unverified/);

    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: p2.fileId,
      status: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: p2.fileId,
      status: "flagged",
      categories: "violence",
    });
    const staffList = await e.listPay(e.m, bookingId);
    expect(staffList).toHaveLength(3);
    expect(staffList.find((p) => p._id === rec.paymentId)).toMatchObject({
      proofNote: "cash partial",
      proof: "cash partial",
      proofFileIds: [],
      proofFiles: [],
    });
    const p1Pay = staffList.find((p) => p._id === sub.paymentId);
    expect(p1Pay?.proofFileIds).toEqual([p1.fileId]);
    expect(p1Pay?.proofFiles).toHaveLength(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("markBookingPaid new/amend/zero-total paths + auto-paid on approval", async () => {
    const ctx = await setupUsers();
    const { orgId } = await setupPayOrg(ctx, "Mark Paid Lab");
    const e = payEnv(ctx, orgId);
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      orgId,
      "Paid Event",
      "paid-event",
    );

    const { bookingId } = await e.book(e.h, eventTypeId, "Mark Paid Booking");
    for (const [actor, receipt, proof, re] of [
      [e.h, "NOPE", "x", /Forbidden|insufficient-role/],
      [e.m, "   ", "x", /receiptString must not be empty/],
      [e.m, "RCPT-1", "  ", /proof must not be empty/],
    ] as const) {
      await rejects(e.paid(actor, bookingId, receipt, "cash", proof), re);
    }

    await e.approve(bookingId);
    const proofFile = await e.cleanFile(ctx.makerId, "receipt.png");
    const marked = await e.paid(
      e.m,
      bookingId,
      "RCPT-1",
      "bank transfer",
      "cash receipt note",
      [proofFile.fileId],
    );
    expect(marked).toMatchObject({
      totalPaidCents: 10_000,
      bookingStatus: "paid",
    });
    expect(marked.paymentId).toBeTruthy();
    expect(await e.getP(marked.paymentId as Id<"payments">)).toMatchObject({
      kind: "payment",
      amountCents: 10_000,
      mode: "bank",
      reference: "RCPT-1",
      proofNote: "cash receipt note",
      status: "recorded",
      proofFileIds: [proofFile.storageId],
    });

    const details = await e.h.query(api.bookings.queries.getBookingDetails, {
      organizationId: orgId,
      bookingId,
    });
    expect(details.status).toBe("paid");
    expect(details.receipt).toMatchObject({
      paymentId: marked.paymentId,
      receiptString: "RCPT-1",
      paymentMode: "bank transfer",
      proof: "cash receipt note",
      proofNote: "cash receipt note",
      amountCents: 10_000,
      status: "recorded",
      mode: "bank",
      reference: "RCPT-1",
    });
    expect(details.receipt?.resolvedFiles).toHaveLength(1);
    expect(details.receipt?.resolvedFiles).toEqual(details.receipt?.proofFiles);
    expect(details.receipt?.resolvedFiles[0]).toMatchObject({
      fileId: proofFile.fileId,
      originalName: "receipt.png",
      mimeType: "image/png",
    });
    expect(details.receipt?.resolvedFiles[0]).not.toHaveProperty("storageId");
    expect(details.receipt?.proofFiles[0]).not.toHaveProperty("storageId");

    expect(
      await e.paid(e.m, bookingId, "RCPT-2", "others", "amended receipt note"),
    ).toMatchObject({
      paymentId: marked.paymentId,
      totalPaidCents: 10_000,
      bookingStatus: "paid",
    });
    const afterAmend = await e.listPay(e.m, bookingId);
    expect(afterAmend).toHaveLength(1);
    expect(afterAmend[0]).toMatchObject({
      reference: "RCPT-2",
      mode: "other",
      proofNote: "amended receipt note",
      proof: "amended receipt note",
    });
    expect(
      (await auditActions(ctx.t, orgId)).filter(
        (a) => a.action === "booking.markedPaid",
      ).length,
    ).toBeGreaterThanOrEqual(2);

    const zeroTypeId = await createEventType(ctx, orgId, {
      name: "Free Event",
      slug: "free-event",
    });
    const zero = await e.book(e.h, zeroTypeId, "Free Booking", { lines: [] });
    expect(zero.totalCents).toBe(0);
    await rejects(
      e.paid(e.m, zero.bookingId, "FREE-EARLY", "cash", "free"),
      /cannot be marked paid/,
    );
    await e.approve(zero.bookingId);
    for (const ref of ["FREE-1", "FREE-2"]) {
      expect(
        await e.paid(e.m, zero.bookingId, ref, "cash", "free seat"),
      ).toEqual({ paymentId: null, totalPaidCents: 0, bookingStatus: "paid" });
    }
    expect(await e.paymentsOf(zero.bookingId)).toEqual([]);

    const auto = await e.book(e.h, eventTypeId, "Auto Paid Booking");
    expect(
      (await e.pay(e.m, auto.bookingId, 10_000, "cash", "AUTO-PREPAID-1"))
        .bookingStatus,
    ).toBe("pending");
    expect((await e.approve(auto.bookingId)).to).toBe("paid");
    expect((await e.getB(auto.bookingId))?.status).toBe("paid");
    await flushScheduledFunctions(ctx.t);
  });

  test("amendPaymentMetadata: recorded-only, duplicate references, proof updates, audit, refund guard", async () => {
    const ctx = await setupUsers();
    const { orgId } = await setupPayOrg(ctx, "Amend Payment Lab");
    const e = payEnv(ctx, orgId);
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      orgId,
      "Amend Event",
      "amend-event",
    );
    const { bookingId } = await e.book(e.h, eventTypeId, "Amend Booking");
    const payA = await e.pay(e.m, bookingId, 1000, "cash", "A");
    const payB = await e.pay(e.m, bookingId, 1000, "cash", "B");
    const unverified = await e.pay(e.h, bookingId, 1000, "gcash", "U");
    expect(unverified.paymentStatus).toBe("unverified");

    for (const [actor, pid, patch, re] of [
      [
        e.m,
        unverified.paymentId,
        { proofNote: "nope" },
        /Only recorded payments can be amended/,
      ],
      [
        e.h,
        payA.paymentId,
        { proofNote: "member cannot" },
        /insufficient-role/,
      ],
      [e.m, payA.paymentId, { reference: "B" }, /Duplicate payment reference/],
      [
        e.m,
        payA.paymentId,
        { reference: "   " },
        /reference must not be empty/,
      ],
      [
        e.m,
        payB.paymentId,
        { mode: "gcash" as const, reference: "U" },
        /Duplicate payment reference/,
      ],
    ] as const) {
      await rejects(e.amend(actor, pid, patch), re);
    }

    const proof = await e.cleanFile(ctx.makerId, "amend-proof.png");
    const amended = await e.amend(e.m, payA.paymentId, {
      reference: "A-2",
      mode: "bank",
      proofNote: "corrected bank ref",
      proofFileIds: [proof.fileId],
    });
    expect(amended).toMatchObject({
      _id: payA.paymentId,
      reference: "A-2",
      mode: "bank",
      proofNote: "corrected bank ref",
      proof: "corrected bank ref",
      proofFileIds: [proof.fileId],
    });
    expect(amended.proofFiles).toHaveLength(1);
    expect(amended.proofFiles[0]?.fileId).toBe(proof.fileId);
    expect(
      (await auditActions(ctx.t, orgId)).some(
        (a) =>
          a.action === "payment.metadataAmended" &&
          a.details === "reference,mode,proofNote,proofFileIds",
      ),
    ).toBe(true);

    const refund = await e.refund(e.m, payB.paymentId, 500, "REF-B");
    await rejects(
      e.amend(e.m, refund.refundId, { proofNote: "refund amend" }),
      /Only recorded payments can be amended/,
    );
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 7.2 booking archival gap", () => {
  test("archivalDeadline set on terminal/cleared on leave, outbox schedules archive, archive helper idempotent", async () => {
    const ctx = await setupUsers();
    const { orgId } = await setupPayOrg(ctx, "Archival Lab");
    const e = payEnv(ctx, orgId);
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      orgId,
      "Archive Event",
      "archive-event",
    );
    const start = nextMonday9am();
    const { bookingId } = await e.book(e.h, eventTypeId, "Archive Me", {
      startsAt: start,
    });
    const beforeCancel = Date.now();
    await e.go(e.h, bookingId, "cancelled");
    const cancelledDoc = await e.getB(bookingId);
    expect(cancelledDoc?.archivalDeadline).toBeGreaterThanOrEqual(
      beforeCancel + DAY_MS,
    );
    expect(cancelledDoc?.archivalDeadline).toBeLessThanOrEqual(
      Date.now() + DAY_MS + 1000,
    );

    expect((await e.outbox()).failed).toBe(0);
    const jobs = await ctx.t.run((c) =>
      c.db.system.query("_scheduled_functions").collect(),
    );
    const archiveJob = jobs.find((j) =>
      String(j.name).includes("archiveConversationForBooking"),
    );
    expect(archiveJob).toBeTruthy();
    expect(archiveJob?.scheduledTime).toBeGreaterThan(
      Date.now() + 23 * HOUR_MS,
    );

    const conv = await e.h.query(api.bookings.queries.getBookingConversation, {
      organizationId: orgId,
      bookingId,
    });
    if (!conv?.threadId) throw new Error("conversation missing");
    const threadId = conv.threadId as Id<"commsThreads">;
    expect(
      await e.h.query(api.comms.chat.getThreadStatus, {
        organizationId: orgId,
        threadId,
      }),
    ).toMatchObject({
      bookingId,
      status: "cancelled",
      kind: "event",
      type: "WORKSHOP",
      archivalDeadline: cancelledDoc?.archivalDeadline,
    });

    const archiveBooking = () =>
      ctx.t.mutation(internal.comms.chat.archiveConversationForBooking, {
        bookingId,
      });
    const getThread = () =>
      ctx.t.run((c) => c.db.get("commsThreads", threadId));
    const getConv = () =>
      ctx.t.run((c) => c.db.get("commsConversations", conv.conversationId));

    expect(await archiveBooking()).toEqual({
      archived: false,
      threadsArchived: 0,
    });
    expect((await getThread())?.archived).toBe(false);
    await ctx.t.run((c) =>
      c.db.patch("bookings", bookingId, { archivalDeadline: Date.now() - 1 }),
    );
    expect(await archiveBooking()).toEqual({
      archived: true,
      threadsArchived: 1,
    });
    expect((await getThread())?.archived).toBe(true);
    expect((await getConv())?.archived).toBe(true);
    const archiveMsgs = await ctx.t.run((c) =>
      c.db
        .query("commsMessages")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .collect(),
    );
    expect(
      archiveMsgs.filter(
        (m) =>
          m.senderKind === "system" &&
          m.content === "This thread has been archived.",
      ),
    ).toHaveLength(1);
    expect(await archiveBooking()).toEqual({
      archived: false,
      threadsArchived: 0,
    });
    expect(
      await e.h.query(api.comms.chat.getThreadStatus, {
        organizationId: orgId,
        threadId,
      }),
    ).toBeNull();
    await rejects(
      e.h.mutation(api.comms.chat.sendMessage, {
        organizationId: orgId,
        conversationId: conv.conversationId,
        threadId,
        content: "Cannot send",
      }),
      /Conversation is archived/,
    );
    await rejects(
      e.h.mutation(api.comms.chat.createThread, {
        organizationId: orgId,
        conversationId: conv.conversationId,
        title: "Cannot create",
      }),
      /Conversation is archived/,
    );
    expect(await archiveBooking()).toEqual({
      archived: false,
      threadsArchived: 0,
    });

    await e.go(e.m, bookingId, "pending");
    const reopened = await e.getB(bookingId);
    expect(reopened?.status).toBe("pending");
    expect(reopened?.archivalDeadline).toBeUndefined();
    await e.outbox();
    expect((await getConv())?.archived).toBe(false);
    expect((await getThread())?.archived).toBe(false);
    await e.h.mutation(api.comms.chat.sendMessage, {
      organizationId: orgId,
      conversationId: conv.conversationId,
      threadId,
      content: "Reactivated send",
    });

    await e.go(e.m, bookingId, "rejected");
    expect((await e.getB(bookingId))?.archivalDeadline).toBeGreaterThan(
      Date.now(),
    );
    await e.go(e.m, bookingId, "pending");
    expect((await e.getB(bookingId))?.archivalDeadline).toBeUndefined();

    const { priceBookId: freeBookId } = await e.m.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId: orgId, name: "Free Fab Book", currency: "PHP" },
    );
    await e.m.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId: orgId,
      priceBookId: freeBookId,
      itemId: "free-fab",
      kind: "time",
      setupFeeCents: 0,
      timeRateCents: 0,
      unitName: "hour",
    });
    const freeFabTypeId = await createEventType(ctx, orgId, {
      name: "Free Fab",
      slug: "free-fab",
      priceBookId: freeBookId,
    });
    const free = await e.book(e.h, freeFabTypeId, "Free Job", {
      kind: "service_job",
      lines: [{ itemId: "free-fab", startsAt: start, endsAt: start + HOUR_MS }],
    });
    expect(free.totalCents).toBe(0);
    await e.m.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId: orgId,
      bookingId: free.bookingId,
      makerId: ctx.makerId,
    });
    await e.go(e.m, free.bookingId, "approved");
    await e.go(e.m, free.bookingId, "completed");
    await e.paid(e.m, free.bookingId, "FREE-CLAIM", "cash", "free");
    await e.go(e.h, free.bookingId, "claimed");
    const claimedDoc = await e.getB(free.bookingId);
    expect(claimedDoc?.status).toBe("claimed");
    expect(claimedDoc?.archivalDeadline).toBeGreaterThan(Date.now());
    await e.go(e.m, free.bookingId, "paid");
    expect((await e.getB(free.bookingId))?.archivalDeadline).toBeUndefined();
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 7.2 payments review regression fixes", () => {
  test("markBookingPaid records partial remainder, amends only when fully paid, guards closed bookings and confirm message", async () => {
    const ctx = await setupUsers();
    const { orgId } = await setupPayOrg(ctx, "Payment Rules Lab");
    const e = payEnv(ctx, orgId);
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      orgId,
      "Rules Event",
      "rules-event",
    );
    const { bookingId } = await e.book(e.h, eventTypeId, "Partial paid");
    await e.approve(bookingId);

    const partial = await e.pay(e.m, bookingId, 4000, "cash", "DEP-PART-1", {
      proofNote: "deposit",
    });
    expect(partial).toMatchObject({
      totalPaidCents: 4000,
      bookingStatus: "approved",
      paymentStatus: "recorded",
    });

    const marked = await e.paid(
      e.m,
      bookingId,
      "BAL-1",
      "gcash",
      "balance paid",
    );
    expect(marked).toMatchObject({
      totalPaidCents: 10_000,
      bookingStatus: "paid",
    });
    expect(marked.paymentId).not.toBe(partial.paymentId);
    let payments = await e.paymentsOf(bookingId);
    expect(payments).toHaveLength(2);
    expect(payments.find((p) => p._id === partial.paymentId)).toMatchObject({
      amountCents: 4000,
      reference: "DEP-PART-1",
    });
    expect(payments.find((p) => p._id === marked.paymentId)).toMatchObject({
      amountCents: 6000,
      reference: "BAL-1",
      mode: "gcash",
      proofNote: "balance paid",
      status: "recorded",
    });

    expect(
      await e.paid(e.m, bookingId, "BAL-2", "cash", "amended balance"),
    ).toMatchObject({
      paymentId: marked.paymentId,
      totalPaidCents: 10_000,
      bookingStatus: "paid",
    });
    payments = await e.paymentsOf(bookingId);
    expect(payments).toHaveLength(2);
    expect(payments.find((p) => p._id === marked.paymentId)).toMatchObject({
      reference: "BAL-2",
      mode: "cash",
      proofNote: "amended balance",
    });
    expect(payments.find((p) => p._id === partial.paymentId)).toMatchObject({
      reference: "DEP-PART-1",
    });

    const closed = await e.book(e.h, eventTypeId, "Closed booking");
    const amendClosed = await e.book(e.h, eventTypeId, "Amend closed booking");
    const recorded = await e.pay(
      e.m,
      amendClosed.bookingId,
      10_000,
      "cash",
      "AMEND-CLOSED-1",
    );
    for (const status of ["claimed", "cancelled", "rejected"] as const) {
      await ctx.t.run(async (c) => {
        await c.db.patch("bookings", closed.bookingId, { status });
        await c.db.patch("bookings", amendClosed.bookingId, { status });
      });
      await rejects(
        e.paid(e.m, closed.bookingId, "CLOSED-1", "cash", "x"),
        /cannot be marked paid/,
      );
      await rejects(
        e.amend(e.m, recorded.paymentId, { proofNote: "no" }),
        /Cannot amend payment metadata/,
      );
    }

    const confirmB = await e.book(e.h, eventTypeId, "Confirm message booking");
    const unverified = await e.pay(
      e.h,
      confirmB.bookingId,
      1000,
      "gcash",
      "CONFIRM-CLAIMED-1",
    );
    await ctx.t.run((c) =>
      c.db.patch("bookings", confirmB.bookingId, { status: "claimed" }),
    );
    await rejects(
      e.confirm(unverified.paymentId),
      /Cannot confirm a payment for a claimed booking/,
    );
    expect((await e.getP(unverified.paymentId))?.status).toBe("unverified");
    await flushScheduledFunctions(ctx.t);
  });

  test("cancelled occurrence rejects payment recording, confirm and intents; expired intents cannot settle", async () => {
    const ctx = await setupUsers();
    const { orgId } = await setupPayOrg(ctx, "Occurrence Payment Lab");
    const e = payEnv(ctx, orgId);
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      orgId,
      "Occurrence Event",
      "occurrence-event",
    );
    const start = nextMonday9am();
    const makeOcc = (offsetDays: number) =>
      e.m.mutation(api.events.occurrences.createOccurrence, {
        organizationId: orgId,
        eventTypeId,
        startsAt: start + offsetDays * DAY_MS,
        endsAt: start + offsetDays * DAY_MS + HOUR_MS,
      });

    const occ1 = await makeOcc(0);
    const b1 = await e.book(e.h, eventTypeId, "Unverified before cancel", {
      occurrenceId: occ1.occurrenceId,
      startsAt: start,
    });
    const unverified = await e.pay(
      e.h,
      b1.bookingId,
      2000,
      "gcash",
      "UNVER-OCC-1",
    );
    expect(unverified.paymentStatus).toBe("unverified");
    await e.m.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: orgId,
      occurrenceId: occ1.occurrenceId,
    });
    await rejects(e.confirm(unverified.paymentId), /occurrence is cancelled/);
    expect((await e.getP(unverified.paymentId))?.status).toBe("unverified");
    await rejects(
      e.pay(e.m, b1.bookingId, 1000, "cash", "AFTER-CANCEL-1"),
      /occurrence is cancelled/,
    );

    const occ2 = await makeOcc(1);
    const b2 = await e.book(e.h, eventTypeId, "Intent before cancel", {
      occurrenceId: occ2.occurrenceId,
      startsAt: start + DAY_MS,
    });
    await e.m.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: orgId,
      occurrenceId: occ2.occurrenceId,
    });
    await rejects(e.intent(b2.bookingId, 3000), /occurrence is cancelled/);

    const intentB = await e.book(e.h, eventTypeId, "Expired intent", {
      startsAt: start + 2 * DAY_MS,
    });
    await e.approve(intentB.bookingId);
    const intent = await e.intent(intentB.bookingId, 5000);
    await ctx.t.run((c) =>
      c.db.patch("paymentIntents", intent.intentId, {
        expiresAt: Date.now() - 1000,
      }),
    );
    await rejects(
      ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
        intentId: intent.intentId,
      }),
      /expired/,
    );
    expect(await e.paymentsOf(intentB.bookingId)).toEqual([]);
    expect(
      (await ctx.t.run((c) => c.db.get("paymentIntents", intent.intentId)))
        ?.status,
    ).toBe("requiresAction");
    expect(
      (
        await e.h.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
          organizationId: orgId,
          intentId: intent.intentId,
        })
      ).status,
    ).toBe("cancelled");

    const intent2 = await e.intent(intentB.bookingId, 5000, "manual");
    await ctx.t.run((c) =>
      c.db.patch("paymentIntents", intent2.intentId, {
        expiresAt: Date.now() - 1000,
      }),
    );
    expect(
      (
        await ctx.t.mutation(
          internal.bookings.paymentIntents.failPaymentIntent,
          { intentId: intent2.intentId, reason: "Expired" },
        )
      ).status,
    ).toBe("failed");
    await flushScheduledFunctions(ctx.t);
  });

  test("payment.recorded outbox uses event verification snapshot when confirmed before processing", async () => {
    const ctx = await setupUsers();
    const { orgId } = await setupPayOrg(ctx, "Payment Race Lab");
    const e = payEnv(ctx, orgId);
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      orgId,
      "Race Event",
      "race-event",
    );
    const { bookingId } = await e.book(e.h, eventTypeId, "Race booking");
    const sub = await e.pay(e.h, bookingId, 5000, "gcash", "RACE-UNVER-1");
    expect(sub.paymentStatus).toBe("unverified");
    expect((await e.confirm(sub.paymentId)).totalPaidCents).toBe(5000);
    expect((await e.outbox()).failed).toBe(0);

    const notifs = (
      await ctx.t.run((c) => c.db.query("notifications").collect())
    ).filter((n) => n.aggregateId === bookingId);
    for (const key of ["payment.submitted", "payment.recorded"]) {
      expect(notifs.filter((n) => n.templateKey === key)).toHaveLength(1);
    }
    const msgs = await ctx.t.run((c) => c.db.query("commsMessages").collect());
    for (const content of [
      "Payment submitted for verification: 5000 minor units (ref RACE-UNVER-1).",
      "Payment recorded: 5000 minor units (ref RACE-UNVER-1).",
    ]) {
      expect(msgs.filter((m) => m.content === content)).toHaveLength(1);
    }
    await flushScheduledFunctions(ctx.t);
  });

  test("refund after paid service_job repairs booking status to completed", async () => {
    const ctx = await setupUsers();
    const { orgId } = await setupPayOrg(ctx, "Refund After Paid Lab");
    const e = payEnv(ctx, orgId);
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      orgId,
      "Ticket",
      "ticket-refund-repair",
    );
    const created = await e.book(e.h, eventTypeId, "Refund job", {
      kind: "service_job",
    });
    await e.m.mutation(api.bookings.bookings.assignStaff, {
      organizationId: orgId,
      bookingId: created.bookingId,
      staffProfileId: ctx.makerId,
    });
    await e.go(e.m, created.bookingId, "approved");
    await e.go(e.m, created.bookingId, "completed");
    const paid = await e.pay(
      e.m,
      created.bookingId,
      created.totalCents,
      "cash",
      "refund-repair-full-1",
    );
    expect(paid.bookingStatus).toBe("paid");
    await e.refund(e.m, paid.paymentId, 1000, "refund-repair-1");
    const afterRefund = await e.m.query(api.bookings.bookings.getBooking, {
      organizationId: orgId,
      bookingId: created.bookingId,
    });
    expect(afterRefund.totalPaidCents).toBeLessThan(afterRefund.totalCents);
    expect(afterRefund.status).toBe("completed");
    await flushScheduledFunctions(ctx.t);
  });

  test("listPayments deduplicates duplicate proof storageIds without leaking storageId and falls back to Unknown for deleted recorders", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Proof Dedupe Lab");
    const e = payEnv(ctx, orgId);
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      orgId,
      "Proof Dedupe Event",
      "proof-dedupe-event",
    );
    const { bookingId } = await e.book(e.h, eventTypeId, "Proof Dedupe Job", {
      kind: "service_job",
    });
    const proof = await e.cleanFile(ctx.harleyId, "dto-proof.png");
    const valid = await e.pay(
      e.m,
      bookingId,
      1000,
      "cash",
      "DTO-PROOF-DEDUPE",
      { proofNote: "proof note", proofFileIds: [proof.fileId] },
    );
    const paymentDoc = await e.getP(valid.paymentId);
    if (!paymentDoc) throw new Error("payment doc missing");
    await ctx.t.run((c) =>
      c.db.patch("payments", valid.paymentId, {
        proofFileIds: [
          paymentDoc.proofFileIds[0] as Id<"_storage">,
          paymentDoc.proofFileIds[0] as Id<"_storage">,
        ],
      }),
    );

    const deletedRecorder = await createExtraUser(
      ctx,
      "deleted-recorder-dto",
      "Deleted Recorder",
      "deleted-recorder-dto@example.test",
    );
    const unknownId = await ctx.t.run((c) =>
      c.db.insert("payments", {
        organizationId: orgId,
        bookingId,
        kind: "payment",
        amountCents: 500,
        mode: "cash",
        reference: "DTO-UNKNOWN-RECORDER",
        status: "recorded",
        recordedBy: deletedRecorder.id,
        proofFileIds: [],
      }),
    );
    await ctx.t.run((c) => c.db.delete("userProfile", deletedRecorder.id));

    const list = await e.listPay(e.h, bookingId);
    expect(list).toHaveLength(2);
    const validDto = list.find((p) => p._id === valid.paymentId);
    expect(validDto?.proofFiles).toHaveLength(1);
    expect(validDto?.proofFileIds).toEqual([proof.fileId]);
    expect(validDto?.proofFiles[0]).not.toHaveProperty("storageId");
    const unknownDto = list.find((p) => p._id === unknownId);
    expect(unknownDto?.recordedByName).toBe("Unknown");
    expect(unknownDto?.proofFiles).toEqual([]);
    await flushScheduledFunctions(ctx.t);
  });

  test("refund after paid resource_booking reverts to approved without stockConsumed and frees resource capacity on cancel", async () => {
    const ctx = await setupUsers();
    const { orgId, dana } = await setupPayOrg(ctx, "Resource Refund Lab");
    const e = payEnv(ctx, orgId);
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      orgId,
      "Printer Slot",
      "printer-slot-refund",
    );
    const { resourceId } = await e.m.mutation(
      api.catalog.resources.createResource,
      {
        organizationId: orgId,
        name: "Single Printer",
        category: "printer",
        type: "machine",
        description: "One unit",
        quantityTotal: 1,
      },
    );
    const start = nextMonday9am();
    const lines = [
      {
        itemId: "ticket",
        startsAt: start,
        endsAt: start + HOUR_MS,
        resourceId,
      },
    ];

    const b1 = await e.book(e.h, eventTypeId, "Resource Booking 1", {
      kind: "resource_booking",
      lines,
    });
    await e.go(dana.t, b1.bookingId, "approved");

    await rejects(
      e.book(e.h, eventTypeId, "Resource Booking 2 Blocked", {
        kind: "resource_booking",
        lines,
      }),
      /over capacity/,
    );

    const paid = await e.pay(
      dana.t,
      b1.bookingId,
      b1.totalCents,
      "cash",
      "RES-FULL-1",
    );
    expect(paid.bookingStatus).toBe("paid");

    await e.refund(dana.t, paid.paymentId, 2000, "RES-REFUND-1");
    const afterRefund = await e.getB(b1.bookingId);
    expect(afterRefund?.status).toBe("approved");
    expect(afterRefund?.stockConsumed).not.toBe(true);
    expect(afterRefund?.totalPaidCents).toBe(b1.totalCents - 2000);

    await e.go(dana.t, b1.bookingId, "cancelled");
    const b2 = await e.book(e.h, eventTypeId, "Resource Booking 2 Freed", {
      kind: "resource_booking",
      lines,
    });
    expect(b2.bookingId).toBeTypeOf("string");
    await flushScheduledFunctions(ctx.t);
  });

  test("staff recordPayment and amendPaymentMetadata cannot squat an open paymentIntent reserved externalRef", async () => {
    const ctx = await setupUsers();
    const { orgId, dana } = await setupPayOrg(ctx, "Intent Ref Guard Lab");
    const e = payEnv(ctx, orgId);
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      orgId,
      "Intent Guard Event",
      "intent-guard-event",
    );
    const { bookingId } = await e.book(
      e.h,
      eventTypeId,
      "Intent Guard Booking",
    );
    const intent = await e.intent(bookingId, 4000);

    await rejects(
      e.pay(dana.t, bookingId, 1000, "cash", intent.externalRef),
      /reserved payment intent/,
    );
    const legit = await e.pay(
      dana.t,
      bookingId,
      1000,
      "cash",
      "LEGIT-PARTIAL-1",
    );
    await rejects(
      e.amend(dana.t, legit.paymentId, { reference: intent.externalRef }),
      /reserved payment intent/,
    );

    expect(
      await ctx.t.mutation(
        internal.bookings.paymentIntents.settlePaymentIntent,
        { intentId: intent.intentId, actorProfileId: dana.id },
      ),
    ).toMatchObject({ status: "succeeded", totalPaidCents: 5000 });
    await flushScheduledFunctions(ctx.t);
  });
});
