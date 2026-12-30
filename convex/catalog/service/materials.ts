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
  compareByCreationDesc,
  resolveScanLimit,
  resolveSortOrder,
  sliceLookaheadPage,
} from "../../lib/invariants";
import {
  isModerationVisible,
  type ModerationStatus,
} from "../../lib/moderationState";
import {
  decodeCursorTimeFields,
  decodeJsonCursorObject,
  decodeTimeIdCursor,
  encodeTimeIdCursor,
} from "../../lib/pagination";
import {
  assertImageFileMimes,
  assertNonNegativeCents,
  buildModerationStatePatch,
  MAX_OCCURRENCE_DURATION_MS,
} from "./helpers";

const MAX_CATALOG_LIST = 500;
/** Hard cap for bounded stock ledger scans/counts. */
export const MAX_STOCK_MOVEMENT_SCAN = 2000;
const MAX_STOCK_MOVEMENT_LIST_SCAN = 500;
const MAX_STOCK_MOVEMENT_LIST_RESULT = 100;
const MAX_MATERIAL_BOOKING_ROWS_SCAN = 1000;
const MAX_EVENT_TYPE_REFERENCE_SCAN = 1000;
const MAX_MATERIAL_OCCURRENCE_SCAN = 1000;
const MAX_REFERENCE_ID_LENGTH = 200;

type ReadCtx = Pick<QueryCtx, "db">;
type ReadStorageCtx = Pick<QueryCtx, "db" | "storage">;
type WriteCtx = Pick<MutationCtx, "db">;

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
  const ref = await resolveFileRefForStorageId(ctx, material.imageFileId, {
    expectedOrganizationId: material.organizationId,
  });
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

const LEGACY_MATERIAL_CURSOR_KEYS: ReadonlySet<string> = new Set([
  "category",
  "creationTime",
  "creationTimeFraction",
  "id",
]);

function decodeMaterialPageCursor(
  ctx: ReadCtx,
  raw: string,
): MaterialPageCursor {
  const message = "Invalid material page cursor";
  const record = decodeJsonCursorObject(raw, "material page cursor");
  if (Object.hasOwn(record, "scope")) {
    const category = record.scope;
    if (typeof category !== "string") {
      throw new ConvexError(message);
    }
    const cursor = decodeTimeIdCursor<"catalogMaterials">(raw, {
      label: message,
      scope: category,
      normalizeId: (id) => ctx.db.normalizeId("catalogMaterials", id),
    });
    return { category, ...cursor };
  }
  // Legacy cursors encoded `{ category, creationTime, id }` instead of
  // `{ scope, creationTime, id }`; accept that exact key shape with the same
  // time/id validation and normalized material id.
  const keys = Object.keys(record);
  const category = record.category;
  if (
    keys.length < 3 ||
    keys.length > 4 ||
    keys.some((key) => !LEGACY_MATERIAL_CURSOR_KEYS.has(key)) ||
    typeof category !== "string"
  ) {
    throw new ConvexError(message);
  }
  const creationTime = decodeCursorTimeFields(record, message);
  const rawId = record.id;
  if (typeof rawId !== "string" || rawId.length === 0) {
    throw new ConvexError(message);
  }
  const id = ctx.db.normalizeId("catalogMaterials", rawId);
  if (id === null) {
    throw new ConvexError(message);
  }
  return { category, creationTime, id };
}

function encodeMaterialPageCursor(material: Doc<"catalogMaterials">): string {
  return encodeTimeIdCursor(
    { creationTime: material._creationTime, id: material._id },
    material.category,
  );
}

function toMaterialDocsPage(
  raw: Array<Doc<"catalogMaterials">>,
  limit: number,
): ListMaterialDocsPageResult {
  const { rows, truncated } = sliceLookaheadPage(raw, limit);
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
 * Bounded page variant of `listMaterialDocs`: scans the `by_org_category`
 * index up to `limit` rows starting after `cursor` (category, creation time,
 * id keyset) and returns `truncated: true` plus `nextCursor` when another
 * material exists past the cap. Invalid limits/cursors fail closed.
 */
export async function listMaterialDocsPage(
  ctx: ReadCtx,
  args: ListMaterialDocsPageArgs,
): Promise<ListMaterialDocsPageResult> {
  const limit = resolveScanLimit(args.limit, MAX_CATALOG_LIST);
  const cursor =
    args.cursor !== undefined
      ? decodeMaterialPageCursor(ctx, args.cursor)
      : null;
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
  return toMaterialDocsPage(raw, limit);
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
  await ctx.db.patch(
    "catalogMaterials",
    material._id,
    buildModerationStatePatch(args),
  );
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
  assertNonNegativeCents(args.reorderThresholdMilli, "reorderThresholdMilli");
  assertNonNegativeCents(args.unitPriceCents, "unitPriceCents");
  assertNonNegativeCents(args.costPerUnitCents, "costPerUnitCents");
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
  assertNonNegativeCents(args.reorderThresholdMilli, "reorderThresholdMilli");
  assertNonNegativeCents(args.unitPriceCents, "unitPriceCents");
  assertNonNegativeCents(args.costPerUnitCents, "costPerUnitCents");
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
    throw new ConvexError(
      "Stock adjustment amount must be a non-zero whole number",
    );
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
    const existing = await ctx.db
      .query("stockMovements")
      .withIndex("by_material_reference", (q) =>
        q
          .eq("materialId", args.material._id)
          .eq("referenceId", args.referenceId),
      )
      .first();
    if (existing) {
      throw new ConvexError(`Duplicate stock reference: ${args.referenceId}`);
    }
  }
  if (!Number.isSafeInteger(args.material.currentStockMilli)) {
    throw new ConvexError("Current stock balance is invalid");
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
async function loadBoundedStockMovements(
  ctx: ReadCtx,
  args: {
    materialId: Id<"catalogMaterials">;
    order?: "asc" | "desc";
    limit?: number;
    overflowMessage: string;
    onScanned?: (scanned: number) => void;
  },
): Promise<Array<Doc<"stockMovements">>> {
  const rows = await ctx.db
    .query("stockMovements")
    .withIndex("by_material", (q) => q.eq("materialId", args.materialId))
    .order(args.order ?? "asc")
    .take(args.limit ?? MAX_STOCK_MOVEMENT_SCAN + 1);
  args.onScanned?.(rows.length);
  if (args.limit === undefined && rows.length > MAX_STOCK_MOVEMENT_SCAN) {
    throw new ConvexError(args.overflowMessage);
  }
  return rows;
}

function sumStockMovementDeltas(
  movements: ReadonlyArray<Doc<"stockMovements">>,
  args: {
    materialId: Id<"catalogMaterials">;
    organizationId?: Id<"organizations">;
    organizationMismatchMessage: string;
    overflowMessage: string;
  },
): number {
  let totalBig = 0n;
  for (const movement of movements) {
    if (movement.materialId !== args.materialId) {
      throw new ConvexError("Stock movement material mismatch");
    }
    if (
      args.organizationId !== undefined &&
      movement.organizationId !== args.organizationId
    ) {
      throw new ConvexError(args.organizationMismatchMessage);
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
    throw new ConvexError(args.overflowMessage);
  }
  return Number(totalBig);
}

export async function listStockMovementDocsByMaterial(
  ctx: ReadCtx,
  args: ListStockMovementDocsByMaterialArgs,
): Promise<Array<Doc<"stockMovements">>> {
  const order = resolveSortOrder(args.order, "desc");
  const limit =
    args.limit !== undefined
      ? resolveScanLimit(args.limit, MAX_STOCK_MOVEMENT_SCAN)
      : undefined;
  const rows = await loadBoundedStockMovements(ctx, {
    materialId: args.materialId,
    order,
    ...(limit !== undefined ? { limit } : {}),
    overflowMessage: `Too many stock movements to list for material (max ${MAX_STOCK_MOVEMENT_SCAN})`,
  });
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
  const movements = await loadBoundedStockMovements(ctx, {
    materialId: args.materialId,
    overflowMessage: `Too many stock movements to sum for material (max ${MAX_STOCK_MOVEMENT_SCAN})`,
    ...(args.onScanned !== undefined ? { onScanned: args.onScanned } : {}),
  });
  const total = sumStockMovementDeltas(movements, {
    materialId: args.materialId,
    ...(args.organizationId !== undefined
      ? { organizationId: args.organizationId }
      : {}),
    organizationMismatchMessage: "Stock movement organization mismatch",
    overflowMessage: "Stock movement total exceeds the safe integer range",
  });
  return { total, scanned: movements.length };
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
  /** Optional page cap in [1, 500]; defaults to 500. */
  limit?: number;
}

/** Arguments for cursor-paginated viewer material listings. */
export interface ListMaterialsForViewerPageArgs
  extends ListMaterialsForViewerArgs {
  /** Opaque continuation cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

/** Bounded cursor-paginated result for viewer material listings. */
export interface ListMaterialsForViewerPageResult {
  items: MaterialDto[];
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}

/**
 * Bounded indexed page of moderation-visible (`clean`) materials for a
 * non-staff viewer using `by_org_moderation_category`, preserving
 * `(category, _creationTime, _id)` ascending order with `+1` look-ahead and
 * O(limit) reads regardless of how many hidden/pending rows exist.
 */
async function listVisibleMaterialDocsPage(
  ctx: ReadCtx,
  args: ListMaterialDocsPageArgs,
): Promise<ListMaterialDocsPageResult> {
  const limit = resolveScanLimit(args.limit, MAX_CATALOG_LIST);
  const cursor =
    args.cursor !== undefined
      ? decodeMaterialPageCursor(ctx, args.cursor)
      : null;
  let raw: Array<Doc<"catalogMaterials">>;
  if (cursor === null) {
    raw = await ctx.db
      .query("catalogMaterials")
      .withIndex("by_org_moderation_category", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("moderationStatus", "clean"),
      )
      .order("asc")
      .take(limit + 1);
  } else {
    const sameCategory = await ctx.db
      .query("catalogMaterials")
      .withIndex("by_org_moderation_category", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("moderationStatus", "clean")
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
        .withIndex("by_org_moderation_category", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .eq("moderationStatus", "clean")
            .gt("category", cursor.category),
        )
        .order("asc")
        .take(remaining + 1);
      raw = [...sameCategory, ...laterCategories];
    }
  }
  const visible = raw.filter((row) =>
    isModerationVisible(row.moderationStatus),
  );
  return toMaterialDocsPage(visible, limit);
}

/**
 * Cursor-paginated viewer material list with honest `+1` look-ahead
 * truncation for both staff (`by_org_category`) and non-staff
 * (`by_org_moderation_category`). Non-staff never scan hidden rows and never
 * starve behind pending/flagged entries.
 */
export async function listMaterialsForViewerPage(
  ctx: ReadStorageCtx,
  args: ListMaterialsForViewerPageArgs,
): Promise<ListMaterialsForViewerPageResult> {
  const page = args.viewerIsStaff
    ? await listMaterialDocsPage(ctx, {
        organizationId: args.organizationId,
        limit: args.limit,
        cursor: args.cursor,
      })
    : await listVisibleMaterialDocsPage(ctx, {
        organizationId: args.organizationId,
        limit: args.limit,
        cursor: args.cursor,
      });
  const items: MaterialDto[] = [];
  for (const r of page.rows) {
    const image = await resolveMaterialImage(ctx, r);
    items.push(toDto(r, args.viewerIsStaff, image));
  }
  return {
    items,
    truncated: page.truncated,
    hasMore: page.truncated,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}

/**
 * Bounded list query for a viewer: returns the first page (up to `limit`,
 * default `MAX_CATALOG_LIST`) of viewer-visible materials without crashing or
 * scanning hidden rows for non-staff. Callers needing truncation metadata or
 * subsequent pages should use `listMaterialsForViewerPage`.
 */
export async function listMaterialsForViewer(
  ctx: ReadStorageCtx,
  args: ListMaterialsForViewerArgs,
): Promise<MaterialDto[]> {
  const page = await listMaterialsForViewerPage(ctx, args);
  return page.items;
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
    .sort(compareByCreationDesc)
    .slice(0, MAX_STOCK_MOVEMENT_LIST_RESULT);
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
  const movements = await loadBoundedStockMovements(ctx, {
    materialId: args.materialId,
    overflowMessage: `Too many stock movements to reconcile material (max ${MAX_STOCK_MOVEMENT_SCAN})`,
  });
  const expected = sumStockMovementDeltas(movements, {
    materialId: material._id,
    organizationId: material.organizationId,
    organizationMismatchMessage:
      "Stock movement organization mismatch; refusing to reconcile material",
    overflowMessage: "Reconciled stock exceeds the safe integer range",
  });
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
