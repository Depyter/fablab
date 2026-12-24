// Phase 7.2B booking line operations (staff-only): add/update/delete usage
// lines and manual line pricing, keeping invoice totals = sum of frozen lines,
// resource capacity checks, and allocated-material stock movements in sync.
// Thin endpoints: authz + args validators; domain logic and table access live
// in service/lines.ts.
import { v } from "convex/values";
import {
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  addBookingLine as addBookingLineService,
  deleteBookingLine as deleteBookingLineService,
  updateBookingLinePricing as updateBookingLinePricingService,
  updateBookingLine as updateBookingLineService,
} from "./service/lines";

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
  args: {
    bookingId: v.id("bookings"),
    lineId: v.id("bookingLines"),
  },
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
