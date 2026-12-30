// Events occurrence endpoints: series materialization into occurrences (the
// generic replacement for workshopSessions), with resource-capacity
// enforcement via the kernel quantity-pool primitives.
// Thin endpoints: authz + args validators; table access and domain logic live
// in service/occurrences.ts.
import { v } from "convex/values";
import {
  actorIsStaffTier,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  cancelOccurrence as cancelOccurrenceService,
  completeOccurrence as completeOccurrenceService,
  createEventSeries as createEventSeriesService,
  createOccurrence as createOccurrenceService,
  listOccurrencesBySeries as listOccurrencesBySeriesService,
  listUpcomingOccurrences as listUpcomingOccurrencesService,
  materializeOccurrences as materializeOccurrencesService,
  updateOccurrence as updateOccurrenceService,
} from "./service/occurrences";

export { cancelOccurrenceRecord } from "./service/occurrences";

export const createOccurrence = authzMutation({
  args: {
    eventTypeId: v.id("eventTypes"),
    startsAt: v.number(),
    endsAt: v.number(),
    capacity: v.optional(v.number()),
    resourceIds: v.optional(v.array(v.id("catalogResources"))),
    materialIds: v.optional(v.array(v.id("catalogMaterials"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await createOccurrenceService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const updateOccurrence = authzMutation({
  args: {
    occurrenceId: v.id("occurrences"),
    startsAt: v.optional(v.number()),
    endsAt: v.optional(v.number()),
    capacity: v.optional(v.number()),
    resourceIds: v.optional(v.array(v.id("catalogResources"))),
    materialIds: v.optional(v.array(v.id("catalogMaterials"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await updateOccurrenceService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const createEventSeries = authzMutation({
  args: {
    eventTypeId: v.id("eventTypes"),
    firstStartTime: v.number(),
    firstEndTime: v.number(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await createEventSeriesService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const materializeOccurrences = authzMutation({
  args: {
    seriesId: v.id("eventSeries"),
    rangeStart: v.optional(v.number()),
    rangeEndExclusive: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await materializeOccurrencesService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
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

export const cancelOccurrence = authzMutation({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    await cancelOccurrenceService(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const completeOccurrence = authzMutation({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    await completeOccurrenceService(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});
