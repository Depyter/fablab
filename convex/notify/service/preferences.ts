// Phase 6 notify preferences domain service: owns `notificationPreferences`
// table access and business rules (per-user, per-organization opt-out center,
// opt-in defaults when no row exists, upsert keeping one row per org/user, and
// audit). Convex endpoints in ../preferences.ts stay thin authz/validator
// wrappers over these functions; other domains should call `getPreferencesFor`
// instead of reading the preferences table directly.
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

/** Per-user, per-organization notification opt-out flags (default all opt-in). */
export interface NotificationPreferencesValue {
  remindersOptOut: boolean;
  announcementsOptOut: boolean;
}

const DEFAULTS: NotificationPreferencesValue = {
  remindersOptOut: false,
  announcementsOptOut: false,
};

/**
 * Read a user's notification preferences in an organization via the
 * `by_org_user` index, returning a defensive copy of the all-opt-in defaults
 * (`remindersOptOut: false`, `announcementsOptOut: false`) when no row exists.
 * Cross-domain callers should use this helper instead of reading
 * `notificationPreferences` directly.
 */
export async function getPreferencesFor(
  ctx: DbCtx,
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

/** Arguments for upserting a user's notification preferences in an organization. */
export interface SetNotificationPreferencesForUserArgs {
  organizationId: Id<"organizations">;
  userProfileId: Id<"userProfile">;
  remindersOptOut: boolean;
  announcementsOptOut: boolean;
}

/**
 * Upsert the caller's notification preferences for one organization: patches
 * the existing `by_org_user` row when present or inserts one otherwise (one
 * row per org/user), writes the `notificationPreferences.updated` audit row
 * with the persisted preference row id as target and both flag values in the
 * details, and returns the persisted opt-out flags.
 */
export async function setNotificationPreferencesForUser(
  ctx: Pick<MutationCtx, "db">,
  args: SetNotificationPreferencesForUserArgs,
): Promise<NotificationPreferencesValue> {
  const existing = await ctx.db
    .query("notificationPreferences")
    .withIndex("by_org_user", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("userProfileId", args.userProfileId),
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
      organizationId: args.organizationId,
      userProfileId: args.userProfileId,
      remindersOptOut: args.remindersOptOut,
      announcementsOptOut: args.announcementsOptOut,
    });
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.userProfileId,
    action: "notificationPreferences.updated",
    targetType: "notificationPreferences",
    targetId: preferenceId,
    details: `remindersOptOut=${args.remindersOptOut} announcementsOptOut=${args.announcementsOptOut}`,
  });
  return {
    remindersOptOut: args.remindersOptOut,
    announcementsOptOut: args.announcementsOptOut,
  };
}
