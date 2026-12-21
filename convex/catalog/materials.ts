// Phase 2 catalog: materials with an append-only stock ledger.
// currentStockMilli is a cache over stockMovements; status is derived.
import { ConvexError, v } from "convex/values";
import { applyStockMovement, deriveStockStatus } from "../../shared/ledger";
import { hasPlatformPrivilege } from "../../shared/policy";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, type QueryCtx } from "../_generated/server";
import {
  assertMaxLength,
  isModerationStaff,
  MODERATION_LIMITS,
  sameTextList,
} from "../content/moderation";
import {
  catalogMaterialModerationTexts,
  enqueueTargetModeration,
  isPubliclyVisibleModeration,
} from "../content/moderationQueue";
import {
  claimGatewayFileIds,
  resolveFileRefForStorageId,
} from "../filesGateway/claims";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";

interface MaterialImageDto {
  fileId: Id<"fileRecords">;
  url: string;
}

function toDto(
  material: Doc<"catalogMaterials">,
  viewerIsStaff: boolean,
  image: MaterialImageDto | null,
) {
  const status = deriveStockStatus(
    material.currentStockMilli,
    material.reorderThresholdMilli,
  );
  const base = {
    _id: material._id,
    name: material.name,
    category: material.category,
    unit: material.unit,
    status,
    unitPriceCents: material.unitPriceCents ?? null,
    color: material.color ?? null,
    imageUrl: image?.url ?? null,
    image,
    ...(viewerIsStaff && material.moderationStatus !== undefined
      ? { moderationStatus: material.moderationStatus }
      : {}),
    ...(viewerIsStaff && material.moderationCategory !== undefined
      ? { moderationCategory: material.moderationCategory }
      : {}),
    ...(viewerIsStaff && material.moderationTaskId !== undefined
      ? { moderationTaskId: material.moderationTaskId }
      : {}),
  };
  return viewerIsStaff
    ? {
        ...base,
        currentStockMilli: material.currentStockMilli,
        reorderThresholdMilli: material.reorderThresholdMilli ?? null,
        costPerUnitCents: material.costPerUnitCents ?? null,
      }
    : base;
}

async function resolveMaterialImage(
  ctx: Pick<QueryCtx, "db" | "storage">,
  material: Doc<"catalogMaterials">,
): Promise<MaterialImageDto | null> {
  if (!material.imageFileId) return null;
  const ref = await resolveFileRefForStorageId(ctx, material.imageFileId);
  if (!ref || ref.url === null) return null;
  return {
    fileId: ref.fileId,
    url: ref.url,
  };
}

function validateMaterialText(args: {
  name?: string;
  category?: string;
  unit?: string;
  color?: string;
}): void {
  if (args.name !== undefined) {
    assertMaxLength(args.name, "name", MODERATION_LIMITS.maxTitleLength);
  }
  if (args.category !== undefined) {
    assertMaxLength(
      args.category,
      "category",
      MODERATION_LIMITS.maxCategoryLength,
    );
  }
  if (args.unit !== undefined) {
    assertMaxLength(args.unit, "unit", MODERATION_LIMITS.maxUnitLength);
  }
  if (args.color !== undefined) {
    assertMaxLength(args.color, "color", MODERATION_LIMITS.maxColorLength);
  }
}

async function loadMaterial(
  ctx: {
    db: {
      get: (
        table: "catalogMaterials",
        id: Id<"catalogMaterials">,
      ) => Promise<Doc<"catalogMaterials"> | null>;
    };
  },
  materialId: Id<"catalogMaterials">,
  organizationId: Id<"organizations">,
): Promise<Doc<"catalogMaterials">> {
  const material = await ctx.db.get("catalogMaterials", materialId);
  if (!material || material.organizationId !== organizationId) {
    throw new ConvexError("Material not found in this organization");
  }
  return material;
}

export const createMaterial = authzMutation({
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
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    validateMaterialText(args);
    if (
      !Number.isSafeInteger(args.initialStockMilli) ||
      args.initialStockMilli < 0
    ) {
      throw new ConvexError("initialStockMilli must be a non-negative integer");
    }
    assertNonNegativeInt(args.reorderThresholdMilli, "reorderThresholdMilli");
    assertNonNegativeInt(args.unitPriceCents, "unitPriceCents");
    assertNonNegativeInt(args.costPerUnitCents, "costPerUnitCents");
    const materialId = await ctx.db.insert("catalogMaterials", {
      organizationId: org._id,
      name: args.name,
      category: args.category,
      unit: args.unit,
      currentStockMilli: args.initialStockMilli,
      reorderThresholdMilli: args.reorderThresholdMilli,
      unitPriceCents: args.unitPriceCents,
      costPerUnitCents: args.costPerUnitCents,
      color: args.color,
    });
    await ctx.db.insert("stockMovements", {
      organizationId: org._id,
      materialId,
      deltaMilli: args.initialStockMilli,
      reason: "initial",
      actorProfileId: ctx.actor.profile._id,
    });
    if (args.imageFileId) {
      const claimed = await claimGatewayFileIds(ctx, {
        fileIds: [args.imageFileId],
        claimedByType: "catalogMaterial",
        claimedById: materialId,
        actorProfileId: ctx.actor.profile._id,
        actorIsPlatformAdmin: hasPlatformPrivilege(
          ctx.actor.profile.privileges,
          "platform.admin",
        ),
        organizationId: org._id,
      });
      const storageId = claimed[0]?.storageId;
      if (storageId) {
        await ctx.db.patch("catalogMaterials", materialId, {
          imageFileId: storageId,
        });
      }
    }
    await enqueueTargetModeration(ctx, {
      organizationId: org._id,
      targetType: "catalogMaterial",
      targetId: materialId,
      texts: catalogMaterialModerationTexts(args),
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "material.created",
      targetType: "catalogMaterial",
      targetId: materialId,
      details: args.name,
    });
    return { materialId };
  },
});

export const updateMaterial = authzMutation({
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
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const material = await loadMaterial(ctx, args.materialId, org._id);
    assertNonNegativeInt(args.reorderThresholdMilli, "reorderThresholdMilli");
    assertNonNegativeInt(args.unitPriceCents, "unitPriceCents");
    assertNonNegativeInt(args.costPerUnitCents, "costPerUnitCents");
    validateMaterialText(args);
    const patch: Partial<Doc<"catalogMaterials">> = {};
    if (args.name !== undefined) patch.name = args.name;
    if (args.category !== undefined) patch.category = args.category;
    if (args.unit !== undefined) patch.unit = args.unit;
    if (args.reorderThresholdMilli !== undefined) {
      patch.reorderThresholdMilli = args.reorderThresholdMilli;
    }
    if (args.unitPriceCents !== undefined)
      patch.unitPriceCents = args.unitPriceCents;
    if (args.costPerUnitCents !== undefined) {
      patch.costPerUnitCents = args.costPerUnitCents;
    }
    if (args.color !== undefined) patch.color = args.color;
    if (args.imageFileId !== undefined) {
      const claimed = await claimGatewayFileIds(ctx, {
        fileIds: [args.imageFileId],
        claimedByType: "catalogMaterial",
        claimedById: material._id,
        actorProfileId: ctx.actor.profile._id,
        actorIsPlatformAdmin: hasPlatformPrivilege(
          ctx.actor.profile.privileges,
          "platform.admin",
        ),
        organizationId: org._id,
      });
      const storageId = claimed[0]?.storageId;
      if (storageId) patch.imageFileId = storageId;
    }
    if (Object.keys(patch).length === 0) return;
    await ctx.db.patch("catalogMaterials", material._id, patch);
    const finalMaterial = { ...material, ...patch };
    if (
      !sameTextList(
        catalogMaterialModerationTexts(material),
        catalogMaterialModerationTexts(finalMaterial),
      )
    ) {
      await enqueueTargetModeration(ctx, {
        organizationId: org._id,
        targetType: "catalogMaterial",
        targetId: material._id,
        texts: catalogMaterialModerationTexts(finalMaterial),
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "material.updated",
      targetType: "catalogMaterial",
      targetId: material._id,
      details: Object.keys(patch).join(","),
    });
  },
});

/**
 * Apply a ledger-backed stock delta in the caller's transaction.
 * Throws ConvexError when the movement would go below zero or the
 * referenceId was already used for this material (replay-safe).
 */
export async function applyStockDelta(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  args: {
    material: Doc<"catalogMaterials">;
    deltaMilli: number;
    reason: "initial" | "usage" | "restore" | "adjustment";
    actorProfileId?: Id<"userProfile">;
    referenceId?: string;
  },
): Promise<number> {
  if (args.deltaMilli === 0) {
    throw new ConvexError("deltaMilli must not be zero");
  }
  if (args.referenceId) {
    const prior = await ctx.db
      .query("stockMovements")
      .withIndex("by_material", (q) => q.eq("materialId", args.material._id))
      .collect();
    if (prior.some((m) => m.referenceId === args.referenceId)) {
      throw new ConvexError(`Duplicate stock reference: ${args.referenceId}`);
    }
  }
  let next: number;
  try {
    next = applyStockMovement({
      currentMilli: args.material.currentStockMilli,
      deltaMilli: args.deltaMilli,
    });
  } catch {
    throw new ConvexError("Insufficient stock for this movement");
  }
  await ctx.db.patch("catalogMaterials", args.material._id, {
    currentStockMilli: next,
  });
  await ctx.db.insert("stockMovements", {
    organizationId: args.material.organizationId,
    materialId: args.material._id,
    deltaMilli: args.deltaMilli,
    reason: args.reason,
    actorProfileId: args.actorProfileId,
    referenceId: args.referenceId,
  });
  return next;
}

export const adjustStock = authzMutation({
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
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const material = await loadMaterial(ctx, args.materialId, org._id);
    const next = await applyStockDelta(ctx, {
      material,
      deltaMilli: args.deltaMilli,
      reason: args.reason,
      actorProfileId: ctx.actor.profile._id,
      referenceId: args.referenceId,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "material.stockAdjusted",
      targetType: "catalogMaterial",
      targetId: material._id,
      details: `${args.deltaMilli} (${args.reason})`,
    });
    return { currentStockMilli: next };
  },
});

function assertNonNegativeInt(value: number | undefined, field: string): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ConvexError(`${field} must be a non-negative safe integer`);
  }
}

async function orgEventTypeIds(
  ctx: { db: QueryCtx["db"] },
  organizationId: Id<"organizations">,
): Promise<Array<Id<"eventTypes">>> {
  const active = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_status", (q) =>
      q.eq("organizationId", organizationId).eq("status", "active"),
    )
    .collect();
  const archived = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_status", (q) =>
      q.eq("organizationId", organizationId).eq("status", "archived"),
    )
    .collect();
  return [...active, ...archived].map((row) => row._id);
}

export const deleteMaterial = authzMutation({
  args: { materialId: v.id("catalogMaterials") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const material = await loadMaterial(ctx, args.materialId, org._id);
    const typeIds = await orgEventTypeIds(ctx, org._id);
    for (const eventTypeId of typeIds) {
      const joins = await ctx.db
        .query("eventTypeMaterials")
        .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
        .collect();
      if (joins.some((join) => join.materialId === material._id)) {
        throw new ConvexError(
          "Material is referenced by an event type; remove the reference first.",
        );
      }
    }
    const future = await ctx.db
      .query("occurrences")
      .withIndex("by_org_start", (q) =>
        q.eq("organizationId", org._id).gte("startsAt", Date.now()),
      )
      .collect();
    if (
      future.some(
        (o) => o.status !== "cancelled" && o.materialIds.includes(material._id),
      )
    ) {
      throw new ConvexError(
        "Material is used by upcoming occurrences; cancel those first.",
      );
    }
    const materialRows = await ctx.db.query("bookingMaterials").collect();
    if (
      materialRows.some(
        (row) =>
          row.organizationId === org._id && row.materialId === material._id,
      )
    ) {
      throw new ConvexError(
        "Material is referenced by booking materials; remove those references first.",
      );
    }
    await ctx.db.delete("catalogMaterials", material._id);
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "material.deleted",
      targetType: "catalogMaterial",
      targetId: material._id,
    });
  },
});

export const listMaterials = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const staff = isModerationStaff(ctx.actor);
    const rows = await ctx.db
      .query("catalogMaterials")
      .withIndex("by_org_category", (q) => q.eq("organizationId", org._id))
      .collect();
    const visible = staff
      ? rows
      : rows.filter((r) => isPubliclyVisibleModeration(r.moderationStatus));
    const out = [];
    for (const r of visible) {
      const image = await resolveMaterialImage(ctx, r);
      out.push(toDto(r, staff, image));
    }
    return out;
  },
});

export const getMaterial = authzQuery({
  args: { materialId: v.id("catalogMaterials") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const material = await loadMaterial(ctx, args.materialId, org._id);
    const staff = isModerationStaff(ctx.actor);
    if (!staff && !isPubliclyVisibleModeration(material.moderationStatus)) {
      throw new ConvexError("Material is not available");
    }
    const image = await resolveMaterialImage(ctx, material);
    return toDto(material, staff, image);
  },
});

export const listStockMovements = authzQuery({
  args: { materialId: v.id("catalogMaterials") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const movements = await ctx.db
      .query("stockMovements")
      .withIndex("by_material", (q) => q.eq("materialId", args.materialId))
      .collect();
    // Material may have been deleted after ledger creation; the ledger
    // itself carries the org, so authorize against the first movement.
    if (movements.length > 0 && movements[0]?.organizationId !== org._id) {
      throw new ConvexError("Material not found in this organization");
    }
    if (movements.length === 0) {
      await loadMaterial(ctx, args.materialId, org._id);
    }
    return movements
      .filter((m) => m.organizationId === org._id)
      .sort((a, b) => b._creationTime - a._creationTime)
      .slice(0, 100);
  },
});

/** Recompute cached stock from the ledger; repairs drift if found. */
export const reconcileMaterialStock = internalMutation({
  args: { materialId: v.id("catalogMaterials") },
  handler: async (ctx, args) => {
    const material = await ctx.db.get("catalogMaterials", args.materialId);
    if (!material) throw new ConvexError("Material not found");
    const movements = await ctx.db
      .query("stockMovements")
      .withIndex("by_material", (q) => q.eq("materialId", args.materialId))
      .collect();
    const expected = movements.reduce((sum, m) => sum + m.deltaMilli, 0);
    const actual = material.currentStockMilli;
    const repaired = expected !== actual;
    if (repaired) {
      await ctx.db.patch("catalogMaterials", material._id, {
        currentStockMilli: expected,
      });
      await writeAudit(ctx, {
        organizationId: material.organizationId,
        action: "material.stockReconciled",
        targetType: "catalogMaterial",
        targetId: material._id,
        details: `actual=${actual} expected=${expected}`,
      });
    }
    return { expected, actual, repaired };
  },
});
