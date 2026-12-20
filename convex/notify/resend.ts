// Resend component client for rebuilt notify delivery.
// sendEmail resolves with an id only after the component accepts/enqueues the
// message for provider delivery/retries; notificationDeliveries records that
// acceptance (provider "resend"), not provider-side delivery confirmation.
import { Resend } from "@convex-dev/resend";
import { components } from "../_generated/api";

const isResendTestMode =
  typeof process !== "undefined" && process.env.RESEND_TEST_MODE === "true";

export const resend: Resend = new Resend(components.resend, {
  testMode: isResendTestMode,
  ...(isResendTestMode
    ? { apiKey: process.env.RESEND_API_KEY ?? "test-api-key" }
    : {}),
});
