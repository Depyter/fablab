// Phase 3 payments: recorded payments/refunds against bookings.
// Recording a payment that covers the booking total transitions it to
// paid through the lifecycle engine (actor "system").
// Thin endpoints: authz + args validators; domain logic and table access live
// in service/payments.ts.
import { v } from "convex/values";
import {
  actorIsPlatformAdmin,
  actorIsStaffTier,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  amendPaymentMetadata as amendPaymentMetadataService,
  confirmPayment as confirmPaymentService,
  getPaymentBookingForOrganization,
  listPaymentsForBooking,
  markBookingPaid as markBookingPaidService,
  recordPayment as recordPaymentService,
  refundPayment as refundPaymentService,
  voidPayment as voidPaymentService,
} from "./service/payments";

// Compatibility re-exports for existing cross-domain callers/tests; the
// canonical implementations live in bookings/service/payments.ts.
export type { RecordPaymentRecordInput } from "./service/payments";
export { recordPaymentRecord } from "./service/payments";

const modeArg = v.union(
  v.literal("cash"),
  v.literal("gcash"),
  v.literal("card"),
  v.literal("bank"),
  v.literal("other"),
);

export const recordPayment = authzMutation({
  rateLimit: "recordPayment",
  args: {
    bookingId: v.id("bookings"),
    amountCents: v.number(),
    mode: modeArg,
    reference: v.string(),
    proofFileIds: v.optional(v.array(v.id("fileRecords"))),
    proofNote: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await getPaymentBookingForOrganization(ctx, {
      organizationId: org._id,
      bookingId: args.bookingId,
    });
    const isSelf = booking.participantProfileId === ctx.actor.profile._id;
    if (!isSelf) {
      requirePolicy(ctx.actor, "payment.record");
    }

    const actorIsPlatformAdminFlag = actorIsPlatformAdmin(ctx.actor);
    const trustedRecorder =
      actorIsStaffTier(ctx.actor) || actorIsPlatformAdminFlag;
    return await recordPaymentService(ctx, {
      organizationId: org._id,
      booking,
      actorProfileId: ctx.actor.profile._id,
      actorIsPlatformAdmin: actorIsPlatformAdminFlag,
      actorIsTrustedRecorder: trustedRecorder,
      amountCents: args.amountCents,
      mode: args.mode,
      reference: args.reference,
      proofFileIds: args.proofFileIds,
      proofNote: args.proofNote,
    });
  },
});

/** Staff confirmation of a participant-submitted (unverified) payment. */
export const confirmPayment = authzMutation({
  rateLimit: "confirmPayment",
  args: { paymentId: v.id("payments") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "payment.record");
    return await confirmPaymentService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      paymentId: args.paymentId,
    });
  },
});

const legacyPaymentModeArg = v.union(
  v.literal("cash"),
  v.literal("gcash"),
  v.literal("bank transfer"),
  v.literal("others"),
);

export const markBookingPaid = authzMutation({
  rateLimit: "markBookingPaid",
  args: {
    bookingId: v.id("bookings"),
    receiptString: v.string(),
    paymentMode: legacyPaymentModeArg,
    proof: v.string(),
    proofFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "payment.record");
    return await markBookingPaidService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      bookingId: args.bookingId,
      receiptString: args.receiptString,
      paymentMode: args.paymentMode,
      proof: args.proof,
      proofFileIds: args.proofFileIds,
    });
  },
});

export const amendPaymentMetadata = authzMutation({
  rateLimit: "amendPaymentMetadata",
  args: {
    paymentId: v.id("payments"),
    reference: v.optional(v.string()),
    mode: v.optional(modeArg),
    proofNote: v.optional(v.string()),
    proofFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "payment.record");
    return await amendPaymentMetadataService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      paymentId: args.paymentId,
      reference: args.reference,
      mode: args.mode,
      proofNote: args.proofNote,
      proofFileIds: args.proofFileIds,
    });
  },
});

/**
 * Staff void of a participant-submitted (unverified) payment. Allowed even
 * after the booking/occurrence is cancelled (so stuck unverified rows can be
 * cleared historically); never touches any payment provider.
 */
export const voidPayment = authzMutation({
  rateLimit: "amendPaymentMetadata",
  args: { paymentId: v.id("payments") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "payment.record");
    return await voidPaymentService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      paymentId: args.paymentId,
    });
  },
});

export const refundPayment = authzMutation({
  rateLimit: "refundPayment",
  args: {
    paymentId: v.id("payments"),
    amountCents: v.optional(v.number()),
    reference: v.optional(v.string()),
    clientRequestId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "payment.record");
    return await refundPaymentService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      paymentId: args.paymentId,
      amountCents: args.amountCents,
      reference: args.reference,
      clientRequestId: args.clientRequestId,
    });
  },
});

export const listPayments = authzQuery({
  args: {
    bookingId: v.id("bookings"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await getPaymentBookingForOrganization(ctx, {
      organizationId: org._id,
      bookingId: args.bookingId,
    });
    const relationship =
      booking.participantProfileId === ctx.actor.profile._id
        ? "owner"
        : booking.assignedStaffProfileId === ctx.actor.profile._id
          ? "assignee"
          : "none";
    requirePolicy(ctx.actor, "booking.read", relationship);
    return await listPaymentsForBooking(ctx, {
      organizationId: org._id,
      booking,
      limit: args.limit,
    });
  },
});
