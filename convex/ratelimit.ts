import { MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { components } from "./_generated/api";

function tokenBucket(rate: number, capacity: number) {
  return {
    kind: "token bucket" as const,
    rate,
    period: MINUTE,
    capacity,
  };
}

function fixedWindow(rate: number, period: number = MINUTE) {
  return {
    kind: "fixed window" as const,
    rate,
    period,
  };
}

const RATE_LIMITS = {
  // 30 messages/min per user, bursts of up to 10 extra
  sendMessage: tokenBucket(30, 10),
  // 30 file-track commits/min per user, bursts of up to 10 extra.
  uploadFiles: tokenBucket(30, 10),
  // 20 upload URL requests/min per user, bursts of up to 10.
  generateUploadUrl: tokenBucket(20, 10),
  // Comms/presence: generous token buckets to stop abuse/spam while keeping
  // normal interactive usage far below the limit.
  heartbeat: tokenBucket(60, 20),
  createConversation: tokenBucket(20, 10),
  conversationMembers: tokenBucket(30, 15),
  createThread: tokenBucket(30, 15),
  markThreadRead: tokenBucket(60, 30),
  // Registration ops: per-user token buckets for staff check-in scans,
  // registration transfers, and post-event feedback submissions.
  transferRegistration: tokenBucket(20, 5),
  checkInByCode: tokenBucket(60, 20),
  submitFeedback: tokenBucket(20, 5),
  // Comms product and provider payments.
  sendAnnouncement: tokenBucket(30, 20),
  createPaymentIntent: tokenBucket(60, 20),
  setMyNotificationPreferences: tokenBucket(30, 10),
  rotateWebhookSecret: tokenBucket(10, 5),
  webhookEndpointWrite: tokenBucket(20, 10),
  // Staff moderation retries: occasional by design, so a tight bucket is
  // fine and stops retry spam against the moderation worker.
  retryFileModeration: tokenBucket(10, 5),
  // Text-moderation preflight: 30 checks/min per user, bursts up to 10.
  validateTextContent: tokenBucket(30, 10),
  // Booking writes: generous buckets to stop spam while normal usage stays far
  // below the limits.
  createBooking: tokenBucket(60, 30),
  updateBookingDetails: tokenBucket(30, 15),
  // 5 service bookings/min per user (fixed window — no burst allowance)
  createServiceBooking: fixedWindow(5),
  // Shared buckets for payment, moderation, registration, profile, stock,
  // catalog and org-administration writes.
  recordPayment: tokenBucket(60, 20),
  confirmPayment: tokenBucket(60, 20),
  markBookingPaid: tokenBucket(30, 10),
  refundPayment: tokenBucket(30, 10),
  amendPaymentMetadata: tokenBucket(30, 10),
  retryTargetModeration: tokenBucket(10, 5),
  registerForOccurrence: tokenBucket(30, 10),
  updateMyProfile: tokenBucket(30, 10),
  adjustStock: tokenBucket(60, 20),
  memberManagement: tokenBucket(30, 10),
  catalogTextWrite: tokenBucket(60, 20),
  // Note: Email/password rate limiting is handled by Better Auth's built-in
  // rate limiter configured in auth.ts (customRules for "/sign-in/email"
  // and "/sign-up/email"). Convex-level rate limits are not needed here.
};

export type RateLimitName = keyof typeof RATE_LIMITS;
export const rateLimiter = new RateLimiter(components.rateLimiter, RATE_LIMITS);
