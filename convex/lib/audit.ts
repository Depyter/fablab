import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { truncateUtf16SafeWithSuffix } from "./text";

const MAX_ACTION = 128;
const MAX_TARGET_TYPE = 64;
const MAX_TARGET_ID = 256;
const MAX_DETAILS = 2_000;
const TRUNCATION_SUFFIX = "...[truncated]";

function boundAuditField(value: string, maxLength: number): string {
  return truncateUtf16SafeWithSuffix(value, maxLength, TRUNCATION_SUFFIX);
}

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
): Promise<Id<"auditEvents">> {
  return await ctx.db.insert("auditEvents", {
    ...(record.organizationId !== undefined
      ? { organizationId: record.organizationId }
      : {}),
    ...(record.actorProfileId !== undefined
      ? { actorProfileId: record.actorProfileId }
      : {}),
    action: boundAuditField(record.action, MAX_ACTION),
    targetType: boundAuditField(record.targetType, MAX_TARGET_TYPE),
    targetId: boundAuditField(record.targetId, MAX_TARGET_ID),
    ...(record.details !== undefined
      ? { details: boundAuditField(record.details, MAX_DETAILS) }
      : {}),
  });
}

export async function listAuditEventsForOrgTarget(
  ctx: Pick<QueryCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    targetType: string;
    targetId: string;
    limit: number;
  },
) {
  return await ctx.db
    .query("auditEvents")
    .withIndex("by_org_target", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("targetType", args.targetType)
        .eq("targetId", args.targetId),
    )
    .order("desc")
    .take(args.limit);
}
