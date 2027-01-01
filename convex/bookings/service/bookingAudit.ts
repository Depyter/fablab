// Shared bookings-domain audit helper (fields stay identical).
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
export async function writeBookingAudit(
  ctx: Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile"> | undefined,
  action: string,
  targetType: string,
  targetId: string,
  details: string,
): Promise<Id<"auditEvents">> {
  return await writeAudit(ctx, {
    organizationId,
    ...(actorProfileId !== undefined ? { actorProfileId } : {}),
    action,
    targetType,
    targetId,
    details,
  });
}
