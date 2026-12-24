// Phase 4 notify: org-scoped notification templates stored as data, with
// built-in defaults from templateData.ts as fallback. Template management
// is owner/admin (org.update); listing is staff-tier.
// Thin endpoints: authz + args validators; domain logic and table access live
// in service/templates.ts.
import { v } from "convex/values";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  archiveNotificationTemplateForOrg,
  listNotificationTemplatesForOrg,
  upsertNotificationTemplateForOrg,
} from "./service/templates";

export type { NotificationChannel } from "./service/templates";
export { resolveTemplate } from "./service/templates";

const channelArg = v.union(v.literal("email"), v.literal("inApp"));

export const upsertNotificationTemplate = authzMutation({
  args: {
    key: v.string(),
    channel: channelArg,
    subjectTemplate: v.string(),
    bodyTemplate: v.string(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.update");
    return await upsertNotificationTemplateForOrg(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const archiveNotificationTemplate = authzMutation({
  args: { templateId: v.id("notificationTemplates") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.update");
    await archiveNotificationTemplateForOrg(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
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
