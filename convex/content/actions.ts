import { v } from "convex/values";
import { internalAction } from "../_generated/server";
import { runModerationAction as runModerationActionService } from "./helpers";

export const runModerationAction = internalAction({
  args: { taskId: v.id("moderationTasks") },
  handler: async (ctx, args) => await runModerationActionService(ctx, args),
});
