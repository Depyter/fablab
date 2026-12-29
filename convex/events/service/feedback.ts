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
import { resolveScanLimit } from "../../lib/invariants";
import { decodeJsonCursorObject } from "../../lib/pagination";
import {
  MAX_LIST_SCAN,
  MAX_OCCURRENCE_PARTICIPANT_REGS,
} from "./registrations";

type ReadCtx = Pick<QueryCtx, "db">;
type WriteCtx = Pick<MutationCtx, "db">;

const MAX_FEEDBACK_SUMMARY_ROWS = 2000;

/** Hard cap for bounded occurrence feedback summary scans (`+1` look-ahead). */
export const MAX_FEEDBACK_SUMMARY_SCAN = MAX_FEEDBACK_SUMMARY_ROWS;

/** Hard cap for bounded feedback document scans (same as summary cap). */
export const MAX_FEEDBACK_SCAN = MAX_FEEDBACK_SUMMARY_ROWS;

/** Privacy-safe staff feedback row DTO (no participant ids or emails). */
export interface FeedbackListRow {
  _id: Id<"eventFeedback">;
  participantName: string;
  rating: number;
  comment: string;
  createdAt: number;
}

/** Bounded aggregate summary for an occurrence's feedback submissions. */
export interface FeedbackSummary {
  count: number;
  averageRating: number | null;
  /** True when more than `MAX_FEEDBACK_SUMMARY_SCAN` rows exist for the occurrence. */
  truncated: boolean;
}

/** Staff feedback listing plus bounded aggregate summary and cursor metadata. */
export interface FeedbackListResult {
  rows: FeedbackListRow[];
  /**
   * Bounded occurrence summary on page 1 (or when `includeSummary: true`);
   * `null` on continuation cursor pages (unless `includeSummary: true`) or
   * when `includeSummary: false` to avoid O(N^2) re-scans across pages.
   */
  summary: FeedbackSummary | null;
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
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
    occurrence.status === "completed" || occurrence.endsAt <= Date.now();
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

interface FeedbackPageCursor {
  scope: "occurrenceFeedback";
  creationTime: number;
  id: Id<"eventFeedback">;
}

function decodeFeedbackPageCursor(raw: string): FeedbackPageCursor {
  const obj = decodeJsonCursorObject(raw, "feedback page cursor");
  if (
    Object.keys(obj).length !== 3 ||
    obj.scope !== "occurrenceFeedback" ||
    typeof obj.creationTime !== "number" ||
    !Number.isFinite(obj.creationTime) ||
    typeof obj.id !== "string" ||
    obj.id.length === 0
  ) {
    throw new ConvexError("Invalid feedback page cursor");
  }
  return {
    scope: "occurrenceFeedback",
    creationTime: obj.creationTime,
    id: obj.id as Id<"eventFeedback">,
  };
}

function encodeFeedbackPageCursor(row: Doc<"eventFeedback">): string {
  return JSON.stringify({
    scope: "occurrenceFeedback",
    creationTime: row._creationTime,
    id: row._id,
  });
}

/**
 * Bounded aggregate summary over `by_occurrence` capped at
 * `MAX_FEEDBACK_SUMMARY_SCAN` rows with exact `+1` look-ahead. Never runs an
 * unbounded loop over arbitrarily large feedback histories.
 */
async function computeOccurrenceFeedbackSummary(
  ctx: ReadCtx,
  occurrenceId: Id<"occurrences">,
): Promise<FeedbackSummary> {
  const raw = await ctx.db
    .query("eventFeedback")
    .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrenceId))
    .take(MAX_FEEDBACK_SUMMARY_SCAN + 1);
  const truncated = raw.length > MAX_FEEDBACK_SUMMARY_SCAN;
  const sample = truncated ? raw.slice(0, MAX_FEEDBACK_SUMMARY_SCAN) : raw;
  let totalRating = 0;
  for (const row of sample) {
    totalRating += row.rating;
  }
  return {
    count: sample.length,
    averageRating: sample.length === 0 ? null : totalRating / sample.length,
    truncated,
  };
}

/** Arguments for `listFeedbackForOccurrencePage`. */
export interface ListFeedbackForOccurrencePageArgs {
  organizationId: Id<"organizations">;
  occurrenceId: Id<"occurrences">;
  /** Requested page size in `[1, MAX_LIST_SCAN]`; defaults to `MAX_LIST_SCAN`. */
  limit?: number;
  /** Opaque continuation cursor from a previous page's `nextCursor`. */
  cursor?: string;
  /**
   * Whether to compute the bounded occurrence summary (`MAX_FEEDBACK_SUMMARY_SCAN`
   * cap). Defaults to `true` on the first page (`cursor` omitted) and `false`
   * on continuation cursor pages to prevent O(N^2) re-scans across pages.
   */
  includeSummary?: boolean;
}

/** Bounded cursor-paginated feedback result with occurrence summary. */
export interface FeedbackListPageResult extends FeedbackListResult {
  items: FeedbackListRow[];
}

/**
 * Cursor-paginated list of feedback rows and bounded aggregate summary for an
 * organization-scoped occurrence, newest first (creation time then id
 * descending). Rows expose only the participant display name — never
 * participant profile ids, registration ids, or emails. Never crashes past
 * `MAX_LIST_SCAN` rows; summary scans are strictly capped at
 * `MAX_FEEDBACK_SUMMARY_SCAN` (reporting `summary.truncated`) and skipped by
 * default on cursor continuation pages (`summary: null`) unless
 * `includeSummary: true` is explicitly requested.
 */
export async function listFeedbackForOccurrencePage(
  ctx: ReadCtx,
  args: ListFeedbackForOccurrencePageArgs,
): Promise<FeedbackListPageResult> {
  const limit = resolveScanLimit(args.limit, MAX_LIST_SCAN);
  const cursor =
    args.cursor !== undefined ? decodeFeedbackPageCursor(args.cursor) : null;
  const occurrence = await loadOccurrence(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  const raw = await ctx.db
    .query("eventFeedback")
    .withIndex("by_occurrence", (q) => {
      const base = q.eq("occurrenceId", occurrence._id);
      return cursor !== null
        ? base.lte("_creationTime", cursor.creationTime)
        : base;
    })
    .order("desc")
    // Keyset cursor tie-break skips rows at or before the cursor.
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) => {
      if (cursor === null) return true;
      return q.or(
        q.lt(q.field("_creationTime"), cursor.creationTime),
        q.and(
          q.eq(q.field("_creationTime"), cursor.creationTime),
          q.lt(q.field("_id"), cursor.id),
        ),
      );
    })
    .take(limit + 1);
  const truncated = raw.length > limit;
  const pageRows = truncated ? raw.slice(0, limit) : raw;
  const profileNameCache = new Map<Id<"userProfile">, string>();
  const out: FeedbackListRow[] = [];
  let pageTotalRating = 0;
  for (const row of pageRows) {
    let participantName = profileNameCache.get(row.participantProfileId);
    if (participantName === undefined) {
      participantName = await getProfileDisplayName(
        ctx,
        row.participantProfileId,
      );
      profileNameCache.set(row.participantProfileId, participantName);
    }
    pageTotalRating += row.rating;
    out.push({
      _id: row._id,
      participantName,
      rating: row.rating,
      comment: row.comment,
      createdAt: row._creationTime,
    });
  }
  const shouldIncludeSummary = args.includeSummary ?? cursor === null;
  // When the entire occurrence fits on this un-cursored page, reuse the
  // page sum without an extra scan; otherwise run the bounded summary scan
  // only when requested (defaults to true on page 1, false on cursor pages).
  const summary: FeedbackSummary | null = !shouldIncludeSummary
    ? null
    : cursor === null && !truncated
      ? {
          count: pageRows.length,
          averageRating:
            pageRows.length === 0 ? null : pageTotalRating / pageRows.length,
          truncated: false,
        }
      : await computeOccurrenceFeedbackSummary(ctx, occurrence._id);
  const last = pageRows[pageRows.length - 1];
  return {
    items: out,
    rows: out,
    summary,
    truncated,
    hasMore: truncated,
    ...(truncated && last !== undefined
      ? { nextCursor: encodeFeedbackPageCursor(last) }
      : {}),
  };
}

/**
 * List feedback rows and bounded aggregate summary for an organization-scoped
 * occurrence, newest first (creation time then id descending), with explicit
 * cursor pagination (`limit`, `cursor`, `includeSummary`) and honest
 * `{ rows, summary, truncated, hasMore, nextCursor }` envelope.
 */
export async function listFeedbackForOccurrence(
  ctx: ReadCtx,
  args: ListFeedbackForOccurrencePageArgs,
): Promise<FeedbackListResult> {
  const page = await listFeedbackForOccurrencePage(ctx, args);
  return {
    rows: page.rows,
    summary: page.summary,
    truncated: page.truncated,
    hasMore: page.hasMore,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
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
