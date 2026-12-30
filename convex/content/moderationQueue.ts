// Thin authz/internal/validator endpoints over service/moderationQueue. All
// table access, business rules, lifecycle state, and audits live in the service.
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
  abandonModerationTask as abandonModerationTaskService,
  applyModerationTaskResult as applyModerationTaskResultService,
  applyModerationTaskSkip as applyModerationTaskSkipService,
  claimModerationTask as claimModerationTaskService,
  getDueModerationTasks as getDueModerationTasksService,
  getModerationTask as getModerationTaskService,
  processDueModerationTasks as processDueModerationTasksService,
  processModerationTask as processModerationTaskService,
  purgeModerationTasks as purgeModerationTasksService,
  recordModerationFailure as recordModerationFailureService,
  retryTargetModeration as retryTargetModerationService,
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
export const getDueModerationTasks = internalQuery({
  args: { now: v.number(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => await getDueModerationTasksService(ctx, args),
});
export const claimModerationTask = internalMutation({
  args: {
    taskId: v.id("moderationTasks"),
    now: v.number(),
    leaseMs: v.number(),
  },
  handler: async (ctx, args) => await claimModerationTaskService(ctx, args),
});
export const applyModerationTaskResult = internalMutation({
  args: {
    taskId: v.id("moderationTasks"),
    flagged: v.boolean(),
    categories: v.string(),
    leaseUntil: v.number(),
    bypassed: v.optional(v.boolean()),
    mimeType: v.optional(v.string()),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) =>
    await applyModerationTaskResultService(ctx, args),
});
export const applyModerationTaskSkip = internalMutation({
  args: {
    taskId: v.id("moderationTasks"),
    leaseUntil: v.number(),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => await applyModerationTaskSkipService(ctx, args),
});
export const abandonModerationTask = internalMutation({
  args: {
    taskId: v.id("moderationTasks"),
    leaseUntil: v.number(),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => await abandonModerationTaskService(ctx, args),
});
export const recordModerationFailure = internalMutation({
  args: {
    taskId: v.id("moderationTasks"),
    error: v.string(),
    leaseUntil: v.number(),
    permanent: v.optional(v.boolean()),
    failureCategory: v.optional(v.string()),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => await recordModerationFailureService(ctx, args),
});
export const processModerationTask = internalAction({
  args: { taskId: v.id("moderationTasks") },
  handler: async (ctx, args) => await processModerationTaskService(ctx, args),
});
export const processDueModerationTasks = internalAction({
  args: { limit: v.optional(v.number()), now: v.optional(v.number()) },
  handler: async (ctx, args) =>
    await processDueModerationTasksService(ctx, args),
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
