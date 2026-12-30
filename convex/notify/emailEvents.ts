// Resend delivery-event webhook handler (thin wrapper over service/emailEvents).
import { vOnEmailEventArgs } from "@convex-dev/resend";
import { internalMutation } from "../_generated/server";
import { processEmailEvent } from "./service/emailEvents";

export const handleEmailEvent = internalMutation({
  args: vOnEmailEventArgs,
  handler: async (ctx, args) => await processEmailEvent(ctx, args),
});
