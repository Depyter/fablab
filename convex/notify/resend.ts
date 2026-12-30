// Resend component client for notify delivery.
import { type EmailEvent, type EmailId, Resend } from "@convex-dev/resend";
import { makeFunctionReference } from "convex/server";
import { components } from "../_generated/api";
import { getResendConfig } from "../lib/config";

export {
  sendResendMessage,
  validateResendMessage,
} from "../lib/providers/resend";

// Reference the internal handler without importing generated `internal`
// (avoids a TS cycle through api.d.ts -> resend.ts).
const handleEmailEvent = makeFunctionReference<
  "mutation",
  { id: EmailId; event: EmailEvent },
  { updated: number; ignored?: boolean; providerStatus?: string }
>("notify/emailEvents:handleEmailEvent");

// Build from current env per call so secret rotation takes effect.
export function createResendClient(): Resend {
  const config = getResendConfig();
  const isTestMode = config.testMode;
  return new Resend(components.resend, {
    testMode: isTestMode,
    webhookSecret: config.webhookSecret ?? "",
    ...(isTestMode ? { apiKey: config.apiKey ?? "test-api-key" } : {}),
    onEmailEvent: handleEmailEvent,
  });
}
