// Phase 6 notify: per-user, per-organization notification opt-out center.
// Defaults are all opt-in (false/false) when no row exists.
import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";

export interface NotificationPreferencesValue {
  remindersOptOut: boolean;
  announcementsOptOut: boolean;
}

const DEFAULTS: NotificationPreferencesValue = {
  remindersOptOut: false,
  announcementsOptOut: false,
};

export async function getPreferencesFor(
  ctx: { db: QueryCtx["db"] },
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
): Promise<NotificationPreferencesValue> {
  const row = await ctx.db
    .query("notificationPreferences")
    .withIndex("by_org_user", (q) =>
      q.eq("organizationId", organizationId).eq("userProfileId", userProfileId),
    )
    .first();
  if (!row) return { ...DEFAULTS };
  return {
    remindersOptOut: row.remindersOptOut,
    announcementsOptOut: row.announcementsOptOut,
  };
}

export const getMyNotificationPreferences = authzQuery({
  args: {},
  handler: async (ctx): Promise<NotificationPreferencesValue> => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return getPreferencesFor(ctx, org._id, ctx.actor.profile._id);
  },
});

export const setMyNotificationPreferences = authzMutation({
  rateLimit: "setMyNotificationPreferences",
  args: {
    remindersOptOut: v.boolean(),
    announcementsOptOut: v.boolean(),
  },
  handler: async (ctx, args): Promise<NotificationPreferencesValue> => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const existing = await ctx.db
      .query("notificationPreferences")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", org._id)
          .eq("userProfileId", ctx.actor.profile._id),
      )
      .first();
    let preferenceId: Id<"notificationPreferences">;
    if (existing) {
      preferenceId = existing._id;
      await ctx.db.patch("notificationPreferences", existing._id, {
        remindersOptOut: args.remindersOptOut,
        announcementsOptOut: args.announcementsOptOut,
      });
    } else {
      preferenceId = await ctx.db.insert("notificationPreferences", {
        organizationId: org._id,
        userProfileId: ctx.actor.profile._id,
        remindersOptOut: args.remindersOptOut,
        announcementsOptOut: args.announcementsOptOut,
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "notificationPreferences.updated",
      targetType: "notificationPreferences",
      targetId: preferenceId,
      details: `remindersOptOut=${args.remindersOptOut} announcementsOptOut=${args.announcementsOptOut}`,
    });
    return {
      remindersOptOut: args.remindersOptOut,
      announcementsOptOut: args.announcementsOptOut,
    };
  },
});
