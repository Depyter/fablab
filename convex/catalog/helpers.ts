import { ConvexError } from "convex/values";
import type { QuantifiedWindow } from "../../shared/availability";
import { maxConcurrentUsage } from "../../shared/availability";
import type { TimeUnit } from "../../shared/money";
import { isCents } from "../../shared/money";
import type {
  PriceBook as KernelPriceBook,
  PriceItem as KernelPriceItem,
} from "../../shared/pricingEngine";
import { quotePriceBook } from "../../shared/pricingEngine";
import { MAX_WINDOW_DURATION_MS } from "../../shared/primitives";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
  getBookingLineById,
  listActiveBookingLinesForResourceWindow,
  listBookingLineDocsByResourceWindow,
  listBookingMaterialsByOrgMaterial,
} from "../bookings/bookingLines";
import { getBookingById } from "../bookings/bookingsManage";
import {
  assertMaxLength,
  catalogMaterialModerationTexts,
  catalogResourceModerationTexts,
  enqueueTargetModeration,
  MODERATION_LIMITS,
  sameTextList,
} from "../content/helpers";
import {
  getEventTypeById,
  hasEventTypesReferencingPriceBook,
  listEventTypeMaterialDocsByMaterial,
  listEventTypeResourceDocsByResource,
  listOccurrenceDocsByOrgWindow,
} from "../events/helpers";
import type { ClaimGatewayFileIdsArgs } from "../filesGateway/helpers";
import {
  claimGatewayFileIds,
  releaseGatewayFileClaimsByStorageIds,
  resolveFileRefForStorageId,
} from "../filesGateway/helpers";
import { writeAudit } from "../lib/audit";
import {
  compareByCreationDesc,
  resolveScanLimit,
  resolveSortOrder,
  sliceLookaheadPage,
} from "../lib/invariants";
import { applyStockMovement, deriveStockStatus } from "../lib/ledger";
import type { ModerationStatus } from "../lib/moderationState";
import { isModerationVisible } from "../lib/moderationState";

export const MAX_OCCURRENCE_DURATION_MS = MAX_WINDOW_DURATION_MS;

export function assertOptionalMaxLength(
  value: string | undefined,
  field: string,
  max: number,
): void {
  if (value !== undefined) assertMaxLength(value, field, max);
}

export function assertImageFileMimes(
  files: ReadonlyArray<{ mimeType: string; originalName: string }>,
  label: string,
): void {
  for (const file of files) {
    if (!file.mimeType.toLowerCase().startsWith("image/")) {
      throw new ConvexError(
        `${label} must be image files (got ${file.mimeType} for ${file.originalName})`,
      );
    }
  }
}

export function assertCurrencyCode(currency: string, label = "currency"): void {
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new ConvexError(`${label} must be a 3-letter uppercase code`);
  }
}

export function assertNonNegativeCents(
  value: number | undefined,
  field: string,
): void {
  if (value !== undefined && !isCents(value)) {
    throw new ConvexError(`${field} must be a non-negative safe integer`);
  }
}

export function buildModerationStatePatch(args: {
  moderationStatus: ModerationStatus;
  moderationCategory?: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
}) {
  return {
    moderationStatus: args.moderationStatus,
    moderationCategory: args.moderationCategory,
    ...(Object.hasOwn(args, "moderationTaskId")
      ? { moderationTaskId: args.moderationTaskId }
      : {}),
  };
}

export async function claimCatalogImageFiles(
  ctx: Pick<MutationCtx, "db">,
  args: ClaimGatewayFileIdsArgs & { label: string },
): Promise<Array<Id<"_storage">>> {
  const { label, ...claimArgs } = args;
  const claimed = await claimGatewayFileIds(ctx, claimArgs);
  assertImageFileMimes(claimed, label);
  return claimed.map((file) => file.storageId);
}

export async function assertNoEventTypeReferences(
  ctx: Pick<QueryCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    rows: ReadonlyArray<{ eventTypeId: Id<"eventTypes"> }>;
    truncated: boolean;
    maxScan: number;
    label: "Material" | "Resource";
  },
): Promise<void> {
  if (args.truncated) {
    throw new ConvexError(
      `Too many event type references to validate ${args.label.toLowerCase()} deletion (max ${args.maxScan})`,
    );
  }
  for (const join of args.rows) {
    const eventType = await getEventTypeById(ctx, {
      organizationId: args.organizationId,
      eventTypeId: join.eventTypeId,
    });
    if (eventType) {
      throw new ConvexError(
        `${args.label} is referenced by an event type; remove the reference first.`,
      );
    }
  }
}

export async function loadBoundedOrgOccurrences(
  ctx: Pick<QueryCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    rangeStart: number;
    limit: number;
    overflowMessage: string;
    status?: "scheduled";
  },
): Promise<Array<Doc<"occurrences">>> {
  const scan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
    ...(args.status !== undefined ? { status: args.status } : {}),
    rangeStart: args.rangeStart,
    limit: args.limit,
  });
  if (scan.truncated) throw new ConvexError(args.overflowMessage);
  return scan.rows;
}

export function assertNoBlockingOccurrence(
  occurrences: ReadonlyArray<Doc<"occurrences">>,
  args: {
    now: number;
    label: "Material" | "Resource";
    matches: (occurrence: Doc<"occurrences">) => boolean;
  },
): void {
  if (
    occurrences.some(
      (o) => o.status !== "cancelled" && o.endsAt > args.now && args.matches(o),
    )
  ) {
    throw new ConvexError(
      `${args.label} is used by upcoming occurrences; cancel those first.`,
    );
  }
}

export async function writeCatalogAudit(
  ctx: Pick<MutationCtx, "db">,
  action: string,
  targetType: string,
  targetId: string,
  fields: {
    organizationId?: Id<"organizations">;
    actorProfileId?: Id<"userProfile">;
    details?: string;
  } = {},
): Promise<void> {
  await writeAudit(ctx, { action, targetType, targetId, ...fields });
}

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
  await writeCatalogAudit(
    ctx,
    "material.created",
    "catalogMaterial",
    materialId,
    {
      organizationId: args.organizationId,
      actorProfileId: args.actorProfileId,
      details: args.name,
    },
  );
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
  await writeCatalogAudit(
    ctx,
    "material.updated",
    "catalogMaterial",
    material._id,
    {
      organizationId: args.organizationId,
      actorProfileId: args.actorProfileId,
      details: Object.keys(patch).join(","),
    },
  );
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
  await writeCatalogAudit(
    ctx,
    "material.stockAdjusted",
    "catalogMaterial",
    material._id,
    {
      organizationId: args.organizationId,
      actorProfileId: args.actorProfileId,
      details: `${args.deltaMilli} (${args.reason})`,
    },
  );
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
  await writeCatalogAudit(
    ctx,
    "material.deleted",
    "catalogMaterial",
    material._id,
    {
      organizationId: args.organizationId,
      actorProfileId: args.actorProfileId,
    },
  );
}

export interface ListMaterialsForViewerArgs {
  organizationId: Id<"organizations">;
  viewerIsStaff: boolean;
  limit?: number;
}

export async function listMaterialsForViewer(
  ctx: ReadStorageCtx,
  args: ListMaterialsForViewerArgs,
): Promise<MaterialDto[]> {
  const limit = resolveScanLimit(args.limit, MAX_CATALOG_LIST);
  const rows = args.viewerIsStaff
    ? await ctx.db
        .query("catalogMaterials")
        .withIndex("by_org_category", (q) =>
          q.eq("organizationId", args.organizationId),
        )
        .order("asc")
        .take(limit)
    : await ctx.db
        .query("catalogMaterials")
        .withIndex("by_org_moderation_category", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .eq("moderationStatus", "clean"),
        )
        .order("asc")
        .take(limit);
  const items: MaterialDto[] = [];
  for (const row of rows) {
    items.push(
      toDto(row, args.viewerIsStaff, await resolveMaterialImage(ctx, row)),
    );
  }
  return items;
}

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
    await writeCatalogAudit(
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

const MAX_PRICE_ITEMS_PER_BOOK = 500;

const MAX_PRICE_BOOKS_LIST = 500;

const MAX_PRICE_ITEM_ID_LENGTH = 200;

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

export async function getPriceBookById(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    priceBookId: Id<"priceBooks">;
  },
): Promise<Doc<"priceBooks"> | null> {
  const book = await ctx.db.get("priceBooks", args.priceBookId);
  return book && book.organizationId === args.organizationId ? book : null;
}

async function loadBook(
  ctx: DbCtx,
  priceBookId: Id<"priceBooks">,
  organizationId: Id<"organizations">,
): Promise<Doc<"priceBooks">> {
  const book = await getPriceBookById(ctx, { organizationId, priceBookId });
  if (!book) {
    throw new ConvexError("Price book not found in this organization");
  }
  return book;
}

export async function listPriceBookRows(
  ctx: DbCtx,
  priceBookId: Id<"priceBooks">,
): Promise<Doc<"priceItems">[]> {
  const rows = await ctx.db
    .query("priceItems")
    .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
    .take(MAX_PRICE_ITEMS_PER_BOOK + 1);
  if (rows.length > MAX_PRICE_ITEMS_PER_BOOK) {
    throw new ConvexError(
      `Price book exceeds the maximum of ${MAX_PRICE_ITEMS_PER_BOOK} price items`,
    );
  }
  return rows;
}

export async function listPriceBookRowsPage(
  ctx: DbCtx,
  priceBookId: Id<"priceBooks">,
  limit: number = MAX_PRICE_ITEMS_PER_BOOK,
): Promise<{ rows: Array<Doc<"priceItems">>; truncated: boolean }> {
  const resolvedLimit = resolveScanLimit(limit, MAX_PRICE_ITEMS_PER_BOOK);
  const raw = await ctx.db
    .query("priceItems")
    .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
    .take(resolvedLimit + 1);
  return sliceLookaheadPage(raw, resolvedLimit);
}

export interface PriceItemInput {
  itemId: string;
  variantName?: string;
  kind: "flat" | "time";
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: "minute" | "hour" | "day";
}

function validatePriceItemId(itemId: string): string {
  if (typeof itemId !== "string") {
    throw new ConvexError("itemId must be a non-empty string");
  }
  const trimmed = itemId.trim();
  if (!trimmed || trimmed.length > MAX_PRICE_ITEM_ID_LENGTH) {
    throw new ConvexError(
      `itemId must be a non-empty string of at most ${MAX_PRICE_ITEM_ID_LENGTH} characters`,
    );
  }
  return trimmed;
}

function normalizeVariantName(
  variantName: string | undefined,
): string | undefined {
  const name = variantName ? variantName : undefined;
  if (name === "Default") {
    throw new ConvexError(
      'Variant name "Default" is reserved for the base price; omit variantName for base rows',
    );
  }
  return name;
}

interface PriceItemShape {
  kind: "flat" | "time";
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: "minute" | "hour" | "day";
}

function assertPriceItemShape(
  next: PriceItemShape,
  provided: Partial<PriceItemShape>,
): void {
  if (next.kind === "flat") {
    if (
      provided.setupFeeCents !== undefined ||
      provided.timeRateCents !== undefined ||
      provided.unitName !== undefined
    ) {
      throw new ConvexError(
        "flat items do not use setupFeeCents, timeRateCents, or unitName",
      );
    }
    if (next.amountCents === undefined) {
      throw new ConvexError("flat items require amountCents");
    }
  } else {
    if (provided.amountCents !== undefined) {
      throw new ConvexError("time items do not use amountCents");
    }
    if (
      next.setupFeeCents === undefined ||
      next.timeRateCents === undefined ||
      next.unitName === undefined
    ) {
      throw new ConvexError(
        "time items require setupFeeCents, timeRateCents, and unitName",
      );
    }
  }
  assertNonNegativeCents(provided.amountCents, "amountCents");
  assertNonNegativeCents(provided.setupFeeCents, "setupFeeCents");
  assertNonNegativeCents(provided.timeRateCents, "timeRateCents");
}

function validatePriceItemBatch(
  items: Array<PriceItemInput>,
): Array<Omit<PriceItemInput, "variantName"> & { variantName?: string }> {
  if (items.length < 1 || items.length > 20) {
    throw new ConvexError("items must contain between 1 and 20 price items");
  }
  const normalized = items.map((item) => {
    const itemId = validatePriceItemId(item.itemId);
    assertPriceItemShape(item, item);
    return {
      ...item,
      itemId,
      variantName: normalizeVariantName(item.variantName),
    };
  });
  const seen = new Set<string>();
  const groups = new Map<string, typeof normalized>();
  for (const item of normalized) {
    const key = `${item.itemId}\u0000${item.variantName ?? ""}`;
    if (seen.has(key)) {
      throw new ConvexError(
        `Duplicate price item ${item.itemId} variant ${item.variantName ?? "Default"}`,
      );
    }
    seen.add(key);
    const group = groups.get(item.itemId) ?? [];
    group.push(item);
    groups.set(item.itemId, group);
  }
  for (const [itemId, group] of groups) {
    const base = group.find((r) => r.variantName === undefined);
    if (!base) {
      throw new ConvexError(
        `Base price item required before adding variants for ${itemId}`,
      );
    }
    if (group.some((r) => r.kind !== base.kind)) {
      throw new ConvexError(
        "Price item kind must match the base price item kind",
      );
    }
  }
  return normalized;
}

async function insertPriceBook(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    name: string;
    currency: string;
  },
): Promise<Id<"priceBooks">> {
  return await ctx.db.insert("priceBooks", {
    organizationId: args.organizationId,
    name: args.name,
    currency: args.currency,
    version: 1,
    status: "active",
  });
}

async function insertPriceItemRow(
  ctx: MutationCtx,
  args: PriceItemInput & { priceBookId: Id<"priceBooks"> },
): Promise<Id<"priceItems">> {
  return await ctx.db.insert("priceItems", {
    priceBookId: args.priceBookId,
    itemId: args.itemId,
    variantName: args.variantName,
    kind: args.kind,
    amountCents: args.amountCents,
    setupFeeCents: args.setupFeeCents,
    timeRateCents: args.timeRateCents,
    unitName: args.unitName,
  });
}

export interface CreatePriceBookArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  name: string;
  currency: string;
}

export async function createPriceBook(
  ctx: MutationCtx,
  args: CreatePriceBookArgs,
): Promise<{ priceBookId: Id<"priceBooks"> }> {
  assertCurrencyCode(args.currency);
  const priceBookId = await insertPriceBook(ctx, args);
  await writeCatalogAudit(ctx, "priceBook.created", "priceBook", priceBookId, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    details: args.name,
  });
  return { priceBookId };
}

export interface CreatePriceBookWithItemArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  name: string;
  currency: string;
  items: Array<PriceItemInput>;
}

export async function createPriceBookWithItem(
  ctx: MutationCtx,
  args: CreatePriceBookWithItemArgs,
): Promise<{ priceBookId: Id<"priceBooks"> }> {
  assertCurrencyCode(args.currency);
  const items = validatePriceItemBatch(args.items);
  const priceBookId = await insertPriceBook(ctx, args);
  for (const item of items) {
    await insertPriceItemRow(ctx, { priceBookId, ...item });
  }
  await writeCatalogAudit(
    ctx,
    "priceBook.createdWithItems",
    "priceBook",
    priceBookId,
    {
      organizationId: args.organizationId,
      actorProfileId: args.actorProfileId,
      details: `${args.name} (${items.length} items)`,
    },
  );
  return { priceBookId };
}

export interface ArchivePriceBookArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  priceBookId: Id<"priceBooks">;
}

export async function archivePriceBook(
  ctx: MutationCtx,
  args: ArchivePriceBookArgs,
): Promise<void> {
  const book = await loadBook(ctx, args.priceBookId, args.organizationId);
  if (
    await hasEventTypesReferencingPriceBook(ctx, {
      organizationId: args.organizationId,
      priceBookId: book._id,
    })
  ) {
    throw new ConvexError(
      "Price book is referenced by an event type; reassign those event types first.",
    );
  }
  await ctx.db.patch("priceBooks", book._id, { status: "archived" });
  await writeCatalogAudit(ctx, "priceBook.archived", "priceBook", book._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
  });
}

export interface AddPriceItemArgs extends PriceItemInput {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  priceBookId: Id<"priceBooks">;
}

export async function addPriceItem(
  ctx: MutationCtx,
  args: AddPriceItemArgs,
): Promise<{ priceItemId: Id<"priceItems"> }> {
  const book = await loadBook(ctx, args.priceBookId, args.organizationId);
  if (book.status !== "active") {
    throw new ConvexError("Price book is archived");
  }
  const itemId = validatePriceItemId(args.itemId);
  assertPriceItemShape(args, args);
  const variantName = normalizeVariantName(args.variantName);
  const existing = await listPriceBookRows(ctx, book._id);
  if (existing.length >= MAX_PRICE_ITEMS_PER_BOOK) {
    throw new ConvexError(
      `Price book exceeds the maximum of ${MAX_PRICE_ITEMS_PER_BOOK} price items`,
    );
  }
  if (
    existing.some(
      (r) =>
        r.itemId === itemId &&
        (r.variantName ?? null) === (args.variantName ?? null),
    )
  ) {
    throw new ConvexError(
      `Duplicate price item ${itemId} variant ${args.variantName ?? "Default"}`,
    );
  }
  if (variantName !== undefined) {
    const base = existing.find(
      (r) => r.itemId === itemId && r.variantName === undefined,
    );
    if (!base) {
      throw new ConvexError(
        `Base price item required before adding variants for ${itemId}`,
      );
    }
    if (base.kind !== args.kind) {
      throw new ConvexError(
        "Price item kind must match the base price item kind",
      );
    }
  } else if (existing.some((r) => r.itemId === itemId)) {
    throw new ConvexError(`Base price item already exists for ${itemId}`);
  }
  const priceItemId = await insertPriceItemRow(ctx, {
    priceBookId: book._id,
    itemId,
    variantName,
    kind: args.kind,
    amountCents: args.amountCents,
    setupFeeCents: args.setupFeeCents,
    timeRateCents: args.timeRateCents,
    unitName: args.unitName,
  });
  await writeCatalogAudit(ctx, "priceItem.added", "priceItem", priceItemId, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    details: `${itemId}:${variantName ?? "Default"} ${args.kind}`,
  });
  return { priceItemId };
}

export interface UpdatePriceItemArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  priceItemId: Id<"priceItems">;
  variantName?: string;
  kind?: "flat" | "time";
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: "minute" | "hour" | "day";
}

export async function updatePriceItem(
  ctx: MutationCtx,
  args: UpdatePriceItemArgs,
): Promise<Doc<"priceItems">> {
  const item = await ctx.db.get("priceItems", args.priceItemId);
  if (!item) throw new ConvexError("Price item not found");
  const book = await loadBook(ctx, item.priceBookId, args.organizationId);
  if (book.status !== "active") {
    throw new ConvexError("Price book is archived");
  }
  let nextVariantName = item.variantName;
  if (args.variantName !== undefined) {
    nextVariantName = normalizeVariantName(args.variantName);
  }
  const nextKind = args.kind ?? item.kind;
  const nextAmountCents =
    args.amountCents !== undefined ? args.amountCents : item.amountCents;
  const nextSetupFeeCents =
    args.setupFeeCents !== undefined ? args.setupFeeCents : item.setupFeeCents;
  const nextTimeRateCents =
    args.timeRateCents !== undefined ? args.timeRateCents : item.timeRateCents;
  const nextUnitName =
    args.unitName !== undefined ? args.unitName : item.unitName;
  const rows = await listPriceBookRows(ctx, book._id);
  if (item.variantName === undefined && nextVariantName !== undefined) {
    throw new ConvexError("Cannot convert the base price row into a variant");
  }
  if (nextVariantName !== undefined) {
    const base = rows.find(
      (r) =>
        r._id !== item._id &&
        r.itemId === item.itemId &&
        r.variantName === undefined,
    );
    if (!base) {
      throw new ConvexError(
        `Base price item required before updating variants for ${item.itemId}`,
      );
    }
    if (base.kind !== nextKind) {
      throw new ConvexError(
        "Price item kind must match the base price item kind",
      );
    }
  }
  const siblings = rows.filter(
    (r) => r._id !== item._id && r.itemId === item.itemId,
  );
  if (args.kind !== undefined && siblings.some((r) => r.kind !== nextKind)) {
    throw new ConvexError(
      "Price item kind must match other rows for this item",
    );
  }
  if (
    rows.some(
      (r) =>
        r._id !== item._id &&
        r.itemId === item.itemId &&
        (r.variantName ?? null) === (nextVariantName ?? null),
    )
  ) {
    throw new ConvexError(
      `Duplicate price item ${item.itemId} variant ${nextVariantName ?? "Default"}`,
    );
  }
  assertPriceItemShape(
    {
      kind: nextKind,
      amountCents: nextAmountCents,
      setupFeeCents: nextSetupFeeCents,
      timeRateCents: nextTimeRateCents,
      unitName: nextUnitName,
    },
    args,
  );
  await ctx.db.patch("priceItems", item._id, {
    variantName: nextVariantName,
    kind: nextKind,
    amountCents: nextKind === "flat" ? nextAmountCents : undefined,
    setupFeeCents: nextKind === "time" ? nextSetupFeeCents : undefined,
    timeRateCents: nextKind === "time" ? nextTimeRateCents : undefined,
    unitName: nextKind === "time" ? nextUnitName : undefined,
  });
  await writeCatalogAudit(ctx, "priceItem.updated", "priceItem", item._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    details: `${item.itemId}:${nextVariantName ?? "Default"} ${nextKind}`,
  });
  const updated = await ctx.db.get("priceItems", item._id);
  if (!updated) throw new ConvexError("Price item not found");
  return updated;
}

export interface DeletePriceItemArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  priceItemId: Id<"priceItems">;
}

export async function deletePriceItem(
  ctx: MutationCtx,
  args: DeletePriceItemArgs,
): Promise<void> {
  const item = await ctx.db.get("priceItems", args.priceItemId);
  if (!item) throw new ConvexError("Price item not found");
  const book = await loadBook(ctx, item.priceBookId, args.organizationId);
  if (book.status !== "active") {
    throw new ConvexError("Price book is archived");
  }
  if (item.variantName === undefined) {
    const rows = await listPriceBookRows(ctx, book._id);
    if (rows.some((r) => r._id !== item._id && r.itemId === item.itemId)) {
      throw new ConvexError(
        "Cannot delete the base price row while variants exist for this item",
      );
    }
  }
  await ctx.db.delete("priceItems", item._id);
  await writeCatalogAudit(ctx, "priceItem.deleted", "priceItem", item._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    details: `${item.itemId}:${item.variantName ?? "Default"}`,
  });
}

export interface ListPriceBookDocsByOrgArgs {
  organizationId: Id<"organizations">;
  status?: Doc<"priceBooks">["status"];
}

export async function listPriceBookDocsByOrg(
  ctx: DbCtx,
  args: ListPriceBookDocsByOrgArgs,
): Promise<Array<Doc<"priceBooks">>> {
  const { status } = args;
  return await ctx.db
    .query("priceBooks")
    .withIndex("by_org_status", (q) => {
      const byOrg = q.eq("organizationId", args.organizationId);
      return status !== undefined ? byOrg.eq("status", status) : byOrg;
    })
    .take(MAX_PRICE_BOOKS_LIST);
}

export interface PriceBookListItemDto {
  _id: Id<"priceBooks">;
  _creationTime: number;
  organizationId: Id<"organizations">;
  name: string;
  currency: string;
  version: number;
  status: Doc<"priceBooks">["status"];
  items: Array<Doc<"priceItems">>;
}

export type ListPriceBooksArgs = { organizationId: Id<"organizations"> };

export async function listPriceBooks(
  ctx: Pick<QueryCtx, "db">,
  args: ListPriceBooksArgs,
): Promise<PriceBookListItemDto[]> {
  const books = await listPriceBookDocsByOrg(ctx, {
    organizationId: args.organizationId,
  });
  const out: PriceBookListItemDto[] = [];
  for (const book of books) {
    out.push({
      _id: book._id,
      _creationTime: book._creationTime,
      organizationId: book.organizationId,
      name: book.name,
      currency: book.currency,
      version: book.version,
      status: book.status,
      items: await listPriceBookRows(ctx, book._id),
    });
  }
  return out;
}

function assertStoredCents(value: number | undefined, label: string): number {
  if (value === undefined || !isCents(value)) {
    throw new ConvexError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function assertStoredKind(value: string, label: string): "flat" | "time" {
  if (value !== "flat" && value !== "time") {
    throw new ConvexError(`${label} has unknown kind: ${value}`);
  }
  return value;
}

function assertStoredUnit(value: string | undefined, label: string): TimeUnit {
  if (value !== "minute" && value !== "hour" && value !== "day") {
    throw new ConvexError(
      `${label} unitName must be one of minute, hour, or day`,
    );
  }
  return value;
}

function assertNoTimeFields(
  row: Pick<Doc<"priceItems">, "setupFeeCents" | "timeRateCents" | "unitName">,
  label: string,
): void {
  if (
    row.setupFeeCents !== undefined ||
    row.timeRateCents !== undefined ||
    row.unitName !== undefined
  ) {
    throw new ConvexError(`${label} flat item has time-only fields`);
  }
}

export function toKernelBook(
  book: Doc<"priceBooks">,
  rows: Doc<"priceItems">[],
): KernelPriceBook {
  assertCurrencyCode(book.currency, "Price book currency");
  const grouped = new Map<string, Doc<"priceItems">[]>();
  for (const r of rows) {
    const itemId = typeof r.itemId === "string" ? r.itemId : "";
    if (!itemId.trim()) {
      throw new ConvexError("Price item has an empty itemId");
    }
    const arr = grouped.get(itemId) ?? [];
    arr.push(r);
    grouped.set(itemId, arr);
  }
  const items: KernelPriceItem[] = [];
  for (const [itemId, group] of grouped) {
    const baseRows = group.filter((r) => !r.variantName);
    const [base] = baseRows;
    if (base === undefined) {
      throw new ConvexError(`Price item ${itemId} has no base row`);
    }
    if (baseRows.length > 1) {
      throw new ConvexError(`Price item ${itemId} has multiple base rows`);
    }
    const baseKind = assertStoredKind(base.kind, `Price item ${itemId}`);
    const variantRows = group.filter((r) => !!r.variantName);
    if (variantRows.length !== group.length - baseRows.length) {
      throw new ConvexError(`Price item ${itemId} has invalid variant rows`);
    }
    const seenVariants = new Set<string>();
    const validatedVariants: Array<{
      row: Doc<"priceItems">;
      variantName: string;
    }> = [];
    for (const row of variantRows) {
      const variantName = row.variantName;
      if (typeof variantName !== "string" || variantName === "Default") {
        throw new ConvexError(
          `Price item ${itemId} has an invalid variant name`,
        );
      }
      if (seenVariants.has(variantName)) {
        throw new ConvexError(
          `Price item ${itemId} has duplicate variant ${variantName}`,
        );
      }
      seenVariants.add(variantName);
      const rowKind = assertStoredKind(
        row.kind,
        `Price item ${itemId} variant ${variantName}`,
      );
      if (rowKind !== baseKind) {
        throw new ConvexError(
          `Price item ${itemId} variant ${variantName} kind does not match base kind`,
        );
      }
      validatedVariants.push({ row, variantName });
    }
    const baseLabel = `Price item ${itemId} base row`;
    if (baseKind === "flat") {
      assertNoTimeFields(base, baseLabel);
      const amountCents = assertStoredCents(
        base.amountCents,
        `${baseLabel} amountCents`,
      );
      const variants = validatedVariants.map(({ row, variantName }) => {
        const label = `Price item ${itemId} variant ${variantName}`;
        assertNoTimeFields(row, label);
        if (row.amountCents === undefined) {
          throw new ConvexError(`${label} amountCents is required`);
        }
        return {
          name: variantName,
          amountCents: assertStoredCents(
            row.amountCents,
            `${label} amountCents`,
          ),
        };
      });
      items.push({
        id: itemId,
        kind: "flat",
        amountCents,
        ...(variants.length > 0 ? { variants } : {}),
      });
    } else {
      if (base.amountCents !== undefined) {
        throw new ConvexError(`${baseLabel} time item has amountCents`);
      }
      const setupFeeCents = assertStoredCents(
        base.setupFeeCents,
        `${baseLabel} setupFeeCents`,
      );
      const timeRateCents = assertStoredCents(
        base.timeRateCents,
        `${baseLabel} timeRateCents`,
      );
      const unitName = assertStoredUnit(base.unitName, baseLabel);
      const variants = validatedVariants.map(({ row, variantName }) => {
        const label = `Price item ${itemId} variant ${variantName}`;
        if (row.amountCents !== undefined) {
          throw new ConvexError(`${label} time item has amountCents`);
        }
        return {
          name: variantName,
          setupFeeCents: assertStoredCents(
            row.setupFeeCents,
            `${label} setupFeeCents`,
          ),
          timeRateCents: assertStoredCents(
            row.timeRateCents,
            `${label} timeRateCents`,
          ),
          unitName: assertStoredUnit(row.unitName, label),
        };
      });
      items.push({
        id: itemId,
        kind: "time",
        setupFeeCents,
        timeRateCents,
        unitName,
        ...(variants.length > 0 ? { variants } : {}),
      });
    }
  }
  return { id: book._id, currency: book.currency, items };
}

export type QuoteCouponInput =
  | {
      code: string;
      kind: "percent";
      valueBp: number;
      minSubtotalCents?: number;
      maxDiscountCents?: number;
    }
  | {
      code: string;
      kind: "fixed";
      amountCents: number;
      minSubtotalCents?: number;
      maxDiscountCents?: number;
    };

export interface QuoteArgs {
  organizationId: Id<"organizations">;
  actorIsStaffTier: boolean;
  priceBookId: Id<"priceBooks">;
  selections: Array<{
    itemId: string;
    variant?: string;
    quantity?: number;
    durationMinutes?: number;
    materials?: Array<{ unitPriceCents: number; quantityMilli: number }>;
  }>;
  discountBp?: number;
  depositBp?: number;
  taxRateBp?: number;
  taxInclusive?: boolean;
  coupons?: Array<QuoteCouponInput>;
  couponsStack?: boolean;
}

export async function quote(
  ctx: Pick<QueryCtx, "db">,
  args: QuoteArgs,
): Promise<ReturnType<typeof quotePriceBook>> {
  const book = await loadBook(ctx, args.priceBookId, args.organizationId);
  if (book.status !== "active") {
    throw new ConvexError("Price book is archived");
  }
  const rows = await listPriceBookRows(ctx, book._id);
  const hasCommercialTerms =
    args.discountBp !== undefined ||
    args.depositBp !== undefined ||
    args.taxRateBp !== undefined ||
    (args.coupons?.length ?? 0) > 0 ||
    args.selections.some((sel) => (sel.materials?.length ?? 0) > 0);
  if (hasCommercialTerms && !args.actorIsStaffTier) {
    throw new ConvexError(
      "Forbidden: discount/tax/coupon/material terms can only be quoted by staff",
    );
  }
  for (const sel of args.selections) {
    const wanted = !sel.variant || sel.variant === "Default" ? "" : sel.variant;
    const exists = rows.some(
      (r) => r.itemId === sel.itemId && (r.variantName ?? "") === wanted,
    );
    if (!exists) {
      throw new ConvexError(
        `Unknown price variant ${sel.variant ?? "Default"} for item ${sel.itemId}`,
      );
    }
  }
  return quotePriceBook(toKernelBook(book, rows), {
    selections: args.selections,
    discountBp: args.discountBp,
    depositBp: args.depositBp,
    tax:
      args.taxRateBp !== undefined
        ? { rateBp: args.taxRateBp, inclusive: args.taxInclusive }
        : undefined,
    coupons: args.coupons,
    couponsStack: args.couponsStack,
  });
}

const MAX_RESOURCE_OCCURRENCE_SCAN = 1000;

const MAX_RESOURCE_BOOKING_LINE_SCAN = 1000;

export type CatalogResourceStatus = Doc<"catalogResources">["status"];

export interface ResourceImageDto {
  fileId: Id<"fileRecords">;
  url: string;
  originalName: string;
  mimeType: string;
}

export interface ResourceListDto {
  _id: Id<"catalogResources">;
  organizationId: Id<"organizations">;
  name: string;
  category: string;
  type: string;
  description: string;
  status: CatalogResourceStatus;
  quantityTotal: number;
  images: ResourceImageDto[];
  imageUrls: string[];
  moderationStatus?: Doc<"catalogResources">["moderationStatus"];
  moderationCategory?: Doc<"catalogResources">["moderationCategory"];
  moderationTaskId?: Doc<"catalogResources">["moderationTaskId"];
}

async function withImageUrls(
  ctx: Pick<QueryCtx, "db" | "storage">,
  resource: Doc<"catalogResources">,
  viewerIsStaff: boolean,
): Promise<ResourceListDto> {
  const images: ResourceImageDto[] = [];
  for (const storageId of resource.imageFileIds) {
    const ref = await resolveFileRefForStorageId(ctx, storageId, {
      expectedOrganizationId: resource.organizationId,
    });
    if (ref && ref.url !== null) {
      images.push({
        fileId: ref.fileId,
        url: ref.url,
        originalName: ref.originalName,
        mimeType: ref.mimeType,
      });
    }
  }
  return {
    _id: resource._id,
    organizationId: resource.organizationId,
    name: resource.name,
    category: resource.category,
    type: resource.type,
    description: resource.description,
    status: resource.status,
    quantityTotal: resource.quantityTotal,
    images,
    imageUrls: images.map((image) => image.url),
    ...(viewerIsStaff && resource.moderationStatus !== undefined
      ? { moderationStatus: resource.moderationStatus }
      : {}),
    ...(viewerIsStaff && resource.moderationCategory !== undefined
      ? { moderationCategory: resource.moderationCategory }
      : {}),
    ...(viewerIsStaff && resource.moderationTaskId !== undefined
      ? { moderationTaskId: resource.moderationTaskId }
      : {}),
  };
}

function validateResourceText(args: {
  name?: string;
  category?: string;
  type?: string;
  description?: string;
}): void {
  assertOptionalMaxLength(args.name, "name", MODERATION_LIMITS.maxTitleLength);
  assertOptionalMaxLength(
    args.category,
    "category",
    MODERATION_LIMITS.maxCategoryLength,
  );
  assertOptionalMaxLength(args.type, "type", MODERATION_LIMITS.maxTypeLength);
  assertOptionalMaxLength(
    args.description,
    "description",
    MODERATION_LIMITS.maxDescriptionLength,
  );
}

export async function getResourceById(
  ctx: Pick<QueryCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
  },
): Promise<Doc<"catalogResources"> | null> {
  const resource = await ctx.db.get("catalogResources", args.resourceId);
  return resource && resource.organizationId === args.organizationId
    ? resource
    : null;
}

async function scanResourceDocs(
  ctx: Pick<QueryCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    limit: number;
    visibleOnly: boolean;
  },
): Promise<{
  rows: Array<Doc<"catalogResources">>;
  truncated: boolean;
}> {
  const raw = args.visibleOnly
    ? await ctx.db
        .query("catalogResources")
        .withIndex("by_org_moderation_status", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .eq("moderationStatus", "clean"),
        )
        .order("asc")
        .take(args.limit + 1)
    : await ctx.db
        .query("catalogResources")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", args.organizationId),
        )
        .order("asc")
        .take(args.limit + 1);
  const truncated = raw.length > args.limit;
  return {
    rows: truncated ? raw.slice(0, args.limit) : raw,
    truncated,
  };
}

export async function listResourceDocsWindow(
  ctx: Pick<QueryCtx, "db">,
  args: { organizationId: Id<"organizations">; limit?: number },
): Promise<{
  rows: Array<Doc<"catalogResources">>;
  truncated: boolean;
}> {
  const limit = resolveScanLimit(args.limit, MAX_CATALOG_LIST);
  return await scanResourceDocs(ctx, {
    organizationId: args.organizationId,
    limit,
    visibleOnly: false,
  });
}

export interface ApplyResourceModerationStateArgs {
  resourceId: Id<"catalogResources">;
  moderationStatus: ModerationStatus;
  moderationCategory?: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  organizationId?: Id<"organizations">;
}

export async function applyResourceModerationState(
  ctx: Pick<MutationCtx, "db">,
  args: ApplyResourceModerationStateArgs,
): Promise<boolean> {
  const resource = await ctx.db.get("catalogResources", args.resourceId);
  if (!resource) return false;
  if (
    args.organizationId !== undefined &&
    resource.organizationId !== args.organizationId
  ) {
    return false;
  }
  await ctx.db.patch(
    "catalogResources",
    resource._id,
    buildModerationStatePatch(args),
  );
  return true;
}

export async function clearResourceModerationTaskReference(
  ctx: Pick<MutationCtx, "db">,
  args: {
    resourceId: Id<"catalogResources">;
    moderationTaskId: Id<"moderationTasks">;
  },
): Promise<boolean> {
  const resource = await ctx.db.get("catalogResources", args.resourceId);
  if (!resource || resource.moderationTaskId !== args.moderationTaskId) {
    return false;
  }
  await ctx.db.patch("catalogResources", resource._id, {
    moderationTaskId: undefined,
  });
  return true;
}

export interface CreateResourceArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsPlatformAdmin: boolean;
  name: string;
  category: string;
  type: string;
  description: string;
  quantityTotal: number;
  status?: CatalogResourceStatus;
  imageFileIds?: Array<Id<"fileRecords">>;
}

export async function createResource(
  ctx: MutationCtx,
  args: CreateResourceArgs,
): Promise<{ resourceId: Id<"catalogResources"> }> {
  validateResourceText(args);
  if (!Number.isSafeInteger(args.quantityTotal) || args.quantityTotal < 1) {
    throw new ConvexError("quantityTotal must be a positive integer");
  }
  const resourceId = await ctx.db.insert("catalogResources", {
    organizationId: args.organizationId,
    name: args.name,
    category: args.category,
    type: args.type,
    description: args.description,
    status: args.status ?? "available",
    quantityTotal: args.quantityTotal,
    imageFileIds: [],
  });
  let storageIds: Id<"_storage">[] = [];
  if (args.imageFileIds && args.imageFileIds.length > 0) {
    storageIds = await claimCatalogImageFiles(ctx, {
      fileIds: args.imageFileIds,
      claimedByType: "catalogResource",
      claimedById: resourceId,
      actorProfileId: args.actorProfileId,
      actorIsPlatformAdmin: args.actorIsPlatformAdmin,
      organizationId: args.organizationId,
      label: "Resource images",
    });
    await ctx.db.patch("catalogResources", resourceId, {
      imageFileIds: storageIds,
    });
  }
  await enqueueTargetModeration(ctx, {
    organizationId: args.organizationId,
    targetType: "catalogResource",
    targetId: resourceId,
    texts: catalogResourceModerationTexts(args),
  });
  await writeCatalogAudit(
    ctx,
    "resource.created",
    "catalogResource",
    resourceId,
    {
      organizationId: args.organizationId,
      actorProfileId: args.actorProfileId,
      details: `${args.name} files=${storageIds.length}`,
    },
  );
  return { resourceId };
}

export interface UpdateResourceArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  resourceId: Id<"catalogResources">;
  name?: string;
  category?: string;
  type?: string;
  description?: string;
  status?: CatalogResourceStatus;
  quantityTotal?: number;
}

export async function updateResource(
  ctx: MutationCtx,
  args: UpdateResourceArgs,
): Promise<void> {
  const resource = await getResourceById(ctx, {
    organizationId: args.organizationId,
    resourceId: args.resourceId,
  });
  if (!resource) {
    throw new ConvexError("Resource not found in this organization");
  }
  if (
    args.quantityTotal !== undefined &&
    (!Number.isSafeInteger(args.quantityTotal) || args.quantityTotal < 1)
  ) {
    throw new ConvexError("quantityTotal must be a positive integer");
  }
  validateResourceText(args);
  const reducingQuantity =
    args.quantityTotal !== undefined &&
    args.quantityTotal < resource.quantityTotal;
  const transitioningOutOfService =
    args.status !== undefined &&
    args.status !== resource.status &&
    args.status !== "available";
  if (reducingQuantity || transitioningOutOfService) {
    const peakCommitted = await committedResourceUsage(ctx, {
      organizationId: args.organizationId,
      resourceId: resource._id,
      now: Date.now(),
    });
    if (
      reducingQuantity &&
      args.quantityTotal !== undefined &&
      args.quantityTotal < peakCommitted
    ) {
      throw new ConvexError(
        `quantityTotal cannot be reduced below committed usage (${peakCommitted})`,
      );
    }
    if (transitioningOutOfService && peakCommitted > 0) {
      throw new ConvexError(
        `Resource has upcoming/ongoing occurrences or active booking lines (committed usage ${peakCommitted}); cannot mark ${args.status}`,
      );
    }
  }
  const patch: Partial<Doc<"catalogResources">> = {};
  if (args.name !== undefined) patch.name = args.name;
  if (args.category !== undefined) patch.category = args.category;
  if (args.type !== undefined) patch.type = args.type;
  if (args.description !== undefined) patch.description = args.description;
  if (args.status !== undefined) patch.status = args.status;
  if (args.quantityTotal !== undefined)
    patch.quantityTotal = args.quantityTotal;
  if (Object.keys(patch).length === 0) return;
  await ctx.db.patch("catalogResources", resource._id, patch);
  const finalResource = { ...resource, ...patch };
  if (
    !sameTextList(
      catalogResourceModerationTexts(resource),
      catalogResourceModerationTexts(finalResource),
    )
  ) {
    await enqueueTargetModeration(ctx, {
      organizationId: args.organizationId,
      targetType: "catalogResource",
      targetId: resource._id,
      texts: catalogResourceModerationTexts(finalResource),
    });
  }
  await writeCatalogAudit(
    ctx,
    "resource.updated",
    "catalogResource",
    resource._id,
    {
      organizationId: args.organizationId,
      actorProfileId: args.actorProfileId,
      details: Object.keys(patch).join(","),
    },
  );
}

export interface SetResourceImagesArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsPlatformAdmin: boolean;
  resourceId: Id<"catalogResources">;
  imageFileIds: Array<Id<"fileRecords">>;
}

export async function setResourceImages(
  ctx: Pick<MutationCtx, "db">,
  args: SetResourceImagesArgs,
): Promise<void> {
  const resource = await getResourceById(ctx, {
    organizationId: args.organizationId,
    resourceId: args.resourceId,
  });
  if (!resource) {
    throw new ConvexError("Resource not found in this organization");
  }
  const storageIds = await claimCatalogImageFiles(ctx, {
    fileIds: args.imageFileIds,
    claimedByType: "catalogResource",
    claimedById: resource._id,
    actorProfileId: args.actorProfileId,
    actorIsPlatformAdmin: args.actorIsPlatformAdmin,
    organizationId: args.organizationId,
    label: "Resource images",
  });
  const nextStorageIds = new Set(storageIds);
  const releasedStorageIds = resource.imageFileIds.filter(
    (storageId) => !nextStorageIds.has(storageId),
  );
  await ctx.db.patch("catalogResources", resource._id, {
    imageFileIds: storageIds,
  });
  if (releasedStorageIds.length > 0) {
    await releaseGatewayFileClaimsByStorageIds(ctx, {
      storageIds: releasedStorageIds,
      claimedByType: "catalogResource",
      claimedById: resource._id,
    });
  }
  await writeCatalogAudit(
    ctx,
    "resource.imagesUpdated",
    "catalogResource",
    resource._id,
    {
      organizationId: args.organizationId,
      actorProfileId: args.actorProfileId,
      details: `files=${storageIds.length}`,
    },
  );
}

async function committedResourceUsage(
  ctx: { db: QueryCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
    now: number;
  },
): Promise<number> {
  const occurrences = await loadBoundedOrgOccurrences(ctx, {
    organizationId: args.organizationId,
    status: "scheduled",
    rangeStart: args.now - MAX_OCCURRENCE_DURATION_MS,
    limit: MAX_RESOURCE_OCCURRENCE_SCAN,
    overflowMessage: `Too many occurrences to validate resource capacity changes (max ${MAX_RESOURCE_OCCURRENCE_SCAN})`,
  });
  const lineScan = await listActiveBookingLinesForResourceWindow(ctx, {
    organizationId: args.organizationId,
    resourceId: args.resourceId,
    rangeStart: args.now - MAX_OCCURRENCE_DURATION_MS,
    limit: MAX_RESOURCE_BOOKING_LINE_SCAN,
  });
  if (lineScan.truncated) {
    throw new ConvexError(
      `Too many booking lines to validate resource capacity changes (max ${MAX_RESOURCE_BOOKING_LINE_SCAN})`,
    );
  }
  const windows: QuantifiedWindow[] = [];
  for (const occurrence of occurrences) {
    if (occurrence.organizationId !== args.organizationId) continue;
    if (occurrence.endsAt <= args.now) continue;
    if (!occurrence.resourceIds.includes(args.resourceId)) continue;
    windows.push({
      startTime: occurrence.startsAt,
      endTime: occurrence.endsAt,
      quantity: 1,
    });
  }
  for (const line of lineScan.rows) {
    if (line.organizationId !== args.organizationId) continue;
    if (line.endsAt <= args.now) continue;
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 0) {
      throw new ConvexError("Booking line has an invalid quantity");
    }
    if (line.quantity === 0) continue;
    windows.push({
      startTime: line.startsAt,
      endTime: line.endsAt,
      quantity: line.quantity,
    });
  }
  try {
    return maxConcurrentUsage(windows);
  } catch (error) {
    throw new ConvexError(
      `Invalid committed resource usage: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export interface DeleteResourceArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  resourceId: Id<"catalogResources">;
}

export async function deleteResource(
  ctx: Pick<MutationCtx, "db">,
  args: DeleteResourceArgs,
): Promise<void> {
  const resource = await getResourceById(ctx, {
    organizationId: args.organizationId,
    resourceId: args.resourceId,
  });
  if (!resource) {
    throw new ConvexError("Resource not found in this organization");
  }
  await assertNoEventTypeReferences(ctx, {
    organizationId: args.organizationId,
    ...(await listEventTypeResourceDocsByResource(ctx, {
      resourceId: resource._id,
      limit: MAX_EVENT_TYPE_REFERENCE_SCAN,
    })),
    maxScan: MAX_EVENT_TYPE_REFERENCE_SCAN,
    label: "Resource",
  });
  const bookingLineScan = await listBookingLineDocsByResourceWindow(ctx, {
    organizationId: args.organizationId,
    resourceId: resource._id,
    limit: MAX_RESOURCE_BOOKING_LINE_SCAN,
  });
  if (bookingLineScan.truncated) {
    throw new ConvexError(
      `Too many booking lines to validate resource deletion (max ${MAX_RESOURCE_BOOKING_LINE_SCAN})`,
    );
  }
  const bookingCache = new Map<Id<"bookings">, Doc<"bookings"> | null>();
  for (const line of bookingLineScan.rows) {
    if (line.organizationId !== args.organizationId) continue;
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
      "Resource is referenced by booking lines; remove those references first.",
    );
  }
  const now = Date.now();
  assertNoBlockingOccurrence(
    await loadBoundedOrgOccurrences(ctx, {
      organizationId: args.organizationId,
      rangeStart: now - MAX_OCCURRENCE_DURATION_MS,
      limit: MAX_RESOURCE_OCCURRENCE_SCAN,
      overflowMessage: `Too many occurrences to validate resource deletion (max ${MAX_RESOURCE_OCCURRENCE_SCAN})`,
    }),
    {
      now,
      label: "Resource",
      matches: (o) => o.resourceIds.includes(resource._id),
    },
  );
  if (resource.imageFileIds.length > 0) {
    await releaseGatewayFileClaimsByStorageIds(ctx, {
      storageIds: resource.imageFileIds,
      claimedByType: "catalogResource",
      claimedById: resource._id,
    });
  }
  await ctx.db.delete("catalogResources", resource._id);
  await writeCatalogAudit(
    ctx,
    "resource.deleted",
    "catalogResource",
    resource._id,
    {
      organizationId: args.organizationId,
      actorProfileId: args.actorProfileId,
    },
  );
}

export interface ListResourcesArgs {
  organizationId: Id<"organizations">;
  viewerIsStaff: boolean;
  limit?: number;
}

export async function listResources(
  ctx: Pick<QueryCtx, "db" | "storage">,
  args: ListResourcesArgs,
): Promise<ResourceListDto[]> {
  const limit = resolveScanLimit(args.limit, MAX_CATALOG_LIST);
  const { rows } = await scanResourceDocs(ctx, {
    organizationId: args.organizationId,
    limit,
    visibleOnly: !args.viewerIsStaff,
  });
  return await Promise.all(
    rows.map((row) => withImageUrls(ctx, row, args.viewerIsStaff)),
  );
}

export interface GetResourceArgs {
  organizationId: Id<"organizations">;
  viewerIsStaff: boolean;
  resourceId: Id<"catalogResources">;
}

export async function getResource(
  ctx: Pick<QueryCtx, "db" | "storage">,
  args: GetResourceArgs,
): Promise<ResourceListDto> {
  const resource = await getResourceById(ctx, {
    organizationId: args.organizationId,
    resourceId: args.resourceId,
  });
  if (!resource) {
    throw new ConvexError("Resource not found in this organization");
  }
  if (!args.viewerIsStaff && !isModerationVisible(resource.moderationStatus)) {
    throw new ConvexError("Resource is not available");
  }
  return withImageUrls(ctx, resource, args.viewerIsStaff);
}
