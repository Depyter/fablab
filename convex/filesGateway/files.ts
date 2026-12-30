// Thin files-gateway endpoints over service/files.ts.
import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
} from "../_generated/server";
import { authzAction, authzMutation, authzQuery } from "../lib/authz";
import {
  applyFileModeration,
  beginUploadIntent,
  claimGatewayFiles as claimGatewayFilesService,
  generateUploadUrl as generateUploadUrlService,
  getFileRecordById,
  getFileStatuses as getFileStatusesService,
  getFileUrl as getFileUrlService,
  insertTrackedUpload,
  listFileRecordsByStorageId,
  moderateFileRecord as moderateFileRecordService,
  purgeOrphanedFiles as purgeOrphanedFilesService,
  resolveUploadIntent,
  resolveUploadMetadata as resolveUploadMetadataService,
  setFileModeration as setFileModerationService,
  trackUploadAction,
} from "./service/files";

export {
  claimGatewayFiles,
  resolveUploadMetadata,
  type UploadFileMetadata,
  validateUploadMetadata,
} from "./service/files";

const uploadFields = {
  originalName: v.string(),
  upload: v.id("_storage"),
  type: v.optional(v.string()),
  size: v.optional(v.number()),
};
const actorUploadFields = {
  actorProfileId: v.id("userProfile"),
  organizationId: v.optional(v.id("organizations")),
  ...uploadFields,
};
const moderationStatusArg = v.union(
  v.literal("clean"),
  v.literal("flagged"),
  v.literal("failed"),
  v.literal("skipped"),
  v.literal("pending"),
);
export const generateUploadUrl = authzMutation({
  rateLimit: "generateUploadUrl",
  args: {},
  handler: async (ctx) => await generateUploadUrlService(ctx),
});
export const trackUpload = authzAction({
  rateLimit: "uploadFiles",
  args: uploadFields,
  handler: async (ctx, args) =>
    await trackUploadAction(ctx, {
      ...args,
      actorProfileId: ctx.actor.profile._id,
      organizationId: ctx.actor.organization?._id ?? args.organizationId,
    }),
});
export const beginUploadIntentInternal = internalMutation({
  args: actorUploadFields,
  handler: async (ctx, args) => await beginUploadIntent(ctx, args),
});
export const insertTrackedUploadInternal = internalMutation({
  args: { ...actorUploadFields, intentId: v.optional(v.id("uploadIntents")) },
  handler: async (ctx, args) => await insertTrackedUpload(ctx, args),
});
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
    await resolveUploadIntent(ctx, args);
  },
});
export const getFileRecordsByStorageInternal = internalQuery({
  args: { storageId: v.id("_storage") },
  handler: async (ctx, args) =>
    await listFileRecordsByStorageId(ctx, args.storageId),
});
export const resolveUploadMetadataInternal = internalQuery({
  args: { storageId: v.id("_storage") },
  handler: async (ctx, args) =>
    await resolveUploadMetadataService(ctx, args.storageId),
});
export const getFileUrl = authzQuery({
  args: { fileId: v.id("fileRecords") },
  handler: async (ctx, args) =>
    await getFileUrlService(ctx, { actor: ctx.actor, fileId: args.fileId }),
});
export const getFileStatuses = authzQuery({
  args: { fileIds: v.array(v.id("fileRecords")) },
  handler: async (ctx, args) =>
    await getFileStatusesService(ctx, {
      actor: ctx.actor,
      fileIds: args.fileIds,
    }),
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
  handler: async (ctx, args) => await getFileRecordById(ctx, args.fileId),
});
export const applyModerationInternal = internalMutation({
  args: {
    fileId: v.id("fileRecords"),
    status: moderationStatusArg,
    categories: v.optional(v.string()),
    mimeType: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await applyFileModeration(ctx, args);
  },
});
export const setFileModeration = internalMutation({
  args: {
    fileId: v.id("fileRecords"),
    status: moderationStatusArg,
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
  handler: async (ctx, args) => await purgeOrphanedFilesService(ctx, args),
});
