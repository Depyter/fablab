import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { Actor } from "../lib/authz";
import {
  actorIsOrgAdmin,
  actorIsPlatformAdmin,
  actorIsStaffTier,
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  addBookingLine as addBookingLineService,
  deleteBookingLine as deleteBookingLineService,
  updateBookingLinePricing as updateBookingLinePricingService,
  updateBookingLine as updateBookingLineService,
} from "./bookingLines";
import {
  amendPaymentMetadata as amendPaymentMetadataService,
  confirmPayment as confirmPaymentService,
  getPaymentBookingForOrganization,
  markBookingPaid as markBookingPaidService,
  recordPayment as recordPaymentService,
  refundPayment as refundPaymentService,
  voidPayment as voidPaymentService,
} from "./bookingPayments";
import {
  createBookingFromService as createBookingFromServiceService,
  createBooking as createBookingService,
} from "./bookingsCreate";
import {
  assignStaff as assignStaffService,
  loadBooking,
  transitionBookingStatus as transitionBookingStatusService,
  updateBookingDetails as updateBookingDetailsService,
  updateBookingStatus as updateBookingStatusService,
} from "./bookingsManage";
import type { BookingActorKind } from "./lifecycle";
import { actorKindFor } from "./lifecycle";

const materialLineArg = v.object({
  materialId: v.id("catalogMaterials"),
  quantityMilli: v.number(),
});

const bookingStatusArg = v.union(
  v.literal("pending"),
  v.literal("approved"),
  v.literal("rejected"),
  v.literal("completed"),
  v.literal("cancelled"),
  v.literal("paid"),
  v.literal("claimed"),
);

function actorKindForBooking(
  actor: Actor,
  booking: Doc<"bookings">,
): BookingActorKind {
  const kind = actorKindFor(actor, booking);
  if (kind !== "participant") return kind;
  if (booking.participantProfileId === actor.profile._id) return kind;
  if (!actorIsStaffTier(actor)) return kind;
  return actorIsOrgAdmin(actor) ? "admin" : "staff";
}

const modeArg = v.union(
  v.literal("cash"),
  v.literal("gcash"),
  v.literal("card"),
  v.literal("bank"),
  v.literal("other"),
);

const paymentModeArg = v.union(
  v.literal("cash"),
  v.literal("gcash"),
  v.literal("card"),
  v.literal("bank"),
  v.literal("other"),
);

export const createBooking = authzMutation({
  rateLimit: "createBooking",
  args: {
    kind: v.union(
      v.literal("event"),
      v.literal("service_job"),
      v.literal("resource_booking"),
    ),
    eventTypeId: v.optional(v.id("eventTypes")),
    occurrenceId: v.optional(v.id("occurrences")),
    participantProfileId: v.optional(v.id("userProfile")),
    title: v.string(),
    description: v.string(),
    notes: v.optional(v.string()),
    formResponses: v.optional(v.string()),
    clientRequestId: v.optional(v.string()),
    lines: v.array(
      v.object({
        itemId: v.string(),
        variant: v.optional(v.string()),
        quantity: v.optional(v.number()),
        startsAt: v.number(),
        endsAt: v.number(),
        resourceId: v.optional(v.id("catalogResources")),
        materials: v.optional(v.array(materialLineArg)),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "booking.create");
    return await createBookingService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsStaffTier: actorIsStaffTier(ctx.actor),
      ...args,
    });
  },
});

export const createBookingFromService = authzMutation({
  rateLimit: "createServiceBooking",
  args: {
    eventTypeId: v.id("eventTypes"),
    name: v.string(),
    description: v.string(),
    notes: v.string(),
    fulfillmentMode: v.union(
      v.literal("self-service"),
      v.literal("full-service"),
    ),
    material: v.union(v.literal("provide-own"), v.literal("buy-from-lab")),
    materialIds: v.optional(v.array(v.id("catalogMaterials"))),
    pricing: v.string(),
    fileIds: v.optional(v.array(v.id("fileRecords"))),
    formResponses: v.optional(v.string()),
    booking: v.object({
      startTime: v.number(),
      endTime: v.number(),
      date: v.optional(v.number()),
    }),
    occurrenceId: v.optional(v.id("occurrences")),
    clientRequestId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "booking.create");
    return await createBookingFromServiceService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsStaffTier: actorIsStaffTier(ctx.actor),
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      ...args,
    });
  },
});

export const assignStaff = authzMutation({
  args: { bookingId: v.id("bookings"), staffProfileId: v.id("userProfile") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "booking.manage", "none");
    await assignStaffService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const updateBookingStatus = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    status: v.optional(bookingStatusArg),
    makerId: v.optional(v.union(v.id("userProfile"), v.null())),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "booking.manage", "none");
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    return await updateBookingStatusService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      booking,
      actorKind: actorKindForBooking(ctx.actor, booking),
      actorIsOrgAdmin: actorIsOrgAdmin(ctx.actor),
      status: args.status,
      makerId: args.makerId,
    });
  },
});

export const updateBookingDetails = authzMutation({
  rateLimit: "updateBookingDetails",
  args: {
    bookingId: v.id("bookings"),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    notes: v.optional(v.string()),
    formResponses: v.optional(v.string()),
    materialMode: v.optional(
      v.union(v.literal("provide-own"), v.literal("buy-from-lab")),
    ),
    fulfillmentMode: v.optional(
      v.union(v.literal("self-service"), v.literal("full-service")),
    ),
    attachmentFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    await updateBookingDetailsService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsStaffTier: actorIsStaffTier(ctx.actor),
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      ...args,
    });
  },
});

export const transitionBookingStatus = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    to: v.union(
      v.literal("pending"),
      v.literal("approved"),
      v.literal("rejected"),
      v.literal("completed"),
      v.literal("cancelled"),
      v.literal("paid"),
      v.literal("claimed"),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    const relationship =
      booking.participantProfileId === ctx.actor.profile._id ? "owner" : "none";
    requirePolicy(ctx.actor, "booking.manage", relationship);
    return await transitionBookingStatusService(ctx, {
      booking,
      to: args.to,
      actorKind: actorKindForBooking(ctx.actor, booking),
      actorProfileId: ctx.actor.profile._id,
      actorIsOrgAdmin: actorIsOrgAdmin(ctx.actor),
    });
  },
});

export const addBookingLine = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    startsAt: v.number(),
    endsAt: v.number(),
    resourceId: v.optional(v.union(v.id("catalogResources"), v.null())),
    allowPastBooking: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return await addBookingLineService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const updateBookingLine = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    lineId: v.id("bookingLines"),
    startsAt: v.optional(v.number()),
    endsAt: v.optional(v.number()),
    resourceId: v.optional(v.union(v.id("catalogResources"), v.null())),
    allowPastBooking: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return await updateBookingLineService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const updateBookingLinePricing = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    lineId: v.id("bookingLines"),
    setupFeeCents: v.number(),
    rateCents: v.number(),
    unitName: v.string(),
    materialsUsed: v.optional(
      v.array(
        v.object({
          materialId: v.id("catalogMaterials"),
          quantityMilli: v.number(),
        }),
      ),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return await updateBookingLinePricingService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const deleteBookingLine = authzMutation({
  args: { bookingId: v.id("bookings"), lineId: v.id("bookingLines") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return await deleteBookingLineService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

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

export const markBookingPaid = authzMutation({
  rateLimit: "markBookingPaid",
  args: {
    bookingId: v.id("bookings"),
    receiptString: v.string(),
    paymentMode: paymentModeArg,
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
