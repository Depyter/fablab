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
// `by_org_status` index order for an org-only scan: status (lexical), then
// creation time. Non-staff batches walk these buckets in this order so the
// returned order matches the previous raw `listResourceDocs` order.
const RESOURCE_STATUS_SCAN_ORDER = [
  "available",
  "maintenance",
  "unavailable",
] as const;
const MAX_CATALOG_BULK_IDS = 500;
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
    const ref = await resolveFileRefForStorageId(ctx, storageId);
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

/**
 * List raw catalog resource documents for an organization using the bounded
 * `by_org_status` scan (max 500 rows). Intended as a source helper for other
 * domains; moderation visibility filtering and image URLs are applied by
 * `listResources`.
 */
export async function listResourceDocs(
  ctx: Pick<QueryCtx, "db">,
  args: { organizationId: Id<"organizations"> },
): Promise<Array<Doc<"catalogResources">>> {
  return await ctx.db
    .query("catalogResources")
    .withIndex("by_org_status", (q) =>
      q.eq("organizationId", args.organizationId),
    )
    .take(MAX_CATALOG_LIST);
}

interface ResourceViewerCursor {
  creationTime: number;
  id: Id<"catalogResources">;
}

async function listResourceStatusBatch(
  ctx: Pick<QueryCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    status: CatalogResourceStatus;
    cursor: ResourceViewerCursor | null;
    limit: number;
  },
): Promise<Array<Doc<"catalogResources">>> {
  if (args.cursor === null) {
    return await ctx.db
      .query("catalogResources")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", args.organizationId).eq("status", args.status),
      )
      .order("asc")
      .take(args.limit);
  }
  const cursor = args.cursor;
  return await ctx.db
    .query("catalogResources")
    .withIndex("by_org_status", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("status", args.status)
        .gte("_creationTime", cursor.creationTime),
    )
    .order("asc")
    // Keyset tie-break skips same-time rows at/before the cursor id; the
    // index range already seeks to the cursor creation time.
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
    .take(args.limit);
}

/**
 * Collect up to `MAX_CATALOG_LIST` moderation-visible resources for a
 * non-staff viewer by walking each `by_org_status` bucket in index order
 * (status, then creation time) in keyset batches (`_creationTime`/`_id`),
 * so hidden pending/flagged rows never consume the returned-row cap.
 * Scanning more than `MAX_CATALOG_VIEWER_SCAN` raw rows fails closed.
 */
async function listVisibleResourceDocsForViewer(
  ctx: Pick<QueryCtx, "db">,
  args: { organizationId: Id<"organizations"> },
): Promise<Array<Doc<"catalogResources">>> {
  const visible: Array<Doc<"catalogResources">> = [];
  let scanned = 0;
  for (const status of RESOURCE_STATUS_SCAN_ORDER) {
    let cursor: ResourceViewerCursor | null = null;
    while (visible.length < MAX_CATALOG_LIST) {
      const rows = await listResourceStatusBatch(ctx, {
        organizationId: args.organizationId,
        status,
        cursor,
        limit: CATALOG_VIEWER_BATCH,
      });
      scanned += rows.length;
      if (scanned > MAX_CATALOG_VIEWER_SCAN) {
        throw new ConvexError(
          `Too many catalog resources to list for viewer (max ${MAX_CATALOG_VIEWER_SCAN} scanned)`,
        );
      }
      if (rows.length === 0) break;
      const last = rows[rows.length - 1];
      if (last !== undefined) {
        cursor = { creationTime: last._creationTime, id: last._id };
      }
      for (const row of rows) {
        if (isModerationVisible(row.moderationStatus)) {
          visible.push(row);
          if (visible.length >= MAX_CATALOG_LIST) break;
        }
      }
      if (rows.length < CATALOG_VIEWER_BATCH) break;
    }
    if (visible.length >= MAX_CATALOG_LIST) break;
  }
  return visible;
}

/**
 * Load multiple catalog resources scoped to an organization.
 *
 * The result is positionally aligned with `resourceIds`; entries are `null`
 * when the resource is missing or belongs to another organization. Input is
 * bounded to 500 ids with fail-closed overflow. Cross-domain callers should
 * use this source helper instead of reading `catalogResources` directly.
 */
export async function getResourcesByIds(
  ctx: Pick<QueryCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
  },
): Promise<Array<Doc<"catalogResources"> | null>> {
  if (args.resourceIds.length > MAX_CATALOG_BULK_IDS) {
    throw new ConvexError(
      `resourceIds must contain at most ${MAX_CATALOG_BULK_IDS} ids`,
    );
  }
  const out: Array<Doc<"catalogResources"> | null> = [];
  for (const resourceId of args.resourceIds) {
    out.push(
      await getResourceById(ctx, {
        organizationId: args.organizationId,
        resourceId,
      }),
    );
  }
  return out;
}

/**
 * Load existing catalog resources for multiple ids scoped to an organization,
 * in deduped input order, omitting missing or cross-organization rows. Input
 * is bounded to 500 ids with fail-closed overflow.
 */
export async function listResourcesByIds(
  ctx: Pick<QueryCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
  },
): Promise<Array<Doc<"catalogResources">>> {
  if (args.resourceIds.length > MAX_CATALOG_BULK_IDS) {
    throw new ConvexError(
      `resourceIds must contain at most ${MAX_CATALOG_BULK_IDS} ids`,
    );
  }
  const seen = new Set<Id<"catalogResources">>();
  const out: Array<Doc<"catalogResources">> = [];
  for (const resourceId of args.resourceIds) {
    if (seen.has(resourceId)) continue;
    seen.add(resourceId);
    const resource = await getResourceById(ctx, {
      organizationId: args.organizationId,
      resourceId,
    });
    if (resource) out.push(resource);
  }
  return out;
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
}

/**
 * Bounded list query for a viewer: staff keep the existing documented cap
 * (first `MAX_CATALOG_LIST` raw rows, all moderation states, metadata
 * included); non-staff collect only publicly visible resources up to the
 * same returned-row cap via keyset batches, so hidden rows cannot displace
 * visible ones, with metadata stripped. Image URLs resolve through the
 * files gateway.
 */
export async function listResources(
  ctx: Pick<QueryCtx, "db" | "storage">,
  args: ListResourcesArgs,
): Promise<ResourceListDto[]> {
  const visible = args.viewerIsStaff
    ? await listResourceDocs(ctx, { organizationId: args.organizationId })
    : await listVisibleResourceDocsForViewer(ctx, {
        organizationId: args.organizationId,
      });
  return Promise.all(
    visible.map((r) => withImageUrls(ctx, r, args.viewerIsStaff)),
  );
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
