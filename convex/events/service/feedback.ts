import { ConvexError } from "convex/values";
import { validateFeedback } from "../../../shared/feedback";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { getProfileDisplayName } from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import { resolveScanLimit } from "../../lib/invariants";
import {
  createScopedTimeIdCursorCodec,
  decodeJsonCursorObject,
  decodeLegacyCursorTimeFields,
  normalizeCursorIdWithFakeFallback,
  timeIdTieBreakFilter,
  toLookaheadRowsPage,
} from "../../lib/pagination";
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
const feedbackCursor = createScopedTimeIdCursorCodec<"eventFeedback">(
  "feedback page cursor",
);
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
const FEEDBACK_CURSOR_KEYS: ReadonlySet<string> = new Set([
  "scope",
  "creationTime",
  "creationTimeFraction",
  "id",
]);
async function decodeFeedbackPageCursor(ctx: ReadCtx, raw: string) {
  const message = "Invalid feedback page cursor";
  const obj = decodeJsonCursorObject(raw, "feedback page cursor");
  const keys = Object.keys(obj);
  if (
    keys.length < 3 ||
    keys.length > 4 ||
    keys.some((key) => !FEEDBACK_CURSOR_KEYS.has(key)) ||
    obj.scope !== "occurrenceFeedback"
  ) {
    fail(message);
  }
  const creationTime = decodeLegacyCursorTimeFields(obj, message);
  const rawId = obj.id;
  if (typeof rawId !== "string" || rawId.length === 0) fail(message);
  const id = await normalizeCursorIdWithFakeFallback<Id<"eventFeedback">>(
    rawId,
    message,
    {
      ...(typeof ctx.db.normalizeId === "function"
        ? {
            normalizeId: (value: string) =>
              ctx.db.normalizeId("eventFeedback", value),
          }
        : {}),
      ...(typeof ctx.db.get === "function"
        ? {
            lookup: (value: Id<"eventFeedback">) =>
              ctx.db.get("eventFeedback", value),
          }
        : {}),
    },
  );
  return { scope: "occurrenceFeedback" as const, creationTime, id };
}
function summarizeFeedbackRows(
  rows: ReadonlyArray<Pick<Doc<"eventFeedback">, "rating">>,
  maxRows: number,
) {
  const page = toLookaheadRowsPage(rows, maxRows);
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
export interface ListFeedbackForOccurrencePageArgs {
  organizationId: Id<"organizations">;
  occurrenceId: Id<"occurrences">;
  limit?: number;
  cursor?: string;
  includeSummary?: boolean;
}

export async function listFeedbackForOccurrencePage(
  ctx: ReadCtx,
  args: ListFeedbackForOccurrencePageArgs,
) {
  const limit = resolveScanLimit(args.limit, MAX_LIST_SCAN);
  const cursor =
    args.cursor !== undefined
      ? await decodeFeedbackPageCursor(ctx, args.cursor)
      : null;
  const occurrence = await loadOccurrenceInOrg(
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
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) =>
      cursor === null ? true : timeIdTieBreakFilter(q, cursor, "desc"),
    )
    .take(limit + 1);
  const page = toLookaheadRowsPage(raw, limit, (row) =>
    feedbackCursor.encode(row, "occurrenceFeedback"),
  );
  const profileNameCache = new Map<Id<"userProfile">, string>();
  const out: FeedbackListRow[] = [];
  for (const row of page.rows) {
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
  const shouldIncludeSummary = args.includeSummary ?? cursor === null;
  const summary: FeedbackSummary | null = !shouldIncludeSummary
    ? null
    : cursor === null && !page.truncated
      ? summarizeFeedbackRows(page.rows, page.rows.length)
      : await computeOccurrenceFeedbackSummary(ctx, occurrence._id);
  return {
    items: out,
    rows: out,
    summary,
    truncated: page.truncated,
    hasMore: page.truncated,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}
export async function listFeedbackForOccurrence(
  ctx: ReadCtx,
  args: ListFeedbackForOccurrencePageArgs,
) {
  const page = await listFeedbackForOccurrencePage(ctx, args);
  return {
    rows: page.rows,
    summary: page.summary,
    truncated: page.truncated,
    hasMore: page.hasMore,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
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
