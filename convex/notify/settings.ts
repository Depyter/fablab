// Notify org settings endpoints (thin wrappers over service).
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  continueQuietDeferredRecompute as continueQuietDeferredRecomputeService,
  getNotificationSettingsForOrg,
  upsertNotificationSettingsForOrg,
} from "./service/settings";

export {
  DEFAULT_NOTIFICATION_SETTINGS,
  getNotificationSettingsForOrg as getSettingsOrDefaults,
} from "./service/settings";

export const getNotificationSettings = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await getNotificationSettingsForOrg(ctx, org._id);
  },
});

export const continueQuietDeferredRecompute = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    cursor: v.string(),
    generation: v.optional(v.number()),
  },
  handler: async (ctx, args) =>
    await continueQuietDeferredRecomputeService(ctx, args),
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
    return await upsertNotificationSettingsForOrg(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});
