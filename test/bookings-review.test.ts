import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  DEFAULT_PAYMENT_SCAN_LIMIT,
  EVENT_WORKFLOW,
  getBookingWorkflow,
  getPaymentIntentById,
  kernelBookWithRowUnits,
  listBookingMaterialsByLine,
  normalizePricingVariant,
  PAYMENT_INTENT_PROVIDER_PREFIXES,
  parseProviderPaymentIntentReference,
  paymentIntentReferenceMatches,
  RESOURCE_BOOKING_WORKFLOW,
  resolveProofFiles,
  SERVICE_JOB_WORKFLOW,
  sumReservedIntentCents,
} from "../convex/bookings/service";
import {
  addMember,
  auditActions,
  createEventType,
  createExtraUser,
  createOrg,
  DAY_MS,
  getFile,
  HOUR_MS,
  insertBooking,
  insertCleanFile,
  nextMonday9am,
  profileIdBySubject,
  setupOrg,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers, type TestActor } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Bookings fixtures create benign content; moderation fail-closed behavior is
// covered separately in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const MAX_DATE_MS = 8_640_000_000_000_000;
type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type PayMode = "cash" | "gcash" | "card" | "bank" | "other";
type Status =
  "pending" | "approved" | "completed" | "claimed" | "cancelled" | "rejected";

const rejects = (p: Promise<unknown>, re: RegExp) =>
  expect(p).rejects.toThrow(re);

async function setupShop(ctx: Ctx, name = "Review Lab") {
  const organizationId = await setupOrg(ctx, name);
  const harleyId = await profileIdBySubject(ctx.t, "1");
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

  const mkBook = async (
    bookName: string,
    items: Array<
      | {
          itemId: string;
          variantName?: string;
          kind: "flat";
          amountCents: number;
        }
      | {
          itemId: string;
          variantName?: string;
          kind: "time";
          setupFeeCents: number;
          timeRateCents: number;
          unitName: "minute" | "hour" | "day";
        }
    >,
  ) => {
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: bookName, currency: "PHP" },
    );
    for (const item of items) {
      await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        ...item,
      });
    }
    return priceBookId;
  };

  const fabBookId = await mkBook("Review Fab Book", [
    {
      itemId: "fab",
      kind: "time",
      setupFeeCents: 15_000,
      timeRateCents: 30_000,
      unitName: "hour",
    },
    {
      itemId: "fab",
      variantName: "UP",
      kind: "time",
      setupFeeCents: 10_000,
      timeRateCents: 20_000,
      unitName: "hour",
    },
  ]);
  const flatBookId = await mkBook("Review Flat Book", [
    { itemId: "ticket", kind: "flat", amountCents: 12_000 },
    {
      itemId: "ticket",
      variantName: "Student",
      kind: "flat",
      amountCents: 8_000,
    },
  ]);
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
  const fabTypeId = await createEventType(ctx, organizationId, {
    name: "Review Fabrication",
    slug: "review-fabrication",
    priceBookId: fabBookId,
  });
  const flatTypeId = await createEventType(ctx, organizationId, {
    name: "Review Workshop",
    slug: "review-workshop",
    priceBookId: flatBookId,
    fileTypes: ["Images"],
  });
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

function env(
  ctx: Ctx,
  orgId: Id<"organizations">,
  defaultTypeId: Id<"eventTypes">,
) {
  const m = ctx.tMaker;
  const h = ctx.tHarley;
  return {
    m,
    h,
    book: (
      actor: TestActor,
      title: string,
      opts: {
        occurrenceId?: Id<"occurrences">;
        startsAt?: number;
        endsAt?: number;
        eventTypeId?: Id<"eventTypes">;
        kind?: "event" | "service_job";
        itemId?: string;
        lines?: Array<{
          itemId: string;
          startsAt: number;
          endsAt: number;
          variant?: string;
          materials?: Array<{
            materialId: Id<"catalogMaterials">;
            quantityMilli: number;
          }>;
        }>;
      } = {},
    ) => {
      const startsAt = opts.startsAt ?? nextMonday9am();
      return actor.mutation(api.bookings.bookings.createBooking, {
        organizationId: orgId,
        kind: opts.kind ?? "event",
        eventTypeId: opts.eventTypeId ?? defaultTypeId,
        title,
        description: "x",
        ...(opts.occurrenceId ? { occurrenceId: opts.occurrenceId } : {}),
        lines: opts.lines ?? [
          {
            itemId: opts.itemId ?? "ticket",
            startsAt,
            endsAt: opts.endsAt ?? startsAt + HOUR_MS,
          },
        ],
      });
    },
    intent: (
      actor: TestActor,
      bookingId: Id<"bookings">,
      amountCents: number,
    ) =>
      actor.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId: orgId,
        bookingId,
        amountCents,
        provider: "stub",
      }),
    settle: (intentId: Id<"paymentIntents">) =>
      ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
        intentId,
      }),
    pay: (
      actor: TestActor,
      bookingId: Id<"bookings">,
      amountCents: number,
      mode: PayMode,
      reference: string,
      proofFileIds?: Id<"fileRecords">[],
    ) =>
      actor.mutation(api.bookings.payments.recordPayment, {
        organizationId: orgId,
        bookingId,
        amountCents,
        mode,
        reference,
        ...(proofFileIds ? { proofFileIds } : {}),
      }),
    confirm: (paymentId: Id<"payments">) =>
      m.mutation(api.bookings.payments.confirmPayment, {
        organizationId: orgId,
        paymentId,
      }),
    voidPay: (paymentId: Id<"payments">) =>
      m.mutation(api.bookings.payments.voidPayment, {
        organizationId: orgId,
        paymentId,
      }),
    refund: (paymentId: Id<"payments">, amountCents: number) =>
      m.mutation(api.bookings.payments.refundPayment, {
        organizationId: orgId,
        paymentId,
        amountCents,
      }),
    go: (actor: TestActor, bookingId: Id<"bookings">, to: Status) =>
      actor.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: orgId,
        bookingId,
        to,
      }),
    updateDetails: (
      actor: TestActor,
      bookingId: Id<"bookings">,
      patch: {
        formResponses?: string;
        attachmentFileIds?: Id<"fileRecords">[];
        title?: string;
      },
    ) =>
      actor.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId: orgId,
        bookingId,
        ...patch,
      }),
    setReminders: () =>
      m.mutation(api.notify.settings.upsertNotificationSettings, {
        organizationId: orgId,
        quietHoursEnabled: false,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
        reminderOffsetsMinutes: [60, 1440],
      }),
    outbox: async () => {
      await flushScheduledFunctions(ctx.t);
      return { failed: 0 };
    },
    getB: (id: Id<"bookings">) => ctx.t.run((c) => c.db.get("bookings", id)),
    getP: (id: Id<"payments">) => ctx.t.run((c) => c.db.get("payments", id)),
    lines: (bookingId: Id<"bookings">) =>
      ctx.t.run((c) =>
        c.db
          .query("bookingLines")
          .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
          .collect(),
      ),
    rems: (bookingId: Id<"bookings">) =>
      ctx.t.run((c) =>
        c.db
          .query("reminders")
          .withIndex("by_aggregate", (q) =>
            q
              .eq("organizationId", orgId)
              .eq("aggregateType", "booking")
              .eq("aggregateId", bookingId),
          )
          .collect(),
      ),
    notifs: (bookingId: Id<"bookings">) =>
      ctx.t.run((c) =>
        c.db
          .query("notifications")
          .withIndex("by_org_aggregate", (q) =>
            q
              .eq("organizationId", orgId)
              .eq("aggregateType", "booking")
              .eq("aggregateId", bookingId),
          )
          .collect(),
      ),
    cleanFile: (
      uploaderId: Id<"userProfile">,
      name: string,
      mimeType?: string,
    ) =>
      insertCleanFile(ctx.t, uploaderId, name, {
        organizationId: orgId,
        ...(mimeType ? { mimeType } : {}),
      }),
  };
}

describe("WS-F bookings/payments/lifecycle/outbox review regressions", () => {
  test("pricing: variant unitName drives time cost + unsafe money throws", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Variant Unit Lab");
    const start = nextMonday9am();

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId: orgId, name: "Unit Book", currency: "PHP" },
    );
    for (const item of [
      { timeRateCents: 6_000, unitName: "hour" as const },
      {
        variantName: "MINUTE",
        timeRateCents: 333,
        unitName: "minute" as const,
      },
    ]) {
      await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId: orgId,
        priceBookId,
        itemId: "job",
        kind: "time",
        setupFeeCents: 0,
        ...item,
      });
    }
    const eventTypeId = await createEventType(ctx, orgId, {
      name: "Unit Job",
      slug: "unit-job",
      priceBookId,
    });
    const e = env(ctx, orgId, eventTypeId);
    const created = await e.book(e.h, "Variant minutes", {
      kind: "service_job",
      lines: [
        {
          itemId: "job",
          variant: "MINUTE",
          startsAt: start,
          endsAt: start + 10 * 60_000,
        },
      ],
    });
    expect(created.totalCents).toBe(3_330);
    const line = (await e.lines(created.bookingId))[0];
    expect(line).toMatchObject({
      rateCents: 333,
      unitName: "minute",
      timeCostCents: 3_330,
      lineTotalCents: 3_330,
      kind: "time",
    });

    expect(
      await e.m.mutation(api.bookings.lines.updateBookingLine, {
        organizationId: orgId,
        bookingId: created.bookingId,
        lineId: line?._id as Id<"bookingLines">,
        startsAt: start,
        endsAt: start + 15 * 60_000,
      }),
    ).toMatchObject({
      timeCostCents: 4_995,
      lineTotalCents: 4_995,
      durationMinutes: 15,
    });

    const { priceBookId: unsafeBookId } = await e.m.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId: orgId, name: "Unsafe Book", currency: "PHP" },
    );
    await e.m.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId: orgId,
      priceBookId: unsafeBookId,
      itemId: "huge",
      kind: "time",
      setupFeeCents: 0,
      timeRateCents: Number.MAX_SAFE_INTEGER,
      unitName: "minute",
    });
    const unsafeTypeId = await createEventType(ctx, orgId, {
      name: "Unsafe Job",
      slug: "unsafe-job",
      priceBookId: unsafeBookId,
    });
    await rejects(
      e.book(e.h, "Unsafe line", {
        kind: "service_job",
        eventTypeId: unsafeTypeId,
        itemId: "huge",
        startsAt: start + 2 * HOUR_MS,
        endsAt: start + 4 * HOUR_MS,
      }),
      /range|Pricing failed/i,
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("payment intents: status-aware dedupe, squatting/provider collisions rejected, replay idempotent", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Intent Review Lab");
    const e = env(ctx, shop.organizationId, shop.flatTypeId);

    const b1 = await e.book(e.h, "Squat API");
    const i1 = await e.intent(e.h, b1.bookingId, 5_000);
    await rejects(
      e.pay(e.h, b1.bookingId, 5_000, "card", i1.externalRef),
      /reserved payment intent reference/,
    );

    for (const [title, status, recordedBy, re] of [
      [
        "Legacy unverified squat",
        "unverified",
        shop.harleyId,
        /Duplicate payment reference/,
      ],
      [
        "Recorded collision",
        "recorded",
        shop.dana.id,
        /already used by another payment/,
      ],
    ] as const) {
      const b = await e.book(e.h, title);
      const intent = await e.intent(e.h, b.bookingId, 5_000);
      await ctx.t.run((c) =>
        c.db.insert("payments", {
          organizationId: shop.organizationId,
          bookingId: b.bookingId,
          kind: "payment",
          amountCents: 5_000,
          mode: "card",
          reference: intent.externalRef,
          status,
          proofFileIds: [],
          recordedBy,
        }),
      );
      await rejects(e.settle(intent.intentId), re);
      expect((await e.getB(b.bookingId))?.totalPaidCents).toBe(0);
      expect(
        (await ctx.t.run((c) => c.db.get("paymentIntents", intent.intentId)))
          ?.status,
      ).toBe("requiresAction");
    }

    const b4 = await e.book(e.h, "Normal settlement");
    const i4 = await e.intent(e.h, b4.bookingId, 5_000);
    const settled = await e.settle(i4.intentId);
    expect(settled).toMatchObject({
      status: "succeeded",
      totalPaidCents: 5_000,
      deduplicated: false,
    });
    expect(await e.getP(settled.paymentId)).toMatchObject({
      paymentIntentId: i4.intentId,
      status: "recorded",
      amountCents: 5_000,
      reference: i4.externalRef,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("paymentIntents", i4.intentId)))
        ?.settledPaymentId,
    ).toBe(settled.paymentId);
    expect(await e.settle(i4.intentId)).toMatchObject({
      status: "succeeded",
      paymentId: settled.paymentId,
      totalPaidCents: 5_000,
      deduplicated: true,
    });
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("payments")
          .withIndex("by_booking", (q) => q.eq("bookingId", b4.bookingId))
          .collect(),
      ),
    ).toHaveLength(1);
    await flushScheduledFunctions(ctx.t);
  });

  test("lifecycle: completed occurrence does not deadlock noShow terminal/payment transitions or create bogus seats", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Completed Occurrence Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.flatTypeId);
    const start = nextMonday9am();

    const { occurrenceId } = await e.m.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: orgId,
        eventTypeId: shop.flatTypeId,
        startsAt: start,
        endsAt: start + HOUR_MS,
      },
    );
    const b1 = await e.book(e.h, "Completed linked booking", {
      occurrenceId,
      startsAt: start,
    });
    const b2 = await e.book(shop.eve.t, "Pending linked booking", {
      occurrenceId,
      startsAt: start,
    });
    await e.go(e.m, b1.bookingId, "approved");
    await e.m.mutation(api.events.occurrences.completeOccurrence, {
      occurrenceId,
    });
    const getRegs = () =>
      ctx.t.run((c) =>
        c.db
          .query("registrations")
          .withIndex("by_occurrence_status", (q) =>
            q.eq("occurrenceId", occurrenceId),
          )
          .collect(),
      );
    const regsBefore = await getRegs();
    expect(regsBefore).toHaveLength(2);
    expect(regsBefore.every((r) => r.status === "noShow")).toBe(true);

    await e.go(e.m, b1.bookingId, "completed");
    const paid = await e.pay(
      e.m,
      b1.bookingId,
      12_000,
      "cash",
      "completed-occ-full-1",
    );
    expect(paid).toMatchObject({
      bookingStatus: "paid",
      totalPaidCents: 12_000,
    });
    expect((await e.refund(paid.paymentId, 2_000)).totalPaidCents).toBe(10_000);
    expect((await e.getB(b1.bookingId))?.status).toBe("approved");

    await e.go(e.m, b2.bookingId, "approved");
    const sub = await e.pay(
      shop.eve.t,
      b2.bookingId,
      12_000,
      "gcash",
      "completed-occ-unverified-1",
    );
    expect(sub.paymentStatus).toBe("unverified");
    expect(await e.confirm(sub.paymentId)).toMatchObject({
      totalPaidCents: 12_000,
      bookingStatus: "paid",
    });

    const regsAfter = await getRegs();
    expect(regsAfter).toHaveLength(2);
    expect(regsAfter.map((r) => r._id).sort()).toEqual(
      regsBefore.map((r) => r._id).sort(),
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("confirmPayment rejects cancelled/rejected/claimed bookings", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Confirm Closed Lab");
    const e = env(ctx, shop.organizationId, shop.flatTypeId);
    const { bookingId } = await e.book(e.h, "Closed confirm");
    const unverified = await e.pay(
      e.h,
      bookingId,
      1_000,
      "gcash",
      "CLOSED-CONFIRM-1",
    );
    for (const status of ["cancelled", "rejected", "claimed"] as const) {
      await ctx.t.run((c) => c.db.patch("bookings", bookingId, { status }));
      await rejects(
        e.confirm(unverified.paymentId),
        new RegExp(`Cannot confirm a payment for a ${status} booking`),
      );
    }
    await ctx.t.run((c) =>
      c.db.patch("bookings", bookingId, { status: "pending" }),
    );
    expect((await e.confirm(unverified.paymentId)).totalPaidCents).toBe(1_000);
    await flushScheduledFunctions(ctx.t);
  });

  test("voidPayment: unverified -> void recomputes totals and lets markBookingPaid proceed; works after cancellation", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Void Payment Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.flatTypeId);
    const start = nextMonday9am();

    const { bookingId } = await e.book(e.h, "Voidable booking");
    const unverified = await e.pay(
      e.h,
      bookingId,
      12_000,
      "gcash",
      "VOID-FULL-1",
    );
    expect(unverified.totalPaidCents).toBe(0);
    expect(await e.voidPay(unverified.paymentId)).toMatchObject({
      status: "void",
      totalPaidCents: 0,
    });
    expect((await e.getP(unverified.paymentId))?.status).toBe("void");
    expect((await e.voidPay(unverified.paymentId)).status).toBe("void");

    await e.go(e.m, bookingId, "approved");
    const marked = await e.m.mutation(api.bookings.payments.markBookingPaid, {
      organizationId: orgId,
      bookingId,
      receiptString: "VOID-THEN-PAID-1",
      paymentMode: "cash",
      proof: "paid after void",
    });
    expect(marked).toMatchObject({
      totalPaidCents: 12_000,
      bookingStatus: "paid",
    });
    expect(marked.paymentId).not.toBe(unverified.paymentId);

    const { occurrenceId } = await e.m.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: orgId,
        eventTypeId: shop.flatTypeId,
        startsAt: start + DAY_MS,
        endsAt: start + DAY_MS + HOUR_MS,
      },
    );
    const occB = await e.book(e.h, "Void cancelled occurrence", {
      occurrenceId,
      startsAt: start + DAY_MS,
    });
    const occUnv = await e.pay(
      e.h,
      occB.bookingId,
      2_000,
      "gcash",
      "VOID-OCC-CANCELLED-1",
    );
    await e.m.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: orgId,
      occurrenceId,
    });
    await ctx.t.run((c) =>
      c.db.patch("bookings", occB.bookingId, { status: "cancelled" }),
    );
    await rejects(
      e.confirm(occUnv.paymentId),
      /Cannot confirm a payment for a cancelled booking/,
    );
    expect(await e.voidPay(occUnv.paymentId)).toMatchObject({
      status: "void",
      totalPaidCents: 0,
    });
    expect(
      (await auditActions(ctx.t, orgId)).some(
        (a) => a.action === "payment.voided",
      ),
    ).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });

  test("createBooking guards: parity validation, priced lines required, free event allows empty lines", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Create Guards Review Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.flatTypeId);
    const start = nextMonday9am();
    const matId = shop.materialId;

    const invalidBookingCases: Array<
      [
        string,
        Array<{
          itemId: string;
          startsAt: number;
          endsAt: number;
          materials?: Array<{
            materialId: Id<"catalogMaterials">;
            quantityMilli: number;
          }>;
        }>,
        RegExp,
      ]
    > = [
      [
        "Past job",
        [
          {
            itemId: "fab",
            startsAt: Date.now() - 2 * HOUR_MS,
            endsAt: Date.now() - HOUR_MS,
          },
        ],
        /past/,
      ],
      [
        "Unsafe timestamp",
        [
          {
            itemId: "fab",
            startsAt: Number.MAX_SAFE_INTEGER,
            endsAt: Number.MAX_SAFE_INTEGER - 1,
          },
        ],
        /timestamps/i,
      ],
      [
        "Out of range timestamp",
        [
          {
            itemId: "fab",
            startsAt: MAX_DATE_MS + 1,
            endsAt: MAX_DATE_MS + HOUR_MS,
          },
        ],
        /timestamps/i,
      ],
      [
        "Bad material qty",
        [
          {
            itemId: "fab",
            startsAt: start + 6 * HOUR_MS,
            endsAt: start + 7 * HOUR_MS,
            materials: [{ materialId: matId, quantityMilli: 0 }],
          },
        ],
        /positive integer/,
      ],
      [
        "Duplicate material",
        [
          {
            itemId: "fab",
            startsAt: start + 6 * HOUR_MS,
            endsAt: start + 7 * HOUR_MS,
            materials: [
              { materialId: matId, quantityMilli: 1000 },
              { materialId: matId, quantityMilli: 1000 },
            ],
          },
        ],
        /Duplicate material/,
      ],
    ];
    for (const [title, lines, re] of invalidBookingCases) {
      await rejects(
        e.book(e.h, title, {
          kind: "service_job",
          eventTypeId: shop.fabTypeId,
          lines,
        }),
        re,
      );
    }

    await e.m.mutation(api.events.eventTypes.updateEventType, {
      organizationId: orgId,
      eventTypeId: shop.fabTypeId,
      availableDays: [1],
    });
    await rejects(
      e.book(e.h, "Disallowed weekday", {
        kind: "service_job",
        eventTypeId: shop.fabTypeId,
        itemId: "fab",
        startsAt: start + DAY_MS,
      }),
      /unavailable day/,
    );
    await e.m.mutation(api.events.eventTypes.updateEventType, {
      organizationId: orgId,
      eventTypeId: shop.fabTypeId,
      availableDays: [],
    });

    await e.book(e.h, "First slot", {
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      itemId: "fab",
      startsAt: start + 2 * HOUR_MS,
    });
    await rejects(
      e.book(e.h, "Overlapping slot", {
        kind: "service_job",
        eventTypeId: shop.fabTypeId,
        itemId: "fab",
        startsAt: start + 2.5 * HOUR_MS,
      }),
      /already booked/,
    );

    const { occurrenceId } = await e.m.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: orgId,
        eventTypeId: shop.flatTypeId,
        startsAt: start + 4 * HOUR_MS,
        endsAt: start + 5 * HOUR_MS,
      },
    );
    await rejects(
      e.book(e.h, "Free seat attempt", { occurrenceId, lines: [] }),
      /at least one booking line/i,
    );
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("registrations")
          .withIndex("by_occurrence_status", (q) =>
            q.eq("occurrenceId", occurrenceId),
          )
          .collect(),
      ),
    ).toEqual([]);

    await rejects(
      e.book(e.h, "Arbitrary item", {
        occurrenceId,
        itemId: "not-in-book",
        startsAt: start + 4 * HOUR_MS,
      }),
      /Unknown price item/,
    );
    await rejects(
      e.book(e.h, "Window mismatch", {
        occurrenceId,
        startsAt: start + 4 * HOUR_MS,
        endsAt: start + 6 * HOUR_MS,
      }),
      /match the occurrence window/,
    );

    const freeTypeId = await createEventType(ctx, orgId, {
      name: "Free Event",
      slug: "free-event",
    });
    expect(
      (
        await e.book(e.h, "Free empty lines", {
          eventTypeId: freeTypeId,
          lines: [],
        })
      ).totalCents,
    ).toBe(0);
    await flushScheduledFunctions(ctx.t);
  });

  test("staff idempotency creator scoping and suspended participant rejection", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Staff Idempotency Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.fabTypeId);
    const start = nextMonday9am();

    const makeStaffB = (
      actor: TestActor,
      title: string,
      offsetH: number,
      participantProfileId = shop.harleyId,
      clientRequestId?: string,
    ) =>
      actor.mutation(api.bookings.bookings.createBooking, {
        organizationId: orgId,
        kind: "service_job",
        eventTypeId: shop.fabTypeId,
        participantProfileId,
        title,
        description: "x",
        ...(clientRequestId ? { clientRequestId } : {}),
        lines: [
          {
            itemId: "fab",
            startsAt: start + offsetH * HOUR_MS,
            endsAt: start + (offsetH + 1) * HOUR_MS,
          },
        ],
      });

    const created = await makeStaffB(
      shop.dana.t,
      "Staff booked",
      8,
      shop.harleyId,
      "staff-idem-1",
    );
    expect((await e.getB(created.bookingId))?.createdByProfileId).toBe(
      shop.dana.id,
    );
    expect(
      await makeStaffB(
        shop.dana.t,
        "Staff booked retry",
        10,
        shop.harleyId,
        "staff-idem-1",
      ),
    ).toMatchObject({
      bookingId: created.bookingId,
      totalCents: created.totalCents,
      deduplicated: true,
    });

    for (const actor of [e.m, e.h]) {
      await rejects(
        makeStaffB(actor, "Hijack attempt", 12, shop.harleyId, "staff-idem-1"),
        /already used by another booking/,
      );
    }
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("bookings")
          .withIndex("by_org_client_request", (q) =>
            q.eq("organizationId", orgId).eq("clientRequestId", "staff-idem-1"),
          )
          .collect(),
      ),
    ).toHaveLength(1);

    const svcStart = start + 16 * HOUR_MS;
    const svcArgs = {
      organizationId: orgId,
      eventTypeId: shop.fabTypeId,
      name: "Service creator",
      description: "x",
      notes: "",
      fulfillmentMode: "self-service" as const,
      material: "provide-own" as const,
      pricing: "",
      booking: { startTime: svcStart, endTime: svcStart + HOUR_MS },
      clientRequestId: "svc-idem-1",
    };
    const svcB = await e.h.mutation(
      api.bookings.bookings.createBookingFromService,
      svcArgs,
    );
    expect((await e.getB(svcB.bookingId))?.createdByProfileId).toBe(
      shop.harleyId,
    );
    expect(
      await e.h.mutation(
        api.bookings.bookings.createBookingFromService,
        svcArgs,
      ),
    ).toMatchObject({
      bookingId: svcB.bookingId,
      totalCents: svcB.totalCents,
      deduplicated: true,
    });

    const suspended = await createExtraUser(
      ctx,
      "suspended-review-member",
      "Suspended Member",
      "delivered+suspendedreview@resend.dev",
    );
    await addMember(ctx, orgId, suspended.id, "member");
    await ctx.t.run((c) =>
      c.db.patch("userProfile", suspended.id, { accountStatus: "suspended" }),
    );
    await rejects(
      makeStaffB(shop.dana.t, "Suspended target", 14, suspended.id),
      /Participant account is suspended/,
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("line edits: open intent reservations floor totals; frozen line kind survives price item kind change", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Line Review Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.flatTypeId);
    const start = nextMonday9am();

    const b = await e.book(e.h, "Reserved floor");
    await e.intent(e.h, b.bookingId, 10_000);
    const line = (await e.lines(b.bookingId))[0];
    if (!line) throw new Error("line missing");

    await rejects(
      e.m.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: orgId,
        bookingId: b.bookingId,
        lineId: line._id,
        setupFeeCents: 5_000,
        rateCents: 0,
        unitName: "unit",
      }),
      /less than the amount already paid or reserved/,
    );
    await rejects(
      e.m.mutation(api.bookings.lines.deleteBookingLine, {
        organizationId: orgId,
        bookingId: b.bookingId,
        lineId: line._id,
      }),
      /less than the amount already paid or reserved/,
    );
    expect((await e.getB(b.bookingId))?.totalCents).toBe(12_000);

    const { priceBookId } = await e.m.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId: orgId, name: "Frozen Kind Book", currency: "PHP" },
    );
    await e.m.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId: orgId,
      priceBookId,
      itemId: "frozen",
      kind: "time",
      setupFeeCents: 1_000,
      timeRateCents: 6_000,
      unitName: "hour",
    });
    const eventTypeId = await createEventType(ctx, orgId, {
      name: "Frozen Kind Event",
      slug: "frozen-kind-event",
      priceBookId,
    });
    const timeB = await e.book(e.h, "Frozen kind", {
      kind: "service_job",
      eventTypeId,
      itemId: "frozen",
      startsAt: start + 2 * HOUR_MS,
      endsAt: start + 3 * HOUR_MS,
    });
    expect(timeB.totalCents).toBe(7_000);
    const priceItem = (
      await ctx.t.run((c) =>
        c.db
          .query("priceItems")
          .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
          .collect(),
      )
    ).find((r) => r.itemId === "frozen");
    if (!priceItem) throw new Error("price item missing");
    await e.m.mutation(api.catalog.priceBooks.updatePriceItem, {
      organizationId: orgId,
      priceItemId: priceItem._id,
      kind: "flat",
      amountCents: 100,
    });
    const timeLine = (await e.lines(timeB.bookingId))[0];
    if (!timeLine) throw new Error("time line missing");
    expect(timeLine.kind).toBe("time");

    const resize = (endH: number) =>
      e.m.mutation(api.bookings.lines.updateBookingLine, {
        organizationId: orgId,
        bookingId: timeB.bookingId,
        lineId: timeLine._id,
        startsAt: start + 2 * HOUR_MS,
        endsAt: start + endH * HOUR_MS,
      });

    expect(await resize(4)).toMatchObject({
      setupFeeCents: 1_000,
      timeCostCents: 12_000,
      lineTotalCents: 13_000,
    });
    await ctx.t.run((c) =>
      c.db.patch("bookingLines", timeLine._id, { kind: undefined }),
    );
    expect(await resize(5)).toMatchObject({
      timeCostCents: 18_000,
      lineTotalCents: 19_000,
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("updateBookingDetails: form validation, MIME checks, claim release, terminal guards; payment proof release", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Details Review Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.flatTypeId);
    const start = nextMonday9am();
    const eventTypeId = await createEventType(ctx, orgId, {
      name: "Form Workshop",
      slug: "form-workshop-review",
      priceBookId: shop.flatBookId,
      fileTypes: ["Images"],
      formFields: [
        { key: "meal", label: "Meal", type: "text", required: true },
      ],
    });
    const created = await e.book(e.h, "Details form booking", { eventTypeId });

    await rejects(
      e.updateDetails(e.h, created.bookingId, {
        formResponses: JSON.stringify({}),
      }),
      /Invalid registration form/,
    );
    await e.updateDetails(e.h, created.bookingId, {
      formResponses: JSON.stringify({ meal: "  veg  " }),
    });
    expect((await e.getB(created.bookingId))?.formResponses).toBe(
      JSON.stringify({ meal: "veg" }),
    );

    const pdf = await e.cleanFile(shop.harleyId, "spec.pdf", "application/pdf");
    await rejects(
      e.updateDetails(e.h, created.bookingId, {
        attachmentFileIds: [pdf.fileId],
      }),
      /not allowed for this service/,
    );

    const img1 = await e.cleanFile(shop.harleyId, "img1.png");
    const second = await e.book(e.h, "Second details booking", {
      eventTypeId,
      startsAt: start + 2 * HOUR_MS,
      endsAt: start + 3 * HOUR_MS,
    });
    await e.updateDetails(e.h, created.bookingId, {
      attachmentFileIds: [img1.fileId],
    });
    expect((await getFile(ctx.t, img1.fileId))?.status).toBe("claimed");
    await e.updateDetails(e.h, created.bookingId, { attachmentFileIds: [] });
    expect((await getFile(ctx.t, img1.fileId))?.status).toBe("pending");
    await e.updateDetails(e.h, second.bookingId, {
      attachmentFileIds: [img1.fileId],
    });
    expect(await getFile(ctx.t, img1.fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "booking",
      claimedById: String(second.bookingId),
    });

    await ctx.t.run((c) =>
      c.db.patch("bookings", created.bookingId, { status: "claimed" }),
    );
    await rejects(
      e.updateDetails(e.m, created.bookingId, { title: "Claimed edit" }),
      /Booking is closed/,
    );
    await ctx.t.run((c) =>
      c.db.patch("bookings", created.bookingId, { status: "approved" }),
    );
    await rejects(
      e.updateDetails(e.h, created.bookingId, {
        title: "Participant approved edit",
      }),
      /Participants can only edit bookings while pending/,
    );

    const proof1 = await e.cleanFile(shop.harleyId, "proof1.png");
    const proof2 = await e.cleanFile(shop.harleyId, "proof2.png");
    const payB = await e.book(e.h, "Proof release booking", {
      startsAt: start + 4 * HOUR_MS,
      endsAt: start + 5 * HOUR_MS,
    });
    const recorded = await e.pay(
      e.m,
      payB.bookingId,
      1_000,
      "cash",
      "PROOF-RELEASE-1",
      [proof1.fileId],
    );
    await e.m.mutation(api.bookings.payments.amendPaymentMetadata, {
      organizationId: orgId,
      paymentId: recorded.paymentId,
      proofFileIds: [proof2.fileId],
    });
    expect((await getFile(ctx.t, proof1.fileId))?.status).toBe("pending");
    expect(await getFile(ctx.t, proof2.fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "payment",
      claimedById: String(recorded.paymentId),
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("cancellation effects are idempotent and reactivation reschedules reminders", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Cancellation Twin Lab");
    const e = env(ctx, shop.organizationId, shop.flatTypeId);
    await e.setReminders();
    const start = nextMonday9am();

    const mkB = (title: string, offsetH: number) =>
      e.book(e.h, title, {
        startsAt: start + offsetH * HOUR_MS,
        endsAt: start + (offsetH + 1) * HOUR_MS,
      });
    const bA = await mkB("Twin A", 0);
    const bB = await mkB("Twin B", 2);
    await e.outbox();

    for (const bookingId of [bA.bookingId, bB.bookingId]) {
      await e.go(e.m, bookingId, "cancelled");
      await e.outbox();
    }

    const msgs = await ctx.t.run((c) => c.db.query("commsMessages").collect());
    const convs = await ctx.t.run((c) =>
      c.db.query("commsConversations").collect(),
    );
    for (const id of [bA.bookingId, bB.bookingId]) {
      expect(
        (await e.notifs(id)).filter(
          (n) => n.templateKey === "booking.cancelled" && n.status === "sent",
        ),
      ).toHaveLength(1);
      expect((await e.rems(id)).some((r) => r.status === "scheduled")).toBe(
        false,
      );
      const conv = convs.find((row) => row.linkedId === id);
      expect(conv).toBeTruthy();
      const contents = msgs
        .filter((m) => m.conversationId === conv?._id)
        .map((m) => m.content);
      expect(contents.some((m) => m.includes("Booking status changed:"))).toBe(
        true,
      );
      expect(contents.some((m) => m.includes("Booking cancelled"))).toBe(true);
    }

    await e.go(e.m, bA.bookingId, "pending");
    await e.outbox();
    const reactivated = await e.notifs(bA.bookingId);
    expect(
      reactivated.filter(
        (n) => n.templateKey === "booking.cancelled" && n.status === "pending",
      ),
    ).toHaveLength(0);
    expect(
      reactivated.some(
        (n) => n.templateKey === "booking.cancelled" && n.status === "sent",
      ),
    ).toBe(true);
    expect(
      reactivated.some(
        (n) =>
          n.templateKey === "booking.statusChanged" &&
          n.status === "sent" &&
          n.payload.includes('"to":"pending"'),
      ),
    ).toBe(true);
    expect(
      (await e.rems(bA.bookingId)).some((r) => r.status === "scheduled"),
    ).toBe(true);

    const bC = await mkB("Reactivated C", 4);
    await e.outbox();
    await e.go(e.m, bC.bookingId, "cancelled");
    await e.go(e.m, bC.bookingId, "pending");
    await e.outbox();
    expect(
      (await e.notifs(bC.bookingId)).filter(
        (n) => n.templateKey === "booking.cancelled",
      ),
    ).toHaveLength(0);
    expect(
      (await e.rems(bC.bookingId)).some((r) => r.status === "scheduled"),
    ).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });

  test("booking.created effect skips terminal bookings and archived organizations", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Outbox Archive Lab");
    const e1 = env(ctx, shop.organizationId, shop.flatTypeId);
    const start = nextMonday9am();

    const cancelledEarly = await e1.book(e1.h, "Created then cancelled");
    await e1.go(e1.m, cancelledEarly.bookingId, "cancelled");
    await e1.outbox();
    const earlyNotifs = await e1.notifs(cancelledEarly.bookingId);
    expect(
      earlyNotifs.filter((n) => n.templateKey === "booking.created"),
    ).toHaveLength(0);
    expect(
      earlyNotifs.filter((n) => n.templateKey === "booking.cancelled"),
    ).toHaveLength(1);

    const pendingArch = await e1.book(e1.h, "Will be archived", {
      startsAt: start + 6 * HOUR_MS,
      endsAt: start + 7 * HOUR_MS,
    });
    await e1.m.mutation(api.identity.organizations.archiveOrganization, {});
    await e1.outbox();
    expect(await e1.notifs(pendingArch.bookingId)).toHaveLength(0);
    await flushScheduledFunctions(ctx.t);
  });

  test("availability rejects invalid timestamps and filters moderated bookings", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Availability Review Lab");
    const { organizationId, flatTypeId, harleyId } = shop;
    const start = nextMonday9am();

    const insertB = (
      moderationStatus: "clean" | "pending" | "flagged" | "failed",
      offsetH: number,
    ) =>
      ctx.t.run(async (c) => {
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
          moderationStatus,
        });
        return c.db.insert("bookingLines", {
          organizationId,
          bookingId,
          itemId: "ticket",
          description: "line",
          startsAt: start + offsetH * HOUR_MS,
          endsAt: start + (offsetH + 1) * HOUR_MS,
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

    const visibleId = await insertB("clean", 0);
    for (const [status, offset] of [
      ["pending", 2],
      ["flagged", 4],
      ["failed", 6],
    ] as const) {
      await insertB(status, offset);
    }
    const slots = await ctx.t.query(
      api.bookings.availability.getBookedTimeSlots,
      { eventTypeId: flatTypeId, date: start },
    );
    expect(slots.map((s) => s.usageId)).toEqual([visibleId]);

    for (const badDate of [
      Number.NaN,
      1.5,
      MAX_DATE_MS + 1,
      Number.MAX_SAFE_INTEGER,
    ]) {
      await rejects(
        ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
          eventTypeId: flatTypeId,
          date: badDate,
        }),
        /date must be/,
      );
    }
    await flushScheduledFunctions(ctx.t);
  });

  test("reschedule effect ignores stale windows and notifies once for final window", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Outbox Reschedule Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.flatTypeId);
    const start = nextMonday9am();
    const { occurrenceId } = await e.m.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: orgId,
        eventTypeId: shop.flatTypeId,
        startsAt: start,
        endsAt: start + HOUR_MS,
      },
    );
    const booking = await e.book(e.h, "Reschedule stale", {
      occurrenceId,
      startsAt: start,
    });
    await e.outbox();
    await ctx.t.mutation(internal.events.effects.onOccurrenceRescheduled, {
      organizationId: orgId,
      occurrenceId,
      eventTypeId: shop.flatTypeId,
      actorProfileId: ctx.makerId,
      startsAt: start + 5 * HOUR_MS,
      endsAt: start + 6 * HOUR_MS,
      previousStartsAt: start,
      previousEndsAt: start + HOUR_MS,
      capacity: 10,
      changed: ["startsAt", "endsAt"],
      token: "stale-reschedule",
    });
    expect((await e.lines(booking.bookingId))[0]).toMatchObject({
      startsAt: start,
      endsAt: start + HOUR_MS,
    });
    expect(
      (await e.notifs(booking.bookingId)).filter(
        (n) => n.templateKey === "booking.rescheduled",
      ),
    ).toHaveLength(0);

    for (const offsetH of [2, 4]) {
      await e.m.mutation(api.events.occurrences.updateOccurrence, {
        organizationId: orgId,
        occurrenceId,
        startsAt: start + offsetH * HOUR_MS,
        endsAt: start + (offsetH + 1) * HOUR_MS,
      });
    }
    await e.outbox();
    const finalMoveStart = start + 4 * HOUR_MS;
    expect((await e.lines(booking.bookingId))[0]).toMatchObject({
      startsAt: finalMoveStart,
      endsAt: finalMoveStart + HOUR_MS,
      durationMinutes: 60,
    });
    const rescheduled = (await e.notifs(booking.bookingId)).filter(
      (n) => n.templateKey === "booking.rescheduled",
    );
    expect(rescheduled).toHaveLength(1);
    const parsed = JSON.parse(rescheduled[0]?.payload ?? "{}") as {
      startsAt?: string;
    };
    expect(parsed.startsAt).toBe(new Date(finalMoveStart).toISOString());
    await flushScheduledFunctions(ctx.t);
  });

  test("terminal status cancels reminders without cancelling status notifications", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Terminal Reminders Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.fabTypeId);
    await e.setReminders();
    const { bookingId } = await e.book(e.h, "Terminal reminders", {
      kind: "service_job",
      itemId: "fab",
    });
    await e.m.mutation(api.bookings.bookings.assignStaff, {
      organizationId: orgId,
      bookingId,
      staffProfileId: shop.dana.id,
    });
    await e.outbox();
    await e.go(e.m, bookingId, "approved");
    await e.outbox();

    const pendingStatusNotif = (await e.notifs(bookingId)).find(
      (n) => n.templateKey === "booking.statusChanged" && n.status === "sent",
    );
    expect(pendingStatusNotif).toBeTruthy();

    await e.go(e.m, bookingId, "completed");
    await e.outbox();
    expect(
      (await e.rems(bookingId)).some((r) => r.status === "scheduled"),
    ).toBe(false);
    expect(
      (await e.notifs(bookingId)).find(
        (n) => n._id === pendingStatusNotif?._id && n.status === "cancelled",
      ),
    ).toBeUndefined();
    await flushScheduledFunctions(ctx.t);
  });

  test("pending moderation defers booking effects until clean without leaking", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Pending Moderation Effect Lab");
    const orgId = shop.organizationId;
    const bookingId = await insertBooking(ctx.t, {
      organizationId: orgId,
      participantProfileId: shop.harleyId,
      kind: "service_job",
      title: "Pending moderation booking",
      moderationStatus: "pending",
    });
    const { endpointId } = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId: orgId,
        url: "https://example.org/pending-booking-effect",
        events: ["booking.updated"],
        secret: "pending-effect-secret-0123456789abcdef",
      },
    );
    const token = "pending-moderation-update";
    await ctx.t.mutation(internal.bookings.effects.onBookingUpdated, {
      bookingId,
      changed: ["title"],
      actorProfileId: ctx.makerId,
      token,
    });
    const scheduled = await ctx.t.run(
      async (c) =>
        (await c.db.system.query("_scheduled_functions").collect()) as Array<{
          name?: unknown;
          args?: Array<{ moderationAttempt?: number }>;
        }>,
    );
    expect(
      scheduled.some((job) =>
        String(job.name ?? "").includes("onBookingUpdated"),
      ),
    ).toBe(true);
    const whilePending = await ctx.t.run(async (c) => ({
      deliveries: await c.db
        .query("webhookDeliveries")
        .withIndex("by_endpoint", (q) => q.eq("endpointId", endpointId))
        .collect(),
      messages: await c.db.query("commsMessages").collect(),
      notifications: await c.db.query("notifications").collect(),
    }));
    expect(whilePending.deliveries).toHaveLength(1);
    expect(whilePending.deliveries[0]).toMatchObject({
      eventType: "booking.updated",
      eventId: token,
    });
    expect(whilePending.messages).toHaveLength(0);
    expect(whilePending.notifications).toHaveLength(0);

    await ctx.t.mutation(internal.bookings.effects.onBookingUpdated, {
      bookingId,
      changed: ["title"],
      actorProfileId: ctx.makerId,
      token,
      moderationAttempt: 11,
    });
    const afterLongPending = await ctx.t.run(
      async (c) =>
        (await c.db.system.query("_scheduled_functions").collect()) as Array<{
          name?: unknown;
          args?: Array<{ moderationAttempt?: number }>;
        }>,
    );
    expect(
      afterLongPending.some(
        (job) =>
          String(job.name ?? "").includes("onBookingUpdated") &&
          job.args?.[0]?.moderationAttempt === 12,
      ),
    ).toBe(true);

    await ctx.t.run((c) =>
      c.db.patch("bookings", bookingId, { moderationStatus: "clean" }),
    );
    await ctx.t.mutation(internal.bookings.effects.onBookingUpdated, {
      bookingId,
      changed: ["title"],
      actorProfileId: ctx.makerId,
      token,
      moderationAttempt: 12,
    });
    const afterClean = await ctx.t.run(async (c) => ({
      deliveries: await c.db
        .query("webhookDeliveries")
        .withIndex("by_endpoint", (q) => q.eq("endpointId", endpointId))
        .collect(),
      messages: await c.db.query("commsMessages").collect(),
    }));
    expect(afterClean.deliveries).toHaveLength(1);
    expect(afterClean.deliveries[0]).toMatchObject({
      eventType: "booking.updated",
      eventId: token,
    });
    expect(
      afterClean.messages.some((m) => m.content === "Booking details updated."),
    ).toBe(true);
  });

  test("voided payment never emits payment.recorded webhook", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Void Payment Webhook Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.flatTypeId);
    const { endpointId } = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId: orgId,
        url: "https://example.org/void-payment-hook",
        events: ["payment.recorded"],
        secret: "void-payment-secret-0123456789abcdef",
      },
    );
    const created = await e.book(e.h, "Voided payment booking");
    const payment = await e.pay(
      e.h,
      created.bookingId,
      1_000,
      "gcash",
      "VOID-WEBHOOK-1",
    );
    await e.voidPay(payment.paymentId);
    await e.outbox();
    const deliveries = await ctx.t.run((c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_endpoint", (q) => q.eq("endpointId", endpointId))
        .collect(),
    );
    expect(deliveries).toHaveLength(0);
  });

  test("deferred booking.created effect resolves registration status without args", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Deferred Registration Status Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.flatTypeId);
    const start = nextMonday9am();
    const { occurrenceId } = await e.m.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: orgId,
        eventTypeId: shop.flatTypeId,
        startsAt: start,
        endsAt: start + HOUR_MS,
      },
    );
    const { endpointId } = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId: orgId,
        url: "https://example.org/deferred-booking-created-hook",
        events: ["booking.created"],
        secret: "deferred-booking-secret-0123456789ab",
      },
    );
    const created = await e.book(e.h, "Deferred status booking", {
      occurrenceId,
      startsAt: start,
    });
    expect(created.registrationStatus).toBe("registered");
    await ctx.t.mutation(internal.bookings.effects.onBookingCreated, {
      bookingId: created.bookingId,
    });
    const deliveries = await ctx.t.run((c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_endpoint", (q) => q.eq("endpointId", endpointId))
        .collect(),
    );
    const delivery = deliveries.find(
      (row) => row.eventId === `booking-created:${created.bookingId}`,
    );
    expect(delivery).toBeDefined();
    expect(JSON.parse(delivery?.payload ?? "{}")).toMatchObject({
      bookingId: created.bookingId,
      registrationStatus: "registered",
    });
  });

  test("flagged cancelled booking still schedules conversation archival", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Flagged Archive Lab");
    const bookingId = await insertBooking(ctx.t, {
      organizationId: shop.organizationId,
      participantProfileId: shop.harleyId,
      kind: "service_job",
      title: "Flagged cancelled booking",
      status: "cancelled",
      moderationStatus: "flagged",
      archivalDeadline: Date.now() + DAY_MS,
    });
    await ctx.t.mutation(internal.bookings.effects.onBookingStatusChanged, {
      bookingId,
      from: "approved",
      to: "cancelled",
      kind: "service_job",
      token: "flagged-cancel-archive",
    });
    const scheduled = await ctx.t.run(
      async (c) =>
        (await c.db.system.query("_scheduled_functions").collect()) as Array<{
          name?: unknown;
        }>,
    );
    expect(
      scheduled.some((job) =>
        String(job.name ?? "").includes("archiveConversationForBooking"),
      ),
    ).toBe(true);
  });

  test("booking.created webhook carries event registration status", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Registration Status Webhook Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.flatTypeId);
    const start = nextMonday9am();
    const { occurrenceId } = await e.m.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: orgId,
        eventTypeId: shop.flatTypeId,
        startsAt: start,
        endsAt: start + HOUR_MS,
      },
    );
    const { endpointId } = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId: orgId,
        url: "https://example.org/booking-created-hook",
        events: ["booking.created"],
        secret: "booking-created-secret-0123456789abcd",
      },
    );
    const created = await e.book(e.h, "Registered event booking", {
      occurrenceId,
      startsAt: start,
    });
    await e.outbox();
    const deliveries = await ctx.t.run((c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_endpoint", (q) => q.eq("endpointId", endpointId))
        .collect(),
    );
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      eventType: "booking.created",
      status: "pending",
    });
    expect(JSON.parse(deliveries[0]?.payload ?? "{}")).toMatchObject({
      bookingId: created.bookingId,
      registrationStatus: created.registrationStatus,
    });
    expect(created.registrationStatus).not.toBeNull();
  });

  test("occurrence effects validate occurrence state before webhooks and fire capacity-only reschedules", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Occurrence Effect State Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.flatTypeId);
    const otherOrg = await createOrg(ctx, "Occurrence Missing Org");
    const start = nextMonday9am();
    const end = start + HOUR_MS;
    const { occurrenceId } = await e.m.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: orgId,
        eventTypeId: shop.flatTypeId,
        startsAt: start,
        endsAt: end,
      },
    );
    const { endpointId } = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId: orgId,
        url: "https://example.org/occurrence-state-hook",
        events: ["occurrence.rescheduled", "occurrence.cancelled"],
        secret: "occurrence-state-secret-0123456789ab",
      },
    );
    await ctx.t.mutation(internal.events.effects.onOccurrenceCancelled, {
      organizationId: orgId,
      occurrenceId,
      eventTypeId: shop.flatTypeId,
      actorProfileId: ctx.makerId,
      token: "not-cancelled-hook",
    });
    await ctx.t.mutation(internal.events.effects.onOccurrenceRescheduled, {
      organizationId: otherOrg,
      occurrenceId,
      eventTypeId: shop.flatTypeId,
      actorProfileId: ctx.makerId,
      startsAt: start,
      endsAt: end,
      previousStartsAt: start - HOUR_MS,
      previousEndsAt: start,
      capacity: 10,
      changed: ["startsAt"],
      token: "missing-occurrence-hook",
    });
    await ctx.t.mutation(internal.events.effects.onOccurrenceRescheduled, {
      organizationId: orgId,
      occurrenceId,
      eventTypeId: shop.flatTypeId,
      actorProfileId: ctx.makerId,
      startsAt: start,
      endsAt: end,
      previousStartsAt: start,
      previousEndsAt: end,
      capacity: 10,
      changed: ["capacity"],
      token: "capacity-only-hook",
    });
    const deliveries = await ctx.t.run((c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_endpoint", (q) => q.eq("endpointId", endpointId))
        .collect(),
    );
    expect(deliveries.some((d) => d.eventId === "not-cancelled-hook")).toBe(
      false,
    );
    expect(
      deliveries.some((d) => d.eventId === "missing-occurrence-hook"),
    ).toBe(false);
    expect(deliveries.some((d) => d.eventId === "capacity-only-hook")).toBe(
      true,
    );
  });

  test("occurrence bulk effects defer notification delivery", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Occurrence Deferred Bulk Lab");
    const orgId = shop.organizationId;
    const e = env(ctx, orgId, shop.flatTypeId);
    const start = nextMonday9am();
    const end = start + HOUR_MS;
    const { occurrenceId } = await e.m.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: orgId,
        eventTypeId: shop.flatTypeId,
        startsAt: start,
        endsAt: end,
      },
    );
    await e.book(e.h, "Deferred reschedule booking", {
      occurrenceId,
      startsAt: start,
    });
    await shop.eve.t.mutation(api.events.registrations.registerForOccurrence, {
      organizationId: orgId,
      occurrenceId,
    });
    await e.outbox();
    const existing = await ctx.t.run((c) =>
      c.db.query("notifications").collect(),
    );
    await ctx.t.mutation(internal.events.effects.onOccurrenceRescheduled, {
      organizationId: orgId,
      occurrenceId,
      eventTypeId: shop.flatTypeId,
      actorProfileId: ctx.makerId,
      startsAt: start,
      endsAt: end,
      previousStartsAt: start - HOUR_MS,
      previousEndsAt: start,
      capacity: 10,
      changed: ["startsAt"],
      token: "deferred-bulk-reschedule",
    });
    const newNotifications = await ctx.t.run(async (c) =>
      (await c.db.query("notifications").collect()).filter(
        (row) => !existing.some((old) => old._id === row._id),
      ),
    );
    expect(newNotifications.length).toBeGreaterThanOrEqual(2);
    expect(
      newNotifications.some((n) => n.templateKey === "booking.rescheduled"),
    ).toBe(true);
    expect(
      newNotifications.some(
        (n) =>
          n.templateKey === "occurrence.rescheduled" &&
          n.recipientProfileId === shop.eve.id,
      ),
    ).toBe(true);
    for (const notification of newNotifications) {
      expect(notification).toMatchObject({
        status: "pending",
        scheduledFunctionId: expect.anything(),
      });
    }
    const deliveries = await ctx.t.run((c) =>
      c.db.query("notificationDeliveries").collect(),
    );
    for (const notification of newNotifications) {
      expect(
        deliveries.some((d) => d.notificationId === notification._id),
      ).toBe(false);
    }

    const { occurrenceId: cancelledState } = await e.m.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: orgId,
        eventTypeId: shop.flatTypeId,
        startsAt: start + 2 * HOUR_MS,
        endsAt: start + 3 * HOUR_MS,
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("occurrences", cancelledState, { status: "cancelled" }),
    );
    await ctx.t.mutation(internal.events.effects.onOccurrenceCancelled, {
      organizationId: orgId,
      occurrenceId: cancelledState,
      eventTypeId: shop.flatTypeId,
      actorProfileId: ctx.makerId,
      notifyProfileIds: [shop.harleyId],
      token: "deferred-bulk-cancel",
    });
    const cancelledNotification = await ctx.t.run(async (c) => {
      const rows = await c.db.query("notifications").collect();
      return rows.find(
        (row) =>
          row.templateKey === "occurrence.cancelled" &&
          row.aggregateId === cancelledState,
      );
    });
    expect(cancelledNotification).toMatchObject({
      status: "pending",
      scheduledFunctionId: expect.anything(),
    });
    await flushScheduledFunctions(ctx.t);
  });
});

describe("WS-I2 bookings regression coverage (T03-02/T03-03)", () => {
  test("addBookingLine and updateBookingLine preserve baseline line-window error messages", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Line Window Message Lab");
    const e = env(ctx, shop.organizationId, shop.fabTypeId);
    const start = nextMonday9am();
    const created = await e.book(e.h, "Window message booking", {
      kind: "service_job",
      itemId: "fab",
      startsAt: start,
      endsAt: start + HOUR_MS,
    });

    await rejects(
      e.m.mutation(api.bookings.lines.addBookingLine, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        startsAt: 1.5,
        endsAt: start + HOUR_MS,
      }),
      /startsAt and endsAt must be epoch-ms safe integers within Date range/,
    );

    const line = (await e.lines(created.bookingId))[0];
    if (!line) throw new Error("booking line missing");
    await rejects(
      e.m.mutation(api.bookings.lines.updateBookingLine, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId: line._id,
        startsAt: -MAX_DATE_MS,
        endsAt: MAX_DATE_MS,
      }),
      /Booking line duration must not exceed 31 days/,
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("bookings service barrel restores the baseline public symbols", () => {
    expect(getBookingWorkflow("service_job")).toBe(SERVICE_JOB_WORKFLOW);
    expect(getBookingWorkflow("event")).toBe(EVENT_WORKFLOW);
    expect(getBookingWorkflow("resource_booking")).toBe(
      RESOURCE_BOOKING_WORKFLOW,
    );
    expect(PAYMENT_INTENT_PROVIDER_PREFIXES).toEqual(["manual", "stub"]);
    expect(DEFAULT_PAYMENT_SCAN_LIMIT).toBe(200);
    expect(typeof getPaymentIntentById).toBe("function");
    expect(typeof listBookingMaterialsByLine).toBe("function");
    expect(typeof resolveProofFiles).toBe("function");
    expect(typeof normalizePricingVariant).toBe("function");
    expect(typeof kernelBookWithRowUnits).toBe("function");
    expect(parseProviderPaymentIntentReference("stub:intent_1")).toEqual({
      prefix: "stub",
      rawId: "intent_1",
    });
    expect(
      paymentIntentReferenceMatches(
        {
          _id: "intent_1" as Id<"paymentIntents">,
          provider: "manual",
          externalRef: "ref_1",
        },
        "ref_1",
      ),
    ).toBe(true);
    expect(
      sumReservedIntentCents(
        [
          {
            _id: "intent_1" as Id<"paymentIntents">,
            organizationId: "org_1" as Id<"organizations">,
            status: "requiresAction",
            expiresAt: 100,
            amountCents: 250,
          },
        ],
        { now: 50 },
      ),
    ).toBe(250);
  });
});
