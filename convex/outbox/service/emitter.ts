// Outbox emitter: sole writer of `domainEvents` rows.
//
// Assigns the next per-aggregate sequence through `by_aggregate_sequence`
// (legacy rows missing sequence count as 0) and writes one row per lane from
// `lanesForEventType`. Mixed events are lane-split into rows sharing the same
// sequence so state projection and best-effort effects can fail independently.
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { lanesForEventType } from "./lanes";

const OUTBOX_WAKEUP_DELAY_MS = 1_000;

/** Input accepted by `emitDomainEvent`. */
export interface EmitDomainEventInput {
  organizationId?: Id<"organizations">;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: unknown;
  snapshot?: string;
}

async function nextAggregateSequence(
  ctx: Pick<MutationCtx, "db">,
  aggregateType: string,
  aggregateId: string,
): Promise<number> {
  const latest = await ctx.db
    .query("domainEvents")
    .withIndex("by_aggregate_sequence", (q) =>
      q.eq("aggregateType", aggregateType).eq("aggregateId", aggregateId),
    )
    .order("desc")
    .take(1);
  const highest = latest[0]?.sequence ?? 0;
  return highest + 1;
}

/**
 * Emit a domain event transactionally, assigning the next aggregate sequence
 * and writing the event's lane row(s). Legacy rows without `sequence` are
 * treated as sequence 0 so the next emitted version starts at 1.
 */
export async function emitDomainEvent(
  ctx: Pick<MutationCtx, "db"> & Partial<Pick<MutationCtx, "scheduler">>,
  event: EmitDomainEventInput,
): Promise<void> {
  const payload = JSON.stringify(event.payload);
  const sequence = await nextAggregateSequence(
    ctx,
    event.aggregateType,
    event.aggregateId,
  );
  for (const lane of lanesForEventType(event.eventType)) {
    await ctx.db.insert("domainEvents", {
      organizationId: event.organizationId,
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
      eventType: event.eventType,
      payload,
      ...(event.snapshot !== undefined ? { snapshot: event.snapshot } : {}),
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
      sequence,
      lane,
    });
  }
  if (ctx.scheduler) {
    await ctx.scheduler.runAfter(
      OUTBOX_WAKEUP_DELAY_MS,
      internal.bookings.outbox.processDomainEvents,
      {},
    );
  }
}
