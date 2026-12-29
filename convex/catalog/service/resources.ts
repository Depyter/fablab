// Catalog domain service: catalogResources persistence and business rules.
// Endpoint handlers stay thin (authz + args validators) and delegate here;
// other domains should call the exported source/query helpers instead of
// reading or writing the catalogResources table directly.
import { ConvexError } from "convex/values";
import {
  maxConcurrentUsage,
  type QuantifiedWindow,
} from "../../../shared/availability";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import {
  getBookingById,
  listActiveBookingLinesForResourceWindow,
  listBookingLineDocsByResourceWindow,
} from "../../bookings/service";
import {
  assertMaxLength,
  catalogResourceModerationTexts,
  enqueueTargetModeration,
  MODERATION_LIMITS,
  sameTextList,
} from "../../content/service";
import {
  getEventTypeById,
  listEventTypeResourceDocsByResource,
  listOccurrenceDocsByOrgWindow,
} from "../../events/service";
import {
  claimGatewayFileIds,
  releaseGatewayFileClaimsByStorageIds,
  resolveFileRefForStorageId,
} from "../../filesGateway/service";
import { writeAudit } from "../../lib/audit";
import { resolveScanLimit } from "../../lib/invariants";
import {
  isModerationVisible,
  type ModerationStatus,
} from "../../lib/moderationState";
import { decodeJsonCursorObject } from "../../lib/pagination";

const MAX_CATALOG_LIST = 500;
const RESOURCE_STATUS_SET = new Set<string>([
  "available",
  "maintenance",
  "unavailable",
]);
const MAX_RESOURCE_OCCURRENCE_SCAN = 1000;
const MAX_RESOURCE_BOOKING_LINE_SCAN = 1000;
const MAX_EVENT_TYPE_REFERENCE_SCAN = 1000;
const MAX_OCCURRENCE_DURATION_MS = 31 * 86_400_000;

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
    if (!ref || ref.url === null) continue;
    images.push({
      fileId: ref.fileId,
      url: ref.url,
      originalName: ref.originalName,
      mimeType: ref.mimeType,
    });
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
  if (args.type !== undefined) {
    assertMaxLength(args.type, "type", MODERATION_LIMITS.maxTypeLength);
  }
  if (args.description !== undefined) {
    assertMaxLength(
      args.description,
      "description",
      MODERATION_LIMITS.maxDescriptionLength,
    );
  }
}

/**
 * Load a catalog resource scoped to an organization.
 *
 * Returns `null` when the resource does not exist or belongs to another
 * organization. Cross-domain callers should use this source helper instead of
 * reading `catalogResources` directly.
 */
export async function getResourceById(
  ctx: Pick<QueryCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
  },
): Promise<Doc<"catalogResources"> | null> {
  const resource = await ctx.db.get("catalogResources", args.resourceId);
  if (!resource || resource.organizationId !== args.organizationId) {
    return null;
  }
  return resource;
}

/** Arguments for bounded resource page scans. */
export interface ListResourceDocsPageArgs {
  organizationId: Id<"organizations">;
  /** Requested row cap in [1, 500]; defaults to max. */
  limit?: number;
  /** Opaque pagination cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

/** Bounded resource page result with explicit `+1` look-ahead truncation. */
export interface ListResourceDocsPageResult {
  rows: Array<Doc<"catalogResources">>;
  truncated: boolean;
  /** Continuation cursor when `truncated` is true. */
  nextCursor?: string;
}

interface ResourcePageCursor {
  status: CatalogResourceStatus;
  creationTime: number;
  id: Id<"catalogResources">;
}

function decodeResourcePageCursor(raw: string): ResourcePageCursor {
  const obj = decodeJsonCursorObject(raw, "resource page cursor");
  if (
    typeof obj.status !== "string" ||
    !RESOURCE_STATUS_SET.has(obj.status) ||
    typeof obj.creationTime !== "number" ||
    !Number.isFinite(obj.creationTime) ||
    typeof obj.id !== "string"
  ) {
    throw new ConvexError("Invalid resource page cursor");
  }
  return {
    status: obj.status as CatalogResourceStatus,
    creationTime: obj.creationTime,
    id: obj.id as Id<"catalogResources">,
  };
}

function encodeResourcePageCursor(resource: Doc<"catalogResources">): string {
  return JSON.stringify({
    status: resource.status,
    creationTime: resource._creationTime,
    id: resource._id,
  });
}

/**
 * Bounded page variant of `listResourceDocs`: scans `by_org_status` up to
 * `limit` rows starting after `cursor` (`status`, `_creationTime`, `_id`
 * keyset) with `+1` look-ahead so exact-cap returns `truncated: false` and
 * cap+1 returns `truncated: true` plus `nextCursor`.
 */
export async function listResourceDocsPage(
  ctx: Pick<QueryCtx, "db">,
  args: ListResourceDocsPageArgs,
): Promise<ListResourceDocsPageResult> {
  const limit = resolveScanLimit(args.limit, MAX_CATALOG_LIST);
  const cursor =
    args.cursor !== undefined ? decodeResourcePageCursor(args.cursor) : null;
  let raw: Array<Doc<"catalogResources">>;
  if (cursor === null) {
    raw = await ctx.db
      .query("catalogResources")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", args.organizationId),
      )
      .order("asc")
      .take(limit + 1);
  } else {
    const sameStatus = await ctx.db
      .query("catalogResources")
      .withIndex("by_org_status", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("status", cursor.status)
          .gte("_creationTime", cursor.creationTime),
      )
      .order("asc")
      // Keyset tie-break skips same-time rows at/before the cursor id.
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
    if (sameStatus.length > limit) {
      raw = sameStatus;
    } else {
      const remaining = Math.min(limit - sameStatus.length, MAX_CATALOG_LIST);
      const laterStatuses = await ctx.db
        .query("catalogResources")
        .withIndex("by_org_status", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .gt("status", cursor.status),
        )
        .order("asc")
        .take(remaining + 1);
      raw = [...sameStatus, ...laterStatuses];
    }
  }
  const truncated = raw.length > limit;
  const rows = truncated ? raw.slice(0, limit) : raw;
  const last = rows[rows.length - 1];
  return {
    rows,
    truncated,
    ...(truncated && last !== undefined
      ? { nextCursor: encodeResourcePageCursor(last) }
      : {}),
  };
}

/**
 * Bounded indexed page of moderation-visible (`clean`) resources for a
 * non-staff viewer using `by_org_moderation_status`, preserving
 * `(status, _creationTime, _id)` ascending order with `+1` look-ahead and
 * O(limit) reads regardless of how many hidden/pending rows exist.
 */
async function listVisibleResourceDocsPage(
  ctx: Pick<QueryCtx, "db">,
  args: ListResourceDocsPageArgs,
): Promise<ListResourceDocsPageResult> {
  const limit = resolveScanLimit(args.limit, MAX_CATALOG_LIST);
  const cursor =
    args.cursor !== undefined ? decodeResourcePageCursor(args.cursor) : null;
  let raw: Array<Doc<"catalogResources">>;
  if (cursor === null) {
    raw = await ctx.db
      .query("catalogResources")
      .withIndex("by_org_moderation_status", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("moderationStatus", "clean"),
      )
      .order("asc")
      .take(limit + 1);
  } else {
    const sameStatus = await ctx.db
      .query("catalogResources")
      .withIndex("by_org_moderation_status", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("moderationStatus", "clean")
          .eq("status", cursor.status)
          .gte("_creationTime", cursor.creationTime),
      )
      .order("asc")
      // Keyset tie-break skips same-time rows at/before the cursor id.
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
    if (sameStatus.length > limit) {
      raw = sameStatus;
    } else {
      const remaining = Math.min(limit - sameStatus.length, MAX_CATALOG_LIST);
      const laterStatuses = await ctx.db
        .query("catalogResources")
        .withIndex("by_org_moderation_status", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .eq("moderationStatus", "clean")
            .gt("status", cursor.status),
        )
        .order("asc")
        .take(remaining + 1);
      raw = [...sameStatus, ...laterStatuses];
    }
  }
  const visible = raw.filter((row) =>
    isModerationVisible(row.moderationStatus),
  );
  const truncated = visible.length > limit;
  const rows = truncated ? visible.slice(0, limit) : visible;
  const last = rows[rows.length - 1];
  return {
    rows,
    truncated,
    ...(truncated && last !== undefined
      ? { nextCursor: encodeResourcePageCursor(last) }
      : {}),
  };
}

/** Arguments for `applyResourceModerationState`. */
export interface ApplyResourceModerationStateArgs {
  resourceId: Id<"catalogResources">;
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
  /** When provided, the patch only applies to the org-owned resource. */
  organizationId?: Id<"organizations">;
}

/**
 * Apply a moderation status/category (and optionally a task pointer) to an
 * existing catalog resource. Returns `false` when the resource is missing or
 * an `organizationId` was supplied and does not match. Explicitly passing
 * `moderationTaskId: undefined` clears the task pointer; omitting the property
 * leaves it unchanged. Cross-domain boundary helper for the moderation queue.
 */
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
  await ctx.db.patch("catalogResources", resource._id, patch);
  return true;
}

/**
 * Clear a catalog resource's moderation task pointer when it still references
 * the given task. Returns `true` when the pointer was cleared. Cross-domain
 * boundary helper for moderation task deletion/retention.
 */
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

/**
 * Create a catalog resource, claim any gateway images, enqueue text
 * moderation, and write the `resource.created` audit row.
 */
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
    const claimed = await claimGatewayFileIds(ctx, {
      fileIds: args.imageFileIds,
      claimedByType: "catalogResource",
      claimedById: resourceId,
      actorProfileId: args.actorProfileId,
      actorIsPlatformAdmin: args.actorIsPlatformAdmin,
      organizationId: args.organizationId,
    });
    assertImageFileMimes(claimed, "Resource images");
    storageIds = claimed.map((file) => file.storageId);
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
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "resource.created",
    targetType: "catalogResource",
    targetId: resourceId,
    details: `${args.name} files=${storageIds.length}`,
  });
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

/**
 * Update a catalog resource in its organization. Rejects lowering
 * `quantityTotal` below committed usage and moving to unavailable/maintenance
 * while committed usage exists; re-enqueues moderation on text changes and
 * writes the `resource.updated` audit row.
 */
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
      args.quantityTotal !== undefined &&
      args.quantityTotal < resource.quantityTotal &&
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
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "resource.updated",
    targetType: "catalogResource",
    targetId: resource._id,
    details: Object.keys(patch).join(","),
  });
}

export interface SetResourceImagesArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsPlatformAdmin: boolean;
  resourceId: Id<"catalogResources">;
  imageFileIds: Array<Id<"fileRecords">>;
}

/**
 * Replace a resource's gateway images, releasing claims for removed storage
 * blobs and auditing `resource.imagesUpdated`.
 */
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
  const claimed = await claimGatewayFileIds(ctx, {
    fileIds: args.imageFileIds,
    claimedByType: "catalogResource",
    claimedById: resource._id,
    actorProfileId: args.actorProfileId,
    actorIsPlatformAdmin: args.actorIsPlatformAdmin,
    organizationId: args.organizationId,
  });
  assertImageFileMimes(claimed, "Resource images");
  const storageIds = claimed.map((file) => file.storageId);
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
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "resource.imagesUpdated",
    targetType: "catalogResource",
    targetId: resource._id,
    details: `files=${storageIds.length}`,
  });
}

/**
 * Peak simultaneous committed usage of a resource by future/ongoing scheduled
 * occurrences (quantity 1 each) and active (non-cancelled/rejected) booking
 * lines (line.quantity each). Both windows are bounded by the 31-day maximum
 * occurrence/line duration and fail closed with an explicit overflow error.
 */
async function committedResourceUsage(
  ctx: { db: QueryCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
    now: number;
  },
): Promise<number> {
  const occurrenceScan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
    status: "scheduled",
    rangeStart: args.now - MAX_OCCURRENCE_DURATION_MS,
    limit: MAX_RESOURCE_OCCURRENCE_SCAN,
  });
  if (occurrenceScan.truncated) {
    throw new ConvexError(
      `Too many occurrences to validate resource capacity changes (max ${MAX_RESOURCE_OCCURRENCE_SCAN})`,
    );
  }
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
  const occurrences = occurrenceScan.rows;
  const lines = lineScan.rows;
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
  for (const line of lines) {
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

/**
 * Delete a resource after verifying it has no event-type references, active
 * booking lines, or upcoming occurrences; releases image claims and writes the
 * `resource.deleted` audit row.
 */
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
  const joinScan = await listEventTypeResourceDocsByResource(ctx, {
    resourceId: resource._id,
    limit: MAX_EVENT_TYPE_REFERENCE_SCAN,
  });
  if (joinScan.truncated) {
    throw new ConvexError(
      `Too many event type references to validate resource deletion (max ${MAX_EVENT_TYPE_REFERENCE_SCAN})`,
    );
  }
  for (const join of joinScan.rows) {
    const eventType = await getEventTypeById(ctx, {
      organizationId: args.organizationId,
      eventTypeId: join.eventTypeId,
    });
    if (eventType) {
      throw new ConvexError(
        "Resource is referenced by an event type; remove the reference first.",
      );
    }
  }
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
  const futureScan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
    rangeStart: now - MAX_OCCURRENCE_DURATION_MS,
    limit: MAX_RESOURCE_OCCURRENCE_SCAN,
  });
  if (futureScan.truncated) {
    throw new ConvexError(
      `Too many occurrences to validate resource deletion (max ${MAX_RESOURCE_OCCURRENCE_SCAN})`,
    );
  }
  const future = futureScan.rows;
  if (
    future.some(
      (o) =>
        o.status !== "cancelled" &&
        o.endsAt > now &&
        o.resourceIds.includes(resource._id),
    )
  ) {
    throw new ConvexError(
      "Resource is used by upcoming occurrences; cancel those first.",
    );
  }
  if (resource.imageFileIds.length > 0) {
    await releaseGatewayFileClaimsByStorageIds(ctx, {
      storageIds: resource.imageFileIds,
      claimedByType: "catalogResource",
      claimedById: resource._id,
    });
  }
  await ctx.db.delete("catalogResources", resource._id);
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "resource.deleted",
    targetType: "catalogResource",
    targetId: resource._id,
  });
}

export interface ListResourcesArgs {
  organizationId: Id<"organizations">;
  viewerIsStaff: boolean;
  /** Optional page cap in [1, 500]; defaults to 500. */
  limit?: number;
}

/** Arguments for cursor-paginated viewer resource listings. */
export interface ListResourcesPageArgs extends ListResourcesArgs {
  /** Opaque continuation cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

/** Bounded cursor-paginated result for viewer resource listings. */
export interface ListResourcesPageResult {
  items: ResourceListDto[];
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}

/**
 * Cursor-paginated viewer resource list with honest `+1` look-ahead
 * truncation for both staff (`by_org_status`) and non-staff
 * (`by_org_moderation_status`). Non-staff never scan hidden rows and never
 * starve behind pending/flagged entries.
 */
export async function listResourcesPage(
  ctx: Pick<QueryCtx, "db" | "storage">,
  args: ListResourcesPageArgs,
): Promise<ListResourcesPageResult> {
  const page = args.viewerIsStaff
    ? await listResourceDocsPage(ctx, {
        organizationId: args.organizationId,
        limit: args.limit,
        cursor: args.cursor,
      })
    : await listVisibleResourceDocsPage(ctx, {
        organizationId: args.organizationId,
        limit: args.limit,
        cursor: args.cursor,
      });
  const items = await Promise.all(
    page.rows.map((r) => withImageUrls(ctx, r, args.viewerIsStaff)),
  );
  return {
    items,
    truncated: page.truncated,
    hasMore: page.truncated,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}

/**
 * Bounded list query for a viewer: returns the first page (up to `limit`,
 * default `MAX_CATALOG_LIST`) of viewer-visible resources without crashing or
 * scanning hidden rows for non-staff. Callers needing truncation metadata or
 * subsequent pages should use `listResourcesPage`.
 */
export async function listResources(
  ctx: Pick<QueryCtx, "db" | "storage">,
  args: ListResourcesArgs,
): Promise<ResourceListDto[]> {
  const page = await listResourcesPage(ctx, args);
  return page.items;
}

export interface GetResourceArgs {
  organizationId: Id<"organizations">;
  viewerIsStaff: boolean;
  resourceId: Id<"catalogResources">;
}

/**
 * Single-resource query for a viewer. Throws the not-found error when the
 * resource is missing or in another organization, and hides non-public
 * moderation states from non-staff viewers.
 */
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
