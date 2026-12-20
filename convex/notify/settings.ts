// Phase 4 notify: org notification settings as data (quiet hours, reminder
// offsets). Defaults are used when an org has not configured rows yet.
import { ConvexError, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";

export interface OrgNotificationSettings {
  quietHoursEnabled: boolean;
  quietHoursStartMinute: number;
  quietHoursEndMinute: number;
  reminderOffsetsMinutes: number[];
}

export const DEFAULT_NOTIFICATION_SETTINGS: OrgNotificationSettings = {
  quietHoursEnabled: false,
  quietHoursStartMinute: 22 * 60,
  quietHoursEndMinute: 7 * 60,
  reminderOffsetsMinutes: [60],
};

function isStaffTier(role: string | null): boolean {
  return role === "owner" || role === "admin" || role === "staff";
}

export async function getSettingsOrDefaults(
  ctx: { db: QueryCtx["db"] },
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

function assertMinuteOfDay(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1439) {
    throw new ConvexError(`${field} must be an integer in [0, 1439]`);
  }
}

export const getNotificationSettings = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    if (!isStaffTier(ctx.actor.orgRole)) {
      throw new ConvexError("Forbidden: insufficient-role");
    }
    return getSettingsOrDefaults(ctx, org._id);
  },
});

export const upsertNotificationSettings = authzMutation({
  args: {
    quietHoursEnabled: v.boolean(),
    quietHoursStartMinute: v.number(),
    quietHoursEndMinute: v.number(),
    reminderOffsetsMinutes: v.array(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.update");
    assertMinuteOfDay(args.quietHoursStartMinute, "quietHoursStartMinute");
    assertMinuteOfDay(args.quietHoursEndMinute, "quietHoursEndMinute");
    if (
      args.quietHoursEnabled &&
      args.quietHoursStartMinute === args.quietHoursEndMinute
    ) {
      throw new ConvexError(
        "Quiet hours start and end must differ when enabled",
      );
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
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .first();
    const values = {
      quietHoursEnabled: args.quietHoursEnabled,
      quietHoursStartMinute: args.quietHoursStartMinute,
      quietHoursEndMinute: args.quietHoursEndMinute,
      reminderOffsetsMinutes,
      updatedBy: ctx.actor.profile._id,
    };
    if (existing) {
      await ctx.db.patch("notificationSettings", existing._id, values);
    } else {
      await ctx.db.insert("notificationSettings", {
        organizationId: org._id,
        ...values,
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "notificationSettings.updated",
      targetType: "notificationSettings",
      targetId: org._id,
      details: `quiet=${args.quietHoursEnabled} offsets=${reminderOffsetsMinutes.join(",")}`,
    });
    return {
      quietHoursEnabled: args.quietHoursEnabled,
      quietHoursStartMinute: args.quietHoursStartMinute,
      quietHoursEndMinute: args.quietHoursEndMinute,
      reminderOffsetsMinutes,
    };
  },
});
