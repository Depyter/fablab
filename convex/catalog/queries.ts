import { v } from "convex/values";
import type { Actor } from "../lib/authz";
import {
  actorIsStaffTier,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  getMaterialForViewer,
  getResource as getResourceService,
  listMaterialsForViewer,
  listPriceBooks as listPriceBooksService,
  listResources as listResourcesService,
  listStockMovements as listStockMovementsService,
  quote as quoteService,
} from "./helpers";

function readScope(actor: Actor) {
  const org = requireOrganization(actor);
  requirePolicy(actor, "org.read");
  return {
    organizationId: org._id,
    viewerIsStaff: actorIsStaffTier(actor),
  };
}

function actorScope(actor: Actor, policy: "catalog.manage" | "org.read") {
  const org = requireOrganization(actor);
  requirePolicy(actor, policy);
  return { organizationId: org._id, actorProfileId: actor.profile._id };
}

const materialLineArg = v.object({
  unitPriceCents: v.number(),
  quantityMilli: v.number(),
});

const couponDiscountFields = {
  code: v.string(),
  minSubtotalCents: v.optional(v.number()),
  maxDiscountCents: v.optional(v.number()),
};

export const listMaterials = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) =>
    listMaterialsForViewer(ctx, { ...readScope(ctx.actor), ...args }),
});

export const getMaterial = authzQuery({
  args: { materialId: v.id("catalogMaterials") },
  handler: async (ctx, args) =>
    getMaterialForViewer(ctx, { ...readScope(ctx.actor), ...args }),
});

export const listStockMovements = authzQuery({
  args: { materialId: v.id("catalogMaterials") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return listStockMovementsService(ctx, {
      organizationId: org._id,
      ...args,
    });
  },
});

export const listPriceBooks = authzQuery({
  args: {},
  handler: async (ctx) => {
    const { organizationId } = actorScope(ctx.actor, "org.read");
    return listPriceBooksService(ctx, { organizationId });
  },
});

export const quote = authzQuery({
  args: {
    priceBookId: v.id("priceBooks"),
    selections: v.array(
      v.object({
        itemId: v.string(),
        variant: v.optional(v.string()),
        quantity: v.optional(v.number()),
        durationMinutes: v.optional(v.number()),
        materials: v.optional(v.array(materialLineArg)),
      }),
    ),
    discountBp: v.optional(v.number()),
    depositBp: v.optional(v.number()),
    taxRateBp: v.optional(v.number()),
    taxInclusive: v.optional(v.boolean()),
    coupons: v.optional(
      v.array(
        v.union(
          v.object({
            ...couponDiscountFields,
            kind: v.literal("percent"),
            valueBp: v.number(),
          }),
          v.object({
            ...couponDiscountFields,
            kind: v.literal("fixed"),
            amountCents: v.number(),
          }),
        ),
      ),
    ),
    couponsStack: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const { organizationId } = actorScope(ctx.actor, "org.read");
    return quoteService(ctx, {
      organizationId,
      actorIsStaffTier: actorIsStaffTier(ctx.actor),
      ...args,
    });
  },
});

export const listResources = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) =>
    listResourcesService(ctx, { ...readScope(ctx.actor), ...args }),
});

export const getResource = authzQuery({
  args: { resourceId: v.id("catalogResources") },
  handler: async (ctx, args) =>
    getResourceService(ctx, { ...readScope(ctx.actor), ...args }),
});
