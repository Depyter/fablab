// DEV ONLY dummy data for the Today page: fills every Today section
// (review queue, payments, approvals, expiring holds, delivery issues,
// and Happening today) with "[Dummy]"-prefixed rows in the caller's org.
// Guarded twice: VITE_ENV must be development/preview AND the caller must
// be staff tier. Safe to run repeatedly (no-ops when already seeded) and
// removable via clearDummyToday. Never enable outside dev deployments.
import { ConvexError } from "convex/values";
import { hasPlatformPrivilege } from "../../shared/policy";
import { zonedDayBounds } from "../../shared/zonedTime";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { type Actor, authzMutation, requireOrganization } from "../lib/authz";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const DUMMY_BOOKING_STATUSES = [
  "pending",
  "approved",
  "claimed",
  "completed",
] as const;

function requireDevEnv(): void {
  const env = process.env.VITE_ENV;
  if (env !== "development" && env !== "preview") {
    throw new ConvexError(
      "Dummy Today seeder is disabled outside development/preview",
    );
  }
}

function requireStaffTier(actor: Actor): void {
  if (hasPlatformPrivilege(actor.profile.privileges, "platform.admin")) {
    return;
  }
  if (
    actor.orgRole !== "owner" &&
    actor.orgRole !== "admin" &&
    actor.orgRole !== "staff"
  ) {
    throw new ConvexError("Forbidden: insufficient-role");
  }
}

type DummyCtx = Pick<MutationCtx, "db">;

async function findDummyBookings(
  ctx: DummyCtx,
  organizationId: Id<"organizations">,
): Promise<Array<Doc<"bookings">>> {
  const found: Array<Doc<"bookings">> = [];
  for (const status of DUMMY_BOOKING_STATUSES) {
    const rows = await ctx.db
      .query("bookings")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", organizationId).eq("status", status),
      )
      .take(100);
    for (const row of rows) {
      if (row.title.startsWith("[Dummy]")) found.push(row);
    }
  }
  return found;
}

async function ensureDummyProfile(
  ctx: DummyCtx,
  subject: string,
  name: string,
  email: string,
): Promise<Id<"userProfile">> {
  const existing = await ctx.db
    .query("userProfile")
    .withIndex("by_userId", (q) => q.eq("userId", subject))
    .first();
  if (existing) return existing._id;
  return await ctx.db.insert("userProfile", {
    userId: subject,
    email,
    name,
    privileges: [],
    accountStatus: "active",
  });
}

export const seedDummyToday = authzMutation({
  args: {},
  handler: async (ctx) => {
    requireDevEnv();
    const org = requireOrganization(ctx.actor);
    requireStaffTier(ctx.actor);

    const already = await findDummyBookings(ctx, org._id);
    if (already.length > 0) {
      return { alreadySeeded: true, bookings: already.length };
    }

    const now = Date.now();
    const bounds = zonedDayBounds(org.timeZone, now);
    const at = (hour: number, minute = 0) =>
      bounds.startMs + hour * HOUR + minute * MINUTE;

    const mayaId = await ensureDummyProfile(
      ctx,
      "dummy-today-maya",
      "Maya Reyes",
      "maya.reyes@dummy.example",
    );
    const joseId = await ensureDummyProfile(
      ctx,
      "dummy-today-jose",
      "Jose Santos",
      "jose.santos@dummy.example",
    );
    const staffId = ctx.actor.profile._id;

    // Dummy workshop event type + today's occurrence (for the event booking)
    // and a tomorrow occurrence (for the pending registration approval).
    const eventTypeId = await ctx.db.insert("eventTypes", {
      organizationId: org._id,
      name: "[Dummy] Intro to 3D Printing",
      slug: "dummy-intro-3d-printing",
      description: "Dummy workshop used only to preview the Today page.",
      timeZone: org.timeZone,
      durationMinutes: 90,
      capacity: 12,
      visibility: "public",
      status: "active",
    });
    const todaySeriesId = await ctx.db.insert("eventSeries", {
      organizationId: org._id,
      eventTypeId,
      firstStartTime: at(15, 30),
      firstEndTime: at(17),
      status: "active",
    });
    const todayOccurrenceId = await ctx.db.insert("occurrences", {
      organizationId: org._id,
      eventSeriesId: todaySeriesId,
      eventTypeId,
      startsAt: at(15, 30),
      endsAt: at(17),
      capacity: 12,
      registeredCount: 1,
      status: "scheduled",
      resourceIds: [],
      materialIds: [],
    });
    const tomorrowSeriesId = await ctx.db.insert("eventSeries", {
      organizationId: org._id,
      eventTypeId,
      firstStartTime: bounds.endMs + 10 * HOUR,
      firstEndTime: bounds.endMs + 11.5 * HOUR,
      status: "active",
    });
    const tomorrowOccurrenceId = await ctx.db.insert("occurrences", {
      organizationId: org._id,
      eventSeriesId: tomorrowSeriesId,
      eventTypeId,
      startsAt: bounds.endMs + 10 * HOUR,
      endsAt: bounds.endMs + 11.5 * HOUR,
      capacity: 12,
      registeredCount: 0,
      status: "scheduled",
      resourceIds: [],
      materialIds: [],
    });

    type BookingSpec = {
      title: string;
      kind: "service_job" | "event" | "resource_booking";
      participantProfileId: Id<"userProfile">;
      assignedStaffProfileId?: Id<"userProfile">;
      occurrenceId?: Id<"occurrences">;
      eventTypeId?: Id<"eventTypes">;
      status: "pending" | "approved" | "claimed" | "completed";
      totalCents: number;
      totalPaidCents: number;
      startsAt: number;
      endsAt: number;
    };
    const specs: Array<BookingSpec> = [
      {
        title: "[Dummy] Laser mug set",
        kind: "service_job",
        participantProfileId: mayaId,
        status: "pending",
        totalCents: 125_000,
        totalPaidCents: 0,
        startsAt: at(9),
        endsAt: at(11),
      },
      {
        title: "[Dummy] Signage plates",
        kind: "service_job",
        participantProfileId: joseId,
        status: "approved",
        totalCents: 248_000,
        totalPaidCents: 100_000,
        startsAt: at(10, 30),
        endsAt: at(12),
      },
      {
        title: "[Dummy] Acrylic trophies",
        kind: "service_job",
        participantProfileId: mayaId,
        assignedStaffProfileId: staffId,
        status: "approved",
        totalCents: 96_000,
        totalPaidCents: 96_000,
        startsAt: at(13),
        endsAt: at(15),
      },
      {
        title: "[Dummy] Intro to 3D printing seat",
        kind: "event",
        participantProfileId: joseId,
        eventTypeId,
        occurrenceId: todayOccurrenceId,
        status: "approved",
        totalCents: 50_000,
        totalPaidCents: 50_000,
        startsAt: at(15, 30),
        endsAt: at(17),
      },
      {
        title: "[Dummy] 3D printer Ender session",
        kind: "resource_booking",
        participantProfileId: mayaId,
        status: "claimed",
        totalCents: 30_000,
        totalPaidCents: 30_000,
        startsAt: at(16),
        endsAt: at(17, 30),
      },
      {
        title: "[Dummy] Early bird laser cut",
        kind: "service_job",
        participantProfileId: joseId,
        assignedStaffProfileId: staffId,
        status: "completed",
        totalCents: 42_000,
        totalPaidCents: 42_000,
        startsAt: at(8),
        endsAt: at(9),
      },
    ];

    const bookingIds: Array<Id<"bookings">> = [];
    for (const spec of specs) {
      const bookingId = await ctx.db.insert("bookings", {
        organizationId: org._id,
        kind: spec.kind,
        eventTypeId: spec.eventTypeId,
        occurrenceId: spec.occurrenceId,
        participantProfileId: spec.participantProfileId,
        assignedStaffProfileId: spec.assignedStaffProfileId,
        title: spec.title,
        description: "Dummy booking used only to preview the Today page.",
        notes: "",
        status: spec.status,
        totalCents: spec.totalCents,
        totalPaidCents: spec.totalPaidCents,
        stockAllocated: false,
      });
      bookingIds.push(bookingId);
      await ctx.db.insert("bookingLines", {
        organizationId: org._id,
        bookingId,
        itemId: "dummy-item",
        description: spec.title,
        startsAt: spec.startsAt,
        endsAt: spec.endsAt,
        quantity: 60,
        setupFeeCents: 0,
        timeCostCents: spec.totalCents,
        materialCostCents: 0,
        lineTotalCents: spec.totalCents,
        rateCents: spec.totalCents,
        unitName: "minute",
        durationMinutes: Math.round((spec.endsAt - spec.startsAt) / MINUTE),
      });
    }

    // Unverified money for the partially paid booking (#2).
    await ctx.db.insert("payments", {
      organizationId: org._id,
      bookingId: bookingIds[1],
      kind: "payment",
      amountCents: 148_000,
      mode: "gcash",
      reference: "DUMMY-PAY-SEG2",
      status: "unverified",
      proofFileIds: [],
      recordedBy: joseId,
    });

    // Pending registration approval (tomorrow's occurrence, approvable).
    await ctx.db.insert("registrations", {
      organizationId: org._id,
      occurrenceId: tomorrowOccurrenceId,
      eventTypeId,
      participantProfileId: mayaId,
      status: "pendingApproval",
    });

    // Expiring payment hold for the pending booking (#1).
    await ctx.db.insert("paymentIntents", {
      organizationId: org._id,
      bookingId: bookingIds[0],
      provider: "stub",
      amountCents: 50_000,
      status: "requiresAction",
      createdBy: mayaId,
      expiresAt: now + 9 * MINUTE,
    });

    // Delivery failures so the delivery card renders.
    await ctx.db.insert("domainEvents", {
      organizationId: org._id,
      aggregateType: "booking",
      aggregateId: String(bookingIds[0]),
      eventType: "dummy.today.failed",
      payload: "{}",
      consumedAt: 0,
      attempts: 5,
      nextAttemptAt: now,
      lastError: "Dummy downstream timeout (503)",
    });
    const endpointId = await ctx.db.insert("webhookEndpoints", {
      organizationId: org._id,
      url: "https://dummy.example/webhooks/today",
      description: "[Dummy] Today preview endpoint",
      secret: "d".repeat(32),
      active: true,
      events: ["dummy.today.failed"],
    });
    await ctx.db.insert("webhookDeliveries", {
      organizationId: org._id,
      endpointId,
      eventId: "dummy-today-evt",
      eventType: "dummy.today.failed",
      payload: "{}",
      status: "failed",
      attempts: 3,
      lastError: "Dummy downstream timeout (503)",
      nextAttemptAt: now,
    });
    await ctx.db.insert("notifications", {
      organizationId: org._id,
      recipientProfileId: mayaId,
      channel: "email",
      templateKey: "dummy.today.failed",
      eventType: "dummy.today.failed",
      subject: "[Dummy] Booking notification failed",
      body: "Dummy notification used only to preview the Today page.",
      payload: "{}",
      status: "deadLetter",
      idempotencyKey: "dummy-today-notification-1",
      fireAt: now,
      nextAttemptAt: now,
      attempts: 5,
      lastError: "Dummy downstream timeout (503)",
    });

    return {
      alreadySeeded: false,
      bookings: bookingIds.length,
      organizationId: org._id,
      timeZone: org.timeZone,
    };
  },
});

export const clearDummyToday = authzMutation({
  args: {},
  handler: async (ctx) => {
    requireDevEnv();
    const org = requireOrganization(ctx.actor);
    requireStaffTier(ctx.actor);

    let deletedBookings = 0;
    const dummyBookings = await findDummyBookings(ctx, org._id);
    const dummyBookingIds = new Set<Id<"bookings">>();
    for (const booking of dummyBookings) {
      dummyBookingIds.add(booking._id);
      const lines = await ctx.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
        .collect();
      for (const line of lines) await ctx.db.delete("bookingLines", line._id);
      const payments = await ctx.db
        .query("payments")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
        .collect();
      for (const payment of payments)
        await ctx.db.delete("payments", payment._id);
      const intents = await ctx.db
        .query("paymentIntents")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
        .collect();
      for (const intent of intents)
        await ctx.db.delete("paymentIntents", intent._id);
      await ctx.db.delete("bookings", booking._id);
      deletedBookings += 1;
    }

    let deletedEventTypes = 0;
    for (const status of ["active", "archived"] as const) {
      const eventTypes = await ctx.db
        .query("eventTypes")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", org._id).eq("status", status),
        )
        .take(100);
      for (const eventType of eventTypes) {
        if (!eventType.name.startsWith("[Dummy]")) continue;
        const occurrences = await ctx.db
          .query("occurrences")
          .withIndex("by_type_start", (q) => q.eq("eventTypeId", eventType._id))
          .collect();
        for (const occurrence of occurrences) {
          for (const memberStatus of [
            "registered",
            "pendingApproval",
          ] as const) {
            const registrations = await ctx.db
              .query("registrations")
              .withIndex("by_occurrence_status", (q) =>
                q.eq("occurrenceId", occurrence._id).eq("status", memberStatus),
              )
              .collect();
            for (const registration of registrations) {
              await ctx.db.delete("registrations", registration._id);
            }
          }
          await ctx.db.delete("occurrences", occurrence._id);
        }
        const seriesRows = await ctx.db
          .query("eventSeries")
          .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
          .collect();
        for (const series of seriesRows)
          await ctx.db.delete("eventSeries", series._id);
        await ctx.db.delete("eventTypes", eventType._id);
        deletedEventTypes += 1;
      }
    }

    let deletedDeliveries = 0;
    const deliveries = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .take(200);
    for (const delivery of deliveries) {
      if (delivery.eventType !== "dummy.today.failed") continue;
      await ctx.db.delete("webhookDeliveries", delivery._id);
      deletedDeliveries += 1;
    }
    const endpoints = await ctx.db
      .query("webhookEndpoints")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .take(100);
    for (const endpoint of endpoints) {
      if (!endpoint.url.startsWith("https://dummy.example/")) continue;
      await ctx.db.delete("webhookEndpoints", endpoint._id);
    }
    const notifications = await ctx.db
      .query("notifications")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", org._id).eq("status", "deadLetter"),
      )
      .take(200);
    for (const notification of notifications) {
      if (!notification.idempotencyKey.startsWith("dummy-today-")) continue;
      await ctx.db.delete("notifications", notification._id);
    }
    const domainEvents = await ctx.db
      .query("domainEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .take(200);
    for (const event of domainEvents) {
      if (event.eventType !== "dummy.today.failed") continue;
      await ctx.db.delete("domainEvents", event._id);
    }
    for (const subject of ["dummy-today-maya", "dummy-today-jose"]) {
      const profile = await ctx.db
        .query("userProfile")
        .withIndex("by_userId", (q) => q.eq("userId", subject))
        .first();
      if (profile) await ctx.db.delete("userProfile", profile._id);
    }
    return { deletedBookings, deletedEventTypes, deletedDeliveries };
  },
});
