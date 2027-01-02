import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { listAuditEventsForOrgTarget } from "../lib/audit";
import {
  actorIsStaffTier,
  authzQuery,
  publicQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  getPaymentBookingForOrganization,
  listPaymentsForBooking,
} from "./bookingPayments";
import {
  bookingRelationshipFor,
  getBookingConversationForBooking,
  getBookingDetailsForViewer,
  getBookingForOrganization,
  listAssignedBookingIdsForOrganization,
} from "./bookingQueries";
import {
  getBooking as getBookingService,
  listBookings as listBookingsService,
  loadBooking,
} from "./bookingsManage";
import type { BookedSlot } from "./helpers";
import { getBookedTimeSlots as getBookedTimeSlotsService } from "./helpers";

export const getBookedTimeSlots = publicQuery({
  args: {
    orgSlug: v.optional(v.string()),
    eventTypeId: v.id("eventTypes"),
    date: v.number(),
    resourceId: v.optional(v.id("catalogResources")),
    excludeLineId: v.optional(v.id("bookingLines")),
  },
  handler: async (ctx, args): Promise<Array<BookedSlot>> =>
    await getBookedTimeSlotsService(ctx, args),
});

export const getBooking = authzQuery({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    const relationship =
      booking.participantProfileId === ctx.actor.profile._id ? "owner" : "none";
    requirePolicy(ctx.actor, "booking.read", relationship);
    return await getBookingService(ctx, {
      booking,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
    });
  },
});

export const listBookings = authzQuery({
  args: { status: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await listBookingsService(ctx, {
      organizationId: org._id,
      viewerProfileId: ctx.actor.profile._id,
      status: args.status,
      viewerIsStaffTier: actorIsStaffTier(ctx.actor),
    });
  },
});

export const listPayments = authzQuery({
  args: { bookingId: v.id("bookings"), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await getPaymentBookingForOrganization(ctx, {
      organizationId: org._id,
      bookingId: args.bookingId,
    });
    const relationship =
      booking.participantProfileId === ctx.actor.profile._id
        ? "owner"
        : booking.assignedStaffProfileId === ctx.actor.profile._id
          ? "assignee"
          : "none";
    requirePolicy(ctx.actor, "booking.read", relationship);
    return await listPaymentsForBooking(ctx, {
      organizationId: org._id,
      booking,
      limit: args.limit,
    });
  },
});

export const getBookingDetails = authzQuery({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await getBookingForOrganization(ctx, {
      organizationId: org._id,
      bookingId: args.bookingId,
    });
    const relationship = bookingRelationshipFor(ctx.actor.profile._id, booking);
    requirePolicy(ctx.actor, "booking.read", relationship);
    return await getBookingDetailsForViewer(ctx, {
      organizationId: org._id,
      booking,
      viewerProfileId: ctx.actor.profile._id,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
    });
  },
});

export const listAssignedBookingIds = authzQuery({
  args: {},
  handler: async (ctx): Promise<Array<Id<"bookings">>> => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await listAssignedBookingIdsForOrganization(ctx, {
      organizationId: org._id,
      staffProfileId: ctx.actor.profile._id,
    });
  },
});

export const getBookingConversation = authzQuery({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await getBookingForOrganization(ctx, {
      organizationId: org._id,
      bookingId: args.bookingId,
    });
    const relationship = bookingRelationshipFor(ctx.actor.profile._id, booking);
    requirePolicy(ctx.actor, "booking.read", relationship);
    return await getBookingConversationForBooking(ctx, {
      organizationId: org._id,
      bookingId: booking._id,
    });
  },
});

export const listBookingAuditEvents = authzQuery({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    const booking = await getBookingForOrganization(ctx, {
      organizationId: org._id,
      bookingId: args.bookingId,
    });
    const rows = await listAuditEventsForOrgTarget(ctx, {
      organizationId: org._id,
      targetType: "booking",
      targetId: String(booking._id),
      limit: 100,
    });
    return rows.map((row) => ({
      _id: row._id,
      createdAt: row._creationTime,
      action: row.action,
      details: row.details ?? null,
    }));
  },
});
