// Resend delivery-event webhook handler. The Resend component calls this
// internal mutation for every verified email webhook event; it mirrors the
// provider status onto notificationDeliveries and audits failure-class events.
// Thin internal wrapper: args validator + service call; domain logic and table
// access live in service/emailEvents.ts.
import { vOnEmailEventArgs } from "@convex-dev/resend";
import { internalMutation } from "../_generated/server";
import { processEmailEvent } from "./service/emailEvents";

export type {
  ProcessEmailEventArgs,
  ProcessEmailEventResult,
} from "./service/emailEvents";

export const handleEmailEvent = internalMutation({
  args: vOnEmailEventArgs,
  handler: async (ctx, args) => {
    return await processEmailEvent(ctx, args);
  },
});
