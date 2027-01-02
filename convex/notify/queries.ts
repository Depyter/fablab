import {
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  getNotificationSettingsForOrg,
  getPreferencesFor,
  listNotificationTemplatesForOrg,
} from "./helpers";

export const getMyNotificationPreferences = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await getPreferencesFor(ctx, org._id, ctx.actor.profile._id);
  },
});

export const getNotificationSettings = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await getNotificationSettingsForOrg(ctx, org._id);
  },
});

export const listNotificationTemplates = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await listNotificationTemplatesForOrg(ctx, org._id);
  },
});
