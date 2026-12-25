// Catalog domain service: catalogMaterials and stockMovements persistence and
// business rules. Endpoint handlers stay thin (authz + args validators) and
// delegate here; other domains should call the exported source/query helpers
// instead of reading or writing the catalogMaterials or stockMovements tables
// directly.
import { ConvexError } from "convex/values";
import { applyStockMovement, deriveStockStatus } from "../../../shared/ledger";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import {
  getBookingById,
  getBookingLineById,
  listBookingMaterialsByOrgMaterial,
} from "../../bookings/service";
import {
  assertMaxLength,
  catalogMaterialModerationTexts,
  enqueueTargetModeration,
  MODERATION_LIMITS,
  sameTextList,
} from "../../content/service";
import {
  getEventTypeById,
  listEventTypeMaterialDocsByMaterial,
  listOccurrenceDocsByOrgWindow,
} from "../../events/service";
import {
  claimGatewayFileIds,
  releaseGatewayFileClaimsByStorageIds,
  resolveFileRefForStorageId,
} from "../../filesGateway/service";
import { writeAudit } from "../../lib/audit";
import {
  isModerationVisible,
  type ModerationStatus,
} from "../../lib/moderationState";

const MAX_CATALOG_LIST = 500;
/**
 * Absolute scanned-row safety bound for non-staff viewer lists. The
 * returned-row cap is `MAX_CATALOG_LIST`; this bound caps how many raw
 * (mostly moderation-hidden) rows one listing may scan before failing
 * closed.
 */
const MAX_CATALOG_VIEWER_SCAN = 10000;
const CATALOG_VIEWER_BATCH = 100;
const MAX_CATALOG_BULK_IDS = 500;
/** Hard cap for bounded stock ledger scans/counts. */
export const MAX_STOCK_MOVEMENT_SCAN = 2000;
const MAX_STOCK_MOVEMENT_LIST_SCAN = 500;
const MAX_MATERIAL_BOOKING_ROWS_SCAN = 1000;
const MAX_EVENT_TYPE_REFERENCE_SCAN = 1000;
const MAX_MATERIAL_OCCURRENCE_SCAN = 1000;
const MAX_OCCURRENCE_DURATION_MS = 31 * 86_400_000;
const MAX_REFERENCE_ID_LENGTH = 200;

type ReadCtx = Pick<QueryCtx, "db">;
type ReadStorageCtx = Pick<QueryCtx, "db" | "storage">;
type WriteCtx = Pick<MutationCtx, "db">;

function assertImageFileMimes(
  files: ReadonlyArray<{ mimeType: string; originalName: string }>,
  label: string,
): void {
  for (const file of files) {
    const mime = file.mimeType.toLowerCase();
    if (!mime.startsWith("image/")) {
      throw new ConvexError(
        `${label} must be image files (got ${file.mimeType} for ${file.originalName})`,
      );
    }
  }
}

export interface MaterialImageDto {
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

/** Viewer-scoped material DTO: member-safe projection with staff-only fields. */
export type MaterialDto = ReturnType<typeof toDto>;

async function resolveMaterialImage(
  ctx: ReadStorageCtx,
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

function assertNonNegativeInt(value: number | undefined, field: string): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ConvexError(`${field} must be a non-negative safe integer`);
  }
}

/**
 * Load a catalog material scoped to an organization.
 *
 * Returns `null` when the material does not exist or belongs to another
 * organization. Cross-domain callers should use this source helper instead of
 * reading the `catalogMaterials` table directly.
 */
export async function getMaterialById(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    materialId: Id<"catalogMaterials">;
  },
): Promise<Doc<"catalogMaterials"> | null> {
  const material = await ctx.db.get("catalogMaterials", args.materialId);
  if (!material || material.organizationId !== args.organizationId) {
    return null;
  }
  return material;
}

async function requireMaterialInOrganization(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    materialId: Id<"catalogMaterials">;
  },
): Promise<Doc<"catalogMaterials">> {
  const material = await getMaterialById(ctx, args);
  if (!material) {
    throw new ConvexError("Material not found in this organization");
  }
  return material;
}

/**
 * List raw catalog material documents for an organization using the bounded
 * `by_org_category` scan (max 500 rows). Intended as a source helper for other
 * domains; moderation visibility filtering, DTO projection, and image URLs are
 * applied by `listMaterialsForViewer`.
 */
export async function listMaterialDocs(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations"> },
): Promise<Array<Doc<"catalogMaterials">>> {
  return await ctx.db
    .query("catalogMaterials")
    .withIndex("by_org_category", (q) =>
      q.eq("organizationId", args.organizationId),
    )
    .take(MAX_CATALOG_LIST);
}

/** Arguments for bounded material page scans. */
export interface ListMaterialDocsPageArgs {
  organizationId: Id<"organizations">;
  /** Requested row cap in [1, 500]; defaults to max. */
  limit?: number;
  /** Opaque pagination cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

/** Bounded material page result with explicit overflow flag. */
export interface ListMaterialDocsPageResult {
  rows: Array<Doc<"catalogMaterials">>;
  truncated: boolean;
  /** Continuation cursor when `truncated` is true. */
  nextCursor?: string;
}

interface MaterialPageCursor {
  category: string;
  creationTime: number;
  id: Id<"catalogMaterials">;
}

function decodeMaterialPageCursor(raw: string): MaterialPageCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConvexError("Invalid material page cursor");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConvexError("Invalid material page cursor");
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.category !== "string" ||
    typeof obj.creationTime !== "number" ||
    !Number.isFinite(obj.creationTime) ||
    typeof obj.id !== "string"
  ) {
    throw new ConvexError("Invalid material page cursor");
  }
  return {
    category: obj.category,
    creationTime: obj.creationTime,
    id: obj.id as Id<"catalogMaterials">,
  };
}

function encodeMaterialPageCursor(material: Doc<"catalogMaterials">): string {
  return JSON.stringify({
    category: material.category,
    creationTime: material._creationTime,
    id: material._id,
  });
}

/**
 * Bounded page variant of `listMaterialDocs`: scans the `by_org_category`
 * index up to `limit` rows starting after `cursor` (category, creation time,
 * id keyset) and returns `truncated: true` plus `nextCursor` when another
 * material exists past the cap. Invalid limits/cursors fail closed.
 */
export async function listMaterialDocsPage(
  ctx: ReadCtx,
  args: ListMaterialDocsPageArgs,
): Promise<ListMaterialDocsPageResult> {
  const limit = args.limit ?? MAX_CATALOG_LIST;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CATALOG_LIST) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_CATALOG_LIST}]`,
    );
  }
  const cursor =
    args.cursor !== undefined ? decodeMaterialPageCursor(args.cursor) : null;
  let raw: Array<Doc<"catalogMaterials">>;
  if (cursor === null) {
    raw = await ctx.db
      .query("catalogMaterials")
      .withIndex("by_org_category", (q) =>
        q.eq("organizationId", args.organizationId),
      )
      .order("asc")
      .take(limit + 1);
  } else {
    // Resume strictly within the cursor category from its creation-time
    // boundary (equality on category avoids re-scanning earlier same-category
    // prefix rows), then continue into subsequent categories with gt.
    const sameCategory = await ctx.db
      .query("catalogMaterials")
      .withIndex("by_org_category", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("category", cursor.category)
          .gte("_creationTime", cursor.creationTime),
      )
      .order("asc")
      // Keyset cursor tie-break skips same-time rows at/before the cursor id.
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) =>
        q.or(
          q.gt(q.field("_creationTime"), cursor.creationTime),
          q.and(
            q.eq(q.field("_creationTime"), cursor.creationTime),
            q.gt(q.field("_id"), cursor.id),
          ),
        ),
      )
      .take(limit + 1);
    if (sameCategory.length > limit) {
      raw = sameCategory;
    } else {
      const remaining = limit - sameCategory.length;
      const laterCategories = await ctx.db
        .query("catalogMaterials")
        .withIndex("by_org_category", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .gt("category", cursor.category),
        )
        .order("asc")
        .take(remaining + 1);
      raw = [...sameCategory, ...laterCategories];
    }
  }
  const truncated = raw.length > limit;
  const rows = truncated ? raw.slice(0, limit) : raw;
  const last = rows[rows.length - 1];
  return {
    rows,
    truncated,
    ...(truncated && last !== undefined
      ? { nextCursor: encodeMaterialPageCursor(last) }
      : {}),
  };
}

/**
 * Load multiple catalog materials scoped to an organization.
 *
 * The result is positionally aligned with `materialIds`; entries are `null`
 * when the material is missing or belongs to another organization. Input is
 * bounded to 500 ids with fail-closed overflow. Cross-domain callers should
 * use this source helper instead of reading `catalogMaterials` directly.
 */
export async function getMaterialsByIds(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    materialIds: ReadonlyArray<Id<"catalogMaterials">>;
  },
): Promise<Array<Doc<"catalogMaterials"> | null>> {
  if (args.materialIds.length > MAX_CATALOG_BULK_IDS) {
    throw new ConvexError(
      `materialIds must contain at most ${MAX_CATALOG_BULK_IDS} ids`,
    );
  }
  const out: Array<Doc<"catalogMaterials"> | null> = [];
  for (const materialId of args.materialIds) {
    out.push(
      await getMaterialById(ctx, {
        organizationId: args.organizationId,
        materialId,
      }),
    );
  }
  return out;
}

/**
 * Load existing catalog materials for multiple ids scoped to an organization,
 * in deduped input order, omitting missing or cross-organization rows. Input
 * is bounded to 500 ids with fail-closed overflow.
 */
export async function listMaterialsByIds(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    materialIds: ReadonlyArray<Id<"catalogMaterials">>;
  },
): Promise<Array<Doc<"catalogMaterials">>> {
  if (args.materialIds.length > MAX_CATALOG_BULK_IDS) {
    throw new ConvexError(
      `materialIds must contain at most ${MAX_CATALOG_BULK_IDS} ids`,
    );
  }
  const seen = new Set<Id<"catalogMaterials">>();
  const out: Array<Doc<"catalogMaterials">> = [];
  for (const materialId of args.materialIds) {
    if (seen.has(materialId)) continue;
    seen.add(materialId);
    const material = await getMaterialById(ctx, {
      organizationId: args.organizationId,
      materialId,
    });
    if (material) out.push(material);
  }
  return out;
}

/** Arguments for `applyMaterialModerationState`. */
export interface ApplyMaterialModerationStateArgs {
  materialId: Id<"catalogMaterials">;
  moderationStatus: ModerationStatus;
  /**
   * Written on every call; pass `undefined` (or omit) to clear the stored
   * moderation category.
   */
  moderationCategory?: string | undefined;
  /**
   * Pass `moderationTaskId: undefined` explicitly to clear the task pointer;
   * omit the property to leave it untouched (matching moderation queue
   * result/failure patches).
   */
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  /** When provided, the patch only applies to the org-owned material. */
  organizationId?: Id<"organizations">;
}

/**
 * Apply a moderation status/category (and optionally a task pointer) to an
 * existing catalog material. Returns `false` when the material is missing or
 * an `organizationId` was supplied and does not match. Explicitly passing
 * `moderationTaskId: undefined` clears the task pointer; omitting the property
 * leaves it unchanged. Cross-domain boundary helper for the moderation queue.
 */
export async function applyMaterialModerationState(
  ctx: WriteCtx,
  args: ApplyMaterialModerationStateArgs,
): Promise<boolean> {
  const material = await ctx.db.get("catalogMaterials", args.materialId);
  if (!material) return false;
  if (
    args.organizationId !== undefined &&
    material.organizationId !== args.organizationId
  ) {
    return false;
  }
  const patch: {
    moderationStatus: ModerationStatus;
    moderationCategory: string | undefined;
    moderationTaskId?: Id<"moderationTasks"> | undefined;
  } = {
    moderationStatus: args.moderationStatus,
    moderationCategory: args.moderationCategory,
  };
  if (Object.hasOwn(args, "moderationTaskId")) {
    patch.moderationTaskId = args.moderationTaskId;
  }
  await ctx.db.patch("catalogMaterials", material._id, patch);
  return true;
}

/**
 * Clear a catalog material's moderation task pointer when it still references
 * the given task. Returns `true` when the pointer was cleared. Cross-domain
 * boundary helper for moderation task deletion/retention.
 */
export async function clearMaterialModerationTaskReference(
  ctx: WriteCtx,
  args: {
    materialId: Id<"catalogMaterials">;
    moderationTaskId: Id<"moderationTasks">;
  },
): Promise<boolean> {
  const material = await ctx.db.get("catalogMaterials", args.materialId);
  if (!material || material.moderationTaskId !== args.moderationTaskId) {
    return false;
  }
  await ctx.db.patch("catalogMaterials", material._id, {
    moderationTaskId: undefined,
  });
  return true;
}

export interface CreateMaterialArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsPlatformAdmin: boolean;
  name: string;
  category: string;
  unit: string;
  initialStockMilli: number;
  reorderThresholdMilli?: number;
  unitPriceCents?: number;
  costPerUnitCents?: number;
  color?: string;
  imageFileId?: Id<"fileRecords">;
}

/**
 * Create a catalog material with its initial stock movement, claim any gateway
 * image, enqueue text moderation, and write the `material.created` audit row.
 */
export async function createMaterial(
  ctx: MutationCtx,
  args: CreateMaterialArgs,
): Promise<{ materialId: Id<"catalogMaterials"> }> {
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
    organizationId: args.organizationId,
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
    organizationId: args.organizationId,
    materialId,
    deltaMilli: args.initialStockMilli,
    reason: "initial",
    actorProfileId: args.actorProfileId,
  });
  if (args.imageFileId) {
    const claimed = await claimGatewayFileIds(ctx, {
      fileIds: [args.imageFileId],
      claimedByType: "catalogMaterial",
      claimedById: materialId,
      actorProfileId: args.actorProfileId,
      actorIsPlatformAdmin: args.actorIsPlatformAdmin,
      organizationId: args.organizationId,
    });
    assertImageFileMimes(claimed, "Material image");
    const storageId = claimed[0]?.storageId;
    if (!storageId) {
      throw new ConvexError("Unable to claim material image");
    }
    await ctx.db.patch("catalogMaterials", materialId, {
      imageFileId: storageId,
    });
  }
  await enqueueTargetModeration(ctx, {
    organizationId: args.organizationId,
    targetType: "catalogMaterial",
    targetId: materialId,
    texts: catalogMaterialModerationTexts(args),
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "material.created",
    targetType: "catalogMaterial",
    targetId: materialId,
    details: args.name,
  });
  return { materialId };
}

export interface UpdateMaterialArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsPlatformAdmin: boolean;
  materialId: Id<"catalogMaterials">;
  name?: string;
  category?: string;
  unit?: string;
  reorderThresholdMilli?: number;
  unitPriceCents?: number;
  costPerUnitCents?: number;
  color?: string;
  imageFileId?: Id<"fileRecords">;
}

/**
 * Update a catalog material. Replaces/releases gateway image claims as needed,
 * re-enqueues text moderation when moderation texts change, and writes the
 * `material.updated` audit row (empty patches are a no-op with no audit).
 */
export async function updateMaterial(
  ctx: MutationCtx,
  args: UpdateMaterialArgs,
): Promise<void> {
  const material = await requireMaterialInOrganization(ctx, {
    organizationId: args.organizationId,
    materialId: args.materialId,
  });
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
  const previousImageStorageId = material.imageFileId;
  let nextImageStorageId: Id<"_storage"> | undefined;
  if (args.imageFileId !== undefined) {
    const claimed = await claimGatewayFileIds(ctx, {
      fileIds: [args.imageFileId],
      claimedByType: "catalogMaterial",
      claimedById: material._id,
      actorProfileId: args.actorProfileId,
      actorIsPlatformAdmin: args.actorIsPlatformAdmin,
      organizationId: args.organizationId,
    });
    assertImageFileMimes(claimed, "Material image");
    const storageId = claimed[0]?.storageId;
    if (!storageId) {
      throw new ConvexError("Unable to claim material image");
    }
    nextImageStorageId = storageId;
    patch.imageFileId = storageId;
  }
  if (Object.keys(patch).length === 0) return;
  await ctx.db.patch("catalogMaterials", material._id, patch);
  if (
    nextImageStorageId !== undefined &&
    previousImageStorageId !== undefined &&
    previousImageStorageId !== nextImageStorageId
  ) {
    await releaseGatewayFileClaimsByStorageIds(ctx, {
      storageIds: [previousImageStorageId],
      claimedByType: "catalogMaterial",
      claimedById: material._id,
    });
  }
  const finalMaterial = { ...material, ...patch };
  if (
    !sameTextList(
      catalogMaterialModerationTexts(material),
      catalogMaterialModerationTexts(finalMaterial),
    )
  ) {
    await enqueueTargetModeration(ctx, {
      organizationId: args.organizationId,
      targetType: "catalogMaterial",
      targetId: material._id,
      texts: catalogMaterialModerationTexts(finalMaterial),
    });
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "material.updated",
    targetType: "catalogMaterial",
    targetId: material._id,
    details: Object.keys(patch).join(","),
  });
}

export interface ApplyStockDeltaArgs {
  material: Doc<"catalogMaterials">;
  deltaMilli: number;
  reason: "initial" | "usage" | "restore" | "adjustment";
  actorProfileId?: Id<"userProfile">;
  referenceId?: string;
}

/**
 * Apply a ledger-backed stock delta in the caller's transaction.
 *
 * Cross-domain stock mutation API (bookings call this instead of writing
 * `catalogMaterials` or `stockMovements` directly). Throws ConvexError when
 * the delta is invalid or would overflow, the movement would go below zero
 * ("Insufficient stock"), or the `referenceId` was already used for this
 * material (replay-safe).
 */
export async function applyStockDelta(
  ctx: WriteCtx,
  args: ApplyStockDeltaArgs,
): Promise<number> {
  if (!Number.isSafeInteger(args.deltaMilli) || args.deltaMilli === 0) {
    throw new ConvexError("deltaMilli must be a non-zero safe integer");
  }
  if (args.referenceId !== undefined) {
    if (
      typeof args.referenceId !== "string" ||
      args.referenceId.trim().length === 0 ||
      args.referenceId.length > MAX_REFERENCE_ID_LENGTH
    ) {
      throw new ConvexError(
        `referenceId must be a non-empty string of at most ${MAX_REFERENCE_ID_LENGTH} characters`,
      );
    }
    const prior = await ctx.db
      .query("stockMovements")
      .withIndex("by_material", (q) => q.eq("materialId", args.material._id))
      .take(MAX_STOCK_MOVEMENT_SCAN + 1);
    if (prior.length > MAX_STOCK_MOVEMENT_SCAN) {
      throw new ConvexError(
        `Too many stock movements to verify referenceId (max ${MAX_STOCK_MOVEMENT_SCAN})`,
      );
    }
    if (prior.some((m) => m.referenceId === args.referenceId)) {
      throw new ConvexError(`Duplicate stock reference: ${args.referenceId}`);
    }
  }
  if (!Number.isSafeInteger(args.material.currentStockMilli)) {
    throw new ConvexError("Material currentStockMilli must be a safe integer");
  }
  let next: number;
  try {
    next = applyStockMovement({
      currentMilli: args.material.currentStockMilli,
      deltaMilli: args.deltaMilli,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("stock would go below minimum")) {
      throw new ConvexError("Insufficient stock for this movement");
    }
    throw new ConvexError(`Invalid stock movement: ${message}`);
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

/** Arguments for `listStockMovementDocsByMaterial`. */
export interface ListStockMovementDocsByMaterialArgs {
  materialId: Id<"catalogMaterials">;
  /** When provided, only ledger rows for this organization are returned. */
  organizationId?: Id<"organizations">;
  /**
   * Optional explicit row limit in [1, 2000]. When omitted, every ledger row
   * for the material is returned up to 2000 and overflow fails closed.
   */
  limit?: number;
  /** Chronological direction by `_creationTime`; defaults to newest first. */
  order?: "asc" | "desc";
}

/**
 * Load raw stock movement documents for a material using the bounded
 * `by_material` index. Results are ordered by `_creationTime` (newest first by
 * default), optionally filtered to an organization, and capped at 2000 rows.
 * Without an explicit `limit`, >2000 movements fail closed instead of being
 * silently truncated. Cross-domain callers should use this helper instead of
 * querying `stockMovements` directly.
 */
export async function listStockMovementDocsByMaterial(
  ctx: ReadCtx,
  args: ListStockMovementDocsByMaterialArgs,
): Promise<Array<Doc<"stockMovements">>> {
  const order = args.order ?? "desc";
  if (order !== "asc" && order !== "desc") {
    throw new ConvexError("order must be asc or desc");
  }
  let rows: Array<Doc<"stockMovements">>;
  if (args.limit !== undefined) {
    const limit = args.limit;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_STOCK_MOVEMENT_SCAN
    ) {
      throw new ConvexError(
        `limit must be an integer in [1, ${MAX_STOCK_MOVEMENT_SCAN}]`,
      );
    }
    rows = await ctx.db
      .query("stockMovements")
      .withIndex("by_material", (q) => q.eq("materialId", args.materialId))
      .order(order)
      .take(limit);
  } else {
    rows = await ctx.db
      .query("stockMovements")
      .withIndex("by_material", (q) => q.eq("materialId", args.materialId))
      .order(order)
      .take(MAX_STOCK_MOVEMENT_SCAN + 1);
    if (rows.length > MAX_STOCK_MOVEMENT_SCAN) {
      throw new ConvexError(
        `Too many stock movements to list for material (max ${MAX_STOCK_MOVEMENT_SCAN})`,
      );
    }
  }
  if (args.organizationId === undefined) return rows;
  return rows.filter((row) => row.organizationId === args.organizationId);
}

/** Result of a bounded stock-ledger sum with scan telemetry. */
export interface StockMovementSumResult {
  total: number;
  /** Number of stock movement rows read by the bounded ledger scan. */
  scanned: number;
}

/**
 * Sum a material's stock ledger deltas, returning both the total and the
 * number of ledger rows scanned so callers (periodic reconciliation) can bound
 * nested document reads across many materials. Fails closed on >2000
 * movements, cross-material rows, non-safe-integer deltas, or summed totals
 * outside the safe-integer range. When `organizationId` is provided, any ledger
 * row owned by another organization also fails closed instead of being
 * silently ignored.
 */
export async function sumStockMovementsForMaterialWithStats(
  ctx: ReadCtx,
  args: {
    materialId: Id<"catalogMaterials">;
    organizationId?: Id<"organizations">;
    /** Optional telemetry callback with rows actually read before validation. */
    onScanned?: (scanned: number) => void;
  },
): Promise<StockMovementSumResult> {
  const movements = await ctx.db
    .query("stockMovements")
    .withIndex("by_material", (q) => q.eq("materialId", args.materialId))
    .take(MAX_STOCK_MOVEMENT_SCAN + 1);
  args.onScanned?.(movements.length);
  if (movements.length > MAX_STOCK_MOVEMENT_SCAN) {
    throw new ConvexError(
      `Too many stock movements to sum for material (max ${MAX_STOCK_MOVEMENT_SCAN})`,
    );
  }
  let totalBig = 0n;
  for (const movement of movements) {
    if (movement.materialId !== args.materialId) {
      throw new ConvexError("Stock movement material mismatch");
    }
    if (
      args.organizationId !== undefined &&
      movement.organizationId !== args.organizationId
    ) {
      throw new ConvexError("Stock movement organization mismatch");
    }
    if (!Number.isSafeInteger(movement.deltaMilli)) {
      throw new ConvexError("Stock movement deltaMilli must be a safe integer");
    }
    totalBig += BigInt(movement.deltaMilli);
  }
  if (
    totalBig > BigInt(Number.MAX_SAFE_INTEGER) ||
    totalBig < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    throw new ConvexError(
      "Stock movement total exceeds the safe integer range",
    );
  }
  return { total: Number(totalBig), scanned: movements.length };
}

/**
 * Sum a material's stock ledger deltas, failing closed on >2000 movements,
 * cross-material rows, non-safe-integer deltas, or summed totals outside the
 * safe-integer range. When `organizationId` is provided, any ledger row owned
 * by another organization also fails closed instead of being silently ignored.
 */
export async function sumStockMovementsForMaterial(
  ctx: ReadCtx,
  args: {
    materialId: Id<"catalogMaterials">;
    organizationId?: Id<"organizations">;
  },
): Promise<number> {
  const result = await sumStockMovementsForMaterialWithStats(ctx, args);
  return result.total;
}

export interface AdjustStockArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  materialId: Id<"catalogMaterials">;
  deltaMilli: number;
  reason: "adjustment" | "usage" | "restore";
  referenceId?: string;
}

/**
 * Adjust a material's stock through the ledger and audit the change with
 * reason `initial | usage | restore | adjustment` context.
 */
export async function adjustStock(
  ctx: MutationCtx,
  args: AdjustStockArgs,
): Promise<{ currentStockMilli: number }> {
  const material = await requireMaterialInOrganization(ctx, {
    organizationId: args.organizationId,
    materialId: args.materialId,
  });
  const next = await applyStockDelta(ctx, {
    material,
    deltaMilli: args.deltaMilli,
    reason: args.reason,
    actorProfileId: args.actorProfileId,
    referenceId: args.referenceId,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "material.stockAdjusted",
    targetType: "catalogMaterial",
    targetId: material._id,
    details: `${args.deltaMilli} (${args.reason})`,
  });
  return { currentStockMilli: next };
}

export interface DeleteMaterialArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  materialId: Id<"catalogMaterials">;
}

/**
 * Delete a material after verifying it has no same-org event-type joins,
 * upcoming/ongoing scheduled occurrences, or positive-quantity booking
 * material rows; releases any claimed image and writes `material.deleted`.
 */
export async function deleteMaterial(
  ctx: WriteCtx,
  args: DeleteMaterialArgs,
): Promise<void> {
  const material = await requireMaterialInOrganization(ctx, {
    organizationId: args.organizationId,
    materialId: args.materialId,
  });
  const joinScan = await listEventTypeMaterialDocsByMaterial(ctx, {
    materialId: material._id,
    limit: MAX_EVENT_TYPE_REFERENCE_SCAN,
  });
  if (joinScan.truncated) {
    throw new ConvexError(
      `Too many event type references to validate material deletion (max ${MAX_EVENT_TYPE_REFERENCE_SCAN})`,
    );
  }
  for (const join of joinScan.rows) {
    const eventType = await getEventTypeById(ctx, {
      organizationId: args.organizationId,
      eventTypeId: join.eventTypeId,
    });
    if (eventType) {
      throw new ConvexError(
        "Material is referenced by an event type; remove the reference first.",
      );
    }
  }
  const now = Date.now();
  const futureScan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
    rangeStart: now - MAX_OCCURRENCE_DURATION_MS,
    limit: MAX_MATERIAL_OCCURRENCE_SCAN,
  });
  if (futureScan.truncated) {
    throw new ConvexError(
      `Too many occurrences to validate material deletion (max ${MAX_MATERIAL_OCCURRENCE_SCAN})`,
    );
  }
  const future = futureScan.rows;
  if (
    future.some(
      (o) =>
        o.status !== "cancelled" &&
        o.endsAt > now &&
        o.materialIds.includes(material._id),
    )
  ) {
    throw new ConvexError(
      "Material is used by upcoming occurrences; cancel those first.",
    );
  }
  const materialScan = await listBookingMaterialsByOrgMaterial(ctx, {
    organizationId: args.organizationId,
    materialId: material._id,
    limit: MAX_MATERIAL_BOOKING_ROWS_SCAN,
  });
  if (materialScan.truncated) {
    throw new ConvexError(
      `Too many booking materials to validate material deletion (max ${MAX_MATERIAL_BOOKING_ROWS_SCAN})`,
    );
  }
  const materialRows = materialScan.rows;
  // Service bookings may create zero-quantity material snapshot rows;
  // only rows that actually reserve stock block deletion. Positive rows
  // whose booking is cancelled/rejected are skipped (mirroring
  // `deleteResource`): they no longer reserve stock, while live/completed
  // (and missing/foreign) bookings still block deletion.
  const bookingCache = new Map<Id<"bookings">, Doc<"bookings"> | null>();
  const lineCache = new Map<Id<"bookingLines">, Doc<"bookingLines"> | null>();
  for (const row of materialRows) {
    if (row.quantityMilli <= 0) continue;
    let line = lineCache.get(row.bookingLineId);
    if (line === undefined) {
      line = await getBookingLineById(ctx, {
        organizationId: args.organizationId,
        lineId: row.bookingLineId,
      });
      lineCache.set(row.bookingLineId, line);
    }
    if (!line) {
      throw new ConvexError(
        "Material is referenced by booking materials; remove those references first.",
      );
    }
    let booking = bookingCache.get(line.bookingId);
    if (booking === undefined) {
      booking = await getBookingById(ctx, {
        bookingId: line.bookingId,
        organizationId: args.organizationId,
      });
      bookingCache.set(line.bookingId, booking);
    }
    if (
      booking &&
      (booking.status === "cancelled" || booking.status === "rejected")
    ) {
      continue;
    }
    throw new ConvexError(
      "Material is referenced by booking materials; remove those references first.",
    );
  }
  if (material.imageFileId !== undefined) {
    await releaseGatewayFileClaimsByStorageIds(ctx, {
      storageIds: [material.imageFileId],
      claimedByType: "catalogMaterial",
      claimedById: material._id,
    });
  }
  await ctx.db.delete("catalogMaterials", material._id);
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "material.deleted",
    targetType: "catalogMaterial",
    targetId: material._id,
  });
}

export interface ListMaterialsForViewerArgs {
  organizationId: Id<"organizations">;
  viewerIsStaff: boolean;
}

/**
 * Collect up to `MAX_CATALOG_LIST` moderation-visible materials for a
 * non-staff viewer by paging the `by_org_category` index with the
 * `listMaterialDocsPage` keyset (category, creation time, id) in batches,
 * so hidden pending/flagged rows never consume the returned-row cap and
 * the category/creation order matches the raw list order. Scanning more
 * than `MAX_CATALOG_VIEWER_SCAN` raw rows fails closed.
 */
async function listVisibleMaterialDocsForViewer(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations"> },
): Promise<Array<Doc<"catalogMaterials">>> {
  const visible: Array<Doc<"catalogMaterials">> = [];
  let scanned = 0;
  let cursor: string | undefined;
  while (visible.length < MAX_CATALOG_LIST) {
    const page = await listMaterialDocsPage(ctx, {
      organizationId: args.organizationId,
      limit: CATALOG_VIEWER_BATCH,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    scanned += page.rows.length;
    if (scanned > MAX_CATALOG_VIEWER_SCAN) {
      throw new ConvexError(
        `Too many catalog materials to list for viewer (max ${MAX_CATALOG_VIEWER_SCAN} scanned)`,
      );
    }
    for (const row of page.rows) {
      if (isModerationVisible(row.moderationStatus)) {
        visible.push(row);
        if (visible.length >= MAX_CATALOG_LIST) break;
      }
    }
    if (!page.truncated) break;
    if (page.nextCursor === undefined) {
      throw new ConvexError(
        "Catalog material page is truncated without a continuation cursor",
      );
    }
    cursor = page.nextCursor;
  }
  return visible;
}

/**
 * Bounded list query for a viewer: staff keep the existing documented cap
 * (first `MAX_CATALOG_LIST` raw rows, all moderation states, metadata plus
 * stock/cost/threshold fields); non-staff collect only publicly visible
 * materials up to the same returned-row cap via keyset batches, so hidden
 * rows cannot displace visible ones, with the reduced DTO and metadata
 * stripped. Image references resolve through the files gateway.
 */
export async function listMaterialsForViewer(
  ctx: ReadStorageCtx,
  args: ListMaterialsForViewerArgs,
): Promise<MaterialDto[]> {
  const visible = args.viewerIsStaff
    ? await listMaterialDocs(ctx, { organizationId: args.organizationId })
    : await listVisibleMaterialDocsForViewer(ctx, {
        organizationId: args.organizationId,
      });
  const out = [];
  for (const r of visible) {
    const image = await resolveMaterialImage(ctx, r);
    out.push(toDto(r, args.viewerIsStaff, image));
  }
  return out;
}

export interface GetMaterialForViewerArgs {
  organizationId: Id<"organizations">;
  materialId: Id<"catalogMaterials">;
  viewerIsStaff: boolean;
}

/**
 * Single-material query for a viewer. Throws the org-scoped not-found error
 * when the material is missing/foreign and hides non-public moderation states
 * from non-staff viewers. Staff receive stock/cost/threshold and moderation
 * metadata; non-staff receive the reduced DTO.
 */
export async function getMaterialForViewer(
  ctx: ReadStorageCtx,
  args: GetMaterialForViewerArgs,
): Promise<MaterialDto> {
  const material = await requireMaterialInOrganization(ctx, {
    organizationId: args.organizationId,
    materialId: args.materialId,
  });
  if (!args.viewerIsStaff && !isModerationVisible(material.moderationStatus)) {
    throw new ConvexError("Material is not available");
  }
  const image = await resolveMaterialImage(ctx, material);
  return toDto(material, args.viewerIsStaff, image);
}

export interface ListStockMovementsArgs {
  organizationId: Id<"organizations">;
  materialId: Id<"catalogMaterials">;
}

/**
 * List the 100 newest stock movements for an organization-scoped material.
 * The ledger itself carries the org, so authorization also works when the
 * material was deleted after ledger creation; the material is only loaded
 * when no ledger rows exist to validate org ownership.
 */
export async function listStockMovements(
  ctx: ReadCtx,
  args: ListStockMovementsArgs,
): Promise<Array<Doc<"stockMovements">>> {
  const movements = await ctx.db
    .query("stockMovements")
    .withIndex("by_material", (q) => q.eq("materialId", args.materialId))
    .order("desc")
    .take(MAX_STOCK_MOVEMENT_LIST_SCAN);
  // Material may have been deleted after ledger creation; the ledger
  // itself carries the org, so authorize against the newest movement.
  if (
    movements.length > 0 &&
    movements[0]?.organizationId !== args.organizationId
  ) {
    throw new ConvexError("Material not found in this organization");
  }
  if (movements.length === 0) {
    await requireMaterialInOrganization(ctx, {
      organizationId: args.organizationId,
      materialId: args.materialId,
    });
  }
  return movements
    .filter((m) => m.organizationId === args.organizationId)
    .sort((a, b) => b._creationTime - a._creationTime)
    .slice(0, 100);
}

export interface RepairMaterialStockCacheArgs {
  organizationId: Id<"organizations">;
  materialId: Id<"catalogMaterials">;
  /** Precomputed ledger sum; must be a non-negative safe integer. */
  expectedStockMilli: number;
}

/**
 * Reconcile a material's cached stock to a caller-computed ledger sum in the
 * caller's transaction. Fails closed on missing/foreign materials or a
 * negative/unsafe expected value. Does not write ledger rows or audit rows;
 * the reconciliation caller owns audit writes.
 */
export async function repairMaterialStockCache(
  ctx: WriteCtx,
  args: RepairMaterialStockCacheArgs,
): Promise<{ expected: number; actual: number; repaired: boolean }> {
  if (
    !Number.isSafeInteger(args.expectedStockMilli) ||
    args.expectedStockMilli < 0
  ) {
    throw new ConvexError(
      "expectedStockMilli must be a non-negative safe integer",
    );
  }
  const material = await requireMaterialInOrganization(ctx, {
    organizationId: args.organizationId,
    materialId: args.materialId,
  });
  const actual = material.currentStockMilli;
  if (actual === args.expectedStockMilli) {
    return { expected: args.expectedStockMilli, actual, repaired: false };
  }
  await ctx.db.patch("catalogMaterials", material._id, {
    currentStockMilli: args.expectedStockMilli,
  });
  return { expected: args.expectedStockMilli, actual, repaired: true };
}

export interface ReconcileMaterialStockArgs {
  materialId: Id<"catalogMaterials">;
}

/**
 * Recompute cached stock from the ledger; repairs drift if found. Fails closed
 * on missing materials, cross-material/cross-org ledger rows, unsafe deltas,
 * overflow beyond the safe-integer range, or negative reconciled stock.
 */
export async function reconcileMaterialStock(
  ctx: WriteCtx,
  args: ReconcileMaterialStockArgs,
): Promise<{ expected: number; actual: number; repaired: boolean }> {
  const material = await ctx.db.get("catalogMaterials", args.materialId);
  if (!material) throw new ConvexError("Material not found");
  const movements = await ctx.db
    .query("stockMovements")
    .withIndex("by_material", (q) => q.eq("materialId", args.materialId))
    .take(MAX_STOCK_MOVEMENT_SCAN + 1);
  if (movements.length > MAX_STOCK_MOVEMENT_SCAN) {
    throw new ConvexError(
      `Too many stock movements to reconcile material (max ${MAX_STOCK_MOVEMENT_SCAN})`,
    );
  }
  let expectedBig = 0n;
  for (const movement of movements) {
    if (movement.materialId !== material._id) {
      throw new ConvexError("Stock movement material mismatch");
    }
    if (movement.organizationId !== material.organizationId) {
      throw new ConvexError(
        "Stock movement organization mismatch; refusing to reconcile material",
      );
    }
    if (!Number.isSafeInteger(movement.deltaMilli)) {
      throw new ConvexError("Stock movement deltaMilli must be a safe integer");
    }
    expectedBig += BigInt(movement.deltaMilli);
  }
  if (
    expectedBig > BigInt(Number.MAX_SAFE_INTEGER) ||
    expectedBig < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    throw new ConvexError("Reconciled stock exceeds the safe integer range");
  }
  const expected = Number(expectedBig);
  if (expected < 0) {
    throw new ConvexError(
      "Reconciled stock would be negative; refusing to patch material stock",
    );
  }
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
}
