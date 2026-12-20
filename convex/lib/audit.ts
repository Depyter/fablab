import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

export async function writeAudit(
  ctx: Pick<MutationCtx, "db">,
  record: {
    organizationId?: Id<"organizations">;
    actorProfileId?: Id<"userProfile">;
    action: string;
    targetType: string;
    targetId: string;
    details?: string;
  },
): Promise<void> {
  await ctx.db.insert("auditEvents", record);
}
