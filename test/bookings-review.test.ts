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

// Bookings fixtures create benign content; moderation fail-closed behavior is
// covered separately in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;
const MAX_DATE_MS = 8_640_000_000_000_000;

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Actor = ReturnType<Ctx["t"]["withIdentity"]>;

async function profileIdBySubject(
  t: Ctx["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const id = await t.run(async (ctx) => {
    const profile = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(t, subject)),
      )
      .first();
    return profile?._id;
  });
  if (!id) throw new Error(`no profile for subject ${subject}`);
  return id;
}

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
  accountStatus: "active" | "suspended" = "active",
) {
  const id = await ctx.t.run(async (c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      accountStatus,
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

async function addMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: "member" | "staff" | "admin",
) {
  await ctx.t.run(async (c) => {
    await c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status: "active",
    });
  });
}

interface Shop {
  organizationId: Id<"organizations">;
  harleyId: Id<"userProfile">;
  dana: { id: Id<"userProfile">; t: Actor };
  eve: { id: Id<"userProfile">; t: Actor };
  fabBookId: Id<"priceBooks">;
  flatBookId: Id<"priceBooks">;
  fabTypeId: Id<"eventTypes">;
  flatTypeId: Id<"eventTypes">;
  materialId: Id<"catalogMaterials">;
}

async function setupShop(ctx: Ctx, name = "Review Lab"): Promise<Shop> {
  const organizationId = await createOrg(ctx, name);
  const harleyId = await profileIdBySubject(ctx.t, "1");
  await addMember(ctx, organizationId, harleyId, "member");
  const dana = await createExtraUser(
    ctx,
    "dana-review-staff",
    "Dana Review Staff",
    "delivered+danareview@resend.dev",
  );
  await addMember(ctx, organizationId, dana.id, "staff");
  const eve = await createExtraUser(
    ctx,
    "eve-review-member",
    "Eve Review Member",
    "delivered+evereview@resend.dev",
  );
  await addMember(ctx, organizationId, eve.id, "member");

  const { priceBookId: fabBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: "Review Fab Book", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: fabBookId,
    itemId: "fab",
    kind: "time",
    setupFeeCents: 15_000,
    timeRateCents: 30_000,
    unitName: "hour",
  });
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: fabBookId,
    itemId: "fab",
    variantName: "UP",
    kind: "time",
    setupFeeCents: 10_000,
    timeRateCents: 20_000,
    unitName: "hour",
  });
  const { priceBookId: flatBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: "Review Flat Book", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: flatBookId,
    itemId: "ticket",
    kind: "flat",
    amountCents: 12_000,
  });
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: flatBookId,
    itemId: "ticket",
    variantName: "Student",
    kind: "flat",
    amountCents: 8_000,
  });
  const { materialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId,
      name: "Review PLA",
      category: "Filament",
      unit: "g",
      initialStockMilli: 10_000,
      unitPriceCents: 200,
      costPerUnitCents: 100,
    },
  );
  const { eventTypeId: fabTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Review Fabrication",
      slug: "review-fabrication",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: fabBookId,
    },
  );
  const { eventTypeId: flatTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Review Workshop",
      slug: "review-workshop",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: flatBookId,
      fileTypes: ["Images"],
    },
  );
  return {
    organizationId,
    harleyId,
    dana,
    eve,
    fabBookId,
    flatBookId,
    fabTypeId,
    flatTypeId,
    materialId,
  };
}

async function insertCleanFile(
  t: Ctx["t"],
  uploaderId: Id<"userProfile">,
  name: string,
  options: {
    mimeType?: string;
    organizationId?: Id<"organizations">;
    moderationStatus?: "clean" | "pending" | "flagged";
  } = {},
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (ctx) => {
    const mimeType = options.mimeType ?? "image/png";
    const storageId = await ctx.storage.store(
      new Blob([name], { type: mimeType }),
    );
    const moderationStatus = options.moderationStatus ?? "clean";
    const fileId = await ctx.db.insert("fileRecords", {
      ...(options.organizationId
        ? { organizationId: options.organizationId }
        : {}),
      storageId,
      originalName: name,
      mimeType,
      status: moderationStatus === "flagged" ? "flagged" : "pending",
      moderationStatus,
      uploadedBy: uploaderId,
    });
    return { fileId, storageId };
  });
}

async function auditActions(t: Ctx["t"], organizationId: Id<"organizations">) {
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

async function setReminderSettings(
  ctx: Ctx,
  organizationId: Id<"organizations">,
) {
  await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
    organizationId,
    quietHoursEnabled: false,
    quietHoursStartMinute: 22 * 60,
    quietHoursEndMinute: 7 * 60,
    reminderOffsetsMinutes: [60, 1440],
  });
}

describe("WS-F bookings/payments/lifecycle/outbox review regressions", () => {
  test("pricing: variant unitName drives time cost + unsafe money throws", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Variant Unit Lab");
    await addMember(
      ctx,
      organizationId,
      await profileIdBySubject(ctx.t, "1"),
      "member",
    );
    const start = nextMonday9am();

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Unit Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "job",
      kind: "time",
      setupFeeCents: 0,
      timeRateCents: 6_000,
      unitName: "hour",
    });
    // Variant row uses a different unitName (minute) from the base row.
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "job",
      variantName: "MINUTE",
      kind: "time",
      setupFeeCents: 0,
      timeRateCents: 333,
      unitName: "minute",
    });
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Unit Job",
        slug: "unit-job",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Variant minutes",
        description: "x",
        lines: [
          {
            itemId: "job",
            variant: "MINUTE",
            startsAt: start,
            endsAt: start + 10 * 60_000,
          },
        ],
      },
    );
    // 10 minutes * 333/minute = 3330 (not 6000/hour prorated = 1000).
    expect(created.totalCents).toBe(3_330);
    const line = await ctx.t.run(async (c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", created.bookingId))
        .first(),
    );
    expect(line).toMatchObject({
      rateCents: 333,
      unitName: "minute",
      timeCostCents: 3_330,
      lineTotalCents: 3_330,
      kind: "time",
    });

    // Repricing/resizing an existing line uses the same exact-time helper.
    const widened = await ctx.tMaker.mutation(
      api.bookings.lines.updateBookingLine,
      {
        organizationId,
        bookingId: created.bookingId,
        lineId: line?._id as Id<"bookingLines">,
        startsAt: start,
        endsAt: start + 15 * 60_000,
      },
    );
    expect(widened).toMatchObject({
      timeCostCents: 4_995,
      lineTotalCents: 4_995,
      durationMinutes: 15,
    });

    // Unsafe money product throws instead of silently rounding.
    const { priceBookId: unsafeBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Unsafe Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId: unsafeBookId,
      itemId: "huge",
      kind: "time",
      setupFeeCents: 0,
      timeRateCents: Number.MAX_SAFE_INTEGER,
      unitName: "minute",
    });
    const { eventTypeId: unsafeTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Unsafe Job",
        slug: "unsafe-job",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: unsafeBookId,
      },
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId: unsafeTypeId,
        title: "Unsafe line",
        description: "x",
        lines: [
          {
            itemId: "huge",
            startsAt: start + 2 * HOUR,
            endsAt: start + 4 * HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/range|Pricing failed/i);
    await flushScheduledFunctions(ctx.t);
  });

  test("payment intents: status-aware dedupe, squatting/provider collisions rejected, replay idempotent", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Intent Review Lab");
    const { organizationId, flatTypeId, harleyId } = shop;
    const start = nextMonday9am();

    const makeBooking = async (title: string) =>
      await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        title,
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      });

    // 1) Participant cannot record a payment using a reserved intent ref.
    const booking1 = await makeBooking("Squat API");
    const intent1 = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: booking1.bookingId,
        amountCents: 5_000,
        provider: "stub",
      },
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
        organizationId,
        bookingId: booking1.bookingId,
        amountCents: 5_000,
        mode: "card",
        reference: intent1.externalRef,
      }),
    ).rejects.toThrow(/reserved payment intent reference/);

    // 2) Legacy/direct unverified squat (same ref/amount) must not settle.
    const booking2 = await makeBooking("Legacy unverified squat");
    const intent2 = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: booking2.bookingId,
        amountCents: 5_000,
        provider: "stub",
      },
    );
    await ctx.t.run(async (c) => {
      await c.db.insert("payments", {
        organizationId,
        bookingId: booking2.bookingId,
        kind: "payment",
        amountCents: 5_000,
        mode: "card",
        reference: intent2.externalRef,
        status: "unverified",
        proofFileIds: [],
        recordedBy: harleyId,
      });
    });
    await expect(
      ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
        intentId: intent2.intentId,
      }),
    ).rejects.toThrow(/Duplicate payment reference/);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", booking2.bookingId)))
        ?.totalPaidCents,
    ).toBe(0);
    expect(
      (await ctx.t.run((c) => c.db.get("paymentIntents", intent2.intentId)))
        ?.status,
    ).toBe("requiresAction");

    // 3) Existing recorded payment not tied to this intent -> conflict, no
    // false success; booking total paid stays unchanged.
    const booking3 = await makeBooking("Recorded collision");
    const intent3 = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: booking3.bookingId,
        amountCents: 5_000,
        provider: "stub",
      },
    );
    await ctx.t.run(async (c) => {
      await c.db.insert("payments", {
        organizationId,
        bookingId: booking3.bookingId,
        kind: "payment",
        amountCents: 5_000,
        mode: "card",
        reference: intent3.externalRef,
        status: "recorded",
        proofFileIds: [],
        recordedBy: shop.dana.id,
      });
    });
    await expect(
      ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
        intentId: intent3.intentId,
      }),
    ).rejects.toThrow(/already used by another payment/);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", booking3.bookingId)))
        ?.totalPaidCents,
    ).toBe(0);
    expect(
      (await ctx.t.run((c) => c.db.get("paymentIntents", intent3.intentId)))
        ?.status,
    ).toBe("requiresAction");

    // 4) Normal settlement records payment + intent provenance, replay same.
    const booking4 = await makeBooking("Normal settlement");
    const intent4 = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: booking4.bookingId,
        amountCents: 5_000,
        provider: "stub",
      },
    );
    const settled = await ctx.t.mutation(
      internal.bookings.paymentIntents.settlePaymentIntent,
      { intentId: intent4.intentId },
    );
    expect(settled).toMatchObject({
      status: "succeeded",
      totalPaidCents: 5_000,
      deduplicated: false,
    });
    const paymentRow = await ctx.t.run((c) =>
      c.db.get("payments", settled.paymentId),
    );
    expect(paymentRow).toMatchObject({
      paymentIntentId: intent4.intentId,
      status: "recorded",
      amountCents: 5_000,
      reference: intent4.externalRef,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("paymentIntents", intent4.intentId)))
        ?.settledPaymentId,
    ).toBe(settled.paymentId);
    const replay = await ctx.t.mutation(
      internal.bookings.paymentIntents.settlePaymentIntent,
      { intentId: intent4.intentId },
    );
    expect(replay).toMatchObject({
      status: "succeeded",
      paymentId: settled.paymentId,
      totalPaidCents: 5_000,
      deduplicated: true,
    });
    const paymentsForBooking4 = await ctx.t.run((c) =>
      c.db
        .query("payments")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking4.bookingId))
        .collect(),
    );
    expect(paymentsForBooking4).toHaveLength(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("lifecycle: completed occurrence does not deadlock noShow terminal/payment transitions or create bogus seats", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Completed Occurrence Lab");
    const { organizationId, flatTypeId } = shop;
    const start = nextMonday9am();

    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: flatTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const booking1 = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        occurrenceId,
        title: "Completed linked booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const booking2 = await shop.eve.t.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        occurrenceId,
        title: "Pending linked booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking1.bookingId,
      to: "approved",
    });
    await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
      occurrenceId,
    });
    const regsBefore = await ctx.t.run((c) =>
      c.db
        .query("registrations")
        .withIndex("by_occurrence_status", (q) =>
          q.eq("occurrenceId", occurrenceId),
        )
        .collect(),
    );
    expect(regsBefore).toHaveLength(2);
    expect(regsBefore.every((r) => r.status === "noShow")).toBe(true);

    // Approved booking with historical noShow registration can complete/pay/refund.
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking1.bookingId,
      to: "completed",
    });
    const paidPayment = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking1.bookingId,
        amountCents: 12_000,
        mode: "cash",
        reference: "completed-occ-full-1",
      },
    );
    expect(paidPayment).toMatchObject({
      bookingStatus: "paid",
      totalPaidCents: 12_000,
    });
    const refund = await ctx.tMaker.mutation(
      api.bookings.payments.refundPayment,
      {
        organizationId,
        paymentId: paidPayment.paymentId,
        amountCents: 2_000,
      },
    );
    expect(refund.totalPaidCents).toBe(10_000);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", booking1.bookingId)))
        ?.status,
    ).toBe("completed");

    // Pending booking can still be approved without creating any bogus seat.
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking2.bookingId,
      to: "approved",
    });
    // Participant submits unverified payment after occurrence completed, staff confirms.
    const submitted = await shop.eve.t.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking2.bookingId,
        amountCents: 12_000,
        mode: "gcash",
        reference: "completed-occ-unverified-1",
      },
    );
    expect(submitted.paymentStatus).toBe("unverified");
    const confirmed = await ctx.tMaker.mutation(
      api.bookings.payments.confirmPayment,
      { organizationId, paymentId: submitted.paymentId },
    );
    expect(confirmed).toMatchObject({
      totalPaidCents: 12_000,
      bookingStatus: "paid",
    });
    const regsAfter = await ctx.t.run((c) =>
      c.db
        .query("registrations")
        .withIndex("by_occurrence_status", (q) =>
          q.eq("occurrenceId", occurrenceId),
        )
        .collect(),
    );
    expect(regsAfter).toHaveLength(2);
    expect(regsAfter.map((r) => r._id).sort()).toEqual(
      regsBefore.map((r) => r._id).sort(),
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("confirmPayment rejects cancelled/rejected/claimed bookings", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Confirm Closed Lab");
    const { organizationId, flatTypeId } = shop;
    const start = nextMonday9am();
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        title: "Closed confirm",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const unverified = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 1_000,
        mode: "gcash",
        reference: "CLOSED-CONFIRM-1",
      },
    );
    for (const status of ["cancelled", "rejected", "claimed"] as const) {
      await ctx.t.run((c) =>
        c.db.patch("bookings", booking.bookingId, { status }),
      );
      await expect(
        ctx.tMaker.mutation(api.bookings.payments.confirmPayment, {
          organizationId,
          paymentId: unverified.paymentId,
        }),
      ).rejects.toThrow(
        new RegExp(`Cannot confirm a payment for a ${status} booking`),
      );
    }
    await ctx.t.run((c) =>
      c.db.patch("bookings", booking.bookingId, { status: "pending" }),
    );
    const confirmed = await ctx.tMaker.mutation(
      api.bookings.payments.confirmPayment,
      { organizationId, paymentId: unverified.paymentId },
    );
    expect(confirmed.totalPaidCents).toBe(1_000);
    await flushScheduledFunctions(ctx.t);
  });

  test("voidPayment: unverified -> void recomputes totals and lets markBookingPaid proceed; works after cancellation", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Void Payment Lab");
    const { organizationId, flatTypeId } = shop;
    const start = nextMonday9am();

    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        title: "Voidable booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const unverified = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 12_000,
        mode: "gcash",
        reference: "VOID-FULL-1",
      },
    );
    expect(unverified.totalPaidCents).toBe(0);
    const voided = await ctx.tMaker.mutation(
      api.bookings.payments.voidPayment,
      {
        organizationId,
        paymentId: unverified.paymentId,
      },
    );
    expect(voided).toMatchObject({ status: "void", totalPaidCents: 0 });
    expect(
      (await ctx.t.run((c) => c.db.get("payments", unverified.paymentId)))
        ?.status,
    ).toBe("void");
    // Idempotent repeat no-op.
    const voidAgain = await ctx.tMaker.mutation(
      api.bookings.payments.voidPayment,
      { organizationId, paymentId: unverified.paymentId },
    );
    expect(voidAgain.status).toBe("void");
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking.bookingId,
      to: "approved",
    });
    const marked = await ctx.tMaker.mutation(
      api.bookings.payments.markBookingPaid,
      {
        organizationId,
        bookingId: booking.bookingId,
        receiptString: "VOID-THEN-PAID-1",
        paymentMode: "cash",
        proof: "paid after void",
      },
    );
    expect(marked).toMatchObject({
      totalPaidCents: 12_000,
      bookingStatus: "paid",
    });
    expect(marked.paymentId).not.toBe(unverified.paymentId);

    // Unverified payment on a cancelled occurrence + cancelled booking can void.
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: flatTypeId,
        startsAt: start + DAY,
        endsAt: start + DAY + HOUR,
      },
    );
    const occBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        occurrenceId,
        title: "Void cancelled occurrence",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + DAY,
            endsAt: start + DAY + HOUR,
          },
        ],
      },
    );
    const occUnverified = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: occBooking.bookingId,
        amountCents: 2_000,
        mode: "gcash",
        reference: "VOID-OCC-CANCELLED-1",
      },
    );
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId,
    });
    await ctx.t.run((c) =>
      c.db.patch("bookings", occBooking.bookingId, { status: "cancelled" }),
    );
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.confirmPayment, {
        organizationId,
        paymentId: occUnverified.paymentId,
      }),
    ).rejects.toThrow(/Cannot confirm a payment for a cancelled booking/);
    const occVoid = await ctx.tMaker.mutation(
      api.bookings.payments.voidPayment,
      { organizationId, paymentId: occUnverified.paymentId },
    );
    expect(occVoid).toMatchObject({ status: "void", totalPaidCents: 0 });
    const audits = await auditActions(ctx.t, organizationId);
    expect(audits.some((a) => a.action === "payment.voided")).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });

  test("createBooking guards: parity validation, priced lines required, free event allows empty lines", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Create Guards Review Lab");
    const { organizationId, fabTypeId, flatTypeId, materialId } = shop;
    const start = nextMonday9am();

    // Past start rejected.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        title: "Past job",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: Date.now() - 2 * HOUR,
            endsAt: Date.now() - HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/past/);

    // availableDays (Monday only -> Tuesday rejected).
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId,
      eventTypeId: fabTypeId,
      availableDays: [1],
    });
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        title: "Disallowed weekday",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + DAY,
            endsAt: start + DAY + HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/unavailable day/);
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId,
      eventTypeId: fabTypeId,
      availableDays: [],
    });

    // Overlap same event type/time line rejected.
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "service_job",
      eventTypeId: fabTypeId,
      title: "First slot",
      description: "x",
      lines: [
        { itemId: "fab", startsAt: start + 2 * HOUR, endsAt: start + 3 * HOUR },
      ],
    });
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        title: "Overlapping slot",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 2.5 * HOUR,
            endsAt: start + 3.5 * HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/already booked/);

    // Unsafe/out-of-range timestamps rejected.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        title: "Unsafe timestamp",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: Number.MAX_SAFE_INTEGER,
            endsAt: Number.MAX_SAFE_INTEGER - 1,
          },
        ],
      }),
    ).rejects.toThrow(/timestamps/i);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        title: "Out of range timestamp",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: MAX_DATE_MS + 1,
            endsAt: MAX_DATE_MS + HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/timestamps/i);

    // Priced event type with empty lines must reject (no free seat).
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: flatTypeId,
        startsAt: start + 4 * HOUR,
        endsAt: start + 5 * HOUR,
      },
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        occurrenceId,
        title: "Free seat attempt",
        description: "x",
        lines: [],
      }),
    ).rejects.toThrow(/at least one booking line/i);
    const regs = await ctx.t.run((c) =>
      c.db
        .query("registrations")
        .withIndex("by_occurrence_status", (q) =>
          q.eq("occurrenceId", occurrenceId),
        )
        .collect(),
    );
    expect(regs).toEqual([]);

    // Arbitrary item / occurrence window mismatch rejected.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        occurrenceId,
        title: "Arbitrary item",
        description: "x",
        lines: [
          {
            itemId: "not-in-book",
            startsAt: start + 4 * HOUR,
            endsAt: start + 5 * HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/Unknown price item/);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        occurrenceId,
        title: "Window mismatch",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 4 * HOUR,
            endsAt: start + 6 * HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/match the occurrence window/);

    // Material quantity validation + duplicate material rejection.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        title: "Bad material qty",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 6 * HOUR,
            endsAt: start + 7 * HOUR,
            materials: [{ materialId, quantityMilli: 0 }],
          },
        ],
      }),
    ).rejects.toThrow(/positive integer/);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        title: "Duplicate material",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 6 * HOUR,
            endsAt: start + 7 * HOUR,
            materials: [
              { materialId, quantityMilli: 1000 },
              { materialId, quantityMilli: 1000 },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/Duplicate material/);

    // Free (no price book) event type still allows empty lines.
    const { eventTypeId: freeTypeId } = await ctx.tMaker.mutation(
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
    const freeBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: freeTypeId,
        title: "Free empty lines",
        description: "x",
        lines: [],
      },
    );
    expect(freeBooking.totalCents).toBe(0);
    await flushScheduledFunctions(ctx.t);
  });

  test("staff idempotency creator scoping and suspended participant rejection", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Staff Idempotency Lab");
    const { organizationId, fabTypeId, harleyId } = shop;
    const start = nextMonday9am();

    const created = await shop.dana.t.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        participantProfileId: harleyId,
        title: "Staff booked",
        description: "x",
        clientRequestId: "staff-idem-1",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 8 * HOUR,
            endsAt: start + 9 * HOUR,
          },
        ],
      },
    );
    const createdDoc = await ctx.t.run((c) =>
      c.db.get("bookings", created.bookingId),
    );
    expect(createdDoc?.createdByProfileId).toBe(shop.dana.id);

    // Same staff actor retry -> deduplicated existing booking.
    const retry = await shop.dana.t.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        participantProfileId: harleyId,
        title: "Staff booked retry",
        description: "x",
        clientRequestId: "staff-idem-1",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 10 * HOUR,
            endsAt: start + 11 * HOUR,
          },
        ],
      },
    );
    expect(retry).toMatchObject({
      bookingId: created.bookingId,
      totalCents: created.totalCents,
      deduplicated: true,
    });
    // Different actor cannot reuse/hijack the key.
    await expect(
      ctx.tMaker.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        participantProfileId: harleyId,
        title: "Hijack attempt",
        description: "x",
        clientRequestId: "staff-idem-1",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 12 * HOUR,
            endsAt: start + 13 * HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/already used by another booking/);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        participantProfileId: shop.harleyId,
        title: "Participant hijack",
        description: "x",
        clientRequestId: "staff-idem-1",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 12 * HOUR,
            endsAt: start + 13 * HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/already used by another booking/);
    const sameKeyBookings = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("bookings")
        .withIndex("by_org_client_request", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("clientRequestId", "staff-idem-1"),
        )
        .collect();
      return rows;
    });
    expect(sameKeyBookings).toHaveLength(1);

    // createBookingFromService also persists creator and replays by new index.
    const serviceStart = start + 16 * HOUR;
    const serviceBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId,
        eventTypeId: fabTypeId,
        name: "Service creator",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: {
          startTime: serviceStart,
          endTime: serviceStart + HOUR,
        },
        clientRequestId: "svc-idem-1",
      },
    );
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", serviceBooking.bookingId)))
        ?.createdByProfileId,
    ).toBe(harleyId);
    const serviceReplay = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId,
        eventTypeId: fabTypeId,
        name: "Service creator",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: {
          startTime: serviceStart,
          endTime: serviceStart + HOUR,
        },
        clientRequestId: "svc-idem-1",
      },
    );
    expect(serviceReplay).toMatchObject({
      bookingId: serviceBooking.bookingId,
      totalCents: serviceBooking.totalCents,
      deduplicated: true,
    });

    // Staff cannot create a booking for a suspended participant.
    const suspended = await createExtraUser(
      ctx,
      "suspended-review-member",
      "Suspended Member",
      "delivered+suspendedreview@resend.dev",
    );
    await addMember(ctx, organizationId, suspended.id, "member");
    await ctx.t.run((c) =>
      c.db.patch("userProfile", suspended.id, { accountStatus: "suspended" }),
    );
    await expect(
      shop.dana.t.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        participantProfileId: suspended.id,
        title: "Suspended target",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 14 * HOUR,
            endsAt: start + 15 * HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/Participant account is suspended/);
    await flushScheduledFunctions(ctx.t);
  });

  test("line edits: open intent reservations floor totals; frozen line kind survives price item kind change", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Line Review Lab");
    const { organizationId, flatTypeId } = shop;
    const start = nextMonday9am();

    // Flat event total 12000, open intent reserves 10000.
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        title: "Reserved floor",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 10_000,
        provider: "stub",
      },
    );
    const line = await ctx.t.run((c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking.bookingId))
        .first(),
    );
    if (!line) throw new Error("line missing");
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId,
        bookingId: booking.bookingId,
        lineId: line._id,
        setupFeeCents: 5_000,
        rateCents: 0,
        unitName: "unit",
      }),
    ).rejects.toThrow(/less than the amount already paid or reserved/);
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.deleteBookingLine, {
        organizationId,
        bookingId: booking.bookingId,
        lineId: line._id,
      }),
    ).rejects.toThrow(/less than the amount already paid or reserved/);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", booking.bookingId)))
        ?.totalCents,
    ).toBe(12_000);

    // Frozen line kind: create a time service line from a single-item book.
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Frozen Kind Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "frozen",
      kind: "time",
      setupFeeCents: 1_000,
      timeRateCents: 6_000,
      unitName: "hour",
    });
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Frozen Kind Event",
        slug: "frozen-kind-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const timeBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Frozen kind",
        description: "x",
        lines: [
          {
            itemId: "frozen",
            startsAt: start + 2 * HOUR,
            endsAt: start + 3 * HOUR,
          },
        ],
      },
    );
    expect(timeBooking.totalCents).toBe(7_000);
    const priceItem = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
        .collect();
      return rows.find((row) => row.itemId === "frozen");
    });
    if (!priceItem) throw new Error("price item missing");
    await ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
      organizationId,
      priceItemId: priceItem._id,
      kind: "flat",
      amountCents: 100,
    });
    const timeLine = await ctx.t.run((c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) =>
          q.eq("bookingId", timeBooking.bookingId),
        )
        .first(),
    );
    if (!timeLine) throw new Error("time line missing");
    expect(timeLine.kind).toBe("time");
    const resized = await ctx.tMaker.mutation(
      api.bookings.lines.updateBookingLine,
      {
        organizationId,
        bookingId: timeBooking.bookingId,
        lineId: timeLine._id,
        startsAt: start + 2 * HOUR,
        endsAt: start + 4 * HOUR,
      },
    );
    expect(resized).toMatchObject({
      setupFeeCents: 1_000,
      timeCostCents: 12_000,
      lineTotalCents: 13_000,
    });

    // Legacy row without frozen kind falls back to frozen fields.
    await ctx.t.run((c) =>
      c.db.patch("bookingLines", timeLine._id, { kind: undefined }),
    );
    const resizedLegacy = await ctx.tMaker.mutation(
      api.bookings.lines.updateBookingLine,
      {
        organizationId,
        bookingId: timeBooking.bookingId,
        lineId: timeLine._id,
        startsAt: start + 2 * HOUR,
        endsAt: start + 5 * HOUR,
      },
    );
    expect(resizedLegacy).toMatchObject({
      timeCostCents: 18_000,
      lineTotalCents: 19_000,
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("updateBookingDetails: form validation, MIME checks, claim release, terminal guards; payment proof release", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Details Review Lab");
    const { organizationId, flatBookId, harleyId } = shop;
    const start = nextMonday9am();
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Form Workshop",
        slug: "form-workshop-review",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: flatBookId,
        fileTypes: ["Images"],
        formFields: [
          { key: "meal", label: "Meal", type: "text", required: true },
        ],
      },
    );
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Details form booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    // Missing required form field.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId,
        bookingId: created.bookingId,
        formResponses: JSON.stringify({}),
      }),
    ).rejects.toThrow(/Invalid registration form/);
    // Valid form cleans/trims values.
    await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId,
      bookingId: created.bookingId,
      formResponses: JSON.stringify({ meal: "  veg  " }),
    });
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", created.bookingId)))
        ?.formResponses,
    ).toBe(JSON.stringify({ meal: "veg" }));
    // Disallowed MIME rejected.
    const pdf = await insertCleanFile(ctx.t, harleyId, "spec.pdf", {
      mimeType: "application/pdf",
      organizationId,
    });
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId,
        bookingId: created.bookingId,
        attachmentFileIds: [pdf.fileId],
      }),
    ).rejects.toThrow(/not allowed for this service/);
    // Attachment claim released on replacement and re-claimable by another booking.
    const img1 = await insertCleanFile(ctx.t, harleyId, "img1.png", {
      organizationId,
    });
    const second = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Second details booking",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 2 * HOUR,
            endsAt: start + 3 * HOUR,
          },
        ],
      },
    );
    await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId,
      bookingId: created.bookingId,
      attachmentFileIds: [img1.fileId],
    });
    expect(
      (await ctx.t.run((c) => c.db.get("fileRecords", img1.fileId)))?.status,
    ).toBe("claimed");
    await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId,
      bookingId: created.bookingId,
      attachmentFileIds: [],
    });
    expect(
      (await ctx.t.run((c) => c.db.get("fileRecords", img1.fileId)))?.status,
    ).toBe("pending");
    await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId,
      bookingId: second.bookingId,
      attachmentFileIds: [img1.fileId],
    });
    const reclaimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", img1.fileId),
    );
    expect(reclaimed).toMatchObject({
      status: "claimed",
      claimedByType: "booking",
      claimedById: String(second.bookingId),
    });

    // Terminal/claimed edits rejected for staff; non-pending for participant.
    await ctx.t.run((c) =>
      c.db.patch("bookings", created.bookingId, { status: "claimed" }),
    );
    await expect(
      ctx.tMaker.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId,
        bookingId: created.bookingId,
        title: "Claimed edit",
      }),
    ).rejects.toThrow(/Booking is closed/);
    await ctx.t.run((c) =>
      c.db.patch("bookings", created.bookingId, { status: "approved" }),
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId,
        bookingId: created.bookingId,
        title: "Participant approved edit",
      }),
    ).rejects.toThrow(/Participants can only edit bookings while pending/);

    // Payment proof replacement releases the previous proof claim.
    const proof1 = await insertCleanFile(ctx.t, harleyId, "proof1.png", {
      organizationId,
    });
    const proof2 = await insertCleanFile(ctx.t, harleyId, "proof2.png", {
      organizationId,
    });
    const paymentBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: shop.flatTypeId,
        title: "Proof release booking",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 4 * HOUR,
            endsAt: start + 5 * HOUR,
          },
        ],
      },
    );
    const recorded = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: paymentBooking.bookingId,
        amountCents: 1_000,
        mode: "cash",
        reference: "PROOF-RELEASE-1",
        proofFileIds: [proof1.fileId],
      },
    );
    await ctx.tMaker.mutation(api.bookings.payments.amendPaymentMetadata, {
      organizationId,
      paymentId: recorded.paymentId,
      proofFileIds: [proof2.fileId],
    });
    expect(
      (await ctx.t.run((c) => c.db.get("fileRecords", proof1.fileId)))?.status,
    ).toBe("pending");
    expect(
      await ctx.t.run((c) => c.db.get("fileRecords", proof2.fileId)),
    ).toMatchObject({
      status: "claimed",
      claimedByType: "payment",
      claimedById: String(recorded.paymentId),
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("outbox per-aggregate ordering: older failing event defers newer without burning attempts; stale cancel does not clobber newer state", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Outbox Ordering Lab");
    const { organizationId, flatTypeId } = shop;
    await setReminderSettings(ctx, organizationId);
    const start = nextMonday9am();

    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        title: "Ordering booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const bookingId = created.bookingId;
    const remindersInitial = await ctx.t.run((c) =>
      c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bookingId),
        )
        .collect(),
    );
    expect(remindersInitial.length).toBeGreaterThan(0);
    expect(remindersInitial.every((r) => r.status === "scheduled")).toBe(true);

    // Insert older malformed event A then newer statusChanged(pending) event B.
    const eventA = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.statusChanged",
        payload: JSON.stringify({ bookingId }), // invalid: missing from/to
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const eventB = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.statusChanged",
        payload: JSON.stringify({
          bookingId,
          from: "approved",
          to: "pending",
          kind: "event",
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );

    const first = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(first.failed).toBeGreaterThanOrEqual(1);
    const rowA1 = await ctx.t.run((c) => c.db.get("domainEvents", eventA));
    const rowB1 = await ctx.t.run((c) => c.db.get("domainEvents", eventB));
    expect(rowA1?.attempts).toBe(1);
    expect(rowA1?.consumedAt).toBe(0);
    // B was deferred by per-aggregate ordering: not consumed, no attempt burn.
    expect(rowB1?.attempts).toBe(0);
    expect(rowB1?.consumedAt).toBe(0);
    expect(rowB1?.lastError).toBeUndefined();

    // Repair A to a stale cancellation payload; retry A at backoff time.
    await ctx.t.run((c) =>
      c.db.patch("domainEvents", eventA, {
        payload: JSON.stringify({
          bookingId,
          from: "approved",
          to: "cancelled",
          kind: "event",
        }),
        nextAttemptAt: (rowA1?.nextAttemptAt ?? 0) - 1,
      }),
    );
    const retryNow = rowA1?.nextAttemptAt ?? Date.now() + 1;
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {
      now: retryNow,
    });
    const rowA2 = await ctx.t.run((c) => c.db.get("domainEvents", eventA));
    const rowB2 = await ctx.t.run((c) => c.db.get("domainEvents", eventB));
    expect(rowA2?.consumedAt).toBeGreaterThan(0);
    expect(rowB2?.consumedAt).toBeGreaterThan(0);
    // Stale A (to=cancelled while live booking is pending) did not touch
    // reminders/notifications; B processed once as pending status.
    const remindersAfter = await ctx.t.run((c) =>
      c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bookingId),
        )
        .collect(),
    );
    expect(remindersAfter.some((r) => r.status === "scheduled")).toBe(true);
    const notifications = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bookingId),
        )
        .collect(),
    );
    expect(
      notifications.filter((n) => n.templateKey === "booking.cancelled"),
    ).toHaveLength(0);
    expect(
      notifications.filter(
        (n) =>
          n.templateKey === "booking.statusChanged" &&
          n.status === "pending" &&
          n.payload.includes('"to":"pending"'),
      ),
    ).toHaveLength(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("outbox cancellation twin events yield exactly one pending cancellation notification in either order + stale skip", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Cancellation Twin Lab");
    const { organizationId, flatTypeId } = shop;
    await setReminderSettings(ctx, organizationId);
    const start = nextMonday9am();

    const makeBooking = async (title: string, offsetHours: number) =>
      await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        title,
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + offsetHours * HOUR,
            endsAt: start + (offsetHours + 1) * HOUR,
          },
        ],
      });
    const bookingA = await makeBooking("Twin A", 0);
    const bookingB = await makeBooking("Twin B", 2);
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});

    const cancelAndGetEvents = async (bookingId: Id<"bookings">) => {
      await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId,
        bookingId,
        to: "cancelled",
      });
      return await ctx.t.run(async (c) => {
        const rows = await c.db
          .query("domainEvents")
          .withIndex("by_aggregate", (q) =>
            q.eq("aggregateType", "booking").eq("aggregateId", bookingId),
          )
          .collect();
        return {
          statusChanged: rows.find(
            (r) =>
              r.eventType === "booking.statusChanged" && r.consumedAt === 0,
          ),
          cancelled: rows.find(
            (r) => r.eventType === "booking.cancelled" && r.consumedAt === 0,
          ),
        };
      });
    };

    // Order 1: booking.cancelled first, then booking.statusChanged. Mask the
    // older statusChanged row from per-aggregate deferral while running the
    // cancelled handler first, then restore and run statusChanged.
    const eventsA = await cancelAndGetEvents(bookingA.bookingId);
    if (!eventsA.statusChanged || !eventsA.cancelled) {
      throw new Error("missing twin events A");
    }
    const statusChangedAId = eventsA.statusChanged._id;
    const cancelledAId = eventsA.cancelled._id;
    await ctx.t.run((c) =>
      c.db.patch("domainEvents", statusChangedAId, {
        consumedAt: 1,
      }),
    );
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: cancelledAId,
    });
    await ctx.t.run((c) =>
      c.db.patch("domainEvents", statusChangedAId, {
        consumedAt: 0,
      }),
    );
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: statusChangedAId,
    });
    // Order 2: booking.statusChanged first, then booking.cancelled. Temporarily
    // mask the older statusChanged row from per-aggregate deferral so the
    // reversed handler order is exercised directly.
    const eventsB = await cancelAndGetEvents(bookingB.bookingId);
    if (!eventsB.statusChanged || !eventsB.cancelled) {
      throw new Error("missing twin events B");
    }
    const statusChangedBId = eventsB.statusChanged._id;
    const cancelledBId = eventsB.cancelled._id;
    await ctx.t.run((c) =>
      c.db.patch("domainEvents", statusChangedBId, {
        consumedAt: 1,
      }),
    );
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: cancelledBId,
    });
    await ctx.t.run((c) =>
      c.db.patch("domainEvents", statusChangedBId, {
        consumedAt: 0,
      }),
    );
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: statusChangedBId,
    });

    for (const bookingId of [bookingA.bookingId, bookingB.bookingId]) {
      const notifications = await ctx.t.run((c) =>
        c.db
          .query("notifications")
          .withIndex("by_org_aggregate", (q) =>
            q
              .eq("organizationId", organizationId)
              .eq("aggregateType", "booking")
              .eq("aggregateId", bookingId),
          )
          .collect(),
      );
      expect(
        notifications.filter(
          (n) =>
            n.templateKey === "booking.cancelled" && n.status === "pending",
        ),
      ).toHaveLength(1);
      const reminders = await ctx.t.run((c) =>
        c.db
          .query("reminders")
          .withIndex("by_aggregate", (q) =>
            q
              .eq("organizationId", organizationId)
              .eq("aggregateType", "booking")
              .eq("aggregateId", bookingId),
          )
          .collect(),
      );
      expect(reminders.some((r) => r.status === "scheduled")).toBe(false);
      const messages = await ctx.t.run((c) =>
        c.db.query("commsMessages").collect(),
      );
      // Both system messages exist for this booking's conversation.
      const conv = await ctx.t.run(async (c) => {
        const rows = await c.db.query("commsConversations").collect();
        return rows.find((row) => row.linkedId === bookingId);
      });
      expect(conv).toBeTruthy();
      const contents = messages
        .filter((m) => m.conversationId === conv?._id)
        .map((m) => m.content);
      expect(contents.some((m) => m.includes("Booking status changed:"))).toBe(
        true,
      );
      expect(contents.some((m) => m.includes("Booking cancelled"))).toBe(true);
    }

    // Reactivating an already-cancelled booking in the worker cancels the old
    // pending cancellation notification so it cannot fire, and restores
    // reminders with a fresh pending status notification.
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: bookingA.bookingId,
      to: "pending",
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const reactivatedAnotifications = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bookingA.bookingId),
        )
        .collect(),
    );
    expect(
      reactivatedAnotifications.filter(
        (n) => n.templateKey === "booking.cancelled" && n.status === "pending",
      ),
    ).toHaveLength(0);
    expect(
      reactivatedAnotifications.some(
        (n) =>
          n.templateKey === "booking.cancelled" && n.status === "cancelled",
      ),
    ).toBe(true);
    expect(
      reactivatedAnotifications.some(
        (n) =>
          n.templateKey === "booking.statusChanged" &&
          n.status === "pending" &&
          n.payload.includes('"to":"pending"'),
      ),
    ).toBe(true);
    const reactivatedAReminders = await ctx.t.run((c) =>
      c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bookingA.bookingId),
        )
        .collect(),
    );
    expect(reactivatedAReminders.some((r) => r.status === "scheduled")).toBe(
      true,
    );

    // Stale cancel + reactivation before worker: old cancel events skip, live
    // booking stays pending with scheduled reminders and no cancellation email.
    const bookingC = await makeBooking("Reactivated C", 4);
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: bookingC.bookingId,
      to: "cancelled",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: bookingC.bookingId,
      to: "pending",
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const cNotifications = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bookingC.bookingId),
        )
        .collect(),
    );
    expect(
      cNotifications.filter((n) => n.templateKey === "booking.cancelled"),
    ).toHaveLength(0);
    const cReminders = await ctx.t.run((c) =>
      c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bookingC.bookingId),
        )
        .collect(),
    );
    expect(cReminders.some((r) => r.status === "scheduled")).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });

  test("outbox: booking.created skipped for terminal booking; archived org events skip with audit; dead-letter inbox visibility + requeue", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Outbox Archive Lab");
    const { organizationId, flatTypeId } = shop;
    const start = nextMonday9am();

    // Created event skipped after booking already cancelled before processing.
    const cancelledEarly = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        title: "Created then cancelled",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: cancelledEarly.bookingId,
      to: "cancelled",
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const earlyNotifications = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", cancelledEarly.bookingId),
        )
        .collect(),
    );
    expect(
      earlyNotifications.filter((n) => n.templateKey === "booking.created"),
    ).toHaveLength(0);
    expect(
      earlyNotifications.filter((n) => n.templateKey === "booking.cancelled"),
    ).toHaveLength(1);

    // Dead-letter event -> admin inbox visibility -> staff requeue -> once.
    const organizationId2 = await createOrg(ctx, "Outbox Deadletter Lab");
    await addMember(
      ctx,
      organizationId2,
      await profileIdBySubject(ctx.t, "1"),
      "member",
    );
    const org2Staff = await createExtraUser(
      ctx,
      "org2-review-staff",
      "Org2 Review Staff",
      "delivered+org2reviewstaff@resend.dev",
    );
    await addMember(ctx, organizationId2, org2Staff.id, "staff");
    const { priceBookId: book2 } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId: organizationId2, name: "Dead Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId: organizationId2,
      priceBookId: book2,
      itemId: "ticket",
      kind: "flat",
      amountCents: 1_000,
    });
    const { eventTypeId: type2 } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: organizationId2,
        name: "Dead Event",
        slug: "dead-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: book2,
      },
    );
    const badTemplateId = await ctx.t.run(async (c) =>
      c.db.insert("notificationTemplates", {
        organizationId: organizationId2,
        key: "booking.created",
        channel: "email",
        subjectTemplate: "{{unknownVar}}",
        bodyTemplate: "x",
        status: "active",
      }),
    );
    const deadBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: organizationId2,
        kind: "event",
        eventTypeId: type2,
        title: "Dead letter booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const deadEvent = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("domainEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId2))
        .collect();
      return rows.find(
        (r) =>
          r.eventType === "booking.created" &&
          r.aggregateId === deadBooking.bookingId,
      );
    });
    if (!deadEvent) throw new Error("dead event missing");
    let deadNow = Date.now() + 10_000;
    for (let attempt = 1; attempt <= 5; attempt++) {
      const result = await ctx.t.action(
        internal.bookings.outbox.processDomainEvents,
        { now: deadNow },
      );
      if (attempt < 5) {
        expect(result.failed).toBe(1);
        expect(result.deadLettered).toBe(0);
      } else {
        expect(result.deadLettered).toBe(1);
      }
      const row = await ctx.t.run((c) =>
        c.db.get("domainEvents", deadEvent._id),
      );
      deadNow = row?.nextAttemptAt ?? deadNow + 1_000_000;
    }
    const deadRow = await ctx.t.run((c) =>
      c.db.get("domainEvents", deadEvent._id),
    );
    expect(deadRow?.attempts).toBe(5);
    expect(deadRow?.deadLetteredAt).toBeTypeOf("number");
    expect(deadRow?.consumedAt).toBeGreaterThan(0);
    const inbox = await org2Staff.t.query(api.admin.inbox.getStaffInbox, {});
    expect(
      inbox.deliveryFailures.domainEvents.recent.some(
        (row) => row.eventId === deadEvent._id,
      ),
    ).toBe(true);
    await ctx.t.run((c) => c.db.delete("notificationTemplates", badTemplateId));
    // Member cannot requeue; owner/staff can.
    await expect(
      ctx.tHarley.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
        eventId: deadEvent._id,
      }),
    ).rejects.toThrow(/Forbidden/);
    await org2Staff.t.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
      eventId: deadEvent._id,
    });
    const requeuedRow = await ctx.t.run((c) =>
      c.db.get("domainEvents", deadEvent._id),
    );
    expect(requeuedRow).toMatchObject({
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    });
    expect(requeuedRow?.deadLetteredAt).toBeUndefined();
    const processed = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(processed.failed).toBe(0);
    expect(processed.processed).toBeGreaterThanOrEqual(1);
    const onceAgain = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(onceAgain.processed).toBe(0);
    const deadNotifications = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId2)
            .eq("aggregateType", "booking")
            .eq("aggregateId", deadBooking.bookingId),
        )
        .collect(),
    );
    expect(
      deadNotifications.filter((n) => n.templateKey === "booking.created"),
    ).toHaveLength(1);

    // Archived org pending event: no handler side effects, consumed + audit.
    const pendingForArchived = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatTypeId,
        title: "Will be archived",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 6 * HOUR,
            endsAt: start + 7 * HOUR,
          },
        ],
      },
    );
    const archivedEvent = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("domainEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", shop.organizationId))
        .collect();
      return rows.find(
        (r) =>
          r.eventType === "booking.created" &&
          r.aggregateId === pendingForArchived.bookingId &&
          r.consumedAt === 0,
      );
    });
    if (!archivedEvent) throw new Error("archived event missing");
    await ctx.tMaker.mutation(
      api.identity.organizations.archiveOrganization,
      {},
    );
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const archivedRow = await ctx.t.run((c) =>
      c.db.get("domainEvents", archivedEvent._id),
    );
    expect(archivedRow?.consumedAt).toBeGreaterThan(0);
    expect(archivedRow?.lastError).toMatch(/organization archived \(skipped\)/);
    const archivedNotifications = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", shop.organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", pendingForArchived.bookingId),
        )
        .collect(),
    );
    expect(archivedNotifications).toHaveLength(0);
    await flushScheduledFunctions(ctx.t);
  });

  test("availability rejects invalid timestamps and filters moderated bookings", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Availability Review Lab");
    const { organizationId, flatTypeId, harleyId } = shop;
    const start = nextMonday9am();

    const insertBookingWithLine = async (
      moderationStatus: "clean" | "pending" | "flagged" | "failed" | undefined,
      offsetHours: number,
    ) => {
      return await ctx.t.run(async (c) => {
        const bookingId = await c.db.insert("bookings", {
          organizationId,
          kind: "event",
          eventTypeId: flatTypeId,
          participantProfileId: harleyId,
          title: "Availability booking",
          description: "x",
          notes: "",
          status: "pending",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
          ...(moderationStatus !== undefined ? { moderationStatus } : {}),
        });
        return await c.db.insert("bookingLines", {
          organizationId,
          bookingId,
          itemId: "ticket",
          description: "line",
          startsAt: start + offsetHours * HOUR,
          endsAt: start + (offsetHours + 1) * HOUR,
          quantity: 1,
          setupFeeCents: 0,
          timeCostCents: 0,
          materialCostCents: 0,
          lineTotalCents: 0,
          rateCents: 0,
          unitName: "unit",
          durationMinutes: 60,
        });
      });
    };
    const visibleId = await insertBookingWithLine("clean", 0);
    await insertBookingWithLine("pending", 2);
    await insertBookingWithLine("flagged", 4);
    await insertBookingWithLine("failed", 6);
    const slots = await ctx.t.query(
      api.bookings.availability.getBookedTimeSlots,
      { eventTypeId: flatTypeId, date: start },
    );
    expect(slots.map((slot) => slot.usageId)).toEqual([visibleId]);

    for (const badDate of [
      Number.NaN,
      1.5,
      MAX_DATE_MS + 1,
      Number.MAX_SAFE_INTEGER,
    ]) {
      await expect(
        ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
          eventTypeId: flatTypeId,
          date: badDate,
        }),
      ).rejects.toThrow(/date must be/);
    }
    await flushScheduledFunctions(ctx.t);
  });

  test("outbox reschedule stale event does not patch lines or notify old window", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Outbox Reschedule Lab");
    const { organizationId, flatTypeId } = shop;
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: flatTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId: flatTypeId,
        occurrenceId,
        title: "Reschedule stale",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    // Insert a stale reschedule event matching neither live window; handler
    // must skip lines/notifications.
    const staleEvent = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "occurrence",
        aggregateId: occurrenceId,
        eventType: "occurrence.rescheduled",
        payload: JSON.stringify({
          occurrenceId,
          eventTypeId: flatTypeId,
          startsAt: start + 5 * HOUR,
          endsAt: start + 6 * HOUR,
          previousStartsAt: start,
          previousEndsAt: start + HOUR,
          changed: ["startsAt", "endsAt"],
          actorProfileId: ctx.makerId,
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const lines = await ctx.t.run((c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking.bookingId))
        .collect(),
    );
    expect(lines[0]).toMatchObject({
      startsAt: start,
      endsAt: start + HOUR,
    });
    const notifications = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", booking.bookingId),
        )
        .collect(),
    );
    expect(
      notifications.filter((n) => n.templateKey === "booking.rescheduled"),
    ).toHaveLength(0);
    expect(
      (await ctx.t.run((c) => c.db.get("domainEvents", staleEvent)))
        ?.consumedAt,
    ).toBeGreaterThan(0);

    // Two reschedules before the outbox runs: lines move eagerly to the final
    // window, the stale intermediate event does not notify/overwrite, and the
    // final event enqueues exactly one reschedule notification for that window.
    const firstMoveStart = start + 2 * HOUR;
    const finalMoveStart = start + 4 * HOUR;
    await ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
      organizationId,
      occurrenceId,
      startsAt: firstMoveStart,
      endsAt: firstMoveStart + HOUR,
    });
    await ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
      organizationId,
      occurrenceId,
      startsAt: finalMoveStart,
      endsAt: finalMoveStart + HOUR,
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const finalLines = await ctx.t.run((c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking.bookingId))
        .collect(),
    );
    expect(finalLines[0]).toMatchObject({
      startsAt: finalMoveStart,
      endsAt: finalMoveStart + HOUR,
      durationMinutes: 60,
    });
    const rescheduleNotifications = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", booking.bookingId),
        )
        .collect(),
    );
    const rescheduled = rescheduleNotifications.filter(
      (n) => n.templateKey === "booking.rescheduled",
    );
    expect(rescheduled).toHaveLength(1);
    const parsedReschedule = JSON.parse(rescheduled[0]?.payload ?? "{}") as {
      startsAt?: string;
    };
    expect(parsedReschedule.startsAt).toBe(
      new Date(finalMoveStart).toISOString(),
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("terminal status cancels reminders without cancelling pending payment notifications", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Terminal Reminders Lab");
    const { organizationId, fabTypeId } = shop;
    await setReminderSettings(ctx, organizationId);
    const start = nextMonday9am();
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId: fabTypeId,
        title: "Terminal reminders",
        description: "x",
        lines: [{ itemId: "fab", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId,
      bookingId: booking.bookingId,
      staffProfileId: shop.dana.id,
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    // Approved transition produces reminders still scheduled; complete cancels them.
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking.bookingId,
      to: "approved",
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const pendingBefore = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", booking.bookingId),
        )
        .collect(),
    );
    const pendingStatusNotif = pendingBefore.find(
      (n) =>
        n.templateKey === "booking.statusChanged" && n.status === "pending",
    );
    expect(pendingStatusNotif).toBeTruthy();
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking.bookingId,
      to: "completed",
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const reminders = await ctx.t.run((c) =>
      c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", booking.bookingId),
        )
        .collect(),
    );
    expect(reminders.some((r) => r.status === "scheduled")).toBe(false);
    const notificationsAfter = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", booking.bookingId),
        )
        .collect(),
    );
    expect(
      notificationsAfter.find(
        (n) => n._id === pendingStatusNotif?._id && n.status === "cancelled",
      ),
    ).toBeUndefined();
    await flushScheduledFunctions(ctx.t);
  });
});
