// Phase 5 post-event feedback surveys: attendees with a checked-in or
// attended registration submit one rating + comment per occurrence; staff
// list aggregated results without exposing participant emails.
// Thin endpoints: authz + args validators; domain logic and table access live
// in service/feedback.ts.
import { v } from "convex/values";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  getFeedbackForParticipant,
  listFeedbackForOccurrence,
  submitFeedback as submitFeedbackService,
} from "./service/feedback";

export const submitFeedback = authzMutation({
  rateLimit: "submitFeedback",
  args: {
    occurrenceId: v.id("occurrences"),
    rating: v.number(),
    comment: v.string(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await submitFeedbackService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const listFeedback = authzQuery({
  args: {
    occurrenceId: v.id("occurrences"),
    limit: v.optional(v.number()),
    cursor: v.optional(v.string()),
    includeSummary: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await listFeedbackForOccurrence(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
      limit: args.limit,
      cursor: args.cursor,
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
