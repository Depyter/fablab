// Resend component client for notify delivery.
// sendEmail resolves with an id only after the component accepts/enqueues the
// message for provider delivery/retries; notificationDeliveries records that
// acceptance (provider "resend"), not provider-side delivery confirmation.
import { type EmailEvent, type EmailId, Resend } from "@convex-dev/resend";
import { makeFunctionReference } from "convex/server";
import { components } from "../_generated/api";
import { getResendConfig } from "../lib/config";

export {
  sendResendMessage,
  validateResendMessage,
} from "../lib/providers/resend";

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
  const config = getResendConfig();
  const isTestMode = config.testMode;
  return new Resend(components.resend, {
    testMode: isTestMode,
    webhookSecret: config.webhookSecret ?? "",
    ...(isTestMode ? { apiKey: config.apiKey ?? "test-api-key" } : {}),
    // Delivery-event webhook callback: mirrors Resend's sent/delivered/bounced/
    // failed/complained statuses onto notificationDeliveries.
    onEmailEvent: handleEmailEvent,
  });
}
