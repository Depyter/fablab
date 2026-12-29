import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Payment fixtures create benign booking/event text; text moderation is
// covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
) {
  const id = await ctx.t.run(async (c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      accountStatus: "active",
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: userId, name }) };
}

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function inviteMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  email: string,
  role: "member" | "staff",
  _accepter:
    | Ctx["tHarley"]
    | Ctx["tAera"]
    | Ctx["tMaker"]
    | ReturnType<Ctx["t"]["withIdentity"]>,
) {
  await ctx.t.run(async (c) => {
    const rows = await c.db.query("userProfile").collect();
    const profile = rows.find(
      (row) => row.email.trim().toLowerCase() === email.trim().toLowerCase(),
    );
    if (!profile) throw new Error(`profile missing for ${email}`);
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: profile._id,
      role,
      status: "active",
    });
  });
}

async function setupOrg(
  ctx: Ctx,
  name = "Payments Gap Lab",
): Promise<{
  organizationId: Id<"organizations">;
  dana: { id: Id<"userProfile">; t: ReturnType<Ctx["t"]["withIdentity"]> };
  eve: { id: Id<"userProfile">; t: ReturnType<Ctx["t"]["withIdentity"]> };
}> {
  const organizationId = await createOrg(ctx, name);
  await inviteMember(
    ctx,
    organizationId,
    "delivered+harley@resend.dev",
    "member",
    ctx.tHarley,
  );
  const dana = await createExtraUser(
    ctx,
    "dana-pay-staff",
    "Dana Pay Staff",
    "delivered+danapay@resend.dev",
  );
  await inviteMember(
    ctx,
    organizationId,
    "delivered+danapay@resend.dev",
    "staff",
    dana.t,
  );
  const eve = await createExtraUser(
    ctx,
    "eve-pay-member",
    "Eve Pay Member",
    "delivered+evepay@resend.dev",
  );
  await inviteMember(
    ctx,
    organizationId,
    "delivered+evepay@resend.dev",
    "member",
    eve.t,
  );
  return { organizationId, dana, eve };
}

async function setupFlatEvent(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name = "Flat Event",
  slug = "flat-event",
) {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: `${name} Book`, currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId,
    itemId: "ticket",
    kind: "flat",
    amountCents: 10_000,
  });
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name,
      slug,
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId,
    },
  );
  return { priceBookId, eventTypeId };
}

async function insertCleanFile(
  t: Ctx["t"],
  uploaderId: Id<"userProfile">,
  name: string,
  organizationId: Id<"organizations">,
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (ctx) => {
    const storageId = await ctx.storage.store(
      new Blob([name], { type: "image/png" }),
    );
    const fileId = await ctx.db.insert("fileRecords", {
      organizationId,
      storageId,
      originalName: name,
      mimeType: "image/png",
      status: "pending",
      moderationStatus: "clean",
      uploadedBy: uploaderId,
    });
    return { fileId, storageId };
  });
}

async function auditActions(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
): Promise<Array<{ action: string; details?: string; targetId: string }>> {
  return t.run(async (ctx) => {
    const rows = await ctx.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect();
    return rows.map((row) => ({
      action: row.action,
      details: row.details,
      targetId: row.targetId,
    }));
  });
}

describe("Phase 7.2 payment gaps", () => {
  test("recordPayment proof files/notes, confirm, replay, listPayments privacy/flagged refs", async () => {
    const ctx = await setupUsers();
    const { organizationId, dana, eve } = await setupOrg(ctx);
    const harleyId = await ctx.t.run(async (c) => {
      const p = await c.db
        .query("userProfile")
        .withIndex("by_userId", (q) =>
          q.eq("userId", resolveTestSubject(ctx.t, "1")),
        )
        .first();
      if (!p) throw new Error("harley missing");
      return p._id;
    });
    const { eventTypeId } = await setupFlatEvent(ctx, organizationId);
    const start = nextMonday9am();
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Payment Booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );

    const p1 = await insertCleanFile(
      ctx.t,
      harleyId,
      "proof1.png",
      organizationId,
    );
    const p2 = await insertCleanFile(
      ctx.t,
      harleyId,
      "proof2.png",
      organizationId,
    );
    const p3 = await insertCleanFile(
      ctx.t,
      dana.id,
      "proof3.png",
      organizationId,
    );

    const submitted = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 2000,
        mode: "gcash",
        reference: "part-1",
        proofNote: "deposit receipt",
        proofFileIds: [p1.fileId],
      },
    );
    expect(submitted).toMatchObject({
      paymentStatus: "unverified",
      totalPaidCents: 0,
      bookingStatus: "pending",
    });
    const submittedDoc = await ctx.t.run((c) =>
      c.db.get("payments", submitted.paymentId),
    );
    expect(submittedDoc).toMatchObject({
      proofNote: "deposit receipt",
      proofFileIds: [p1.storageId],
      status: "unverified",
    });
    expect(
      (await ctx.t.run((c) => c.db.get("fileRecords", p1.fileId)))
        ?.claimedByType,
    ).toBe("payment");

    const participantPayments = await ctx.tHarley.query(
      api.bookings.payments.listPayments,
      { organizationId, bookingId: booking.bookingId },
    );
    expect(participantPayments).toHaveLength(1);
    expect(participantPayments[0]).toMatchObject({
      _id: submitted.paymentId,
      bookingId: booking.bookingId,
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
    expect(participantPayments[0]?.proofFiles).toHaveLength(1);
    expect(participantPayments[0]?.proofFiles[0]).toMatchObject({
      fileId: p1.fileId,
      originalName: "proof1.png",
      mimeType: "image/png",
    });
    expect(participantPayments[0]?.proofFiles[0]).not.toHaveProperty(
      "storageId",
    );
    expect(participantPayments[0]?.createdAt).toBeTypeOf("number");

    // Another member cannot list payment proof refs; staff can.
    await expect(
      eve.t.query(api.bookings.payments.listPayments, {
        organizationId,
        bookingId: booking.bookingId,
      }),
    ).rejects.toThrow(/not-owner-or-assignee/);

    // Staff can record a payment using participant-uploaded proof.
    const recordedByStaff = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 3000,
        mode: "cash",
        reference: "part-2",
        proofNote: "cash partial",
        proofFileIds: [p2.fileId],
      },
    );
    expect(recordedByStaff).toMatchObject({
      paymentStatus: "recorded",
      totalPaidCents: 3000,
      bookingStatus: "pending",
    });
    const recordedOwnProof = await dana.t.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 1000,
        mode: "bank",
        reference: "part-3",
        proofNote: "bank slip",
        proofFileIds: [p3.fileId],
      },
    );
    expect(recordedOwnProof.totalPaidCents).toBe(4000);

    // Replay is idempotent; conflicting amount rejected.
    const replay = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 3000,
        mode: "cash",
        reference: "part-2",
      },
    );
    expect(replay).toMatchObject({
      paymentId: recordedByStaff.paymentId,
      deduplicated: true,
      totalPaidCents: 4000,
      paymentStatus: "recorded",
    });
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 4000,
        mode: "cash",
        reference: "part-2",
      }),
    ).rejects.toThrow(/Duplicate payment reference/);

    const confirmed = await ctx.tMaker.mutation(
      api.bookings.payments.confirmPayment,
      { organizationId, paymentId: submitted.paymentId },
    );
    expect(confirmed).toEqual({
      paymentId: submitted.paymentId,
      totalPaidCents: 6000,
      bookingStatus: "pending",
    });
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.confirmPayment, {
        organizationId,
        paymentId: submitted.paymentId,
      }),
    ).rejects.toThrow(/not unverified/);

    // Flagging a proof file hides it from proof refs in payment DTOs.
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: p2.fileId,
      status: "flagged",
      categories: "violence",
    });
    const staffList = await ctx.tMaker.query(
      api.bookings.payments.listPayments,
      {
        organizationId,
        bookingId: booking.bookingId,
      },
    );
    expect(staffList).toHaveLength(3);
    const p2Payment = staffList.find(
      (p) => p._id === recordedByStaff.paymentId,
    );
    expect(p2Payment).toMatchObject({
      proofNote: "cash partial",
      proof: "cash partial",
      proofFileIds: [],
      proofFiles: [],
    });
    const p1Payment = staffList.find((p) => p._id === submitted.paymentId);
    expect(p1Payment?.proofFileIds).toEqual([p1.fileId]);
    expect(p1Payment?.proofFiles).toHaveLength(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("markBookingPaid new/amend/zero-total paths + auto-paid on approval", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await setupOrg(ctx, "Mark Paid Lab");
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      organizationId,
      "Paid Event",
      "paid-event",
    );
    const start = nextMonday9am();

    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Mark Paid Booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.payments.markBookingPaid, {
        organizationId,
        bookingId: booking.bookingId,
        receiptString: "NOPE",
        paymentMode: "cash",
        proof: "x",
      }),
    ).rejects.toThrow(/Forbidden|insufficient-role/);
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.markBookingPaid, {
        organizationId,
        bookingId: booking.bookingId,
        receiptString: "   ",
        paymentMode: "cash",
        proof: "x",
      }),
    ).rejects.toThrow(/receiptString must not be empty/);
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.markBookingPaid, {
        organizationId,
        bookingId: booking.bookingId,
        receiptString: "RCPT-1",
        paymentMode: "cash",
        proof: "  ",
      }),
    ).rejects.toThrow(/proof must not be empty/);
    await ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId,
      bookingId: booking.bookingId,
      status: "Approved",
    });
    const proofFile = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "receipt.png",
      organizationId,
    );
    const marked = await ctx.tMaker.mutation(
      api.bookings.payments.markBookingPaid,
      {
        organizationId,
        bookingId: booking.bookingId,
        receiptString: "RCPT-1",
        paymentMode: "bank transfer",
        proof: "cash receipt note",
        proofFileIds: [proofFile.fileId],
      },
    );
    expect(marked.totalPaidCents).toBe(10_000);
    expect(marked.bookingStatus).toBe("paid");
    expect(marked.paymentId).toBeTruthy();
    const paymentDoc = await ctx.t.run((c) =>
      c.db.get("payments", marked.paymentId as Id<"payments">),
    );
    expect(paymentDoc).toMatchObject({
      kind: "payment",
      amountCents: 10_000,
      mode: "bank",
      reference: "RCPT-1",
      proofNote: "cash receipt note",
      status: "recorded",
      proofFileIds: [proofFile.storageId],
    });
    const details = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      { organizationId, bookingId: booking.bookingId },
    );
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
    expect(details.receipt?.proofFiles).toHaveLength(1);
    expect(details.receipt?.resolvedFiles).toEqual(details.receipt?.proofFiles);
    expect(details.receipt?.resolvedFiles[0]).toMatchObject({
      fileId: proofFile.fileId,
      originalName: "receipt.png",
      mimeType: "image/png",
    });
    expect(details.receipt?.resolvedFiles[0]).not.toHaveProperty("storageId");
    expect(details.receipt?.proofFiles[0]).not.toHaveProperty("storageId");

    // Amending via markBookingPaid updates the latest recorded payment.
    const amended = await ctx.tMaker.mutation(
      api.bookings.payments.markBookingPaid,
      {
        organizationId,
        bookingId: booking.bookingId,
        receiptString: "RCPT-2",
        paymentMode: "others",
        proof: "amended receipt note",
      },
    );
    expect(amended).toMatchObject({
      paymentId: marked.paymentId,
      totalPaidCents: 10_000,
      bookingStatus: "paid",
    });
    const paymentsAfterAmend = await ctx.tMaker.query(
      api.bookings.payments.listPayments,
      { organizationId, bookingId: booking.bookingId },
    );
    expect(paymentsAfterAmend).toHaveLength(1);
    expect(paymentsAfterAmend[0]).toMatchObject({
      reference: "RCPT-2",
      mode: "other",
      proofNote: "amended receipt note",
      proof: "amended receipt note",
    });
    const audits = await auditActions(ctx.t, organizationId);
    expect(
      audits.filter((a) => a.action === "booking.markedPaid").length,
    ).toBeGreaterThanOrEqual(2);

    // Zero-total booking: transitions to paid when allowed, no payment row.
    const { eventTypeId: zeroTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Free Event",
        slug: "free-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    const zeroBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: zeroTypeId,
        title: "Free Booking",
        description: "x",
        lines: [],
      },
    );
    expect(zeroBooking.totalCents).toBe(0);
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.markBookingPaid, {
        organizationId,
        bookingId: zeroBooking.bookingId,
        receiptString: "FREE-EARLY",
        paymentMode: "cash",
        proof: "free",
      }),
    ).rejects.toThrow(/cannot be marked paid/);
    await ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId,
      bookingId: zeroBooking.bookingId,
      status: "Approved",
    });
    const zeroPaid = await ctx.tMaker.mutation(
      api.bookings.payments.markBookingPaid,
      {
        organizationId,
        bookingId: zeroBooking.bookingId,
        receiptString: "FREE-1",
        paymentMode: "cash",
        proof: "free seat",
      },
    );
    expect(zeroPaid).toEqual({
      paymentId: null,
      totalPaidCents: 0,
      bookingStatus: "paid",
    });
    const zeroAgain = await ctx.tMaker.mutation(
      api.bookings.payments.markBookingPaid,
      {
        organizationId,
        bookingId: zeroBooking.bookingId,
        receiptString: "FREE-2",
        paymentMode: "cash",
        proof: "free seat",
      },
    );
    expect(zeroAgain).toEqual({
      paymentId: null,
      totalPaidCents: 0,
      bookingStatus: "paid",
    });
    const zeroPayments = await ctx.t.run(async (c) =>
      c.db
        .query("payments")
        .withIndex("by_booking", (q) =>
          q.eq("bookingId", zeroBooking.bookingId),
        )
        .collect(),
    );
    expect(zeroPayments).toEqual([]);

    // Fully paid pending event booking auto-transitions to paid on approval.
    const autoBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Auto Paid Booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const prepaid = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: autoBooking.bookingId,
        amountCents: 10_000,
        mode: "cash",
        reference: "AUTO-PREPAID-1",
      },
    );
    expect(prepaid.bookingStatus).toBe("pending");
    const autoApproved = await ctx.tMaker.mutation(
      api.bookings.bookings.updateBookingStatus,
      {
        organizationId,
        bookingId: autoBooking.bookingId,
        status: "Approved",
      },
    );
    expect(autoApproved.to).toBe("paid");
    const autoDoc = await ctx.t.run((c) =>
      c.db.get("bookings", autoBooking.bookingId),
    );
    expect(autoDoc?.status).toBe("paid");
    await flushScheduledFunctions(ctx.t);
  });

  test("amendPaymentMetadata: recorded-only, duplicate references, proof updates, audit, refund guard", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await setupOrg(ctx, "Amend Payment Lab");
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      organizationId,
      "Amend Event",
      "amend-event",
    );
    const start = nextMonday9am();
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Amend Booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const payA = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 1000,
        mode: "cash",
        reference: "A",
      },
    );
    const payB = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 1000,
        mode: "cash",
        reference: "B",
      },
    );
    const unverified = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 1000,
        mode: "gcash",
        reference: "U",
      },
    );
    expect(unverified.paymentStatus).toBe("unverified");

    await expect(
      ctx.tMaker.mutation(api.bookings.payments.amendPaymentMetadata, {
        organizationId,
        paymentId: unverified.paymentId,
        proofNote: "nope",
      }),
    ).rejects.toThrow(/Only recorded payments can be amended/);
    await expect(
      ctx.tHarley.mutation(api.bookings.payments.amendPaymentMetadata, {
        organizationId,
        paymentId: payA.paymentId,
        proofNote: "member cannot",
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.amendPaymentMetadata, {
        organizationId,
        paymentId: payA.paymentId,
        reference: "B",
      }),
    ).rejects.toThrow(/Duplicate payment reference/);
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.amendPaymentMetadata, {
        organizationId,
        paymentId: payA.paymentId,
        reference: "   ",
      }),
    ).rejects.toThrow(/reference must not be empty/);
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.amendPaymentMetadata, {
        organizationId,
        paymentId: payB.paymentId,
        mode: "gcash",
        reference: "U",
      }),
    ).rejects.toThrow(/Duplicate payment reference/);

    const proof = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "amend-proof.png",
      organizationId,
    );
    const amended = await ctx.tMaker.mutation(
      api.bookings.payments.amendPaymentMetadata,
      {
        organizationId,
        paymentId: payA.paymentId,
        reference: "A-2",
        mode: "bank",
        proofNote: "corrected bank ref",
        proofFileIds: [proof.fileId],
      },
    );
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
    const audits = await auditActions(ctx.t, organizationId);
    expect(
      audits.some(
        (a) =>
          a.action === "payment.metadataAmended" &&
          a.details === "reference,mode,proofNote,proofFileIds",
      ),
    ).toBe(true);

    // Refunds cannot be amended.
    const refund = await ctx.tMaker.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId,
        paymentId: payB.paymentId,
        amountCents: 500,
        reference: "REF-B",
      },
    );
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.amendPaymentMetadata, {
        organizationId,
        paymentId: refund.refundId,
        proofNote: "refund amend",
      }),
    ).rejects.toThrow(/Only recorded payments can be amended/);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 7.2 booking archival gap", () => {
  test("archivalDeadline set on terminal/cleared on leave, outbox schedules archive, archive helper idempotent", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await setupOrg(ctx, "Archival Lab");
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      organizationId,
      "Archive Event",
      "archive-event",
    );
    const start = nextMonday9am();
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Archive Me",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const beforeCancel = Date.now();
    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking.bookingId,
      to: "cancelled",
    });
    const cancelledDoc = await ctx.t.run((c) =>
      c.db.get("bookings", booking.bookingId),
    );
    expect(cancelledDoc?.archivalDeadline).toBeGreaterThanOrEqual(
      beforeCancel + DAY,
    );
    expect(cancelledDoc?.archivalDeadline).toBeLessThanOrEqual(
      Date.now() + DAY + 1000,
    );

    const processed = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(processed.failed).toBe(0);
    const jobs = await ctx.t.run(async (c) =>
      c.db.system.query("_scheduled_functions").collect(),
    );
    const archiveJob = jobs.find((job) =>
      String(job.name).includes("archiveConversationForBooking"),
    );
    expect(archiveJob).toBeTruthy();
    expect(archiveJob?.scheduledTime).toBeGreaterThan(Date.now() + 23 * HOUR);

    const conversation = await ctx.tHarley.query(
      api.bookings.queries.getBookingConversation,
      { organizationId, bookingId: booking.bookingId },
    );
    if (!conversation?.threadId) throw new Error("conversation missing");
    const threadStatus = await ctx.tHarley.query(
      api.comms.chat.getThreadStatus,
      { organizationId, threadId: conversation.threadId },
    );
    expect(threadStatus).toMatchObject({
      bookingId: booking.bookingId,
      status: "cancelled",
      kind: "event",
      type: "WORKSHOP",
      archivalDeadline: cancelledDoc?.archivalDeadline,
    });

    // Early archive before archivalDeadline is a no-op; once the deadline has
    // elapsed the conversation and all of its threads are archived.
    const early = await ctx.t.mutation(
      internal.comms.chat.archiveConversationForBooking,
      { bookingId: booking.bookingId },
    );
    expect(early).toEqual({ archived: false, threadsArchived: 0 });
    const threadBefore = await ctx.t.run((c) =>
      c.db.get("commsThreads", conversation.threadId as Id<"commsThreads">),
    );
    expect(threadBefore?.archived).toBe(false);
    await ctx.t.run(async (c) => {
      await c.db.patch("bookings", booking.bookingId, {
        archivalDeadline: Date.now() - 1,
      });
    });
    const archived = await ctx.t.mutation(
      internal.comms.chat.archiveConversationForBooking,
      { bookingId: booking.bookingId },
    );
    expect(archived).toEqual({ archived: true, threadsArchived: 1 });
    const threadAfter = await ctx.t.run((c) =>
      c.db.get("commsThreads", conversation.threadId as Id<"commsThreads">),
    );
    expect(threadAfter?.archived).toBe(true);
    const conversationAfter = await ctx.t.run((c) =>
      c.db.get("commsConversations", conversation.conversationId),
    );
    expect(conversationAfter?.archived).toBe(true);
    const messagesAfterArchive = await ctx.t.run(async (c) =>
      c.db
        .query("commsMessages")
        .withIndex("by_thread", (q) =>
          q.eq("threadId", conversation.threadId as Id<"commsThreads">),
        )
        .collect(),
    );
    expect(
      messagesAfterArchive.filter(
        (m) =>
          m.senderKind === "system" &&
          m.content === "This thread has been archived.",
      ),
    ).toHaveLength(1);
    const again = await ctx.t.mutation(
      internal.comms.chat.archiveConversationForBooking,
      { bookingId: booking.bookingId },
    );
    expect(again).toEqual({ archived: false, threadsArchived: 0 });
    expect(
      await ctx.tHarley.query(api.comms.chat.getThreadStatus, {
        organizationId,
        threadId: conversation.threadId,
      }),
    ).toBeNull();
    await expect(
      ctx.tHarley.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: conversation.threadId,
        content: "Cannot send",
      }),
    ).rejects.toThrow(/Conversation is archived/);
    await expect(
      ctx.tHarley.mutation(api.comms.chat.createThread, {
        organizationId,
        conversationId: conversation.conversationId,
        title: "Cannot create",
      }),
    ).rejects.toThrow(/Conversation is archived/);
    expect(
      await ctx.t.mutation(internal.comms.chat.archiveConversationForBooking, {
        bookingId: booking.bookingId,
      }),
    ).toEqual({ archived: false, threadsArchived: 0 });

    // Leaving terminal clears archivalDeadline (cancelled -> pending) and
    // reactivation unarchives the conversation/threads so chat works again.
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking.bookingId,
      to: "pending",
    });
    const reopenedDoc = await ctx.t.run((c) =>
      c.db.get("bookings", booking.bookingId),
    );
    expect(reopenedDoc?.status).toBe("pending");
    expect(reopenedDoc?.archivalDeadline).toBeUndefined();
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const reactivatedConversation = await ctx.t.run((c) =>
      c.db.get("commsConversations", conversation.conversationId),
    );
    expect(reactivatedConversation?.archived).toBe(false);
    const reactivatedThread = await ctx.t.run((c) =>
      c.db.get("commsThreads", conversation.threadId as Id<"commsThreads">),
    );
    expect(reactivatedThread?.archived).toBe(false);
    await ctx.tHarley.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: conversation.conversationId,
      threadId: conversation.threadId,
      content: "Reactivated send",
    });

    // Rejected -> pending also clears.
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking.bookingId,
      to: "rejected",
    });
    const rejectedDoc = await ctx.t.run((c) =>
      c.db.get("bookings", booking.bookingId),
    );
    expect(rejectedDoc?.archivalDeadline).toBeGreaterThan(Date.now());
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking.bookingId,
      to: "pending",
    });
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", booking.bookingId)))
        ?.archivalDeadline,
    ).toBeUndefined();

    // Claimed terminal state sets deadline; claimed -> paid clears it.
    const { priceBookId: freeBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Free Fab Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId: freeBookId,
      itemId: "free-fab",
      kind: "time",
      setupFeeCents: 0,
      timeRateCents: 0,
      unitName: "hour",
    });
    const { eventTypeId: freeFabTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Free Fab",
        slug: "free-fab",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: freeBookId,
      },
    );
    const freeBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId: freeFabTypeId,
        title: "Free Job",
        description: "x",
        lines: [{ itemId: "free-fab", startsAt: start, endsAt: start + HOUR }],
      },
    );
    expect(freeBooking.totalCents).toBe(0);
    await ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId,
      bookingId: freeBooking.bookingId,
      makerId: ctx.makerId,
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: freeBooking.bookingId,
      to: "approved",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: freeBooking.bookingId,
      to: "completed",
    });
    await ctx.tMaker.mutation(api.bookings.payments.markBookingPaid, {
      organizationId,
      bookingId: freeBooking.bookingId,
      receiptString: "FREE-CLAIM",
      paymentMode: "cash",
      proof: "free",
    });
    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: freeBooking.bookingId,
      to: "claimed",
    });
    const claimedDoc = await ctx.t.run((c) =>
      c.db.get("bookings", freeBooking.bookingId),
    );
    expect(claimedDoc?.status).toBe("claimed");
    expect(claimedDoc?.archivalDeadline).toBeGreaterThan(Date.now());
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: freeBooking.bookingId,
      to: "paid",
    });
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", freeBooking.bookingId)))
        ?.archivalDeadline,
    ).toBeUndefined();
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 7.2 payments review regression fixes", () => {
  test("markBookingPaid records partial remainder, amends only when fully paid, guards closed bookings and confirm message", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await setupOrg(ctx, "Payment Rules Lab");
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      organizationId,
      "Rules Event",
      "rules-event",
    );
    const start = nextMonday9am();
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Partial paid",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId,
      bookingId: booking.bookingId,
      status: "Approved",
    });
    const partial = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 4000,
        mode: "cash",
        reference: "DEP-PART-1",
        proofNote: "deposit",
      },
    );
    expect(partial).toMatchObject({
      totalPaidCents: 4000,
      bookingStatus: "approved",
      paymentStatus: "recorded",
    });
    const marked = await ctx.tMaker.mutation(
      api.bookings.payments.markBookingPaid,
      {
        organizationId,
        bookingId: booking.bookingId,
        receiptString: "BAL-1",
        paymentMode: "gcash",
        proof: "balance paid",
      },
    );
    expect(marked).toMatchObject({
      totalPaidCents: 10_000,
      bookingStatus: "paid",
    });
    expect(marked.paymentId).not.toBe(partial.paymentId);
    let payments = await ctx.t.run(async (c) =>
      c.db
        .query("payments")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking.bookingId))
        .collect(),
    );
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
    const amended = await ctx.tMaker.mutation(
      api.bookings.payments.markBookingPaid,
      {
        organizationId,
        bookingId: booking.bookingId,
        receiptString: "BAL-2",
        paymentMode: "cash",
        proof: "amended balance",
      },
    );
    expect(amended).toMatchObject({
      paymentId: marked.paymentId,
      totalPaidCents: 10_000,
      bookingStatus: "paid",
    });
    payments = await ctx.t.run(async (c) =>
      c.db
        .query("payments")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking.bookingId))
        .collect(),
    );
    expect(payments).toHaveLength(2);
    expect(payments.find((p) => p._id === marked.paymentId)).toMatchObject({
      reference: "BAL-2",
      mode: "cash",
      proofNote: "amended balance",
    });
    expect(payments.find((p) => p._id === partial.paymentId)).toMatchObject({
      reference: "DEP-PART-1",
    });

    // Closed statuses reject markBookingPaid and amendPaymentMetadata.
    const closedBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Closed booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    for (const status of ["claimed", "cancelled", "rejected"] as const) {
      await ctx.t.run((c) =>
        c.db.patch("bookings", closedBooking.bookingId, { status }),
      );
      await expect(
        ctx.tMaker.mutation(api.bookings.payments.markBookingPaid, {
          organizationId,
          bookingId: closedBooking.bookingId,
          receiptString: "CLOSED-1",
          paymentMode: "cash",
          proof: "x",
        }),
      ).rejects.toThrow(/cannot be marked paid/);
    }
    const amendBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Amend closed booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const recorded = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: amendBooking.bookingId,
        amountCents: 10_000,
        mode: "cash",
        reference: "AMEND-CLOSED-1",
      },
    );
    for (const status of ["claimed", "cancelled", "rejected"] as const) {
      await ctx.t.run((c) =>
        c.db.patch("bookings", amendBooking.bookingId, { status }),
      );
      await expect(
        ctx.tMaker.mutation(api.bookings.payments.amendPaymentMetadata, {
          organizationId,
          paymentId: recorded.paymentId,
          proofNote: "no",
        }),
      ).rejects.toThrow(/Cannot amend payment metadata/);
    }

    // ConfirmPayment on a claimed booking has the right error message.
    const confirmBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Confirm message booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const unverified = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: confirmBooking.bookingId,
        amountCents: 1000,
        mode: "gcash",
        reference: "CONFIRM-CLAIMED-1",
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("bookings", confirmBooking.bookingId, { status: "claimed" }),
    );
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.confirmPayment, {
        organizationId,
        paymentId: unverified.paymentId,
      }),
    ).rejects.toThrow(/Cannot confirm a payment for a claimed booking/);
    expect(
      (await ctx.t.run((c) => c.db.get("payments", unverified.paymentId)))
        ?.status,
    ).toBe("unverified");
    await flushScheduledFunctions(ctx.t);
  });

  test("cancelled occurrence rejects payment recording, confirm and intents; expired intents cannot settle", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await setupOrg(ctx, "Occurrence Payment Lab");
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      organizationId,
      "Occurrence Event",
      "occurrence-event",
    );
    const start = nextMonday9am();
    const makeOccurrence = async (offsetDays: number) =>
      await ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId,
        startsAt: start + offsetDays * DAY,
        endsAt: start + offsetDays * DAY + HOUR,
      });

    const occ1 = await makeOccurrence(0);
    const booking1 = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId: occ1.occurrenceId,
        title: "Unverified before cancel",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const unverified = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking1.bookingId,
        amountCents: 2000,
        mode: "gcash",
        reference: "UNVER-OCC-1",
      },
    );
    expect(unverified.paymentStatus).toBe("unverified");
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: occ1.occurrenceId,
    });
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.confirmPayment, {
        organizationId,
        paymentId: unverified.paymentId,
      }),
    ).rejects.toThrow(/occurrence is cancelled/);
    expect(
      (await ctx.t.run((c) => c.db.get("payments", unverified.paymentId)))
        ?.status,
    ).toBe("unverified");
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
        organizationId,
        bookingId: booking1.bookingId,
        amountCents: 1000,
        mode: "cash",
        reference: "AFTER-CANCEL-1",
      }),
    ).rejects.toThrow(/occurrence is cancelled/);

    const occ2 = await makeOccurrence(1);
    const start2 = start + DAY;
    const booking2 = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId: occ2.occurrenceId,
        title: "Intent before cancel",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start2, endsAt: start2 + HOUR }],
      },
    );
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: occ2.occurrenceId,
    });
    await expect(
      ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId,
        bookingId: booking2.bookingId,
        amountCents: 3000,
        provider: "stub",
      }),
    ).rejects.toThrow(/occurrence is cancelled/);

    // Expired requiresAction intent rejects settlement without recording.
    const intentBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Expired intent",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 2 * DAY,
            endsAt: start + 2 * DAY + HOUR,
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId,
      bookingId: intentBooking.bookingId,
      status: "Approved",
    });
    const intent = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: intentBooking.bookingId,
        amountCents: 5000,
        provider: "stub",
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("paymentIntents", intent.intentId, {
        expiresAt: Date.now() - 1000,
      }),
    );
    await expect(
      ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
        intentId: intent.intentId,
      }),
    ).rejects.toThrow(/expired/);
    const intentBookingPayments = await ctx.t.run(async (c) =>
      c.db
        .query("payments")
        .withIndex("by_booking", (q) =>
          q.eq("bookingId", intentBooking.bookingId),
        )
        .collect(),
    );
    expect(intentBookingPayments).toEqual([]);
    expect(
      (await ctx.t.run((c) => c.db.get("paymentIntents", intent.intentId)))
        ?.status,
    ).toBe("requiresAction");
    const cancelled = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.cancelPaymentIntent,
      { organizationId, intentId: intent.intentId },
    );
    expect(cancelled.status).toBe("cancelled");
    const intent2 = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: intentBooking.bookingId,
        amountCents: 5000,
        provider: "manual",
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("paymentIntents", intent2.intentId, {
        expiresAt: Date.now() - 1000,
      }),
    );
    const failed = await ctx.t.mutation(
      internal.bookings.paymentIntents.failPaymentIntent,
      { intentId: intent2.intentId, reason: "Expired" },
    );
    expect(failed.status).toBe("failed");
    await flushScheduledFunctions(ctx.t);
  });

  test("payment.recorded outbox uses event verification snapshot when confirmed before processing", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await setupOrg(ctx, "Payment Race Lab");
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      organizationId,
      "Race Event",
      "race-event",
    );
    const start = nextMonday9am();
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Race booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const submitted = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 5000,
        mode: "gcash",
        reference: "RACE-UNVER-1",
      },
    );
    expect(submitted.paymentStatus).toBe("unverified");
    const confirmed = await ctx.tMaker.mutation(
      api.bookings.payments.confirmPayment,
      { organizationId, paymentId: submitted.paymentId },
    );
    expect(confirmed.totalPaidCents).toBe(5000);
    const processed = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(processed.failed).toBe(0);
    const notifications = await ctx.t.run(async (c) =>
      c.db.query("notifications").collect(),
    );
    const paymentNotifications = notifications.filter(
      (n) =>
        n.aggregateId === booking.bookingId &&
        (n.templateKey === "payment.submitted" ||
          n.templateKey === "payment.recorded"),
    );
    expect(
      paymentNotifications.filter((n) => n.templateKey === "payment.submitted"),
    ).toHaveLength(1);
    expect(
      paymentNotifications.filter((n) => n.templateKey === "payment.recorded"),
    ).toHaveLength(1);
    const messages = await ctx.t.run(async (c) =>
      c.db.query("commsMessages").collect(),
    );
    expect(
      messages.filter(
        (m) =>
          m.content ===
          "Payment submitted for verification: 5000 minor units (ref RACE-UNVER-1).",
      ),
    ).toHaveLength(1);
    expect(
      messages.filter(
        (m) =>
          m.content ===
          "Payment recorded: 5000 minor units (ref RACE-UNVER-1).",
      ),
    ).toHaveLength(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("refund after paid service_job repairs booking status to completed", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await setupOrg(ctx, "Refund After Paid Lab");
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      organizationId,
      "Ticket",
      "ticket-refund-repair",
    );
    const start = nextMonday9am();
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Refund job",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId,
      bookingId: created.bookingId,
      staffProfileId: ctx.makerId,
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: created.bookingId,
      to: "approved",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: created.bookingId,
      to: "completed",
    });
    const paid = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: created.bookingId,
        amountCents: created.totalCents,
        mode: "cash",
        reference: "refund-repair-full-1",
      },
    );
    expect(paid.bookingStatus).toBe("paid");
    await ctx.tMaker.mutation(api.bookings.payments.refundPayment, {
      organizationId,
      paymentId: paid.paymentId,
      amountCents: 1000,
      reference: "refund-repair-1",
    });
    const afterRefund = await ctx.tMaker.query(
      api.bookings.bookings.getBooking,
      {
        organizationId,
        bookingId: created.bookingId,
      },
    );
    expect(afterRefund.totalPaidCents).toBeLessThan(afterRefund.totalCents);
    expect(afterRefund.status).toBe("completed");
    await flushScheduledFunctions(ctx.t);
  });

  test("listPayments deduplicates duplicate proof storageIds without leaking storageId and falls back to Unknown for deleted recorders", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Proof Dedupe Lab");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const start = nextMonday9am();
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      organizationId,
      "Proof Dedupe Event",
      "proof-dedupe-event",
    );
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Proof Dedupe Job",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const proof = await insertCleanFile(
      ctx.t,
      ctx.harleyId,
      "dto-proof.png",
      organizationId,
    );
    const valid = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: created.bookingId,
        amountCents: 1000,
        mode: "cash",
        reference: "DTO-PROOF-DEDUPE",
        proofNote: "proof note",
        proofFileIds: [proof.fileId],
      },
    );
    const paymentDoc = await ctx.t.run((c) =>
      c.db.get("payments", valid.paymentId),
    );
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
    const unknownRecorderPayment = await ctx.t.run((c) =>
      c.db.insert("payments", {
        organizationId,
        bookingId: created.bookingId,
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

    const list = await ctx.tHarley.query(api.bookings.payments.listPayments, {
      organizationId,
      bookingId: created.bookingId,
    });
    expect(list).toHaveLength(2);
    const validDto = list.find((p) => p._id === valid.paymentId);
    expect(validDto?.proofFiles).toHaveLength(1);
    expect(validDto?.proofFileIds).toEqual([proof.fileId]);
    expect(validDto?.proofFiles[0]).not.toHaveProperty("storageId");
    const unknownDto = list.find((p) => p._id === unknownRecorderPayment);
    expect(unknownDto?.recordedByName).toBe("Unknown");
    expect(unknownDto?.proofFiles).toEqual([]);
    await flushScheduledFunctions(ctx.t);
  });

  test("refund after paid resource_booking reverts to approved without stockConsumed and frees resource capacity on cancel", async () => {
    const ctx = await setupUsers();
    const { organizationId, dana } = await setupOrg(ctx, "Resource Refund Lab");
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      organizationId,
      "Printer Slot",
      "printer-slot-refund",
    );
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Single Printer",
        category: "printer",
        type: "machine",
        description: "One unit",
        quantityTotal: 1,
      },
    );
    const start = nextMonday9am();
    const end = start + HOUR;

    const b1 = await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "resource_booking",
      eventTypeId,
      title: "Resource Booking 1",
      description: "Print slot",
      lines: [
        {
          itemId: "ticket",
          startsAt: start,
          endsAt: end,
          resourceId,
        },
      ],
    });
    await dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: b1.bookingId,
      to: "approved",
    });

    // Window is occupied while B1 is active.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "resource_booking",
        eventTypeId,
        title: "Resource Booking 2 Blocked",
        description: "Overlap",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: end,
            resourceId,
          },
        ],
      }),
    ).rejects.toThrow(/over capacity/);

    // Pay B1 in full -> approved -> paid.
    const paid = await dana.t.mutation(api.bookings.payments.recordPayment, {
      organizationId,
      bookingId: b1.bookingId,
      amountCents: b1.totalCents,
      mode: "cash",
      reference: "RES-FULL-1",
    });
    expect(paid.bookingStatus).toBe("paid");

    // Partial refund reverts resource_booking cleanly to approved (not completed, stockConsumed not set).
    await dana.t.mutation(api.bookings.payments.refundPayment, {
      organizationId,
      paymentId: paid.paymentId,
      amountCents: 2000,
      reference: "RES-REFUND-1",
    });
    const afterRefundDoc = await ctx.t.run((c) =>
      c.db.get("bookings", b1.bookingId),
    );
    expect(afterRefundDoc?.status).toBe("approved");
    expect(afterRefundDoc?.stockConsumed).not.toBe(true);
    expect(afterRefundDoc?.totalPaidCents).toBe(b1.totalCents - 2000);

    // Staff can cancel the refunded resource_booking and free capacity for B2.
    await dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: b1.bookingId,
      to: "cancelled",
    });
    const b2 = await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "resource_booking",
      eventTypeId,
      title: "Resource Booking 2 Freed",
      description: "Freed slot",
      lines: [
        {
          itemId: "ticket",
          startsAt: start,
          endsAt: end,
          resourceId,
        },
      ],
    });
    expect(b2.bookingId).toBeTypeOf("string");
    await flushScheduledFunctions(ctx.t);
  });

  test("staff recordPayment and amendPaymentMetadata cannot squat an open paymentIntent reserved externalRef", async () => {
    const ctx = await setupUsers();
    const { organizationId, dana } = await setupOrg(
      ctx,
      "Intent Ref Guard Lab",
    );
    const { eventTypeId } = await setupFlatEvent(
      ctx,
      organizationId,
      "Intent Guard Event",
      "intent-guard-event",
    );
    const start = nextMonday9am();
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Intent Guard Booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const intent = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: created.bookingId,
        amountCents: 4000,
        provider: "stub",
      },
    );

    // Staff recorded payment cannot hijack the open intent's externalRef.
    await expect(
      dana.t.mutation(api.bookings.payments.recordPayment, {
        organizationId,
        bookingId: created.bookingId,
        amountCents: 1000,
        mode: "cash",
        reference: intent.externalRef,
      }),
    ).rejects.toThrow(/reserved payment intent/);

    // Record a legitimate partial payment, then try amending its reference to the intent's externalRef.
    const legit = await dana.t.mutation(api.bookings.payments.recordPayment, {
      organizationId,
      bookingId: created.bookingId,
      amountCents: 1000,
      mode: "cash",
      reference: "LEGIT-PARTIAL-1",
    });
    await expect(
      dana.t.mutation(api.bookings.payments.amendPaymentMetadata, {
        organizationId,
        paymentId: legit.paymentId,
        reference: intent.externalRef,
      }),
    ).rejects.toThrow(/reserved payment intent/);

    // The intent itself can still settle cleanly using its reserved reference.
    const settled = await ctx.t.mutation(
      internal.bookings.paymentIntents.settlePaymentIntent,
      {
        intentId: intent.intentId,
        actorProfileId: dana.id,
      },
    );
    expect(settled.status).toBe("succeeded");
    expect(settled.totalPaidCents).toBe(5000);
    await flushScheduledFunctions(ctx.t);
  });
});
