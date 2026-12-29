// Phase 7.2 calendar read model over rebuilt bookings/events/catalog tables.
// Thin endpoints: authz + args validators; all table access, caching, bounded
// scans, and allowlisted DTO projection live in service/booking.ts.
import { v } from "convex/values";
import {
  actorIsStaffTier,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  getCalendarBookingsForViewer,
  getCalendarFrameForViewer,
} from "./service/booking";

export type {
  CalendarBookingItemDto,
  CalendarBookingsResult,
  CalendarFrameDto,
  CalendarFrameResourceDto,
  CalendarFrameResourceStatus,
  CalendarFrameRole,
  CalendarFrameServiceDto,
  CalendarFrameServiceStatus,
  CalendarServiceCategoryType,
  CalendarTab,
  GetCalendarBookingsArgs,
  GetCalendarFrameArgs,
} from "./service/booking";

export const getCalendarFrame = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await getCalendarFrameForViewer(ctx, {
      organizationId: org._id,
      organizationTimeZone: org.timeZone,
      viewerOrgRole: ctx.actor.orgRole,
      viewerPrivileges: ctx.actor.profile.privileges,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
    });
  },
});

export const getCalendarBookings = authzQuery({
  args: {
    startTime: v.number(),
    endTime: v.number(),
    tab: v.union(v.literal("services"), v.literal("resources")),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await getCalendarBookingsForViewer(ctx, {
      organizationId: org._id,
      viewerProfileId: ctx.actor.profile._id,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
      startTime: args.startTime,
      endTime: args.endTime,
      tab: args.tab,
    });
  },
});
