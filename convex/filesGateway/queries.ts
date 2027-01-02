import { v } from "convex/values";
import { internalQuery } from "../_generated/server";
import {
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  getFileRecordById,
  getFileRecordForModeration,
  getFileStatuses as getFileStatusesService,
  getFileUrl as getFileUrlService,
  listFileRecordsByStorageId,
  listModeratableFiles as listModeratableFilesService,
  resolveUploadMetadata as resolveUploadMetadataService,
} from "./helpers";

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

export const getRecordInternal = internalQuery({
  args: { fileId: v.id("fileRecords") },
  handler: async (ctx, args) => await getFileRecordById(ctx, args.fileId),
});

export const getRecordForModerationInternal = internalQuery({
  args: { targetId: v.string() },
  handler: async (ctx, args) =>
    await getFileRecordForModeration(ctx, args.targetId),
});
