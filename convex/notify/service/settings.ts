// Phase 4 notify settings domain service: owns notificationSettings table
// access and business rules (defaults, quiet-hours/reminder-offset validation,
// sorted upsert, and audit). Convex endpoints in ../settings.ts stay thin
// authz/validator wrappers over these functions; other domains should call the
// exported query/upsert helpers instead of reading or writing the
// notificationSettings table directly.
import { ConvexError } from "convex/values";
import { internal } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import {
  type RecomputeQuietDeferredNotificationsForOrgResult,
  recomputeQuietDeferredNotificationsForOrg,
} from "./queue";

type SettingsDbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type SettingsWriteCtx = Pick<MutationCtx, "db"> &
  Partial<Pick<MutationCtx, "scheduler">>;

/** Org notification settings DTO (quiet hours + reminder offsets). */
export interface OrgNotificationSettings {
  quietHoursEnabled: boolean;
  quietHoursStartMinute: number;
  quietHoursEndMinute: number;
  reminderOffsetsMinutes: number[];
}

/**
 * Default org notification settings used when an org has no
 * `notificationSettings` row yet: quiet hours disabled, 22:00–07:00 window,
 * and a single 60-minute reminder offset.
 */
export const DEFAULT_NOTIFICATION_SETTINGS: OrgNotificationSettings = {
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

/**
 * Return the notification settings for an organization, falling back to a
 * defensive copy of `DEFAULT_NOTIFICATION_SETTINGS` when no row exists yet.
 */
export async function getNotificationSettingsForOrg(
  ctx: SettingsDbCtx,
  organizationId: Id<"organizations">,
): Promise<OrgNotificationSettings> {
  const row = await ctx.db
    .query("notificationSettings")
    .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
    .first();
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

/**
 * Run a quiet-hours recompute pass and, when the bounded batch scan is
 * truncated, schedule a continuation mutation with its pagination cursor.
 */
export async function continueQuietDeferredRecompute(
  ctx: SettingsWriteCtx,
  args: {
    organizationId: Id<"organizations">;
    cursor?: string;
    generation?: number;
  },
): Promise<RecomputeQuietDeferredNotificationsForOrgResult> {
  if (args.generation !== undefined) {
    const current = await ctx.db
      .query("notificationSettings")
      .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
      .first();
    if ((current?.quietRecomputeGeneration ?? 0) !== args.generation) {
      return { scanned: 0, pulledEarlier: 0, truncated: false };
    }
  }
  const result = await recomputeQuietDeferredNotificationsForOrg(ctx, {
    organizationId: args.organizationId,
    ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
  });
  if (
    result.truncated &&
    result.nextCursor !== undefined &&
    ctx.scheduler !== undefined
  ) {
    await ctx.scheduler.runAfter(
      0,
      internal.notify.settings.continueQuietDeferredRecompute,
      {
        organizationId: args.organizationId,
        cursor: result.nextCursor,
        ...(args.generation !== undefined
          ? { generation: args.generation }
          : {}),
      },
    );
  }
  return result;
}

/** Arguments for `upsertNotificationSettingsForOrg`. */
export interface UpsertNotificationSettingsForOrgArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  quietHoursEnabled: boolean;
  quietHoursStartMinute: number;
  quietHoursEndMinute: number;
  reminderOffsetsMinutes: number[];
}

/**
 * Validate and upsert an organization's notification settings: minute-of-day
 * bounds, quiet-hours window differ when enabled, at most 10 unique positive
 * reminder offsets in [1, 10080] sorted ascending, one row per org, and a
 * `notificationSettings.updated` audit row. Returns the persisted settings
 * DTO (with sorted reminder offsets).
 */
export async function upsertNotificationSettingsForOrg(
  ctx: SettingsWriteCtx,
  args: UpsertNotificationSettingsForOrgArgs,
): Promise<OrgNotificationSettings> {
  assertMinuteOfDay(args.quietHoursStartMinute, "quietHoursStartMinute");
  assertMinuteOfDay(args.quietHoursEndMinute, "quietHoursEndMinute");
  if (
    args.quietHoursEnabled &&
    args.quietHoursStartMinute === args.quietHoursEndMinute
  ) {
    throw new ConvexError("Quiet hours start and end must differ when enabled");
  }
  if (args.reminderOffsetsMinutes.length > 10) {
    throw new ConvexError("At most 10 reminder offsets are supported");
  }
  const seen = new Set<number>();
  for (const offset of args.reminderOffsetsMinutes) {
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
  const reminderOffsetsMinutes = [...args.reminderOffsetsMinutes].sort(
    (a, b) => a - b,
  );
  const existing = await ctx.db
    .query("notificationSettings")
    .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
    .first();
  const previousQuiet = existing ?? DEFAULT_NOTIFICATION_SETTINGS;
  const quietChanged =
    previousQuiet.quietHoursEnabled !== args.quietHoursEnabled ||
    previousQuiet.quietHoursStartMinute !== args.quietHoursStartMinute ||
    previousQuiet.quietHoursEndMinute !== args.quietHoursEndMinute;
  const quietRecomputeGeneration =
    (existing?.quietRecomputeGeneration ?? 0) + (quietChanged ? 1 : 0);
  const values = {
    quietHoursEnabled: args.quietHoursEnabled,
    quietHoursStartMinute: args.quietHoursStartMinute,
    quietHoursEndMinute: args.quietHoursEndMinute,
    reminderOffsetsMinutes,
    quietRecomputeGeneration,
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
  // L7 retroactivity: when quiet-hours fields changed (vs the prior row,
  // or the defaults when no row existed), pull already-deferred pending
  // notifications earlier under the new window. Tightened windows leave
  // rows unchanged (patch-only-if-earlier); the delivery recheck still
  // defers at send time. The generation bump makes any older scheduled
  // continuation chain exit without scanning.
  if (quietChanged) {
    await continueQuietDeferredRecompute(ctx, {
      organizationId: args.organizationId,
      generation: quietRecomputeGeneration,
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
