// Shared bookings-domain audit and outbox helpers (fields stay identical).
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import { emitDomainEvent } from "../../outbox/service";
export async function writeBookingAudit(
  ctx: Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile"> | undefined,
  action: string,
  targetType: string,
  targetId: string,
  details: string,
): Promise<void> {
  await writeAudit(ctx, {
    organizationId,
    ...(actorProfileId !== undefined ? { actorProfileId } : {}),
    action,
    targetType,
    targetId,
    details,
  });
}
export async function emitBookingEvent(
  ctx: Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  bookingId: Id<"bookings">,
  eventType: string,
  payload: unknown,
  snapshot?: string,
): Promise<void> {
  await emitDomainEvent(ctx, {
    organizationId,
    aggregateType: "booking",
    aggregateId: bookingId,
    eventType,
    payload,
    ...(snapshot !== undefined ? { snapshot } : {}),
  });
}
