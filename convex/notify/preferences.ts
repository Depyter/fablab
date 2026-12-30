// Notify opt-out center endpoints (thin wrappers over service).
import { v } from "convex/values";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  getPreferencesFor,
  setNotificationPreferencesForUser,
} from "./service/preferences";

export { getPreferencesFor } from "./service/preferences";

export const getMyNotificationPreferences = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await getPreferencesFor(ctx, org._id, ctx.actor.profile._id);
  },
});

export const setMyNotificationPreferences = authzMutation({
  rateLimit: "setMyNotificationPreferences",
  args: {
    remindersOptOut: v.boolean(),
    announcementsOptOut: v.boolean(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await setNotificationPreferencesForUser(ctx, {
      organizationId: org._id,
      userProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});
