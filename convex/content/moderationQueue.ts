// Phase 7 text moderation queue endpoints: thin authz/internal/args-validator
// wrappers over the content moderationQueue service. All table access and
// business rules (bounds, target adapters, leases, retry/backoff/dead-letter,
// supersede, purge, audits, provider calls) live in service/moderationQueue.ts.
// Targets are marked pending transactionally alongside content mutations and
// public views fail closed until a worker marks them clean. Missing provider
// keys fail closed (task retries then terminal failed); only the explicit
// ALLOW_UNMODERATED_TEXT=true flag bypasses text moderation. ALLOW_UNMODERATED_FILES
// is a separate file-gateway flag and never bypasses text moderation.
import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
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
  type ClaimModerationTaskResult,
  claimModerationTask as claimModerationTaskService,
  getDueModerationTasks as getDueModerationTasksService,
  getModerationTask as getModerationTaskService,
  type ModerationTaskProcessResult,
  type ModerationTaskStatus,
  type ProcessDueModerationTasksResult,
  processDueModerationTasks as processDueModerationTasksService,
  processModerationTask as processModerationTaskService,
  purgeModerationTasks as purgeModerationTasksService,
  type RetryTargetModerationResult,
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
  handler: async (ctx, args): Promise<Doc<"moderationTasks"> | null> => {
    return await getModerationTaskService(ctx, args);
  },
});

export const getDueModerationTasks = internalQuery({
  args: { now: v.number(), limit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<Array<Doc<"moderationTasks">>> => {
    return await getDueModerationTasksService(ctx, args);
  },
});

export const claimModerationTask = internalMutation({
  args: {
    taskId: v.id("moderationTasks"),
    now: v.number(),
    leaseMs: v.number(),
  },
  handler: async (ctx, args): Promise<ClaimModerationTaskResult> => {
    return await claimModerationTaskService(ctx, args);
  },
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
  handler: async (ctx, args): Promise<{ applied: boolean }> => {
    return await applyModerationTaskResultService(ctx, args);
  },
});

export const applyModerationTaskSkip = internalMutation({
  args: {
    taskId: v.id("moderationTasks"),
    leaseUntil: v.number(),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ applied: boolean }> => {
    return await applyModerationTaskSkipService(ctx, args);
  },
});

export const abandonModerationTask = internalMutation({
  args: {
    taskId: v.id("moderationTasks"),
    leaseUntil: v.number(),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ abandoned: boolean }> => {
    return await abandonModerationTaskService(ctx, args);
  },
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
  handler: async (
    ctx,
    args,
  ): Promise<{ attempts: number; status: ModerationTaskStatus }> => {
    return await recordModerationFailureService(ctx, args);
  },
});

export const processModerationTask = internalAction({
  args: { taskId: v.id("moderationTasks") },
  handler: async (ctx, args): Promise<ModerationTaskProcessResult> => {
    return await processModerationTaskService(ctx, args);
  },
});

export const processDueModerationTasks = internalAction({
  args: { limit: v.optional(v.number()), now: v.optional(v.number()) },
  handler: async (ctx, args): Promise<ProcessDueModerationTasksResult> => {
    return await processDueModerationTasksService(ctx, args);
  },
});

export const retryTargetModeration = authzMutation({
  rateLimit: "retryTargetModeration",
  args: {
    targetType: moderationTargetTypeArg,
    targetId: v.string(),
  },
  handler: async (ctx, args): Promise<RetryTargetModerationResult> => {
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
  handler: async (ctx, args): Promise<{ deleted: number }> => {
    return await purgeModerationTasksService(ctx, args);
  },
});
