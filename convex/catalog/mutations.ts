import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import type { Actor } from "../lib/authz";
import {
  actorIsPlatformAdmin,
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  addPriceItem as addPriceItemService,
  adjustStock as adjustStockService,
  archivePriceBook as archivePriceBookService,
  createMaterial as createMaterialService,
  createPriceBook as createPriceBookService,
  createPriceBookWithItem as createPriceBookWithItemService,
  createResource as createResourceService,
  deleteMaterial as deleteMaterialService,
  deletePriceItem as deletePriceItemService,
  deleteResource as deleteResourceService,
  reconcileMaterialStock as reconcileMaterialStockService,
  setResourceImages as setResourceImagesService,
  updateMaterial as updateMaterialService,
  updatePriceItem as updatePriceItemService,
  updateResource as updateResourceService,
} from "./helpers";

function manageScope(actor: Actor) {
  const org = requireOrganization(actor);
  requirePolicy(actor, "catalog.manage");
  return {
    organizationId: org._id,
    actorProfileId: actor.profile._id,
    actorIsPlatformAdmin: actorIsPlatformAdmin(actor),
  };
}

function actorScope(actor: Actor, policy: "catalog.manage" | "org.read") {
  const org = requireOrganization(actor);
  requirePolicy(actor, policy);
  return { organizationId: org._id, actorProfileId: actor.profile._id };
}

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

const resourceStatusArg = v.union(
  v.literal("available"),
  v.literal("unavailable"),
  v.literal("maintenance"),
);

export const createMaterial = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    name: v.string(),
    category: v.string(),
    unit: v.string(),
    initialStockMilli: v.number(),
    reorderThresholdMilli: v.optional(v.number()),
    unitPriceCents: v.optional(v.number()),
    costPerUnitCents: v.optional(v.number()),
    color: v.optional(v.string()),
    imageFileId: v.optional(v.id("fileRecords")),
  },
  handler: async (ctx, args) =>
    createMaterialService(ctx, { ...manageScope(ctx.actor), ...args }),
});

export const updateMaterial = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    materialId: v.id("catalogMaterials"),
    name: v.optional(v.string()),
    category: v.optional(v.string()),
    unit: v.optional(v.string()),
    reorderThresholdMilli: v.optional(v.number()),
    unitPriceCents: v.optional(v.number()),
    costPerUnitCents: v.optional(v.number()),
    color: v.optional(v.string()),
    imageFileId: v.optional(v.id("fileRecords")),
  },
  handler: async (ctx, args) =>
    updateMaterialService(ctx, { ...manageScope(ctx.actor), ...args }),
});

export const adjustStock = authzMutation({
  rateLimit: "adjustStock",
  args: {
    materialId: v.id("catalogMaterials"),
    deltaMilli: v.number(),
    reason: v.union(
      v.literal("adjustment"),
      v.literal("usage"),
      v.literal("restore"),
    ),
    referenceId: v.optional(v.string()),
  },
  handler: async (ctx, args) =>
    adjustStockService(ctx, { ...manageScope(ctx.actor), ...args }),
});

export const deleteMaterial = authzMutation({
  args: { materialId: v.id("catalogMaterials") },
  handler: async (ctx, args) =>
    deleteMaterialService(ctx, { ...manageScope(ctx.actor), ...args }),
});

export const reconcileMaterialStock = internalMutation({
  args: { materialId: v.id("catalogMaterials") },
  handler: async (ctx, args) => reconcileMaterialStockService(ctx, args),
});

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

export const createResource = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    name: v.string(),
    category: v.string(),
    type: v.string(),
    description: v.string(),
    quantityTotal: v.number(),
    status: v.optional(resourceStatusArg),
    imageFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) =>
    createResourceService(ctx, { ...manageScope(ctx.actor), ...args }),
});

export const updateResource = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    resourceId: v.id("catalogResources"),
    name: v.optional(v.string()),
    category: v.optional(v.string()),
    type: v.optional(v.string()),
    description: v.optional(v.string()),
    status: v.optional(resourceStatusArg),
    quantityTotal: v.optional(v.number()),
  },
  handler: async (ctx, args) =>
    updateResourceService(ctx, { ...manageScope(ctx.actor), ...args }),
});

export const setResourceImages = authzMutation({
  args: {
    resourceId: v.id("catalogResources"),
    imageFileIds: v.array(v.id("fileRecords")),
  },
  handler: async (ctx, args) =>
    setResourceImagesService(ctx, { ...manageScope(ctx.actor), ...args }),
});

export const deleteResource = authzMutation({
  args: { resourceId: v.id("catalogResources") },
  handler: async (ctx, args) =>
    deleteResourceService(ctx, { ...manageScope(ctx.actor), ...args }),
});
