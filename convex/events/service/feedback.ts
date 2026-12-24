// Phase 5 events feedback domain service: owns eventFeedback table access and
// business rules (post-occurrence gating, attendee eligibility, one feedback
// per participant, privacy-safe staff DTOs, org-scoped summaries, and audit).
// Convex endpoints in ../feedback.ts stay thin authz/validator wrappers over
// these functions. Owned events-table reads (occurrences, registrations) stay
// in this context; participant display-name joins route through the identity
// service API (`../../identity/service`).
import { ConvexError } from "convex/values";
import { validateFeedback } from "../../../shared/feedback";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { getProfileDisplayName } from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import {
  MAX_LIST_SCAN,
  MAX_OCCURRENCE_PARTICIPANT_REGS,
} from "./registrations";

type ReadCtx = Pick<QueryCtx, "db">;
type WriteCtx = Pick<MutationCtx, "db">;

const MAX_FEEDBACK_SUMMARY_ROWS = 2000;

/** Hard cap for bounded feedback document scans (same as summary cap). */
export const MAX_FEEDBACK_SCAN = MAX_FEEDBACK_SUMMARY_ROWS;

function resolveFeedbackScanLimit(limit: number | undefined): number {
  const resolved = limit ?? MAX_FEEDBACK_SCAN;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    resolved > MAX_FEEDBACK_SCAN
  ) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_FEEDBACK_SCAN}]`,
    );
  }
  return resolved;
}

/** Privacy-safe staff feedback row DTO (no participant ids or emails). */
export interface FeedbackListRow {
  _id: Id<"eventFeedback">;
  participantName: string;
  rating: number;
  comment: string;
  createdAt: number;
}

/** Staff feedback listing plus aggregate summary. */
export interface FeedbackListResult {
  rows: FeedbackListRow[];
  summary: {
    count: number;
    averageRating: number | null;
  };
}

/** Participant-facing feedback DTO for their own submission. */
export interface MyFeedbackDto {
  _id: Id<"eventFeedback">;
  occurrenceId: Id<"occurrences">;
  rating: number;
  comment: string;
  createdAt: number;
}

async function loadOccurrence(
  ctx: ReadCtx,
  occurrenceId: Id<"occurrences">,
  organizationId: Id<"organizations">,
): Promise<Doc<"occurrences">> {
  const occurrence = await ctx.db.get("occurrences", occurrenceId);
  if (!occurrence || occurrence.organizationId !== organizationId) {
    throw new ConvexError("Occurrence not found in this organization");
  }
  return occurrence;
}

/**
 * Submit post-event feedback for an occurrence.
 *
 * Validates the rating/comment payload, requires the occurrence to belong to
 * the organization and be completed or past its scheduled end (cancelled
 * occurrences are closed), requires a checkedIn/attended registration for the
 * participant, rejects duplicate submissions, and writes the
 * `feedback.submitted` audit row in the same transaction.
 */
export async function submitFeedback(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    occurrenceId: Id<"occurrences">;
    rating: number;
    comment: string;
  },
): Promise<{ feedbackId: Id<"eventFeedback"> }> {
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
  const occurrence = await loadOccurrence(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  if (occurrence.status === "cancelled") {
    throw new ConvexError("Feedback is closed for this occurrence");
  }
  const isOver =
    occurrence.status === "completed" ||
    (occurrence.status === "scheduled" && occurrence.endsAt <= Date.now());
  if (!isOver) {
    throw new ConvexError("Feedback opens after the occurrence ends");
  }
  const registrations = assertBoundedRows(
    await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_participant", (q) =>
        q
          .eq("occurrenceId", occurrence._id)
          .eq("participantProfileId", args.actorProfileId),
      )
      .take(MAX_OCCURRENCE_PARTICIPANT_REGS + 1),
    MAX_OCCURRENCE_PARTICIPANT_REGS,
    "Registrations for feedback participant",
  );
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
        .eq("participantProfileId", args.actorProfileId),
    )
    .first();
  if (existing) {
    throw new ConvexError("Feedback already submitted for this occurrence");
  }
  const feedbackId = await ctx.db.insert("eventFeedback", {
    organizationId: args.organizationId,
    occurrenceId: occurrence._id,
    registrationId: registration._id,
    participantProfileId: args.actorProfileId,
    rating: validated.rating,
    comment: validated.comment,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "feedback.submitted",
    targetType: "eventFeedback",
    targetId: feedbackId,
    details: `occurrence=${occurrence._id} rating=${validated.rating}`,
  });
  return { feedbackId };
}

/**
 * List feedback rows and aggregate summary for an organization-scoped
 * occurrence, newest first (creation time then id descending). Rows expose
 * only the participant display name — never participant profile ids,
 * registration ids, or emails. Bounded to `MAX_LIST_SCAN` rows through
 * `by_occurrence` and fails closed when an occurrence exceeds the cap so the
 * aggregate summary is never silently truncated.
 */
export async function listFeedbackForOccurrence(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
  },
): Promise<FeedbackListResult> {
  const occurrence = await loadOccurrence(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  const rows = await ctx.db
    .query("eventFeedback")
    .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrence._id))
    .take(MAX_LIST_SCAN + 1);
  if (rows.length > MAX_LIST_SCAN) {
    throw new ConvexError(
      `Too many feedback entries for this occurrence (max ${MAX_LIST_SCAN})`,
    );
  }
  rows.sort((a, b) => {
    if (a._creationTime !== b._creationTime) {
      return b._creationTime - a._creationTime;
    }
    if (a._id < b._id) return 1;
    if (a._id > b._id) return -1;
    return 0;
  });
  const out: FeedbackListRow[] = [];
  let totalRating = 0;
  for (const row of rows) {
    const participantName = await getProfileDisplayName(
      ctx,
      row.participantProfileId,
    );
    totalRating += row.rating;
    out.push({
      _id: row._id,
      participantName,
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
}

/**
 * Return a participant's own feedback submission for an organization-scoped
 * occurrence, or `null` when none has been submitted.
 */
export async function getFeedbackForParticipant(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    occurrenceId: Id<"occurrences">;
  },
): Promise<MyFeedbackDto | null> {
  const occurrence = await loadOccurrence(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  const row = await ctx.db
    .query("eventFeedback")
    .withIndex("by_occurrence_participant", (q) =>
      q
        .eq("occurrenceId", occurrence._id)
        .eq("participantProfileId", args.actorProfileId),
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
}

/**
 * Bounded organization-wide feedback summary for reporting/analytics.
 *
 * Reads up to `maxRows` `eventFeedback` rows via the `by_org` index and
 * returns the sampled count, average rating (`null` when empty), and whether
 * more rows exist beyond the bound. `maxRows` must be a positive safe integer
 * no greater than `MAX_FEEDBACK_SUMMARY_ROWS` (2000) so the scan stays
 * bounded; larger requests are rejected rather than silently clamped.
 * Cross-domain callers should use this helper instead of querying the
 * `eventFeedback` table directly.
 */
export async function summarizeFeedbackForOrg(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations">; maxRows: number },
): Promise<{
  count: number;
  averageRating: number | null;
  truncated: boolean;
}> {
  if (!Number.isSafeInteger(args.maxRows) || args.maxRows < 1) {
    throw new ConvexError("maxRows must be a positive integer");
  }
  if (args.maxRows > MAX_FEEDBACK_SUMMARY_ROWS) {
    throw new ConvexError(
      `maxRows must be at most ${MAX_FEEDBACK_SUMMARY_ROWS}`,
    );
  }
  const rows = await ctx.db
    .query("eventFeedback")
    .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
    .take(args.maxRows + 1);
  const truncated = rows.length > args.maxRows;
  const sample = truncated ? rows.slice(0, args.maxRows) : rows;
  let totalRating = 0;
  for (const row of sample) totalRating += row.rating;
  return {
    count: sample.length,
    averageRating: sample.length === 0 ? null : totalRating / sample.length,
    truncated,
  };
}

/** Arguments for `listFeedbackDocsByOrg`. */
export interface ListFeedbackDocsByOrgArgs {
  organizationId: Id<"organizations">;
  /** Sort direction by creation time; defaults to ascending index order. */
  order?: "asc" | "desc";
  /** Requested row cap in `[1, MAX_FEEDBACK_SCAN]`; defaults to max. */
  limit?: number;
}

/**
 * Bounded raw organization feedback document scan through the `by_org` index,
 * newest or oldest first by creation time (`order`, default asc; index order on
 * creation time). Returns at most `limit` rows plus `truncated: true` when more
 * rows exist past the cap; invalid limits/order throw. Reporters/surveys that
 * need raw docs should use this helper, while aggregate consumers should
 * prefer `summarizeFeedbackForOrg`; raw rows still carry participant/registration
 * ids and must not be exposed directly to participant-facing DTOs.
 */
export async function listFeedbackDocsByOrg(
  ctx: ReadCtx,
  args: ListFeedbackDocsByOrgArgs,
): Promise<{ rows: Array<Doc<"eventFeedback">>; truncated: boolean }> {
  const limit = resolveFeedbackScanLimit(args.limit);
  const order = args.order ?? "asc";
  if (order !== "asc" && order !== "desc") {
    throw new ConvexError("order must be asc or desc");
  }
  const raw = await ctx.db
    .query("eventFeedback")
    .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
    .order(order)
    .take(limit + 1);
  const truncated = raw.length > limit;
  return { rows: truncated ? raw.slice(0, limit) : raw, truncated };
}
