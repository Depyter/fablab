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
import { authzAction, authzMutation, authzQuery } from "../lib/authz";
import {
  applyFileModeration,
  beginUploadIntent as beginUploadIntentService,
  claimGatewayFiles as claimGatewayFilesService,
  generateUploadUrl as generateUploadUrlService,
  getFileRecordById,
  getFileStatuses as getFileStatusesService,
  getFileUrl as getFileUrlService,
  insertTrackedUpload as insertTrackedUploadService,
  listFileRecordsByStorageId,
  moderateFileRecord as moderateFileRecordService,
  purgeOrphanedFiles as purgeOrphanedFilesService,
  resolveUploadIntent as resolveUploadIntentService,
  resolveUploadMetadata as resolveUploadMetadataService,
  setFileModeration as setFileModerationService,
  trackUploadAction as trackUploadActionService,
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

// Two-phase endpoint (was a mutation): phase 1 commits an upload intent,
// phase 2 validates and durably deletes rejected blobs from the action —
// a throwing mutation would roll its storage delete back and leak the blob.
export const trackUpload = authzAction({
  rateLimit: "uploadFiles",
  args: {
    originalName: v.string(),
    upload: v.id("_storage"),
    type: v.optional(v.string()),
    size: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return await trackUploadActionService(ctx, {
      actorProfileId: ctx.actor.profile._id,
      organizationId: ctx.actor.organization?._id ?? args.organizationId,
      originalName: args.originalName,
      upload: args.upload,
      type: args.type,
      size: args.size,
    });
  },
});

/** Phase 1 of trackUpload: commit/reuse the pending upload intent. */
export const beginUploadIntentInternal = internalMutation({
  args: {
    actorProfileId: v.id("userProfile"),
    organizationId: v.optional(v.id("organizations")),
    originalName: v.string(),
    upload: v.id("_storage"),
    type: v.optional(v.string()),
    size: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return await beginUploadIntentService(ctx, {
      actorProfileId: args.actorProfileId,
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      originalName: args.originalName,
      upload: args.upload,
      ...(args.type !== undefined ? { type: args.type } : {}),
      ...(args.size !== undefined ? { size: args.size } : {}),
    });
  },
});

/** Phase 2 insert of trackUpload: uniqueness + fileRecord + moderation enqueue. */
export const insertTrackedUploadInternal = internalMutation({
  args: {
    actorProfileId: v.id("userProfile"),
    organizationId: v.optional(v.id("organizations")),
    originalName: v.string(),
    upload: v.id("_storage"),
    type: v.optional(v.string()),
    size: v.optional(v.number()),
    intentId: v.optional(v.id("uploadIntents")),
  },
  handler: async (ctx, args) => {
    return await insertTrackedUploadService(ctx, {
      actorProfileId: args.actorProfileId,
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      originalName: args.originalName,
      upload: args.upload,
      ...(args.type !== undefined ? { type: args.type } : {}),
      ...(args.size !== undefined ? { size: args.size } : {}),
      ...(args.intentId !== undefined ? { intentId: args.intentId } : {}),
    });
  },
});

/** Resolve an upload intent from the trackUpload action (rejected/tracked). */
export const resolveUploadIntentInternal = internalMutation({
  args: {
    intentId: v.id("uploadIntents"),
    status: v.union(
      v.literal("tracked"),
      v.literal("rejected"),
      v.literal("expired"),
    ),
    fileId: v.optional(v.id("fileRecords")),
    failureReason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await resolveUploadIntentService(ctx, {
      intentId: args.intentId,
      status: args.status,
      ...(args.fileId !== undefined ? { fileId: args.fileId } : {}),
      ...(args.failureReason !== undefined
        ? { failureReason: args.failureReason }
        : {}),
    });
  },
});

/** Bounded list of fileRecords bound to a blob, for the trackUpload action. */
export const getFileRecordsByStorageInternal = internalQuery({
  args: { storageId: v.id("_storage") },
  handler: async (ctx, args) => {
    return await listFileRecordsByStorageId(ctx, args.storageId);
  },
});

/** Authoritative storage metadata for the trackUpload action (no db there). */
export const resolveUploadMetadataInternal = internalQuery({
  args: { storageId: v.id("_storage") },
  handler: async (ctx, args) => {
    return await resolveUploadMetadataService(ctx, args.storageId);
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
