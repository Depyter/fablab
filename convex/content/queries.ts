import { v } from "convex/values";
import { internalQuery } from "../_generated/server";
import {
  getModerationTaskForRun as getModerationTaskForRunService,
  getModerationTask as getModerationTaskService,
} from "./helpers";

export const getModerationTask = internalQuery({
  args: { taskId: v.id("moderationTasks") },
  handler: async (ctx, args) => await getModerationTaskService(ctx, args),
});

export const getModerationTaskForRun = internalQuery({
  args: { taskId: v.id("moderationTasks") },
  handler: async (ctx, args) => await getModerationTaskForRunService(ctx, args),
});
