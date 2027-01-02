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

/** Run one Workpool webhook action attempt without its terminal callback. */
export async function runWebhookAttempt(
  ctx: TestSetup,
  deliveryId: Id<"webhookDeliveries">,
) {
  try {
    const returnValue = await ctx.t.action(
      internal.webhooks.actions.runWebhookDelivery,
      { deliveryId },
    );
    return { kind: "success" as const, returnValue };
  } catch (error) {
    return { kind: "failed" as const, error: failureMessage(error) };
  }
}

/** Run one Workpool action attempt and its terminal onComplete callback. */
export async function runWebhookJob(
  ctx: TestSetup,
  deliveryId: Id<"webhookDeliveries">,
) {
  try {
    const returnValue = await ctx.t.action(
      internal.webhooks.actions.runWebhookDelivery,
      { deliveryId },
    );
    await ctx.t.mutation(
      internal.webhooks.mutations.onWebhookDeliveryComplete,
      {
        workId: "test-work" as never,
        context: { deliveryId },
        result: { kind: "success", returnValue },
      },
    );
    return { kind: "success" as const, returnValue };
  } catch (error) {
    const message = failureMessage(error);
    await ctx.t.mutation(
      internal.webhooks.mutations.onWebhookDeliveryComplete,
      {
        workId: "test-work" as never,
        context: { deliveryId },
        result: { kind: "failed", error: message },
      },
    );
    return { kind: "failed" as const, error: message };
  }
}
