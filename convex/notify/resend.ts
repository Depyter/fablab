// Resend component client for rebuilt notify delivery.
// sendEmail resolves with an id only after the component accepts/enqueues the
// message for provider delivery/retries; notificationDeliveries records that
// acceptance (provider "resend"), not provider-side delivery confirmation.
import { type EmailEvent, type EmailId, Resend } from "@convex-dev/resend";
import { makeFunctionReference } from "convex/server";
import { components } from "../_generated/api";

// Reference the internal handler without importing generated `internal`, which
// would create a TypeScript cycle through api.d.ts -> resend.ts.
const handleEmailEvent = makeFunctionReference<
  "mutation",
  { id: EmailId; event: EmailEvent },
  { updated: number; ignored?: boolean; providerStatus?: string }
>("notify/emailEvents:handleEmailEvent");

// Build a client from the current environment. The webhook route calls this
// per request so secret rotation takes effect without reloading the isolate.
export function createResendClient(): Resend {
  const isTestMode =
    typeof process !== "undefined" && process.env.RESEND_TEST_MODE === "true";
  return new Resend(components.resend, {
    testMode: isTestMode,
    webhookSecret: process.env.RESEND_WEBHOOK_SECRET ?? "",
    ...(isTestMode
      ? { apiKey: process.env.RESEND_API_KEY ?? "test-api-key" }
      : {}),
    // Delivery-event webhook callback: mirrors Resend's sent/delivered/bounced/
    // failed/complained statuses onto notificationDeliveries.
    onEmailEvent: handleEmailEvent,
  });
}

// Module-scoped client used by the notification queue.
export const resend: Resend = createResendClient();
