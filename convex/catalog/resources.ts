// Phase 2 catalog: generic org-scoped resources (quantity pools).
import { ConvexError, v } from "convex/values";
import { hasPlatformPrivilege } from "../../shared/policy";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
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

async function withImageUrls(
  ctx: Pick<QueryCtx, "db" | "storage">,
  resource: Doc<"catalogResources">,
) {
  const images: Array<{
    fileId: Id<"fileRecords">;
    storageId: Id<"_storage">;
    url: string;
    originalName: string;
    mimeType: string;
  }> = [];
  for (const storageId of resource.imageFileIds) {
    const ref = await resolveFileRefForStorageId(ctx, storageId);
    if (!ref || ref.url === null) continue;
    images.push({
      fileId: ref.fileId,
      storageId: ref.storageId,
      url: ref.url,
      originalName: ref.originalName,
      mimeType: ref.mimeType,
    });
  }
  return {
    ...resource,
    images,
    imageUrls: images.map((image) => image.url),
  };
}

export const createResource = authzMutation({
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
      storageIds = claimed.map((file) => file.storageId);
      await ctx.db.patch("catalogResources", resourceId, {
        imageFileIds: storageIds,
      });
    }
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
    const storageIds = claimed.map((file) => file.storageId);
    await ctx.db.patch("catalogResources", resource._id, {
      imageFileIds: storageIds,
    });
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

export const deleteResource = authzMutation({
  args: { resourceId: v.id("catalogResources") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const resource = await ctx.db.get("catalogResources", args.resourceId);
    if (!resource || resource.organizationId !== org._id) {
      throw new ConvexError("Resource not found in this organization");
    }
    const typeIds = await orgEventTypeIds(ctx, org._id);
    for (const eventTypeId of typeIds) {
      const joins = await ctx.db
        .query("eventTypeResources")
        .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
        .collect();
      if (joins.some((join) => join.resourceId === resource._id)) {
        throw new ConvexError(
          "Resource is referenced by an event type; remove the reference first.",
        );
      }
    }
    const bookingLineRows = await ctx.db
      .query("bookingLines")
      .withIndex("by_resource_start", (q) => q.eq("resourceId", resource._id))
      .collect();
    if (bookingLineRows.some((line) => line.organizationId === org._id)) {
      throw new ConvexError(
        "Resource is referenced by booking lines; remove those references first.",
      );
    }
    const future = await ctx.db
      .query("occurrences")
      .withIndex("by_org_start", (q) =>
        q.eq("organizationId", org._id).gte("startsAt", Date.now()),
      )
      .collect();
    if (
      future.some(
        (o) => o.status !== "cancelled" && o.resourceIds.includes(resource._id),
      )
    ) {
      throw new ConvexError(
        "Resource is used by upcoming occurrences; cancel those first.",
      );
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
    const rows = await ctx.db
      .query("catalogResources")
      .withIndex("by_org_status", (q) => q.eq("organizationId", org._id))
      .collect();
    return Promise.all(rows.map((r) => withImageUrls(ctx, r)));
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
    return withImageUrls(ctx, resource);
  },
});
