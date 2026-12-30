import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
  type Actor,
  actorIsPlatformAdmin,
  actorIsStaffTier,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  adjustStock as adjustStockService,
  applyStockDelta,
  createMaterial as createMaterialService,
  deleteMaterial as deleteMaterialService,
  getMaterialForViewer,
  listMaterialsForViewer,
  listStockMovements as listStockMovementsService,
  reconcileMaterialStock as reconcileMaterialStockService,
  updateMaterial as updateMaterialService,
} from "./service/materials";

export { applyStockDelta };

function manageScope(actor: Actor) {
  const org = requireOrganization(actor);
  requirePolicy(actor, "catalog.manage");
  return {
    organizationId: org._id,
    actorProfileId: actor.profile._id,
    actorIsPlatformAdmin: actorIsPlatformAdmin(actor),
  };
}
function readScope(actor: Actor) {
  const org = requireOrganization(actor);
  requirePolicy(actor, "org.read");
  return {
    organizationId: org._id,
    viewerIsStaff: actorIsStaffTier(actor),
  };
}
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
export const reconcileMaterialStock = internalMutation({
  args: { materialId: v.id("catalogMaterials") },
  handler: async (ctx, args) => reconcileMaterialStockService(ctx, args),
});
