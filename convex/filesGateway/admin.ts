// Thin staff moderation endpoints over service/admin.ts (never expose storage ids).
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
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

const moderationStatusArg = v.union(
  v.literal("pending"),
  v.literal("clean"),
  v.literal("flagged"),
  v.literal("failed"),
  v.literal("skipped"),
);
const fileStatusArg = v.union(
  v.literal("pending"),
  v.literal("claimed"),
  v.literal("flagged"),
);
export const listModeratableFiles = authzQuery({
  args: {
    moderationStatus: v.optional(moderationStatusArg),
    status: v.optional(fileStatusArg),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await listModeratableFilesService(ctx, {
      ...args,
      organizationId: org._id,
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
      ...args,
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});
export const applyLegacyModerationInternal = internalMutation({
  args: {
    fileId: v.id("fileRecords"),
    status: moderationStatusArg,
    categories: v.optional(v.string()),
    mimeType: v.optional(v.string()),
  },
  handler: async (ctx, args) => await applyLegacyFileModeration(ctx, args),
});
