// Phase 2 files gateway: single policy-gated path for upload tracking,
// moderation (fail-closed), claiming, URL access, and grace-period purge.
import { ConvexError, v } from "convex/values";
import OpenAI from "openai";
import { aggregateModerationResults, sniffMimeType } from "../../shared/media";
import { retryBackoffSeconds } from "../../shared/notifications";
import { hasPlatformPrivilege } from "../../shared/policy";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "../_generated/server";
import {
  ALLOWED_MIME_TYPES,
  MAX_FILE_SIZE_BYTES,
  MODERATION_CATEGORY_LABELS,
} from "../constants";
import { writeAudit } from "../lib/audit";
import { type Actor, authzMutation, authzQuery } from "../lib/authz";
import { isFileEligible, moderationBypassEnabled } from "./moderationPolicy";

const GATEWAY_PURGE_GRACE_MS = 24 * 3600_000;

function canAccessRecord(actor: Actor, record: Doc<"fileRecords">): boolean {
  if (record.uploadedBy === actor.profile._id) return true;
  if (hasPlatformPrivilege(actor.profile.privileges, "platform.admin"))
    return true;
  if (
    record.organizationId &&
    actor.organization?._id === record.organizationId &&
    (actor.orgRole === "owner" ||
      actor.orgRole === "admin" ||
      actor.orgRole === "staff")
  ) {
    return true;
  }
  return false;
}

/** True if another record claims the same blob — deleting it would destroy a live file. */
async function blobClaimedElsewhere(
  ctx: Pick<MutationCtx, "db">,
  storageId: Id<"_storage">,
  excludeFileId: Id<"fileRecords">,
): Promise<boolean> {
  const rows = await ctx.db
    .query("fileRecords")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .collect();
  return rows.some((r) => r._id !== excludeFileId && r.status === "claimed");
}

export const generateUploadUrl = authzMutation({
  args: {},
  handler: async (ctx) => {
    return ctx.storage.generateUploadUrl();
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
    // Uniqueness: one record per blob. A legit retry by the uploader returns
    // the existing pending record; anyone else re-tracking a known blob is
    // rejected (prevents duplicate-record purge/flag blob destruction).
    const existingRecords = await ctx.db
      .query("fileRecords")
      .withIndex("by_storage", (q) => q.eq("storageId", args.upload))
      .collect();
    if (existingRecords.length > 0) {
      const ownPending = existingRecords.find(
        (r) => r.uploadedBy === ctx.actor.profile._id && r.status === "pending",
      );
      if (ownPending) {
        return {
          fileId: ownPending._id,
          storageId: args.upload,
          deduplicated: true,
        };
      }
      throw new ConvexError("This uploaded file is already tracked");
    }

    // Server metadata is authoritative in production. convex-test does not
    // implement storage.getMetadata, so fall back to client-reported
    // size/type only when metadata is unavailable (test environments).
    let metadata: { size: number; contentType: string | null } | null = null;
    let metadataThrew = false;
    try {
      metadata = await ctx.storage.getMetadata(args.upload);
    } catch {
      metadataThrew = true;
    }
    if (!metadataThrew && metadata === null) {
      throw new ConvexError("Uploaded file not found in storage.");
    }
    const size = metadata?.size ?? args.size;
    if (size === undefined) {
      throw new ConvexError("Uploaded file not found in storage.");
    }
    if (size > MAX_FILE_SIZE_BYTES) {
      await ctx.storage.delete(args.upload);
      throw new ConvexError("File exceeds the 100 MB limit.");
    }
    // Server metadata wins over the client-supplied type (legacy trusted the client).
    const mimeType =
      metadata?.contentType ?? args.type ?? "application/octet-stream";
    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      await ctx.storage.delete(args.upload);
      throw new ConvexError(`File type not allowed: ${mimeType}`);
    }

    const fileId = await ctx.db.insert("fileRecords", {
      organizationId: args.organizationId,
      storageId: args.upload,
      originalName: args.originalName,
      mimeType,
      status: "pending",
      moderationStatus: "pending",
      uploadedBy: ctx.actor.profile._id,
    });

    if (process.env.OPENAI_API_KEY) {
      await ctx.scheduler.runAfter(
        0,
        internal.filesGateway.files.moderateFileRecord,
        {
          fileId,
        },
      );
    } else {
      await ctx.db.patch("fileRecords", fileId, {
        moderationStatus: "skipped",
      });
    }
    return { fileId, storageId: args.upload };
  },
});

export const getFileUrl = authzQuery({
  args: { fileId: v.id("fileRecords") },
  handler: async (ctx, args) => {
    const record = await ctx.db.get("fileRecords", args.fileId);
    if (!record) throw new ConvexError("File not found.");
    if (!canAccessRecord(ctx.actor, record)) {
      throw new ConvexError(
        "Unauthorized: you do not have access to this file.",
      );
    }
    if (record.status === "flagged" || record.moderationStatus === "flagged") {
      throw new ConvexError(
        "This file was removed for violating content policies.",
      );
    }
    if (!isFileEligible(record)) {
      throw new ConvexError(
        "File is not available yet (moderation incomplete).",
      );
    }
    return ctx.storage.getUrl(record.storageId);
  },
});

export const getFileStatuses = authzQuery({
  args: { fileIds: v.array(v.id("fileRecords")) },
  handler: async (ctx, args) => {
    const out = [];
    for (const fileId of args.fileIds) {
      const record = await ctx.db.get("fileRecords", fileId);
      if (!record || !canAccessRecord(ctx.actor, record)) continue;
      out.push({
        fileId: record._id,
        storageId: record.storageId,
        status: record.status,
        moderationStatus: record.moderationStatus,
        moderationCategories: record.moderationCategories ?? null,
        moderatedAt: record.moderatedAt ?? null,
        fileName: record.originalName,
        eligible: isFileEligible(record),
      });
    }
    return out;
  },
});

/**
 * Claim tracked uploads for a domain entity, in the caller's transaction.
 * Fails closed: pending/flagged moderation blocks claiming; only the
 * uploader (or a platform admin) may claim; double-claims are rejected
 * unless by the same entity (idempotent retry).
 */
export async function claimGatewayFiles(
  ctx: Pick<MutationCtx, "db">,
  args: {
    storageIds: Id<"_storage">[];
    claimedByType: string;
    claimedById: string;
    actorProfileId: Id<"userProfile">;
    actorIsPlatformAdmin?: boolean;
    organizationId?: Id<"organizations">;
  },
): Promise<void> {
  for (const storageId of args.storageIds) {
    const record = await ctx.db
      .query("fileRecords")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .first();
    if (!record) throw new ConvexError(`Untracked file: ${storageId}`);
    if (record.organizationId) {
      if (!args.organizationId) {
        throw new ConvexError(
          "Organization context required to claim this file",
        );
      }
      if (record.organizationId !== args.organizationId) {
        throw new ConvexError("File belongs to a different organization");
      }
    }
    if (record.status === "flagged" || record.moderationStatus === "flagged") {
      throw new ConvexError(
        "This file was removed for violating content policies.",
      );
    }
    if (record.moderationStatus === "pending") {
      throw new ConvexError("File is still being moderated.");
    }
    if (record.moderationStatus === "skipped" && !moderationBypassEnabled()) {
      throw new ConvexError(
        "File moderation was skipped (no moderation key configured); refusing to claim.",
      );
    }
    if (
      record.uploadedBy !== args.actorProfileId &&
      !args.actorIsPlatformAdmin
    ) {
      throw new ConvexError("Unauthorized: you did not upload this file.");
    }
    if (record.status === "claimed") {
      if (
        record.claimedByType === args.claimedByType &&
        record.claimedById === args.claimedById
      ) {
        continue;
      }
      throw new ConvexError("File has already been claimed by another record.");
    }
    await ctx.db.patch("fileRecords", record._id, {
      status: "claimed",
      claimedByType: args.claimedByType,
      claimedById: args.claimedById,
      // Adopt org-less personal uploads into the claiming organization.
      ...(record.organizationId === undefined && args.organizationId
        ? { organizationId: args.organizationId }
        : {}),
    });
  }
}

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
    await claimGatewayFiles(ctx, args);
  },
});

export const getRecordInternal = internalQuery({
  args: { fileId: v.id("fileRecords") },
  handler: async (ctx, args) => {
    return ctx.db.get("fileRecords", args.fileId);
  },
});

export const applyModerationInternal = internalMutation({
  args: {
    fileId: v.id("fileRecords"),
    status: v.union(
      v.literal("clean"),
      v.literal("flagged"),
      v.literal("skipped"),
      v.literal("pending"),
    ),
    categories: v.optional(v.string()),
    mimeType: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const record = await ctx.db.get("fileRecords", args.fileId);
    if (!record) return;
    if (args.status === "flagged") {
      await ctx.db.patch("fileRecords", record._id, {
        status: "flagged",
        moderationStatus: "flagged",
        moderationCategories: args.categories,
        moderatedAt: Date.now(),
        ...(args.mimeType ? { mimeType: args.mimeType } : {}),
      });
      if (!(await blobClaimedElsewhere(ctx, record.storageId, record._id))) {
        await ctx.storage.delete(record.storageId);
      }
      return;
    }
    await ctx.db.patch("fileRecords", record._id, {
      moderationStatus: args.status,
      moderationCategories: args.categories,
      moderatedAt: args.status === "pending" ? undefined : Date.now(),
      ...(args.mimeType ? { mimeType: args.mimeType } : {}),
    });
  },
});

/** Admin/test correction path: set moderation outcome explicitly (internal only). */
export const setFileModeration = internalMutation({
  args: {
    fileId: v.id("fileRecords"),
    status: v.union(
      v.literal("clean"),
      v.literal("flagged"),
      v.literal("skipped"),
      v.literal("pending"),
    ),
    categories: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await ctx.runMutation(
      internal.filesGateway.files.applyModerationInternal,
      args,
    );
  },
});

let openaiClient: OpenAI | null = null;
function getOpenAI(): OpenAI {
  if (!openaiClient) {
    openaiClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  }
  return openaiClient;
}

export const moderateFileRecord = internalAction({
  args: {
    fileId: v.id("fileRecords"),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const attempt = args.attempt ?? 0;
    const record = await ctx.runQuery(
      internal.filesGateway.files.getRecordInternal,
      {
        fileId: args.fileId,
      },
    );
    if (!record || record.moderatedAt) return;

    if (!process.env.OPENAI_API_KEY) {
      await ctx.runMutation(
        internal.filesGateway.files.applyModerationInternal,
        {
          fileId: args.fileId,
          status: "skipped",
        },
      );
      return;
    }

    // Sniff magic bytes (never trust the declared Content-Type): the
    // effective type routes moderation. Declared image/* with non-image
    // bytes is judged by its real type; SVG is judged as text.
    let effectiveMime = record.mimeType;
    let blobTextSample: string | null = null;
    const blob = await ctx.storage.get(record.storageId);
    if (blob) {
      const sample = new Uint8Array(await blob.slice(0, 4096).arrayBuffer());
      effectiveMime = sniffMimeType(sample) ?? record.mimeType;
      if (effectiveMime === "image/svg+xml") {
        blobTextSample = await blob.slice(0, 8192).text();
      }
    }

    const items: Array<
      | { type: "text"; text: string }
      | { type: "image_url"; image_url: { url: string } }
    > = [{ type: "text", text: record.originalName }];
    if (effectiveMime === "image/svg+xml" && blobTextSample) {
      items.push({ type: "text", text: blobTextSample.slice(0, 4000) });
    } else if (effectiveMime.startsWith("image/")) {
      const url = await ctx.storage.getUrl(record.storageId);
      if (!url) {
        // Image expected but blob missing: stay pending (fail closed).
        console.error(
          "Gateway moderation: image blob missing, leaving pending",
        );
        return;
      }
      items.push({ type: "image_url", image_url: { url } });
    }

    let aggregated: ReturnType<typeof aggregateModerationResults>;
    try {
      const response = await getOpenAI().moderations.create({
        model: "omni-moderation-latest",
        input: items as OpenAI.ModerationCreateParams["input"],
      });
      aggregated = aggregateModerationResults(
        response.results.map((r) => ({
          flagged: r.flagged,
          categories: Object.entries(
            r.categories as unknown as Record<string, boolean>,
          )
            .filter(([, v]) => v)
            .map(([k]) => MODERATION_CATEGORY_LABELS[k] ?? k),
        })),
      );
    } catch (e) {
      console.error("Gateway moderation failed:", e);
      if (attempt < 3) {
        await ctx.scheduler.runAfter(
          retryBackoffSeconds(attempt) * 1000,
          internal.filesGateway.files.moderateFileRecord,
          { fileId: args.fileId, attempt: attempt + 1 },
        );
      }
      // Exhausted retries: leave pending (claiming stays blocked).
      return;
    }

    await ctx.runMutation(internal.filesGateway.files.applyModerationInternal, {
      fileId: args.fileId,
      status: aggregated.flagged ? "flagged" : "clean",
      categories: aggregated.categories.join(", ") || undefined,
      mimeType: effectiveMime,
    });
  },
});

export const purgeOrphanedFiles = internalMutation({
  args: { graceMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const graceMs = args.graceMs ?? GATEWAY_PURGE_GRACE_MS;
    if (
      !Number.isInteger(graceMs) ||
      graceMs < 0 ||
      graceMs > 30 * 86_400_000
    ) {
      throw new ConvexError("graceMs must be an integer in [0, 30 days]");
    }
    const now = Date.now();
    const cutoff = now - graceMs;
    const pending = await ctx.db
      .query("fileRecords")
      .withIndex("by_status", (q) => q.eq("status", "pending"))
      .order("asc")
      .take(500);
    let purged = 0;
    for (const record of pending) {
      if (record._creationTime >= cutoff) continue;
      try {
        if (!(await blobClaimedElsewhere(ctx, record.storageId, record._id))) {
          await ctx.storage.delete(record.storageId);
        }
        await ctx.db.delete("fileRecords", record._id);
        purged++;
      } catch (e) {
        console.error("Gateway purge failed for record", record._id, e);
      }
    }
    // Flagged rows: blobs already deleted at flag time; sweep stale rows.
    const flaggedCutoff = now - 30 * 86_400_000;
    const flagged = await ctx.db
      .query("fileRecords")
      .withIndex("by_status", (q) => q.eq("status", "flagged"))
      .order("asc")
      .take(500);
    let flaggedSwept = 0;
    for (const record of flagged) {
      if (record._creationTime >= flaggedCutoff) continue;
      await ctx.db.delete("fileRecords", record._id);
      flaggedSwept++;
    }
    if (purged > 0 || flaggedSwept > 0) {
      await writeAudit(ctx, {
        action: "files.purged",
        targetType: "fileRecords",
        targetId: "batch",
        details: `purged=${purged} flaggedSwept=${flaggedSwept}`,
      });
    }
    return { purged, flaggedSwept };
  },
});
