import type { PaginationOptions } from "convex/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { getProfileDisplayName } from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import { resolveScanLimit, sliceLookaheadPage } from "../../lib/invariants";
import { loadOccurrenceInOrg } from "./occurrences";
import {
  MAX_LIST_SCAN,
  MAX_OCCURRENCE_PARTICIPANT_REGS,
} from "./registrations";

function fail(message: string): never {
  throw new ConvexError(message);
}
type ReadCtx = Pick<QueryCtx, "db">;
type WriteCtx = Pick<MutationCtx, "db">;
export const MAX_FEEDBACK_SUMMARY_SCAN = 2000;
export const MAX_FEEDBACK_SCAN = MAX_FEEDBACK_SUMMARY_SCAN;
export interface FeedbackListRow {
  _id: Id<"eventFeedback">;
  participantName: string;
  rating: number;
  comment: string;
  createdAt: number;
}
export interface FeedbackSummary {
  count: number;
  averageRating: number | null;
  truncated: boolean;
}

export const MAX_FEEDBACK_COMMENT_LENGTH = 2000;
export type FeedbackInput = { rating: unknown; comment: unknown };
export type FeedbackValue = { rating: number; comment: string };
function isObjectInput(value: unknown): value is FeedbackInput {
  return typeof value === "object" && value !== null;
}
export function validateFeedback(input: FeedbackInput): FeedbackValue {
  const rawInput: unknown = input;
  if (!isObjectInput(rawInput)) {
    throw new Error("feedback input must be an object");
  }
  const { rating, comment } = input;
  if (typeof rating !== "number" || !Number.isInteger(rating)) {
    throw new Error("rating must be an integer between 1 and 5");
  }
  if (rating < 1 || rating > 5) {
    throw new Error("rating must be between 1 and 5");
  }
  if (typeof comment !== "string") {
    throw new Error("comment must be a string");
  }
  if (comment.length > MAX_FEEDBACK_COMMENT_LENGTH) {
    throw new Error(
      `comment must be at most ${MAX_FEEDBACK_COMMENT_LENGTH} characters`,
    );
  }
  return { rating, comment };
}

export async function submitFeedback(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    occurrenceId: Id<"occurrences">;
    rating: number;
    comment: string;
  },
) {
  let validated: { rating: number; comment: string };
  try {
    validated = validateFeedback({
      rating: args.rating,
      comment: args.comment,
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : "Invalid feedback");
  }
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  if (occurrence.status === "cancelled")
    fail("Feedback is closed for this occurrence");
  if (occurrence.status !== "completed" && occurrence.endsAt > Date.now())
    fail("Feedback opens after the occurrence ends");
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
  if (!registration)
    fail("Only checked-in or attended participants can submit feedback");
  const existing = await ctx.db
    .query("eventFeedback")
    .withIndex("by_occurrence_participant", (q) =>
      q
        .eq("occurrenceId", occurrence._id)
        .eq("participantProfileId", args.actorProfileId),
    )
    .first();
  if (existing) fail("Feedback already submitted for this occurrence");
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
function summarizeFeedbackRows(
  rows: ReadonlyArray<Pick<Doc<"eventFeedback">, "rating">>,
  maxRows: number,
) {
  const page = sliceLookaheadPage(rows, maxRows);
  let totalRating = 0;
  for (const row of page.rows) totalRating += row.rating;
  return {
    count: page.rows.length,
    averageRating:
      page.rows.length === 0 ? null : totalRating / page.rows.length,
    truncated: page.truncated,
  };
}
async function computeOccurrenceFeedbackSummary(
  ctx: ReadCtx,
  occurrenceId: Id<"occurrences">,
) {
  const raw = await ctx.db
    .query("eventFeedback")
    .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrenceId))
    .take(MAX_FEEDBACK_SUMMARY_SCAN + 1);
  return summarizeFeedbackRows(raw, MAX_FEEDBACK_SUMMARY_SCAN);
}
export interface ListFeedbackForOccurrenceArgs {
  organizationId: Id<"organizations">;
  occurrenceId: Id<"occurrences">;
  paginationOpts: PaginationOptions;
  includeSummary?: boolean;
}

export async function listFeedbackForOccurrence(
  ctx: ReadCtx,
  args: ListFeedbackForOccurrenceArgs,
) {
  const paginationOpts: PaginationOptions = {
    ...args.paginationOpts,
    numItems: resolveScanLimit(args.paginationOpts.numItems, MAX_LIST_SCAN, {
      field: "paginationOpts.numItems",
    }),
  };
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  const result = await ctx.db
    .query("eventFeedback")
    .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrence._id))
    .order("desc")
    .paginate(paginationOpts);
  const profileNameCache = new Map<Id<"userProfile">, string>();
  const out: FeedbackListRow[] = [];
  for (const row of result.page) {
    let participantName = profileNameCache.get(row.participantProfileId);
    if (participantName === undefined) {
      participantName = await getProfileDisplayName(
        ctx,
        row.participantProfileId,
      );
      profileNameCache.set(row.participantProfileId, participantName);
    }
    out.push({
      _id: row._id,
      participantName,
      rating: row.rating,
      comment: row.comment,
      createdAt: row._creationTime,
    });
  }
  const shouldIncludeSummary =
    args.includeSummary ?? paginationOpts.cursor === null;
  const summary: FeedbackSummary | null = !shouldIncludeSummary
    ? null
    : paginationOpts.cursor === null &&
        paginationOpts.endCursor == null &&
        result.isDone
      ? summarizeFeedbackRows(result.page, result.page.length)
      : await computeOccurrenceFeedbackSummary(ctx, occurrence._id);
  return {
    ...result,
    page: out,
    summary,
  };
}
export async function getFeedbackForParticipant(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    occurrenceId: Id<"occurrences">;
  },
) {
  const occurrence = await loadOccurrenceInOrg(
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
  return row
    ? {
        _id: row._id,
        occurrenceId: row.occurrenceId,
        rating: row.rating,
        comment: row.comment,
        createdAt: row._creationTime,
      }
    : null;
}
export async function summarizeFeedbackForOrg(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations">; maxRows: number },
) {
  if (!Number.isSafeInteger(args.maxRows) || args.maxRows < 1)
    fail("maxRows must be a positive integer");
  if (args.maxRows > MAX_FEEDBACK_SUMMARY_SCAN)
    fail(`maxRows must be at most ${MAX_FEEDBACK_SUMMARY_SCAN}`);
  const rows = await ctx.db
    .query("eventFeedback")
    .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
    .take(args.maxRows + 1);
  return summarizeFeedbackRows(rows, args.maxRows);
}
