// Phase 2 files gateway: single policy-gated path for upload tracking,
// moderation (fail-closed), claiming, URL access, and grace-period purge.
// Thin endpoints: authz/internal wrappers + args validators; table access and
// domain logic live in service/files.ts.
import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
} from "../_generated/server";
import { authzMutation, authzQuery } from "../lib/authz";
import {
  applyFileModeration,
  claimGatewayFiles as claimGatewayFilesService,
  generateUploadUrl as generateUploadUrlService,
  getFileRecordById,
  getFileStatuses as getFileStatusesService,
  getFileUrl as getFileUrlService,
  moderateFileRecord as moderateFileRecordService,
  purgeOrphanedFiles as purgeOrphanedFilesService,
  setFileModeration as setFileModerationService,
  trackUpload as trackUploadService,
} from "./service/files";

export {
  claimGatewayFiles,
  resolveUploadMetadata,
  type UploadFileMetadata,
  validateUploadMetadata,
} from "./service/files";

export const generateUploadUrl = authzMutation({
  rateLimit: "generateUploadUrl",
  args: {},
  handler: async (ctx) => {
    return await generateUploadUrlService(ctx);
  },
});

export const trackUpload = authzMutation({
  rateLimit: "uploadFiles",
  args: {
    originalName: v.string(),
    upload: v.id("_storage"),
    type: v.optional(v.string()),
    size: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return await trackUploadService(ctx, {
      actorProfileId: ctx.actor.profile._id,
      organizationId: ctx.actor.organization?._id ?? args.organizationId,
      originalName: args.originalName,
      upload: args.upload,
      type: args.type,
      size: args.size,
    });
  },
});

export const getFileUrl = authzQuery({
  args: { fileId: v.id("fileRecords") },
  handler: async (ctx, args) => {
    return await getFileUrlService(ctx, {
      actor: ctx.actor,
      fileId: args.fileId,
    });
  },
});

export const getFileStatuses = authzQuery({
  args: { fileIds: v.array(v.id("fileRecords")) },
  handler: async (ctx, args) => {
    return await getFileStatusesService(ctx, {
      actor: ctx.actor,
      fileIds: args.fileIds,
    });
  },
});

export const claimFilesInternal = internalMutation({
  args: {
    storageIds: v.array(v.id("_storage")),
    claimedByType: v.string(),
    claimedById: v.string(),
    actorProfileId: v.id("userProfile"),
    actorIsPlatformAdmin: v.optional(v.boolean()),
    organizationId: v.optional(v.id("organizations")),
  },
  handler: async (ctx, args) => {
    await claimGatewayFilesService(ctx, args);
  },
});

export const getRecordInternal = internalQuery({
  args: { fileId: v.id("fileRecords") },
  handler: async (ctx, args) => {
    return await getFileRecordById(ctx, args.fileId);
  },
});

export const applyModerationInternal = internalMutation({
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
    await applyFileModeration(ctx, args);
  },
});

/** Admin/test correction path: set moderation outcome explicitly (internal only). */
export const setFileModeration = internalMutation({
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
  },
  handler: async (ctx, args) => {
    await setFileModerationService(ctx, args);
  },
});

export const moderateFileRecord = internalAction({
  args: {
    fileId: v.id("fileRecords"),
    attempt: v.optional(v.number()),
    taskId: v.optional(v.id("moderationTasks")),
  },
  handler: async (ctx, args) => {
    await moderateFileRecordService(ctx, args);
  },
});

export const purgeOrphanedFiles = internalMutation({
  args: { graceMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    return await purgeOrphanedFilesService(ctx, args);
  },
});
