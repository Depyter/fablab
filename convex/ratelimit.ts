import { MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { components } from "./_generated/api";

const RATE_LIMITS = {
  // 30 messages/min per user, bursts of up to 10 extra
  sendMessage: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 10,
  },
  // 30 file-track commits/min per user, bursts of up to 10 extra.
  uploadFiles: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 10,
  },
  // 20 upload URL requests/min per user, bursts of up to 10.
  generateUploadUrl: {
    kind: "token bucket" as const,
    rate: 20,
    period: MINUTE,
    capacity: 10,
  },
  // Phase 4 comms/presence: generous token buckets to stop abuse/spam while
  // keeping normal interactive usage far below the limit.
  heartbeat: {
    kind: "token bucket" as const,
    rate: 60,
    period: MINUTE,
    capacity: 20,
  },
  createConversation: {
    kind: "token bucket" as const,
    rate: 20,
    period: MINUTE,
    capacity: 10,
  },
  conversationMembers: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 15,
  },
  createThread: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 15,
  },
  markThreadRead: {
    kind: "token bucket" as const,
    rate: 60,
    period: MINUTE,
    capacity: 30,
  },
  // Phase 5 registration ops: per-user token buckets for staff check-in
  // scans, registration transfers, and post-event feedback submissions.
  transferRegistration: {
    kind: "token bucket" as const,
    rate: 20,
    period: MINUTE,
    capacity: 5,
  },
  checkInByCode: {
    kind: "token bucket" as const,
    rate: 60,
    period: MINUTE,
    capacity: 20,
  },
  submitFeedback: {
    kind: "token bucket" as const,
    rate: 20,
    period: MINUTE,
    capacity: 5,
  },
  // Phase 6 comms product + provider payments.
  sendAnnouncement: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 20,
  },
  createPaymentIntent: {
    kind: "token bucket" as const,
    rate: 60,
    period: MINUTE,
    capacity: 20,
  },
  setMyNotificationPreferences: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 10,
  },
  rotateWebhookSecret: {
    kind: "token bucket" as const,
    rate: 10,
    period: MINUTE,
    capacity: 5,
  },
  // Staff moderation retries: occasional by design, so a tight bucket is
  // fine and stops retry spam against the moderation worker.
  retryFileModeration: {
    kind: "token bucket" as const,
    rate: 10,
    period: MINUTE,
    capacity: 5,
  },
  // Text-moderation preflight: 30 checks/min per user, bursts up to 10.
  validateTextContent: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 10,
  },
  // Booking writes: generous buckets to stop spam while normal usage stays far
  // below the limits.
  createBooking: {
    kind: "token bucket" as const,
    rate: 60,
    period: MINUTE,
    capacity: 30,
  },
  updateBookingDetails: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 15,
  },
  // 5 service bookings/min per user (fixed window — no burst allowance)
  createServiceBooking: {
    kind: "fixed window" as const,
    rate: 5,
    period: MINUTE,
  },
  // Round-1 hardening: shared buckets for payment, moderation, registration,
  // profile, stock, catalog and org-administration writes.
  recordPayment: {
    kind: "token bucket" as const,
    rate: 60,
    period: MINUTE,
    capacity: 20,
  },
  confirmPayment: {
    kind: "token bucket" as const,
    rate: 60,
    period: MINUTE,
    capacity: 20,
  },
  markBookingPaid: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 10,
  },
  refundPayment: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 10,
  },
  amendPaymentMetadata: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 10,
  },
  retryTargetModeration: {
    kind: "token bucket" as const,
    rate: 10,
    period: MINUTE,
    capacity: 5,
  },
  registerForOccurrence: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 10,
  },
  updateMyProfile: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 10,
  },
  adjustStock: {
    kind: "token bucket" as const,
    rate: 60,
    period: MINUTE,
    capacity: 20,
  },
  webhookEndpointWrite: {
    kind: "token bucket" as const,
    rate: 20,
    period: MINUTE,
    capacity: 10,
  },
  memberManagement: {
    kind: "token bucket" as const,
    rate: 30,
    period: MINUTE,
    capacity: 10,
  },
  catalogTextWrite: {
    kind: "token bucket" as const,
    rate: 60,
    period: MINUTE,
    capacity: 20,
  },
  // Note: Email/password rate limiting is handled by Better Auth's built-in
  // rate limiter configured in auth.ts (customRules for "/sign-in/email"
  // and "/sign-up/email"). Convex-level rate limits are not needed here.
};

export type RateLimitName = keyof typeof RATE_LIMITS;
export const rateLimiter = new RateLimiter(components.rateLimiter, RATE_LIMITS);
