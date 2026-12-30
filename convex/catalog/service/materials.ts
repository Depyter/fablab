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
  catalogMaterialModerationTexts,
  enqueueTargetModeration,
  MODERATION_LIMITS,
  sameTextList,
} from "../../content/service";
import { listEventTypeMaterialDocsByMaterial } from "../../events/service";
import {
  releaseGatewayFileClaimsByStorageIds,
  resolveFileRefForStorageId,
} from "../../filesGateway/service";
import {
  compareByCreationDesc,
  resolveScanLimit,
  resolveSortOrder,
} from "../../lib/invariants";
import {
  isModerationVisible,
  type ModerationStatus,
} from "../../lib/moderationState";
import {
  createScopedTimeIdCursorCodec,
  decodeJsonCursorObject,
  decodeLegacyCursorTimeFields,
  normalizeCursorId,
  timeIdTieBreakFilter,
  toLookaheadRowsPage,
} from "../../lib/pagination";
import {
  assertNoBlockingOccurrence,
  assertNoEventTypeReferences,
  assertNonNegativeCents,
  assertOptionalMaxLength,
  writeCatalogAudit as audit,
  buildModerationStatePatch,
  claimCatalogImageFiles,
  loadBoundedOrgOccurrences,
  MAX_OCCURRENCE_DURATION_MS,
} from "./helpers";

const MAX_CATALOG_LIST = 500;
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
export type MaterialImageDto = { fileId: Id<"fileRecords">; url: string };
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
export type MaterialDto = ReturnType<typeof toDto>;
async function resolveMaterialImage(
  ctx: ReadStorageCtx,
  material: Doc<"catalogMaterials">,
): Promise<MaterialImageDto | null> {
  if (!material.imageFileId) return null;
  const ref = await resolveFileRefForStorageId(ctx, material.imageFileId, {
    expectedOrganizationId: material.organizationId,
  });
  return ref && ref.url !== null ? { fileId: ref.fileId, url: ref.url } : null;
}
function validateMaterialText(args: {
  name?: string;
  category?: string;
  unit?: string;
  color?: string;
}): void {
  assertOptionalMaxLength(args.name, "name", MODERATION_LIMITS.maxTitleLength);
  assertOptionalMaxLength(
    args.category,
    "category",
    MODERATION_LIMITS.maxCategoryLength,
  );
  assertOptionalMaxLength(args.unit, "unit", MODERATION_LIMITS.maxUnitLength);
  assertOptionalMaxLength(
    args.color,
    "color",
    MODERATION_LIMITS.maxColorLength,
  );
}
export async function getMaterialById(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    materialId: Id<"catalogMaterials">;
  },
): Promise<Doc<"catalogMaterials"> | null> {
  const material = await ctx.db.get("catalogMaterials", args.materialId);
  return material && material.organizationId === args.organizationId
    ? material
    : null;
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
export interface ListMaterialDocsPageArgs {
  organizationId: Id<"organizations">;
  limit?: number;
  cursor?: string;
}
export interface ListMaterialDocsPageResult {
  rows: Array<Doc<"catalogMaterials">>;
  truncated: boolean;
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
const materialCursorCodec = createScopedTimeIdCursorCodec<"catalogMaterials">(
  "material page cursor",
);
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
    const cursor = materialCursorCodec.decode(raw, {
      scope: category,
      normalizeId: (id) =>
        normalizeCursorId(
          id,
          message,
          typeof ctx.db.normalizeId === "function"
            ? (value) => ctx.db.normalizeId("catalogMaterials", value)
            : undefined,
        ),
    });
    return { category, ...cursor };
  }
  // Legacy cursors encoded `{ category, creationTime, id }`.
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
  const creationTime = decodeLegacyCursorTimeFields(record, message);
  const rawId = record.id;
  if (typeof rawId !== "string" || rawId.length === 0) {
    throw new ConvexError(message);
  }
  const id = normalizeCursorId(
    rawId,
    message,
    typeof ctx.db.normalizeId === "function"
      ? (value) => ctx.db.normalizeId("catalogMaterials", value)
      : undefined,
  );
  return { category, creationTime, id };
}
function encodeMaterialPageCursor(material: Doc<"catalogMaterials">): string {
  return materialCursorCodec.encode(material, material.category);
}
async function scanMaterialPage(
  ctx: ReadCtx,
  args: ListMaterialDocsPageArgs,
  limit: number,
  moderationVisible: boolean,
): Promise<Array<Doc<"catalogMaterials">>> {
  const cursor =
    args.cursor !== undefined
      ? decodeMaterialPageCursor(ctx, args.cursor)
      : null;
  if (cursor === null) {
    return moderationVisible
      ? await ctx.db
          .query("catalogMaterials")
          .withIndex("by_org_moderation_category", (q) =>
            q
              .eq("organizationId", args.organizationId)
              .eq("moderationStatus", "clean"),
          )
          .order("asc")
          .take(limit + 1)
      : await ctx.db
          .query("catalogMaterials")
          .withIndex("by_org_category", (q) =>
            q.eq("organizationId", args.organizationId),
          )
          .order("asc")
          .take(limit + 1);
  }
  const sameCategory = moderationVisible
    ? await ctx.db
        .query("catalogMaterials")
        .withIndex("by_org_moderation_category", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .eq("moderationStatus", "clean")
            .eq("category", cursor.category)
            .gte("_creationTime", cursor.creationTime),
        )
        .order("asc")
        // eslint-disable-next-line @convex-dev/no-filter-in-query
        .filter((q) => timeIdTieBreakFilter(q, cursor))
        .take(limit + 1)
    : await ctx.db
        .query("catalogMaterials")
        .withIndex("by_org_category", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .eq("category", cursor.category)
            .gte("_creationTime", cursor.creationTime),
        )
        .order("asc")
        // eslint-disable-next-line @convex-dev/no-filter-in-query
        .filter((q) => timeIdTieBreakFilter(q, cursor))
        .take(limit + 1);
  if (sameCategory.length > limit) return sameCategory;
  const remaining = limit - sameCategory.length;
  const laterCategories = moderationVisible
    ? await ctx.db
        .query("catalogMaterials")
        .withIndex("by_org_moderation_category", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .eq("moderationStatus", "clean")
            .gt("category", cursor.category),
        )
        .order("asc")
        .take(remaining + 1)
    : await ctx.db
        .query("catalogMaterials")
        .withIndex("by_org_category", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .gt("category", cursor.category),
        )
        .order("asc")
        .take(remaining + 1);
  return [...sameCategory, ...laterCategories];
}
export async function listMaterialDocsPage(
  ctx: ReadCtx,
  args: ListMaterialDocsPageArgs,
): Promise<ListMaterialDocsPageResult> {
  const limit = resolveScanLimit(args.limit, MAX_CATALOG_LIST);
  const raw = await scanMaterialPage(ctx, args, limit, false);
  return toLookaheadRowsPage(raw, limit, encodeMaterialPageCursor);
}
export interface ApplyMaterialModerationStateArgs {
  materialId: Id<"catalogMaterials">;
  moderationStatus: ModerationStatus;
  moderationCategory?: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  organizationId?: Id<"organizations">;
}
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
    const [storageId] = await claimCatalogImageFiles(ctx, {
      fileIds: [args.imageFileId],
      claimedByType: "catalogMaterial",
      claimedById: materialId,
      actorProfileId: args.actorProfileId,
      actorIsPlatformAdmin: args.actorIsPlatformAdmin,
      organizationId: args.organizationId,
      label: "Material image",
    });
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
  await audit(ctx, "material.created", "catalogMaterial", materialId, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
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
    const [storageId] = await claimCatalogImageFiles(ctx, {
      fileIds: [args.imageFileId],
      claimedByType: "catalogMaterial",
      claimedById: material._id,
      actorProfileId: args.actorProfileId,
      actorIsPlatformAdmin: args.actorIsPlatformAdmin,
      organizationId: args.organizationId,
      label: "Material image",
    });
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
  await audit(ctx, "material.updated", "catalogMaterial", material._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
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
export interface ListStockMovementDocsByMaterialArgs {
  materialId: Id<"catalogMaterials">;
  organizationId?: Id<"organizations">;
  limit?: number;
  order?: "asc" | "desc";
}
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
  return args.organizationId === undefined
    ? rows
    : rows.filter((row) => row.organizationId === args.organizationId);
}
export type StockMovementSumResult = { total: number; scanned: number };
export async function sumStockMovementsForMaterialWithStats(
  ctx: ReadCtx,
  args: {
    materialId: Id<"catalogMaterials">;
    organizationId?: Id<"organizations">;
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
  await audit(ctx, "material.stockAdjusted", "catalogMaterial", material._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    details: `${args.deltaMilli} (${args.reason})`,
  });
  return { currentStockMilli: next };
}
export interface DeleteMaterialArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  materialId: Id<"catalogMaterials">;
}
export async function deleteMaterial(
  ctx: WriteCtx,
  args: DeleteMaterialArgs,
): Promise<void> {
  const material = await requireMaterialInOrganization(ctx, {
    organizationId: args.organizationId,
    materialId: args.materialId,
  });
  await assertNoEventTypeReferences(ctx, {
    organizationId: args.organizationId,
    ...(await listEventTypeMaterialDocsByMaterial(ctx, {
      materialId: material._id,
      limit: MAX_EVENT_TYPE_REFERENCE_SCAN,
    })),
    maxScan: MAX_EVENT_TYPE_REFERENCE_SCAN,
    label: "Material",
  });
  const now = Date.now();
  assertNoBlockingOccurrence(
    await loadBoundedOrgOccurrences(ctx, {
      organizationId: args.organizationId,
      rangeStart: now - MAX_OCCURRENCE_DURATION_MS,
      limit: MAX_MATERIAL_OCCURRENCE_SCAN,
      overflowMessage: `Too many occurrences to validate material deletion (max ${MAX_MATERIAL_OCCURRENCE_SCAN})`,
    }),
    {
      now,
      label: "Material",
      matches: (o) => o.materialIds.includes(material._id),
    },
  );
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
  // Only positive-quantity rows on live/completed (or missing/foreign)
  const bookingCache = new Map<Id<"bookings">, Doc<"bookings"> | null>();
  const lineCache = new Map<Id<"bookingLines">, Doc<"bookingLines"> | null>();
  for (const row of materialScan.rows) {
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
  await audit(ctx, "material.deleted", "catalogMaterial", material._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
  });
}
export interface ListMaterialsForViewerArgs {
  organizationId: Id<"organizations">;
  viewerIsStaff: boolean;
  limit?: number;
}
export interface ListMaterialsForViewerPageArgs
  extends ListMaterialsForViewerArgs {
  cursor?: string;
}
export interface ListMaterialsForViewerPageResult {
  items: MaterialDto[];
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}
async function listVisibleMaterialDocsPage(
  ctx: ReadCtx,
  args: ListMaterialDocsPageArgs,
): Promise<ListMaterialDocsPageResult> {
  const limit = resolveScanLimit(args.limit, MAX_CATALOG_LIST);
  const raw = await scanMaterialPage(ctx, args, limit, true);
  const visible = raw.filter((row) =>
    isModerationVisible(row.moderationStatus),
  );
  return toLookaheadRowsPage(visible, limit, encodeMaterialPageCursor);
}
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
  for (const row of page.rows) {
    items.push(
      toDto(row, args.viewerIsStaff, await resolveMaterialImage(ctx, row)),
    );
  }
  return {
    items,
    truncated: page.truncated,
    hasMore: page.truncated,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}
export const listMaterialsForViewer = async (
  ctx: ReadStorageCtx,
  args: ListMaterialsForViewerArgs,
): Promise<MaterialDto[]> =>
  (await listMaterialsForViewerPage(ctx, args)).items;
export interface GetMaterialForViewerArgs {
  organizationId: Id<"organizations">;
  materialId: Id<"catalogMaterials">;
  viewerIsStaff: boolean;
}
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
  return toDto(
    material,
    args.viewerIsStaff,
    await resolveMaterialImage(ctx, material),
  );
}
export interface ListStockMovementsArgs {
  organizationId: Id<"organizations">;
  materialId: Id<"catalogMaterials">;
}
export async function listStockMovements(
  ctx: ReadCtx,
  args: ListStockMovementsArgs,
): Promise<Array<Doc<"stockMovements">>> {
  const movements = await ctx.db
    .query("stockMovements")
    .withIndex("by_material", (q) => q.eq("materialId", args.materialId))
    .order("desc")
    .take(MAX_STOCK_MOVEMENT_LIST_SCAN);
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
  expectedStockMilli: number;
}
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
    await audit(
      ctx,
      "material.stockReconciled",
      "catalogMaterial",
      material._id,
      {
        organizationId: material.organizationId,
        details: `actual=${actual} expected=${expected}`,
      },
    );
  }
  return { expected, actual, repaired };
}
