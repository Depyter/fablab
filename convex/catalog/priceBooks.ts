import { v } from "convex/values";
import {
  type Actor,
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

const priceItemKind = v.union(v.literal("flat"), v.literal("time"));
const unitNameArg = v.optional(
  v.union(v.literal("minute"), v.literal("hour"), v.literal("day")),
);
const priceItemFields = {
  itemId: v.string(),
  variantName: v.optional(v.string()),
  kind: priceItemKind,
  amountCents: v.optional(v.number()),
  setupFeeCents: v.optional(v.number()),
  timeRateCents: v.optional(v.number()),
  unitName: unitNameArg,
};
const priceItemOptionalFields = {
  variantName: v.optional(v.string()),
  kind: v.optional(priceItemKind),
  amountCents: v.optional(v.number()),
  setupFeeCents: v.optional(v.number()),
  timeRateCents: v.optional(v.number()),
  unitName: unitNameArg,
};
const materialLineArg = v.object({
  unitPriceCents: v.number(),
  quantityMilli: v.number(),
});
const couponDiscountFields = {
  code: v.string(),
  minSubtotalCents: v.optional(v.number()),
  maxDiscountCents: v.optional(v.number()),
};
function actorScope(actor: Actor, policy: "catalog.manage" | "org.read") {
  const org = requireOrganization(actor);
  requirePolicy(actor, policy);
  return { organizationId: org._id, actorProfileId: actor.profile._id };
}
export const createPriceBook = authzMutation({
  rateLimit: "catalogTextWrite",
  args: { name: v.string(), currency: v.string() },
  handler: async (ctx, args) =>
    createPriceBookService(ctx, {
      ...actorScope(ctx.actor, "catalog.manage"),
      ...args,
    }),
});
export const createPriceBookWithItem = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    name: v.string(),
    currency: v.string(),
    items: v.array(v.object(priceItemFields)),
  },
  handler: async (ctx, args) =>
    createPriceBookWithItemService(ctx, {
      ...actorScope(ctx.actor, "catalog.manage"),
      ...args,
    }),
});
export const archivePriceBook = authzMutation({
  args: { priceBookId: v.id("priceBooks") },
  handler: async (ctx, args) =>
    archivePriceBookService(ctx, {
      ...actorScope(ctx.actor, "catalog.manage"),
      ...args,
    }),
});
export const addPriceItem = authzMutation({
  rateLimit: "catalogTextWrite",
  args: { priceBookId: v.id("priceBooks"), ...priceItemFields },
  handler: async (ctx, args) =>
    addPriceItemService(ctx, {
      ...actorScope(ctx.actor, "catalog.manage"),
      ...args,
    }),
});
export const updatePriceItem = authzMutation({
  rateLimit: "catalogTextWrite",
  args: { priceItemId: v.id("priceItems"), ...priceItemOptionalFields },
  handler: async (ctx, args) =>
    updatePriceItemService(ctx, {
      ...actorScope(ctx.actor, "catalog.manage"),
      ...args,
    }),
});
export const deletePriceItem = authzMutation({
  args: { priceItemId: v.id("priceItems") },
  handler: async (ctx, args) =>
    deletePriceItemService(ctx, {
      ...actorScope(ctx.actor, "catalog.manage"),
      ...args,
    }),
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
