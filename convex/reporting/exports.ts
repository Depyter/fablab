// Phase 6 reporting: org-scoped staff-only analytics summary + deterministic
// formula-safe CSV exports built on the shared RFC 4180 CSV kernel.
import { ConvexError } from "convex/values";
import { toCsv } from "../../shared/csv";
import {
  hasPlatformPrivilege,
  isStaffTierRole,
  type OrgRole,
} from "../../shared/policy";
import type { Doc, Id } from "../_generated/dataModel";
import { authzQuery, requireOrganization, requirePolicy } from "../lib/authz";

const MAX_ANALYTICS_ROWS = 2000;
const MAX_EXPORT_ROWS = 5000;

// Tables are capped at MAX_ANALYTICS_ROWS rows each; exceeding the cap sets
// `truncated: true` rather than silently reporting exact totals.
// `activeRegistrations` counts seat-holding statuses
// (registered/confirmed/checkedIn/attended).

const BOOKING_CSV_COLUMNS = [
  "bookingId",
  "title",
  "kind",
  "status",
  "totalCents",
  "totalPaidCents",
  "participantName",
  "createdAt",
];

const PAYMENT_CSV_COLUMNS = [
  "paymentId",
  "bookingId",
  "kind",
  "relatedPaymentId",
  "amountCents",
  "mode",
  "reference",
  "status",
  "recordedBy",
  "createdAt",
];

function requireStaffTier(actor: {
  orgRole: OrgRole | null;
  profile: { privileges?: ReadonlyArray<string> };
}): void {
  if (hasPlatformPrivilege(actor.profile.privileges, "platform.admin")) {
    return;
  }
  if (actor.orgRole !== null && isStaffTierRole(actor.orgRole)) return;
  throw new ConvexError("Forbidden: insufficient-role");
}

function compareByCreation(
  a: { _creationTime: number; _id: string },
  b: { _creationTime: number; _id: string },
): number {
  if (a._creationTime !== b._creationTime) {
    return a._creationTime - b._creationTime;
  }
  if (a._id < b._id) return -1;
  if (a._id > b._id) return 1;
  return 0;
}

export const getOrgAnalyticsSummary = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);

    const now = Date.now();
    let truncated = false;
    const bounded = <T>(rows: T[]): T[] => {
      if (rows.length > MAX_ANALYTICS_ROWS) {
        truncated = true;
        return rows.slice(0, MAX_ANALYTICS_ROWS);
      }
      return rows;
    };

    const bookings = bounded(
      await ctx.db
        .query("bookings")
        .withIndex("by_org_status", (q) => q.eq("organizationId", org._id))
        .take(MAX_ANALYTICS_ROWS + 1),
    );
    const bookingsByStatus: Record<Doc<"bookings">["status"], number> = {
      pending: 0,
      approved: 0,
      rejected: 0,
      completed: 0,
      cancelled: 0,
      paid: 0,
      claimed: 0,
    };
    for (const booking of bookings) {
      bookingsByStatus[booking.status]++;
    }

    const payments = bounded(
      await ctx.db
        .query("payments")
        .withIndex("by_org", (q) => q.eq("organizationId", org._id))
        .take(MAX_ANALYTICS_ROWS + 1),
    );
    let recordedPaymentsCents = 0;
    let refundsCents = 0;
    for (const payment of payments) {
      if (payment.status !== "recorded") continue;
      if (payment.kind === "payment") {
        recordedPaymentsCents += payment.amountCents;
      } else {
        refundsCents += payment.amountCents;
      }
    }
    const totalRevenueCents = recordedPaymentsCents - refundsCents;

    const upcomingOccurrences = bounded(
      await ctx.db
        .query("occurrences")
        .withIndex("by_org_start", (q) =>
          q.eq("organizationId", org._id).gt("startsAt", now),
        )
        .take(MAX_ANALYTICS_ROWS + 1),
    );
    const upcomingScheduledOccurrences = upcomingOccurrences.filter(
      (occurrence) => occurrence.status === "scheduled",
    ).length;

    const registrations = bounded(
      await ctx.db
        .query("registrations")
        .withIndex("by_org_status", (q) => q.eq("organizationId", org._id))
        .take(MAX_ANALYTICS_ROWS + 1),
    );
    const activeRegistrations = registrations.filter(
      (registration) =>
        registration.status === "registered" ||
        registration.status === "confirmed" ||
        registration.status === "checkedIn" ||
        registration.status === "attended",
    ).length;

    const feedback = bounded(
      await ctx.db
        .query("eventFeedback")
        .withIndex("by_org", (q) => q.eq("organizationId", org._id))
        .take(MAX_ANALYTICS_ROWS + 1),
    );
    let ratingTotal = 0;
    for (const row of feedback) ratingTotal += row.rating;
    const feedbackCount = feedback.length;
    const averageFeedbackRating =
      feedbackCount === 0 ? null : ratingTotal / feedbackCount;

    const notifications = bounded(
      await ctx.db
        .query("notifications")
        .withIndex("by_org_created", (q) => q.eq("organizationId", org._id))
        .take(MAX_ANALYTICS_ROWS + 1),
    );
    const notificationsByStatus: Record<
      Doc<"notifications">["status"],
      number
    > = {
      pending: 0,
      sent: 0,
      deadLetter: 0,
      cancelled: 0,
    };
    for (const notification of notifications) {
      notificationsByStatus[notification.status]++;
    }

    const openIntents = bounded(
      await ctx.db
        .query("paymentIntents")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", org._id).eq("status", "requiresAction"),
        )
        .take(MAX_ANALYTICS_ROWS + 1),
    );

    return {
      bookingsByStatus,
      totalBookings: bookings.length,
      totalRevenueCents,
      recordedPaymentsCents,
      refundsCents,
      upcomingScheduledOccurrences,
      activeRegistrations,
      feedbackCount,
      averageFeedbackRating,
      notificationsByStatus,
      openPaymentIntents: openIntents.length,
      truncated,
    };
  },
});

export const exportBookingsCsv = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    requireStaffTier(ctx.actor);
    const rows = await ctx.db
      .query("bookings")
      .withIndex("by_org_status", (q) => q.eq("organizationId", org._id))
      .take(MAX_EXPORT_ROWS + 1);
    if (rows.length > MAX_EXPORT_ROWS) {
      throw new ConvexError(
        `Booking export exceeds the maximum of ${MAX_EXPORT_ROWS} rows`,
      );
    }
    const sorted = [...rows].sort(compareByCreation);
    const participantNames = new Map<Id<"userProfile">, string>();
    const csvRows: Array<Record<string, string | number>> = [];
    for (const booking of sorted) {
      let participantName = participantNames.get(booking.participantProfileId);
      if (participantName === undefined) {
        const participant = await ctx.db.get(
          "userProfile",
          booking.participantProfileId,
        );
        participantName = participant?.name ?? "Unknown";
        participantNames.set(booking.participantProfileId, participantName);
      }
      csvRows.push({
        bookingId: booking._id,
        title: booking.title,
        kind: booking.kind,
        status: booking.status,
        totalCents: booking.totalCents,
        totalPaidCents: booking.totalPaidCents,
        participantName,
        createdAt: new Date(booking._creationTime).toISOString(),
      });
    }
    const csv = toCsv(csvRows, BOOKING_CSV_COLUMNS);
    return { filename: `bookings-${org._id}.csv`, csv };
  },
});

export const exportPaymentsCsv = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    requireStaffTier(ctx.actor);
    const rows = await ctx.db
      .query("payments")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .take(MAX_EXPORT_ROWS + 1);
    if (rows.length > MAX_EXPORT_ROWS) {
      throw new ConvexError(
        `Payment export exceeds the maximum of ${MAX_EXPORT_ROWS} rows`,
      );
    }
    const sorted = [...rows].sort(compareByCreation);
    const csvRows: Array<Record<string, string | number>> = [];
    for (const payment of sorted) {
      csvRows.push({
        paymentId: payment._id,
        bookingId: payment.bookingId,
        kind: payment.kind,
        relatedPaymentId: payment.relatedPaymentId ?? "",
        amountCents: payment.amountCents,
        mode: payment.mode,
        reference: payment.reference,
        status: payment.status,
        recordedBy: payment.recordedBy,
        createdAt: new Date(payment._creationTime).toISOString(),
      });
    }
    const csv = toCsv(csvRows, PAYMENT_CSV_COLUMNS);
    return { filename: `payments-${org._id}.csv`, csv };
  },
});
