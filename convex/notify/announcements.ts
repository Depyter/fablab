// Notify occurrence announcements endpoint (thin wrapper over service).
import { v } from "convex/values";
import {
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { sendAnnouncementForOrg } from "./service/announcements";

export const sendAnnouncement = authzMutation({
  rateLimit: "sendAnnouncement",
  args: {
    occurrenceId: v.id("occurrences"),
    title: v.string(),
    message: v.string(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await sendAnnouncementForOrg(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
      actorProfileId: ctx.actor.profile._id,
      title: args.title,
      message: args.message,
    });
  },
});
