// Phase 3 bookings: generic booking creation (priced lines frozen at
// booking time, optional occurrence seat via sessionId FK), read models,
// staff assignment, and detail edits. Lifecycle transitions live in
// lifecycle.ts; payments in payments.ts. Thin endpoints: authz + args
// validators; domain logic and table access live in service/bookingsCreate.ts
// and service/bookingsManage.ts.
import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import {
  type Actor,
  actorIsOrgAdmin,
  actorIsPlatformAdmin,
  actorIsStaffTier,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  createBookingFromService as createBookingFromServiceService,
  createBooking as createBookingService,
} from "./service/bookingsCreate";
import {
  assignStaff as assignStaffService,
  getBooking as getBookingService,
  listBookings as listBookingsService,
  loadBooking,
  transitionBookingStatus as transitionBookingStatusService,
  updateBookingDetails as updateBookingDetailsService,
  updateBookingStatus as updateBookingStatusService,
} from "./service/bookingsManage";
import { actorKindFor, type BookingActorKind } from "./service/lifecycle";

// Compatibility re-export for existing cross-domain callers; the canonical
// implementation lives in service/bookingsManage.ts.
export { loadBooking };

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

const materialLineArg = v.object({
  materialId: v.id("catalogMaterials"),
  quantityMilli: v.number(),
});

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

const legacyBookingStatusArg = v.union(
  v.literal("pending"),
  v.literal("Pending"),
  v.literal("approved"),
  v.literal("Approved"),
  v.literal("rejected"),
  v.literal("Rejected"),
  v.literal("completed"),
  v.literal("Completed"),
  v.literal("cancelled"),
  v.literal("Cancelled"),
  v.literal("paid"),
  v.literal("Paid"),
  v.literal("claimed"),
  v.literal("Claimed"),
);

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
    formResponses: v.optional(
      v.union(v.string(), v.record(v.string(), v.any())),
    ),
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

export const getBooking = authzQuery({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    const relationship =
      booking.participantProfileId === ctx.actor.profile._id ? "owner" : "none";
    requirePolicy(ctx.actor, "booking.read", relationship);
    return await getBookingService(ctx, {
      booking,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
    });
  },
});

export const listBookings = authzQuery({
  args: { status: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await listBookingsService(ctx, {
      organizationId: org._id,
      viewerProfileId: ctx.actor.profile._id,
      status: args.status,
      viewerIsStaffTier: actorIsStaffTier(ctx.actor),
    });
  },
});

export const assignStaff = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    staffProfileId: v.id("userProfile"),
  },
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
    status: v.optional(legacyBookingStatusArg),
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
