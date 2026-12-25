// Staff/member workshop schedule view over generic occurrences + bookings.
// Thin endpoint: authz + args validators; table access and domain logic live
// in service/workshopEvents.ts.
import { v } from "convex/values";
import {
  actorIsStaffTier,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { listWorkshopEventsForViewer } from "./service/workshopEvents";

export type {
  ListWorkshopEventsArgs,
  WorkshopAttendee,
  WorkshopEventView,
} from "./service/workshopEvents";

export const listWorkshopEvents = authzQuery({
  args: {
    serviceId: v.optional(v.id("eventTypes")),
    startTime: v.optional(v.number()),
    status: v.optional(
      v.union(v.literal("upcoming"), v.literal("past"), v.literal("all")),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await listWorkshopEventsForViewer(ctx, {
      organizationId: org._id,
      organizationTimeZone: org.timeZone,
      viewerProfileId: ctx.actor.profile._id,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
      ...args,
    });
  },
});
