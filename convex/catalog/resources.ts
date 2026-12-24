// Phase 2 catalog: generic org-scoped resources (quantity pools).
import { ConvexError, v } from "convex/values";
import {
  maxConcurrentUsage,
  type QuantifiedWindow,
} from "../../shared/availability";
import { hasPlatformPrivilege } from "../../shared/policy";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import {
  assertMaxLength,
  isModerationStaff,
  MODERATION_LIMITS,
  sameTextList,
} from "../content/moderation";
import {
  catalogResourceModerationTexts,
  enqueueTargetModeration,
  isPubliclyVisibleModeration,
} from "../content/moderationQueue";
import {
  claimGatewayFileIds,
  releaseGatewayFileClaimsByStorageIds,
  resolveFileRefForStorageId,
} from "../filesGateway/claims";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";

const MAX_CATALOG_LIST = 500;
const MAX_RESOURCE_OCCURRENCE_SCAN = 1000;
const MAX_RESOURCE_BOOKING_LINE_SCAN = 1000;
const MAX_EVENT_TYPE_REFERENCE_SCAN = 1000;
const MAX_OCCURRENCE_DURATION_MS = 31 * 86_400_000;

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
) {
  const images: Array<{
    fileId: Id<"fileRecords">;
    url: string;
    originalName: string;
    mimeType: string;
  }> = [];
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

export const createResource = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    name: v.string(),
    category: v.string(),
    type: v.string(),
    description: v.string(),
    quantityTotal: v.number(),
    status: v.optional(
      v.union(
        v.literal("available"),
        v.literal("unavailable"),
        v.literal("maintenance"),
      ),
    ),
    imageFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    validateResourceText(args);
    if (!Number.isSafeInteger(args.quantityTotal) || args.quantityTotal < 1) {
      throw new ConvexError("quantityTotal must be a positive integer");
    }
    const resourceId = await ctx.db.insert("catalogResources", {
      organizationId: org._id,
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
        actorProfileId: ctx.actor.profile._id,
        actorIsPlatformAdmin: hasPlatformPrivilege(
          ctx.actor.profile.privileges,
          "platform.admin",
        ),
        organizationId: org._id,
      });
      assertImageFileMimes(claimed, "Resource images");
      storageIds = claimed.map((file) => file.storageId);
      await ctx.db.patch("catalogResources", resourceId, {
        imageFileIds: storageIds,
      });
    }
    await enqueueTargetModeration(ctx, {
      organizationId: org._id,
      targetType: "catalogResource",
      targetId: resourceId,
      texts: catalogResourceModerationTexts(args),
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "resource.created",
      targetType: "catalogResource",
      targetId: resourceId,
      details: `${args.name} files=${storageIds.length}`,
    });
    return { resourceId };
  },
});

export const updateResource = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    resourceId: v.id("catalogResources"),
    name: v.optional(v.string()),
    category: v.optional(v.string()),
    type: v.optional(v.string()),
    description: v.optional(v.string()),
    status: v.optional(
      v.union(
        v.literal("available"),
        v.literal("unavailable"),
        v.literal("maintenance"),
      ),
    ),
    quantityTotal: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const resource = await ctx.db.get("catalogResources", args.resourceId);
    if (!resource || resource.organizationId !== org._id) {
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
        organizationId: org._id,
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
        organizationId: org._id,
        targetType: "catalogResource",
        targetId: resource._id,
        texts: catalogResourceModerationTexts(finalResource),
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "resource.updated",
      targetType: "catalogResource",
      targetId: resource._id,
      details: Object.keys(patch).join(","),
    });
  },
});

export const setResourceImages = authzMutation({
  args: {
    resourceId: v.id("catalogResources"),
    imageFileIds: v.array(v.id("fileRecords")),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const resource = await ctx.db.get("catalogResources", args.resourceId);
    if (!resource || resource.organizationId !== org._id) {
      throw new ConvexError("Resource not found in this organization");
    }
    const claimed = await claimGatewayFileIds(ctx, {
      fileIds: args.imageFileIds,
      claimedByType: "catalogResource",
      claimedById: resource._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsPlatformAdmin: hasPlatformPrivilege(
        ctx.actor.profile.privileges,
        "platform.admin",
      ),
      organizationId: org._id,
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
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "resource.imagesUpdated",
      targetType: "catalogResource",
      targetId: resource._id,
      details: `files=${storageIds.length}`,
    });
  },
});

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
  const occurrences = await ctx.db
    .query("occurrences")
    .withIndex("by_org_status_start", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("status", "scheduled")
        .gte("startsAt", args.now - MAX_OCCURRENCE_DURATION_MS),
    )
    .take(MAX_RESOURCE_OCCURRENCE_SCAN + 1);
  if (occurrences.length > MAX_RESOURCE_OCCURRENCE_SCAN) {
    throw new ConvexError(
      `Too many occurrences to validate resource capacity changes (max ${MAX_RESOURCE_OCCURRENCE_SCAN})`,
    );
  }
  const lines = await ctx.db
    .query("bookingLines")
    .withIndex("by_resource_start", (q) =>
      q
        .eq("resourceId", args.resourceId)
        .gte("startsAt", args.now - MAX_OCCURRENCE_DURATION_MS),
    )
    .take(MAX_RESOURCE_BOOKING_LINE_SCAN + 1);
  if (lines.length > MAX_RESOURCE_BOOKING_LINE_SCAN) {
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
  const bookingCache = new Map<Id<"bookings">, Doc<"bookings"> | null>();
  for (const line of lines) {
    if (line.organizationId !== args.organizationId) continue;
    if (line.endsAt <= args.now) continue;
    let booking = bookingCache.get(line.bookingId);
    if (booking === undefined) {
      booking = await ctx.db.get("bookings", line.bookingId);
      bookingCache.set(line.bookingId, booking);
    }
    if (
      !booking ||
      booking.organizationId !== args.organizationId ||
      booking.status === "cancelled" ||
      booking.status === "rejected"
    ) {
      continue;
    }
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

export const deleteResource = authzMutation({
  args: { resourceId: v.id("catalogResources") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const resource = await ctx.db.get("catalogResources", args.resourceId);
    if (!resource || resource.organizationId !== org._id) {
      throw new ConvexError("Resource not found in this organization");
    }
    const joins = await ctx.db
      .query("eventTypeResources")
      .withIndex("by_resource", (q) => q.eq("resourceId", resource._id))
      .take(MAX_EVENT_TYPE_REFERENCE_SCAN + 1);
    if (joins.length > MAX_EVENT_TYPE_REFERENCE_SCAN) {
      throw new ConvexError(
        `Too many event type references to validate resource deletion (max ${MAX_EVENT_TYPE_REFERENCE_SCAN})`,
      );
    }
    for (const join of joins) {
      const eventType = await ctx.db.get("eventTypes", join.eventTypeId);
      if (eventType && eventType.organizationId === org._id) {
        throw new ConvexError(
          "Resource is referenced by an event type; remove the reference first.",
        );
      }
    }
    const bookingLines = await ctx.db
      .query("bookingLines")
      .withIndex("by_resource_start", (q) => q.eq("resourceId", resource._id))
      .take(MAX_RESOURCE_BOOKING_LINE_SCAN + 1);
    if (bookingLines.length > MAX_RESOURCE_BOOKING_LINE_SCAN) {
      throw new ConvexError(
        `Too many booking lines to validate resource deletion (max ${MAX_RESOURCE_BOOKING_LINE_SCAN})`,
      );
    }
    const bookingCache = new Map<Id<"bookings">, Doc<"bookings"> | null>();
    for (const line of bookingLines) {
      if (line.organizationId !== org._id) continue;
      let booking = bookingCache.get(line.bookingId);
      if (booking === undefined) {
        booking = await ctx.db.get("bookings", line.bookingId);
        bookingCache.set(line.bookingId, booking);
      }
      if (
        booking &&
        booking.organizationId === org._id &&
        (booking.status === "cancelled" || booking.status === "rejected")
      ) {
        continue;
      }
      throw new ConvexError(
        "Resource is referenced by booking lines; remove those references first.",
      );
    }
    const now = Date.now();
    const future = await ctx.db
      .query("occurrences")
      .withIndex("by_org_start", (q) =>
        q
          .eq("organizationId", org._id)
          .gte("startsAt", now - MAX_OCCURRENCE_DURATION_MS),
      )
      .take(MAX_RESOURCE_OCCURRENCE_SCAN + 1);
    if (future.length > MAX_RESOURCE_OCCURRENCE_SCAN) {
      throw new ConvexError(
        `Too many occurrences to validate resource deletion (max ${MAX_RESOURCE_OCCURRENCE_SCAN})`,
      );
    }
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
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "resource.deleted",
      targetType: "catalogResource",
      targetId: resource._id,
    });
  },
});

export const listResources = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const staff = isModerationStaff(ctx.actor);
    const rows = await ctx.db
      .query("catalogResources")
      .withIndex("by_org_status", (q) => q.eq("organizationId", org._id))
      .take(MAX_CATALOG_LIST);
    const visible = staff
      ? rows
      : rows.filter((r) => isPubliclyVisibleModeration(r.moderationStatus));
    return Promise.all(visible.map((r) => withImageUrls(ctx, r, staff)));
  },
});

export const getResource = authzQuery({
  args: { resourceId: v.id("catalogResources") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const resource = await ctx.db.get("catalogResources", args.resourceId);
    if (!resource || resource.organizationId !== org._id) {
      throw new ConvexError("Resource not found in this organization");
    }
    const staff = isModerationStaff(ctx.actor);
    if (!staff && !isPubliclyVisibleModeration(resource.moderationStatus)) {
      throw new ConvexError("Resource is not available");
    }
    return withImageUrls(ctx, resource, staff);
  },
});
