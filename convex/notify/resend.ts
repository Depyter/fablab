// Resend component client for rebuilt notify delivery.
// sendEmail resolves with an id only after the component accepts/enqueues the
// message for provider delivery/retries; notificationDeliveries records that
// acceptance (provider "resend"), not provider-side delivery confirmation.
import { type EmailEvent, type EmailId, Resend } from "@convex-dev/resend";
import { makeFunctionReference } from "convex/server";
import { components } from "../_generated/api";
import { getResendConfig } from "../lib/config";
import {
  classifyProviderError,
  isTransientHttpStatus,
  PermanentProviderError,
  ProviderError,
  statusCodeFromUnknown,
  TransientProviderError,
} from "../lib/providers/errors";
import {
  normalizeResendEmailId,
  type ResendEmailMessage,
  type ResendSender,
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

// The provider adapter's `sendEmail` wraps the call in a `setTimeout` timeout,
// which Convex mutations prohibit. These helpers keep the exact same message
// validation and error classification while remaining mutation-safe (timeouts
// belong to the surrounding action/component boundary).
const RESEND_PERMANENT_MESSAGE_PATTERNS = [
  /api key is not set/i,
  /test mode is enabled/i,
  /must be provided/i,
  /not a valid resend test address/i,
  /webhook secret is not set/i,
  /invalid email/i,
  /cannot provide both/i,
  /subject is required(?: when not using a template)?/i,
  /required when not using a template/i,
  /email has already been sent/i,
  /email not found/i,
  /missing .*field/i,
  /invalid [`'"]?(?:from|to|recipient|sender|reply-to|subject|template|domain|address)/i,
  /(?:template|email|domain) .*not found/i,
  /(?:template|email|domain) .*(?:invalid|does not exist)/i,
];

function classifyResendError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const status = statusCodeFromUnknown(error);
  const message = error instanceof Error ? error.message : String(error);
  if (status !== undefined) {
    if (isTransientHttpStatus(status)) {
      return new TransientProviderError(message, {
        provider: "resend",
        status,
        cause: error,
      });
    }
    return new PermanentProviderError(message, {
      provider: "resend",
      status,
      cause: error,
    });
  }
  if (
    RESEND_PERMANENT_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
  ) {
    return new PermanentProviderError(message, {
      provider: "resend",
      cause: error,
    });
  }
  return classifyProviderError("resend", error, {
    fallbackKind: "transient",
  });
}

export function validateResendMessage(message: ResendEmailMessage): void {
  const raw: unknown = message;
  if (typeof raw !== "object" || raw === null) {
    throw new PermanentProviderError("Resend message is malformed", {
      provider: "resend",
    });
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.from !== "string" || record.from.length === 0) {
    throw new PermanentProviderError("Resend message requires a from address", {
      provider: "resend",
    });
  }
  if (typeof record.to !== "string" || record.to.length === 0) {
    throw new PermanentProviderError("Resend message requires a to address", {
      provider: "resend",
    });
  }
  if (typeof record.subject !== "string") {
    throw new PermanentProviderError("Resend message requires a subject", {
      provider: "resend",
    });
  }
  if (record.html !== undefined && typeof record.html !== "string") {
    throw new PermanentProviderError("Resend html must be a string", {
      provider: "resend",
    });
  }
  if (record.text !== undefined && typeof record.text !== "string") {
    throw new PermanentProviderError("Resend text must be a string", {
      provider: "resend",
    });
  }
  if (
    record.idempotencyKey !== undefined &&
    typeof record.idempotencyKey !== "string"
  ) {
    throw new PermanentProviderError("Resend idempotencyKey must be a string", {
      provider: "resend",
    });
  }
}

/**
 * Validate and send one queue email through an injectable Resend sender
 * without `setTimeout`, classifying failures with the provider adapter's
 * permanent/transient rules and normalizing the accepted email id.
 */
export async function sendResendMessage(
  sender: ResendSender,
  message: ResendEmailMessage,
): Promise<string> {
  const rawSender: unknown = sender;
  if (
    typeof rawSender !== "object" ||
    rawSender === null ||
    typeof (rawSender as { sendEmail?: unknown }).sendEmail !== "function"
  ) {
    throw new PermanentProviderError("Resend sender is not configured", {
      provider: "resend",
    });
  }
  validateResendMessage(message);
  try {
    return normalizeResendEmailId(await sender.sendEmail(message));
  } catch (error) {
    throw classifyResendError(error);
  }
}
