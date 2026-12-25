// Booking read models: full staff/participant detail projection with legacy
// project-ui compatibility aliases, assigned-booking ids, and booking chat
// locator. Thin endpoints: authz + args validators; table access, DTO
// privacy/redaction, moderation/file eligibility, joins, and sorting live in
// service/queries.ts.
import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import {
  actorIsStaffTier,
  authzQuery,
  requireOrganization,
  requirePolicy,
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
