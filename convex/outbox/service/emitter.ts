// Outbox emitter: sole writer of `domainEvents` rows.
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { lanesForEventType } from "./lanes";
import { scheduleOutboxWakeup } from "./runtime";

/** Emit a domain event with the next per-aggregate sequence into its lanes. */
export async function emitDomainEvent(
  ctx: Pick<MutationCtx, "db"> & Partial<Pick<MutationCtx, "scheduler">>,
  event: {
    organizationId?: Id<"organizations">;
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    payload: unknown;
    snapshot?: string;
  },
): Promise<void> {
  const payload = JSON.stringify(event.payload);
  const latest = await ctx.db
    .query("domainEvents")
    .withIndex("by_aggregate_sequence", (q) =>
      q
        .eq("aggregateType", event.aggregateType)
        .eq("aggregateId", event.aggregateId),
    )
    .order("desc")
    .take(1);
  const sequence = (latest[0]?.sequence ?? 0) + 1;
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
  await scheduleOutboxWakeup(ctx);
}
