import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import {
  authzMutation,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  applyFileModeration,
  beginUploadIntent,
  claimGatewayFiles as claimGatewayFilesService,
  generateUploadUrl as generateUploadUrlService,
  insertTrackedUpload,
  purgeOrphanedFiles as purgeOrphanedFilesService,
  resolveUploadIntent,
  retryFileModeration as retryFileModerationService,
  setFileModeration as setFileModerationService,
} from "./helpers";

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
  v.literal("pending"),
  v.literal("clean"),
  v.literal("flagged"),
  v.literal("failed"),
  v.literal("skipped"),
);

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

export const generateUploadUrl = authzMutation({
  rateLimit: "generateUploadUrl",
  args: {},
  handler: async (ctx) => await generateUploadUrlService(ctx),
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

export const purgeOrphanedFiles = internalMutation({
  args: { graceMs: v.optional(v.number()) },
  handler: async (ctx, args) => await purgeOrphanedFilesService(ctx, args),
});
