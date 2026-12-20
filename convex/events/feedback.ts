// Phase 5 post-event feedback surveys: attendees with a checked-in or
// attended registration submit one rating + comment per occurrence; staff
// list aggregated results without exposing participant emails.
import { ConvexError, v } from "convex/values";
import { validateFeedback } from "../../shared/feedback";
import type { Doc, Id } from "../_generated/dataModel";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";

async function loadOccurrence(
  ctx: { db: import("../_generated/server").QueryCtx["db"] },
  occurrenceId: Id<"occurrences">,
  organizationId: Id<"organizations">,
): Promise<Doc<"occurrences">> {
  const occurrence = await ctx.db.get("occurrences", occurrenceId);
  if (!occurrence || occurrence.organizationId !== organizationId) {
    throw new ConvexError("Occurrence not found in this organization");
  }
  return occurrence;
}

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
    let validated: { rating: number; comment: string };
    try {
      validated = validateFeedback({
        rating: args.rating,
        comment: args.comment,
      });
    } catch (error) {
      throw new ConvexError(
        error instanceof Error ? error.message : "Invalid feedback",
      );
    }
    const occurrence = await loadOccurrence(ctx, args.occurrenceId, org._id);
    if (occurrence.status === "cancelled") {
      throw new ConvexError("Feedback is closed for this occurrence");
    }
    const isOver =
      occurrence.status === "completed" ||
      (occurrence.status === "scheduled" && occurrence.endsAt <= Date.now());
    if (!isOver) {
      throw new ConvexError("Feedback opens after the occurrence ends");
    }
    const registrations = await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_participant", (q) =>
        q
          .eq("occurrenceId", occurrence._id)
          .eq("participantProfileId", ctx.actor.profile._id),
      )
      .collect();
    const registration = registrations.find(
      (r) => r.status === "checkedIn" || r.status === "attended",
    );
    if (!registration) {
      throw new ConvexError(
        "Only checked-in or attended participants can submit feedback",
      );
    }
    const existing = await ctx.db
      .query("eventFeedback")
      .withIndex("by_occurrence_participant", (q) =>
        q
          .eq("occurrenceId", occurrence._id)
          .eq("participantProfileId", ctx.actor.profile._id),
      )
      .first();
    if (existing) {
      throw new ConvexError("Feedback already submitted for this occurrence");
    }
    const feedbackId = await ctx.db.insert("eventFeedback", {
      organizationId: org._id,
      occurrenceId: occurrence._id,
      registrationId: registration._id,
      participantProfileId: ctx.actor.profile._id,
      rating: validated.rating,
      comment: validated.comment,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "feedback.submitted",
      targetType: "eventFeedback",
      targetId: feedbackId,
      details: `occurrence=${occurrence._id} rating=${validated.rating}`,
    });
    return { feedbackId };
  },
});

export const listFeedback = authzQuery({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    const occurrence = await loadOccurrence(
      ctx as unknown as { db: import("../_generated/server").QueryCtx["db"] },
      args.occurrenceId,
      org._id,
    );
    const rows = await ctx.db
      .query("eventFeedback")
      .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrence._id))
      .collect();
    rows.sort((a, b) => {
      if (a._creationTime !== b._creationTime) {
        return b._creationTime - a._creationTime;
      }
      if (a._id < b._id) return 1;
      if (a._id > b._id) return -1;
      return 0;
    });
    const out = [];
    let totalRating = 0;
    for (const row of rows) {
      const participant = await ctx.db.get(
        "userProfile",
        row.participantProfileId,
      );
      totalRating += row.rating;
      out.push({
        _id: row._id,
        participantName: participant?.name ?? "Unknown",
        rating: row.rating,
        comment: row.comment,
        createdAt: row._creationTime,
      });
    }
    return {
      rows: out,
      summary: {
        count: rows.length,
        averageRating: rows.length === 0 ? null : totalRating / rows.length,
      },
    };
  },
});

export const getMyFeedback = authzQuery({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const occurrence = await loadOccurrence(
      ctx as unknown as { db: import("../_generated/server").QueryCtx["db"] },
      args.occurrenceId,
      org._id,
    );
    const row = await ctx.db
      .query("eventFeedback")
      .withIndex("by_occurrence_participant", (q) =>
        q
          .eq("occurrenceId", occurrence._id)
          .eq("participantProfileId", ctx.actor.profile._id),
      )
      .first();
    if (!row) return null;
    return {
      _id: row._id,
      occurrenceId: row.occurrenceId,
      rating: row.rating,
      comment: row.comment,
      createdAt: row._creationTime,
    };
  },
});
