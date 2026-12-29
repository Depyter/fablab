import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { truncateUtf16SafeWithSuffix } from "./text";

const MAX_AUDIT_ACTION_LENGTH = 128;
const MAX_AUDIT_TARGET_TYPE_LENGTH = 64;
const MAX_AUDIT_TARGET_ID_LENGTH = 256;
const MAX_AUDIT_DETAILS_LENGTH = 2_000;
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
): Promise<void> {
  await ctx.db.insert("auditEvents", {
    ...(record.organizationId !== undefined
      ? { organizationId: record.organizationId }
      : {}),
    ...(record.actorProfileId !== undefined
      ? { actorProfileId: record.actorProfileId }
      : {}),
    action: boundAuditField(record.action, MAX_AUDIT_ACTION_LENGTH),
    targetType: boundAuditField(
      record.targetType,
      MAX_AUDIT_TARGET_TYPE_LENGTH,
    ),
    targetId: boundAuditField(record.targetId, MAX_AUDIT_TARGET_ID_LENGTH),
    ...(record.details !== undefined
      ? { details: boundAuditField(record.details, MAX_AUDIT_DETAILS_LENGTH) }
      : {}),
  });
}
