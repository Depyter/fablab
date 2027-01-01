// Thin authz/internal/validator endpoints over service/moderationQueue.
import { vOnCompleteArgs } from "@convex-dev/workpool";
import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
} from "../_generated/server";
import {
  actorIsPlatformAdmin,
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  getModerationTaskForRun as getModerationTaskForRunService,
  getModerationTask as getModerationTaskService,
  moderationTaskContextValidator,
  onModerationComplete as onModerationCompleteService,
  purgeModerationTasks as purgeModerationTasksService,
  recordModerationAttemptFailure as recordModerationAttemptFailureService,
  retryTargetModeration as retryTargetModerationService,
  runModerationAction as runModerationActionService,
} from "./service/moderationQueue";

export type { ModerationTargetType } from "./service/moderationQueue";
export {
  bookingModerationTexts,
  catalogMaterialModerationTexts,
  catalogResourceModerationTexts,
  commsMessageModerationTexts,
  enqueueTargetModeration,
  eventTypeModerationTexts,
  gatherTargetTexts,
  normalizeModerationTexts,
} from "./service/moderationQueue";

const moderationTargetTypeArg = v.union(
  v.literal("eventType"),
  v.literal("catalogResource"),
  v.literal("catalogMaterial"),
  v.literal("booking"),
  v.literal("commsMessage"),
  v.literal("fileRecord"),
);
export const getModerationTask = internalQuery({
  args: { taskId: v.id("moderationTasks") },
  handler: async (ctx, args) => await getModerationTaskService(ctx, args),
});
export const getModerationTaskForRun = internalQuery({
  args: { taskId: v.id("moderationTasks") },
  handler: async (ctx, args) => await getModerationTaskForRunService(ctx, args),
});
export const recordModerationAttemptFailure = internalMutation({
  args: {
    taskId: v.id("moderationTasks"),
    error: v.string(),
    failureCategory: v.optional(v.string()),
  },
  handler: async (ctx, args) =>
    await recordModerationAttemptFailureService(ctx, args),
});
export const runModerationAction = internalAction({
  args: { taskId: v.id("moderationTasks") },
  handler: async (ctx, args) => await runModerationActionService(ctx, args),
});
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
