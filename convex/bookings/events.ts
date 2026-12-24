// Compatibility wrapper for domain-event emission. Implementation (sequence
// assignment + lane splitting) and `domainEvents` table ownership live in the
// outbox context service; callers keep using this module unchanged.
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { emitDomainEvent as emitDomainEventService } from "../outbox/service";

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
  await emitDomainEventService(ctx, event);
}
