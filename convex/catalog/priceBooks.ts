// Phase 2 catalog: price books stored as rows, quoted through the
// generic kernel pricing engine (shared/pricingEngine.ts).
// Thin endpoints: authz + args validators; domain logic lives in
// catalog/service/priceBooks.ts.
import { v } from "convex/values";
import {
  actorIsStaffTier,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  addPriceItem as addPriceItemService,
  archivePriceBook as archivePriceBookService,
  createPriceBook as createPriceBookService,
  createPriceBookWithItem as createPriceBookWithItemService,
  deletePriceItem as deletePriceItemService,
  listPriceBooks as listPriceBooksService,
  quote as quoteService,
  updatePriceItem as updatePriceItemService,
} from "./service/priceBooks";

export { toKernelBook } from "./service/priceBooks";

export const createPriceBook = authzMutation({
  rateLimit: "catalogTextWrite",
  args: { name: v.string(), currency: v.string() },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return createPriceBookService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

/**
 * Atomic create: inserts the price book and all of its items in ONE
 * mutation (validated up front, so a bad row can never leave an orphan
 * book or a partial item set), then audits once. Used by the admin
 * "new service" flow instead of createPriceBook + addPriceItem calls.
 */
export const createPriceBookWithItem = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    name: v.string(),
    currency: v.string(),
    items: v.array(
      v.object({
        itemId: v.string(),
        variantName: v.optional(v.string()),
        kind: v.union(v.literal("flat"), v.literal("time")),
        amountCents: v.optional(v.number()),
        setupFeeCents: v.optional(v.number()),
        timeRateCents: v.optional(v.number()),
        unitName: v.optional(
          v.union(v.literal("minute"), v.literal("hour"), v.literal("day")),
        ),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return createPriceBookWithItemService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const archivePriceBook = authzMutation({
  args: { priceBookId: v.id("priceBooks") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return archivePriceBookService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const addPriceItem = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    priceBookId: v.id("priceBooks"),
    itemId: v.string(),
    variantName: v.optional(v.string()),
    kind: v.union(v.literal("flat"), v.literal("time")),
    amountCents: v.optional(v.number()),
    setupFeeCents: v.optional(v.number()),
    timeRateCents: v.optional(v.number()),
    unitName: v.optional(
      v.union(v.literal("minute"), v.literal("hour"), v.literal("day")),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return addPriceItemService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const updatePriceItem = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    priceItemId: v.id("priceItems"),
    variantName: v.optional(v.string()),
    kind: v.optional(v.union(v.literal("flat"), v.literal("time"))),
    amountCents: v.optional(v.number()),
    setupFeeCents: v.optional(v.number()),
    timeRateCents: v.optional(v.number()),
    unitName: v.optional(
      v.union(v.literal("minute"), v.literal("hour"), v.literal("day")),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return updatePriceItemService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const deletePriceItem = authzMutation({
  args: { priceItemId: v.id("priceItems") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    return deletePriceItemService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const listPriceBooks = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return listPriceBooksService(ctx, { organizationId: org._id });
  },
});

const materialLineArg = v.object({
  unitPriceCents: v.number(),
  quantityMilli: v.number(),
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
            code: v.string(),
            kind: v.literal("percent"),
            valueBp: v.number(),
            minSubtotalCents: v.optional(v.number()),
            maxDiscountCents: v.optional(v.number()),
          }),
          v.object({
            code: v.string(),
            kind: v.literal("fixed"),
            amountCents: v.number(),
            minSubtotalCents: v.optional(v.number()),
            maxDiscountCents: v.optional(v.number()),
          }),
        ),
      ),
    ),
    couponsStack: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return quoteService(ctx, {
      organizationId: org._id,
      actorIsStaffTier: actorIsStaffTier(ctx.actor),
      ...args,
    });
  },
});
