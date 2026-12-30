// Notify preferences service: notificationPreferences ownership.
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

const DEFAULTS = {
  remindersOptOut: false,
  announcementsOptOut: false,
};

export async function getPreferencesFor(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
) {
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

export async function setNotificationPreferencesForUser(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    userProfileId: Id<"userProfile">;
    remindersOptOut: boolean;
    announcementsOptOut: boolean;
  },
) {
  const existing = await ctx.db
    .query("notificationPreferences")
    .withIndex("by_org_user", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("userProfileId", args.userProfileId),
    )
    .first();
  const values = {
    remindersOptOut: args.remindersOptOut,
    announcementsOptOut: args.announcementsOptOut,
  };
  const preferenceId = existing
    ? existing._id
    : await ctx.db.insert("notificationPreferences", {
        organizationId: args.organizationId,
        userProfileId: args.userProfileId,
        ...values,
      });
  if (existing) {
    await ctx.db.patch("notificationPreferences", existing._id, values);
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.userProfileId,
    action: "notificationPreferences.updated",
    targetType: "notificationPreferences",
    targetId: preferenceId,
    details: `remindersOptOut=${args.remindersOptOut} announcementsOptOut=${args.announcementsOptOut}`,
  });
  return values;
}
