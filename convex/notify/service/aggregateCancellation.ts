// Shared aggregate-cancellation engine: bounded inline drain, scheduled
// continuation fallback, and cap-bounded collect-then-cancel.
import { ConvexError } from "convex/values";
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";

export const AGGREGATE_CANCEL_PAGE_SIZE = 100;
const INLINE_BATCHES = 20;
const MAX_REASON_LENGTH = 500;

type CancelCtx = {
  db: MutationCtx["db"];
  scheduler?: Pick<MutationCtx["scheduler"], "runAfter">;
};

type AggregateTarget = {
  organizationId: Id<"organizations">;
  aggregateType: string;
  aggregateId: string;
};

type Page<TRow> = {
  page: TRow[];
  isDone: boolean;
  continueCursor: string;
};

export function assertCancelReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) throw new ConvexError("reason must not be empty");
  if (trimmed.length > MAX_REASON_LENGTH) {
    throw new ConvexError(
      `reason must be at most ${MAX_REASON_LENGTH} characters`,
    );
  }
  return trimmed;
}

async function drainPages<TRow>(opts: {
  fetchPage: (cursor: string | null) => Promise<Page<TRow>>;
  shouldCancel: (row: TRow) => boolean;
  cancelRow: (row: TRow, reason: string) => Promise<void>;
  reason: string;
  cursor: string | null;
}): Promise<{ cancelled: number; nextCursor: string | null }> {
  let cancelled = 0;
  let currentCursor = opts.cursor;
  for (let batch = 0; batch < INLINE_BATCHES; batch++) {
    const page = await opts.fetchPage(currentCursor);
    for (const row of page.page) {
      if (!opts.shouldCancel(row)) continue;
      await opts.cancelRow(row, opts.reason);
      cancelled++;
    }
    if (page.isDone) return { cancelled, nextCursor: null };
    currentCursor = page.continueCursor;
  }
  return { cancelled, nextCursor: currentCursor };
}

async function auditAggregateCancellation(
  ctx: { db: MutationCtx["db"] },
  args: AggregateTarget,
  cancelled: number,
  reason: string,
  action: string,
  targetType: string,
): Promise<void> {
  if (cancelled <= 0) return;
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    action,
    targetType,
    targetId: args.aggregateId,
    details: `cancelled=${cancelled} reason=${reason}`,
  });
}

export async function runAggregateCancellation<TRow>(opts: {
  ctx: CancelCtx;
  args: AggregateTarget;
  reason: string;
  cursor?: string | null;
  fetchPage: (cursor: string | null) => Promise<Page<TRow>>;
  shouldCancel: (row: TRow) => boolean;
  cancelRow: (row: TRow, reason: string) => Promise<void>;
  auditAction: string;
  auditTargetType: string;
  scheduleContinuation: (cursor: string) => Promise<void>;
}): Promise<number> {
  const drain = (cursor: string | null) =>
    drainPages({
      fetchPage: opts.fetchPage,
      shouldCancel: opts.shouldCancel,
      cancelRow: opts.cancelRow,
      reason: opts.reason,
      cursor,
    });
  const result = await drain(opts.cursor ?? null);
  let total = result.cancelled;
  let nextCursor = result.nextCursor;
  if (nextCursor !== null) {
    if (opts.ctx.scheduler) {
      await opts.scheduleContinuation(nextCursor);
      nextCursor = null;
    } else {
      while (nextCursor !== null) {
        const more = await drain(nextCursor);
        total += more.cancelled;
        nextCursor = more.nextCursor;
      }
    }
  }
  await auditAggregateCancellation(
    opts.ctx,
    opts.args,
    total,
    opts.reason,
    opts.auditAction,
    opts.auditTargetType,
  );
  return total;
}

export async function cancelBoundedAggregateRows<TRow>(opts: {
  ctx: { db: MutationCtx["db"] };
  args: AggregateTarget;
  reason: string;
  limit: number;
  overflowMessage: string;
  fetchPage: (cursor: string | null) => Promise<Page<TRow>>;
  shouldCancel: (row: TRow) => boolean;
  cancelRow: (row: TRow, reason: string) => Promise<void>;
  auditAction: string;
  auditTargetType: string;
}): Promise<number> {
  const cancellable: TRow[] = [];
  let cursor: string | null = null;
  let isDone = false;
  while (!isDone) {
    const page = await opts.fetchPage(cursor);
    for (const row of page.page) {
      if (!opts.shouldCancel(row)) continue;
      cancellable.push(row);
      if (cancellable.length > opts.limit) {
        throw new ConvexError(opts.overflowMessage);
      }
    }
    isDone = page.isDone;
    cursor = page.continueCursor;
  }
  for (const row of cancellable) await opts.cancelRow(row, opts.reason);
  await auditAggregateCancellation(
    opts.ctx,
    opts.args,
    cancellable.length,
    opts.reason,
    opts.auditAction,
    opts.auditTargetType,
  );
  return cancellable.length;
}
