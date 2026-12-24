// Staff moderation queue for the files gateway (admin /admin/files page).
// Thin endpoints: authz + args validators; table access and domain logic live
// in service/admin.ts.
//
// Listing is staff-tier only (org.read plus owner/admin/staff, mirroring
// isModerationStaff in content/moderation.ts). Storage ids are never
// returned: flagged blobs are deleted at flag time and must never be
// resolvable from this queue.
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
  actorIsPlatformAdmin,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  listModeratableFiles as listModeratableFilesService,
  retryFileModeration as retryFileModerationService,
} from "./service/admin";
import { applyLegacyFileModeration } from "./service/files";

export const listModeratableFiles = authzQuery({
  args: {
    moderationStatus: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("clean"),
        v.literal("flagged"),
        v.literal("failed"),
        v.literal("skipped"),
      ),
    ),
    status: v.optional(
      v.union(v.literal("pending"), v.literal("claimed"), v.literal("flagged")),
    ),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await listModeratableFilesService(ctx, {
      organizationId: org._id,
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      ...args,
    });
  },
});

export const retryFileModeration = authzMutation({
  rateLimit: "retryFileModeration",
  args: { fileId: v.id("fileRecords") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await retryFileModerationService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      fileId: args.fileId,
    });
  },
});

/**
 * Internal guarded apply used only by the legacy direct-mode file moderation
 * worker (no taskId). Task-managed verdicts flow through the shared
 * moderationQueue state machine instead.
 */
export const applyLegacyModerationInternal = internalMutation({
  args: {
    fileId: v.id("fileRecords"),
    status: v.union(
      v.literal("clean"),
      v.literal("flagged"),
      v.literal("failed"),
      v.literal("skipped"),
      v.literal("pending"),
    ),
    categories: v.optional(v.string()),
    mimeType: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return await applyLegacyFileModeration(ctx, args);
  },
});
