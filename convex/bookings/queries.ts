// Booking read models: full staff/participant detail projection with legacy
import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { listAuditEventsForOrgTarget } from "../lib/audit";
import {
  actorIsStaffTier,
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  bookingRelationshipFor,
  getBookingConversationForBooking,
  getBookingDetailsForViewer,
  getBookingForOrganization,
  listAssignedBookingIdsForOrganization,
} from "./service/queries";

export type {
  BookingConversationLocator,
  BookingFileDto,
  BookingRelationship,
  GetBookingDetailsForViewerArgs,
} from "./service/queries";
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
