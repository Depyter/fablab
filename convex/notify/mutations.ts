import { vOnEmailEventArgs } from "@convex-dev/resend";
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  archiveNotificationTemplateForOrg,
  continueCancelNotificationsForAggregate as continueCancelNotificationsForAggregateService,
  continueCancelRemindersForAggregate as continueCancelRemindersForAggregateService,
  fireReminder as fireReminderService,
  processEmailEvent,
  sendAnnouncementForOrg,
  sendScheduledNotification as sendScheduledNotificationService,
  setNotificationPreferencesForUser,
  upsertNotificationSettingsForOrg,
  upsertNotificationTemplateForOrg,
} from "./helpers";

const channelArg = v.union(v.literal("email"), v.literal("inApp"));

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

export const handleEmailEvent = internalMutation({
  args: vOnEmailEventArgs,
  handler: async (ctx, args) => await processEmailEvent(ctx, args),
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

export const continueCancelNotificationsForAggregate = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    aggregateType: v.string(),
    aggregateId: v.string(),
    reason: v.string(),
  },
  handler: async (ctx, args) =>
    await continueCancelNotificationsForAggregateService(ctx, args),
});

export const sendScheduledNotification = internalMutation({
  args: {
    notificationId: v.id("notifications"),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) =>
    await sendScheduledNotificationService(ctx, args),
});

export const continueCancelRemindersForAggregate = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    aggregateType: v.string(),
    aggregateId: v.string(),
    reason: v.string(),
  },
  handler: async (ctx, args) =>
    await continueCancelRemindersForAggregateService(ctx, args),
});

export const fireReminder = internalMutation({
  args: {
    reminderId: v.id("reminders"),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => await fireReminderService(ctx, args),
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
