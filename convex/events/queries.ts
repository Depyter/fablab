import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import {
  actorIsStaffTier,
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  exportOccurrenceCsv as exportCsv,
  getEventTypeBySlug as getEventTypeBySlugService,
  getEventTypeForViewer,
  getFeedbackForParticipant,
  listEventTypesForViewer,
  listFeedbackForOccurrence,
  listOccurrencesBySeries as listOccurrencesBySeriesService,
  listRegistrationsForOccurrence as listRegs,
  listUpcomingOccurrences as listUpcomingOccurrencesService,
  listWorkshopEventsForViewer,
  getMyRegistrations as myRegistrations,
} from "./helpers";

const orgReadLimitArgs = { limit: v.optional(v.number()) };

export const listEventTypes = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await listEventTypesForViewer(ctx, {
      organizationId: org._id,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
      limit: args.limit,
    });
  },
});

export const getEventType = authzQuery({
  args: { eventTypeId: v.id("eventTypes") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await getEventTypeForViewer(ctx, {
      organizationId: org._id,
      eventTypeId: args.eventTypeId,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
    });
  },
});

export const getEventTypeBySlug = authzQuery({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await getEventTypeBySlugService(ctx, {
      organizationId: org._id,
      slug: args.slug,
    });
  },
});

export const listFeedback = authzQuery({
  args: {
    occurrenceId: v.id("occurrences"),
    paginationOpts: paginationOptsValidator,
    includeSummary: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await listFeedbackForOccurrence(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
      paginationOpts: args.paginationOpts,
      includeSummary: args.includeSummary,
    });
  },
});

export const getMyFeedback = authzQuery({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await getFeedbackForParticipant(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      occurrenceId: args.occurrenceId,
    });
  },
});

export const listUpcomingOccurrences = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await listUpcomingOccurrencesService(ctx, {
      organizationId: org._id,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
      limit: args.limit,
    });
  },
});

export const listOccurrencesBySeries = authzQuery({
  args: {
    seriesId: v.id("eventSeries"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await listOccurrencesBySeriesService(ctx, {
      organizationId: org._id,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
      seriesId: args.seriesId,
      limit: args.limit,
    });
  },
});

export const listRegistrationsForOccurrence = authzQuery({
  args: { occurrenceId: v.id("occurrences"), ...orgReadLimitArgs },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    return await listRegs(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
      viewerProfileId: ctx.actor.profile._id,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
      limit: args.limit,
    });
  },
});

export const getMyRegistrations = authzQuery({
  args: orgReadLimitArgs,
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await myRegistrations(ctx, {
      organizationId: org._id,
      participantProfileId: ctx.actor.profile._id,
      limit: args.limit,
    });
  },
});

export const exportOccurrenceCsv = authzQuery({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await exportCsv(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
    });
  },
});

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
