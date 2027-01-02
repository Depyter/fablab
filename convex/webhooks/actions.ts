import { v } from "convex/values";
import { internalAction } from "../_generated/server";
import { runWebhookDelivery as runWebhookDeliveryService } from "./helpers";

export const runWebhookDelivery = internalAction({
  args: { deliveryId: v.id("webhookDeliveries") },
  handler: async (ctx, args) => await runWebhookDeliveryService(ctx, args),
});
