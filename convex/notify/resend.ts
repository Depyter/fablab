// Resend component client factory for notify delivery and webhooks.
import { type EmailEvent, type EmailId, Resend } from "@convex-dev/resend";
import { makeFunctionReference } from "convex/server";
import { components } from "../_generated/api";
import type { MutationCtx } from "../_generated/server";
import { getResendConfig } from "../lib/config";

const handleEmailEvent = makeFunctionReference<
  "mutation",
  { id: EmailId; event: EmailEvent },
  { updated: number; ignored?: boolean; providerStatus?: string }
>("notify/emailEvents:handleEmailEvent");

export interface NotificationEmailMessage {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
}

// Build from current env per call so secret rotation takes effect.
export function createResendClient(): Resend {
  const config = getResendConfig();
  const isTestMode = config.testMode;
  return new Resend(components.resend, {
    testMode: isTestMode,
    apiKey: isTestMode
      ? (config.apiKey ?? "test-api-key")
      : (config.apiKey ?? ""),
    webhookSecret: config.webhookSecret ?? "",
    onEmailEvent: handleEmailEvent,
  });
}

export async function sendNotificationEmail(
  ctx: MutationCtx,
  message: NotificationEmailMessage,
): Promise<string> {
  return String(await createResendClient().sendEmail(ctx, message));
}
