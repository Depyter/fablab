// Notify settings service: notificationSettings ownership.
import { ConvexError } from "convex/values";
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";

type SettingsDbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type SettingsWriteCtx = Pick<MutationCtx, "db">;

export const DEFAULT_NOTIFICATION_SETTINGS = {
  quietHoursEnabled: false,
  quietHoursStartMinute: 22 * 60,
  quietHoursEndMinute: 7 * 60,
  reminderOffsetsMinutes: [60],
};

function assertMinuteOfDay(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1439) {
    throw new ConvexError(`${field} must be an integer in [0, 1439]`);
  }
}

async function findSettingsRow(
  ctx: SettingsDbCtx,
  organizationId: Id<"organizations">,
) {
  return await ctx.db
    .query("notificationSettings")
    .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
    .first();
}

export async function getNotificationSettingsForOrg(
  ctx: SettingsDbCtx,
  organizationId: Id<"organizations">,
) {
  const row = await findSettingsRow(ctx, organizationId);
  if (!row) {
    return {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      reminderOffsetsMinutes: [
        ...DEFAULT_NOTIFICATION_SETTINGS.reminderOffsetsMinutes,
      ],
    };
  }
  return {
    quietHoursEnabled: row.quietHoursEnabled,
    quietHoursStartMinute: row.quietHoursStartMinute,
    quietHoursEndMinute: row.quietHoursEndMinute,
    reminderOffsetsMinutes: row.reminderOffsetsMinutes,
  };
}

function normalizeReminderOffsets(offsets: ReadonlyArray<number>): number[] {
  if (offsets.length > 10) {
    throw new ConvexError("At most 10 reminder offsets are supported");
  }
  const seen = new Set<number>();
  for (const offset of offsets) {
    if (!Number.isSafeInteger(offset) || offset < 1 || offset > 7 * 24 * 60) {
      throw new ConvexError(
        "reminderOffsetsMinutes entries must be positive integers in [1, 10080]",
      );
    }
    if (seen.has(offset)) {
      throw new ConvexError("reminderOffsetsMinutes contains duplicates");
    }
    seen.add(offset);
  }
  return [...offsets].sort((a, b) => a - b);
}

export async function upsertNotificationSettingsForOrg(
  ctx: SettingsWriteCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    quietHoursEnabled: boolean;
    quietHoursStartMinute: number;
    quietHoursEndMinute: number;
    reminderOffsetsMinutes: number[];
  },
) {
  assertMinuteOfDay(args.quietHoursStartMinute, "quietHoursStartMinute");
  assertMinuteOfDay(args.quietHoursEndMinute, "quietHoursEndMinute");
  if (
    args.quietHoursEnabled &&
    args.quietHoursStartMinute === args.quietHoursEndMinute
  ) {
    throw new ConvexError("Quiet hours start and end must differ when enabled");
  }
  const reminderOffsetsMinutes = normalizeReminderOffsets(
    args.reminderOffsetsMinutes,
  );
  const existing = await findSettingsRow(ctx, args.organizationId);
  const values = {
    quietHoursEnabled: args.quietHoursEnabled,
    quietHoursStartMinute: args.quietHoursStartMinute,
    quietHoursEndMinute: args.quietHoursEndMinute,
    reminderOffsetsMinutes,
    updatedBy: args.actorProfileId,
  };
  if (existing) {
    await ctx.db.patch("notificationSettings", existing._id, values);
  } else {
    await ctx.db.insert("notificationSettings", {
      organizationId: args.organizationId,
      ...values,
    });
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "notificationSettings.updated",
    targetType: "notificationSettings",
    targetId: args.organizationId,
    details: `quiet=${args.quietHoursEnabled} offsets=${reminderOffsetsMinutes.join(",")}`,
  });
  return {
    quietHoursEnabled: args.quietHoursEnabled,
    quietHoursStartMinute: args.quietHoursStartMinute,
    quietHoursEndMinute: args.quietHoursEndMinute,
    reminderOffsetsMinutes,
  };
}
