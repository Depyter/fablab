// Domain-event outbox emitter. Kept in its own module so lifecycle helpers can
// emit events without a circular import through outbox.ts (which imports the
// lifecycle engine for occurrence-cancellation cascades).
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

export async function emitDomainEvent(
  ctx: Pick<MutationCtx, "db">,
  event: {
    organizationId?: Id<"organizations">;
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    payload: unknown;
    snapshot?: string;
  },
): Promise<void> {
  await ctx.db.insert("domainEvents", {
    organizationId: event.organizationId,
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    eventType: event.eventType,
    payload: JSON.stringify(event.payload),
    ...(event.snapshot !== undefined ? { snapshot: event.snapshot } : {}),
    consumedAt: 0,
    attempts: 0,
    nextAttemptAt: 0,
  });
}
