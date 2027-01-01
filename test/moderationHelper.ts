import { ConvexError } from "convex/values";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { TestSetup } from "./helper";

function failureMessage(error: unknown): string {
  if (error instanceof ConvexError) {
    const data: unknown = error.data;
    if (
      typeof data === "object" &&
      data !== null &&
      "message" in data &&
      typeof data.message === "string"
    ) {
      return data.message;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Run one Workpool moderation action attempt and its terminal onComplete
 * callback without waiting on Workpool retry timers.
 */
export async function runModerationTask(
  ctx: TestSetup,
  taskId: Id<"moderationTasks">,
): Promise<
  | { kind: "success"; returnValue: unknown; error?: never }
  | { kind: "failed"; error: string; errorObject: unknown }
> {
  try {
    const returnValue = await ctx.t.action(
      internal.content.moderationQueue.runModerationAction,
      { taskId },
    );
    await ctx.t.mutation(
      internal.content.moderationQueue.onModerationComplete,
      {
        workId: "test-work" as never,
        context: { taskId },
        result: { kind: "success", returnValue },
      },
    );
    return { kind: "success", returnValue };
  } catch (error) {
    const message = failureMessage(error);
    await ctx.t.mutation(
      internal.content.moderationQueue.onModerationComplete,
      {
        workId: "test-work" as never,
        context: { taskId },
        result: { kind: "failed", error: message },
      },
    );
    return { kind: "failed", error: message, errorObject: error };
  }
}

/** Run only the action attempt (leaves task pending on transient failure). */
export async function runModerationAttempt(
  ctx: TestSetup,
  taskId: Id<"moderationTasks">,
) {
  try {
    const returnValue = await ctx.t.action(
      internal.content.moderationQueue.runModerationAction,
      { taskId },
    );
    return { kind: "success" as const, returnValue };
  } catch (error) {
    return { kind: "failed" as const, error: failureMessage(error) };
  }
}
