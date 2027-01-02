import { vOnCompleteArgs } from "@convex-dev/workpool";
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
  actorIsPlatformAdmin,
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  moderationTaskContextValidator,
  onModerationComplete as onModerationCompleteService,
  purgeModerationTasks as purgeModerationTasksService,
  retryTargetModeration as retryTargetModerationService,
} from "./helpers";

const moderationTargetTypeArg = v.union(
  v.literal("eventType"),
  v.literal("catalogResource"),
  v.literal("catalogMaterial"),
  v.literal("booking"),
  v.literal("commsMessage"),
  v.literal("fileRecord"),
);

export const onModerationComplete = internalMutation({
  args: vOnCompleteArgs(moderationTaskContextValidator),
  handler: async (ctx, args) => await onModerationCompleteService(ctx, args),
});

export const retryTargetModeration = authzMutation({
  rateLimit: "retryTargetModeration",
  args: {
    targetType: moderationTargetTypeArg,
    targetId: v.string(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    if (!actorIsPlatformAdmin(ctx.actor)) {
      requirePolicy(ctx.actor, "session.manage");
    }
    return await retryTargetModerationService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const purgeModerationTasks = internalMutation({
  args: { maxAgeMs: v.number(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => await purgeModerationTasksService(ctx, args),
});
