// Phase 2 files gateway: single policy-gated path for upload tracking,
// moderation (fail-closed), claiming, URL access, and grace-period purge.
import { ConvexError, v } from "convex/values";
import OpenAI from "openai";
import {
  aggregateModerationResults,
  assertModerationResultsComplete,
  sniffMimeType,
} from "../../shared/media";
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
const STALE_FLAGGED_RETENTION_MS = 30 * 86_400_000;
const MAX_ORIGINAL_NAME_LENGTH = 255;
const MAX_CLIENT_TYPE_LENGTH = 255;
const MODERATION_SNIFF_SAMPLE_BYTES = 64 * 1024;
const MAX_MODERATION_TEXT_SAMPLE_BYTES = 40_000;
const MAX_MODERATION_TEXT_SAMPLE_CHARS = 10_000;
const MAX_FILE_MODERATION_ATTEMPTS = 3;
const MAX_AUDIT_DETAILS_LENGTH = 300;
const GENERIC_TEXT_MIMES = new Set(["text/plain", "application/json"]);
function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
// Allowed types whose bytes are plain text and therefore sniff as text/plain
// or application/json (their declared subtype remains authoritative).
const TEXT_BACKED_ALLOWED_MIMES = new Set([
  "model/obj",
  "model/gltf+json",
  "model/stl",
  "image/vnd.dxf",
  "application/postscript",
]);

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

function truncateAuditDetails(details: string): string {
  return details.slice(0, MAX_AUDIT_DETAILS_LENGTH);
}

function canonicalMimeType(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  return (raw.split(";")[0] ?? "").trim().toLowerCase();
}

function validateOriginalName(originalName: string): void {
  if (originalName.trim().length === 0) {
    throw new ConvexError("originalName must be a non-empty string");
  }
  if ([...originalName].length > MAX_ORIGINAL_NAME_LENGTH) {
    throw new ConvexError(
      `originalName must be at most ${MAX_ORIGINAL_NAME_LENGTH} characters`,
    );
  }
  if (hasControlChars(originalName)) {
    throw new ConvexError("originalName must not contain control characters");
  }
}

function validateClientTypeHint(type: string | undefined): void {
  if (type === undefined) return;
  if (type.length > MAX_CLIENT_TYPE_LENGTH) {
    throw new ConvexError(
      `type must be at most ${MAX_CLIENT_TYPE_LENGTH} characters`,
    );
  }
  if (hasControlChars(type)) {
    throw new ConvexError("type must not contain control characters");
  }
}

function validateClientSizeHint(size: number | undefined): void {
  if (size === undefined) return;
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new ConvexError("File size must be a positive safe integer.");
  }
  if (size > MAX_FILE_SIZE_BYTES) {
    throw new ConvexError("File exceeds the 100 MB limit.");
  }
}

export interface UploadFileMetadata {
  size: number;
  contentType: string | null;
}

function isConvexTestUnsupportedMetadataError(error: unknown): boolean {
  return (
    error instanceof Error &&
    /`convexTest` does not support async syscall: "1\.0\/storageGetMetadata"/.test(
      error.message,
    )
  );
}

/**
 * Read authoritative storage metadata. Production errors always fail closed
 * (no client fallback). convex-test does not implement the getMetadata
 * syscall, so only that exact unsupported-syscall error falls back to the
 * equivalent `_storage` system-table document.
 */
export async function resolveUploadMetadata(
  ctx: Pick<MutationCtx, "db" | "storage">,
  storageId: Id<"_storage">,
): Promise<UploadFileMetadata | null> {
  const getMetadata = ctx.storage.getMetadata;
  if (typeof getMetadata !== "function") {
    const doc = await ctx.db.system.get("_storage", storageId);
    return doc
      ? { size: doc.size, contentType: doc.contentType ?? null }
      : null;
  }
  try {
    const metadata = await ctx.storage.getMetadata(storageId);
    if (!metadata) return null;
    return {
      size: metadata.size,
      contentType: metadata.contentType ?? null,
    };
  } catch (error) {
    if (!isConvexTestUnsupportedMetadataError(error)) {
      console.error("Gateway metadata lookup failed:", error);
      throw new ConvexError("Unable to verify uploaded file metadata.");
    }
    const doc = await ctx.db.system.get("_storage", storageId);
    return doc
      ? { size: doc.size, contentType: doc.contentType ?? null }
      : null;
  }
}

/**
 * Validate authoritative upload metadata: positive safe integer size within
 * the hard cap, verified non-empty content type normalized to its base MIME
 * type, and presence in the allowlist. Throws ConvexError; callers delete the
 * untracked blob on failure.
 */
export function validateUploadMetadata(metadata: UploadFileMetadata): {
  size: number;
  mimeType: string;
} {
  const size = metadata.size;
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new ConvexError("Uploaded file size is invalid.");
  }
  if (size > MAX_FILE_SIZE_BYTES) {
    throw new ConvexError("File exceeds the 100 MB limit.");
  }
  const mimeType = canonicalMimeType(metadata.contentType);
  if (!mimeType) {
    throw new ConvexError("Uploaded file content type could not be verified.");
  }
  if (mimeType.length > MAX_CLIENT_TYPE_LENGTH) {
    throw new ConvexError("Uploaded file content type is invalid.");
  }
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new ConvexError(`File type not allowed: ${mimeType}`);
  }
  return { size, mimeType };
}

// Mutations roll back storage mutations when they throw, so this delete is
// best-effort cleanup before the rejection (it cannot persist in the same
// transaction as a thrown ConvexError). Durable cleanup of rejected untracked
// blobs needs upload-intent tracking/cleanup outside this transaction.
async function deleteUploadedBlobBestEffort(
  ctx: Pick<MutationCtx, "storage">,
  storageId: Id<"_storage">,
): Promise<void> {
  try {
    await ctx.storage.delete(storageId);
  } catch (error) {
    console.error("Failed to clean up rejected upload:", storageId, error);
  }
}

export const generateUploadUrl = authzMutation({
  rateLimit: "generateUploadUrl",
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
          deduplicated: true,
        };
      }
      throw new ConvexError("This uploaded file is already tracked");
    }

    try {
      validateOriginalName(args.originalName);
      validateClientTypeHint(args.type);
      validateClientSizeHint(args.size);
    } catch (error) {
      await deleteUploadedBlobBestEffort(ctx, args.upload);
      throw error;
    }

    // Server metadata is authoritative in production. Never fall back to
    // client-reported size/type on errors, missing metadata, or null types.
    const metadata = await resolveUploadMetadata(ctx, args.upload);
    if (!metadata) {
      throw new ConvexError("Uploaded file not found in storage.");
    }
    let validated: { size: number; mimeType: string };
    try {
      validated = validateUploadMetadata(metadata);
    } catch (error) {
      await deleteUploadedBlobBestEffort(ctx, args.upload);
      throw error;
    }

    const organizationId = ctx.actor.organization?._id ?? args.organizationId;
    const fileId = await ctx.db.insert("fileRecords", {
      organizationId,
      storageId: args.upload,
      originalName: args.originalName,
      mimeType: validated.mimeType,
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
    return { fileId };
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
 * Fails closed: pending/failed/flagged moderation blocks claiming; only the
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
    if (record.moderationStatus === "failed") {
      throw new ConvexError(
        "File moderation failed; staff must retry moderation before this file can be claimed.",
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

function isAllowedCleanModerationMime(mimeType: string): boolean {
  const normalized = canonicalMimeType(mimeType);
  if (!normalized) return false;
  return (
    ALLOWED_MIME_TYPES.has(normalized) ||
    normalized.startsWith("text/") ||
    normalized === "application/json"
  );
}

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
    const record = await ctx.db.get("fileRecords", args.fileId);
    if (!record) return;
    let status = args.status;
    let categories = args.categories;
    // Never mark a file clean when the effective sniffed/declared MIME is not
    // an allowed moderation-supported type.
    if (
      status === "clean" &&
      args.mimeType !== undefined &&
      !isAllowedCleanModerationMime(args.mimeType)
    ) {
      status = "failed";
      categories = categories ?? "unsupported-mime";
    }
    const previousStatus = record.moderationStatus;
    const normalizedMime =
      args.mimeType !== undefined
        ? canonicalMimeType(args.mimeType) || args.mimeType
        : undefined;
    const now = Date.now();

    if (status === "flagged") {
      await ctx.db.patch("fileRecords", record._id, {
        status: "flagged",
        moderationStatus: "flagged",
        moderationCategories: categories,
        moderatedAt: now,
        ...(normalizedMime ? { mimeType: normalizedMime } : {}),
      });
      let blobDeleted = false;
      if (!(await blobClaimedElsewhere(ctx, record.storageId, record._id))) {
        await ctx.storage.delete(record.storageId);
        blobDeleted = true;
      }
      if (previousStatus !== "flagged") {
        await writeAudit(ctx, {
          organizationId: record.organizationId,
          actorProfileId: record.uploadedBy,
          action: "files.moderationFlagged",
          targetType: "fileRecords",
          targetId: record._id,
          details: truncateAuditDetails(
            `previous=${previousStatus} categories=${categories ?? ""} blobDeleted=${blobDeleted}`,
          ),
        });
      }
      return;
    }

    await ctx.db.patch("fileRecords", record._id, {
      moderationStatus: status,
      moderationCategories: categories,
      moderatedAt: status === "pending" ? undefined : now,
      ...(normalizedMime ? { mimeType: normalizedMime } : {}),
    });
    if (status !== "pending" && status !== previousStatus) {
      const action =
        status === "clean"
          ? "files.moderationClean"
          : status === "failed"
            ? "files.moderationFailed"
            : "files.moderationSkipped";
      await writeAudit(ctx, {
        organizationId: record.organizationId,
        actorProfileId: record.uploadedBy,
        action,
        targetType: "fileRecords",
        targetId: record._id,
        details: truncateAuditDetails(
          `previous=${previousStatus}${categories ? ` categories=${categories}` : ""}${normalizedMime ? ` mime=${normalizedMime}` : ""}`,
        ),
      });
    }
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
    await ctx.runMutation(
      internal.filesGateway.files.applyModerationInternal,
      args,
    );
  },
});

let openaiClient: OpenAI | null = null;
let openaiClientKey: string | undefined;
function getOpenAI(): OpenAI {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not configured");
  }
  if (!openaiClient || openaiClientKey !== apiKey) {
    openaiClient = new OpenAI({ apiKey });
    openaiClientKey = apiKey;
  }
  return openaiClient;
}

type ModerationMode = "text" | "image" | "filename";

interface ModerationContentPlan {
  effectiveMime: string;
  mode: ModerationMode;
  failure?: { category: string; message: string };
}

function isTextModeMime(mimeType: string): boolean {
  return (
    mimeType === "image/svg+xml" ||
    mimeType.startsWith("text/") ||
    mimeType === "application/json"
  );
}

/**
 * Decide how a file is moderated without letting a client downgrade SVG or
 * other text to filename-only, or letting a mismatched/disallowed sniffed type
 * be marked clean.
 */
function planFileModerationContent(
  declaredRaw: string,
  sniffedRaw: string | null,
): ModerationContentPlan {
  const declared = canonicalMimeType(declaredRaw);
  const sniffed = sniffedRaw ? canonicalMimeType(sniffedRaw) : null;
  const declaredAllowed =
    declared.length > 0 && ALLOWED_MIME_TYPES.has(declared);
  const declaredTextLike =
    declared.startsWith("text/") || declared === "application/json";

  if (declared === "image/svg+xml" || sniffed === "image/svg+xml") {
    return { effectiveMime: "image/svg+xml", mode: "text" };
  }

  if (sniffed === null) {
    if (!declaredAllowed && !declaredTextLike) {
      return {
        effectiveMime: declared,
        mode: "filename",
        failure: {
          category: "unsupported-mime",
          message: `File type is not allowed for moderation: ${declared || "<missing>"}`,
        },
      };
    }
    return {
      effectiveMime: declared,
      mode: isTextModeMime(declared)
        ? "text"
        : declared.startsWith("image/")
          ? "image"
          : "filename",
    };
  }

  if (GENERIC_TEXT_MIMES.has(sniffed)) {
    if (declaredTextLike || TEXT_BACKED_ALLOWED_MIMES.has(declared)) {
      return { effectiveMime: declared, mode: "text" };
    }
    return {
      effectiveMime: sniffed,
      mode: "text",
      failure: {
        category: "mime-mismatch",
        message: `Declared content type ${declared || "<missing>"} does not match detected text content.`,
      },
    };
  }

  if (!ALLOWED_MIME_TYPES.has(sniffed)) {
    return {
      effectiveMime: sniffed,
      mode: "filename",
      failure: {
        category: "unsupported-mime",
        message: `Detected file type is not allowed: ${sniffed}`,
      },
    };
  }
  if (!declaredAllowed && !declaredTextLike) {
    return {
      effectiveMime: declared,
      mode: "filename",
      failure: {
        category: "unsupported-mime",
        message: `Declared file type is not allowed: ${declared || "<missing>"}`,
      },
    };
  }
  if (declared !== sniffed) {
    return {
      effectiveMime: sniffed,
      mode: sniffed.startsWith("image/") ? "image" : "filename",
      failure: {
        category: "mime-mismatch",
        message: `Declared content type ${declared} does not match detected content type ${sniffed}.`,
      },
    };
  }
  return {
    effectiveMime: sniffed,
    mode: sniffed.startsWith("image/") ? "image" : "filename",
  };
}

class PermanentModerationError extends Error {
  readonly category: string;
  constructor(message: string, category: string) {
    super(message);
    this.name = "PermanentModerationError";
    this.category = category;
  }
}

function decodeBoundedTextSample(
  sampleBytes: Uint8Array,
  blobSize: number,
): string {
  if (blobSize === 0) {
    throw new PermanentModerationError(
      "File content is empty and cannot be moderated.",
      "unreadable-text",
    );
  }
  if (blobSize > MAX_MODERATION_TEXT_SAMPLE_BYTES) {
    throw new PermanentModerationError(
      "File text content exceeds the moderation sample bound.",
      "content-too-large",
    );
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      sampleBytes.subarray(0, blobSize),
    );
  } catch {
    throw new PermanentModerationError(
      "File text content could not be decoded for moderation.",
      "unreadable-text",
    );
  }
  if (text.includes("\u0000")) {
    throw new PermanentModerationError(
      "File text content contains binary data.",
      "unreadable-text",
    );
  }
  if (text.length > MAX_MODERATION_TEXT_SAMPLE_CHARS) {
    throw new PermanentModerationError(
      "File text content exceeds the moderation sample bound.",
      "content-too-large",
    );
  }
  return text;
}

export const moderateFileRecord = internalAction({
  args: {
    fileId: v.id("fileRecords"),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const attempt = args.attempt ?? 0;
    if (!Number.isSafeInteger(attempt) || attempt < 0) {
      throw new ConvexError("attempt must be a non-negative integer");
    }
    const record = await ctx.runQuery(
      internal.filesGateway.files.getRecordInternal,
      {
        fileId: args.fileId,
      },
    );
    if (
      !record ||
      record.moderatedAt ||
      record.moderationStatus !== "pending"
    ) {
      return;
    }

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

    let effectiveMime = canonicalMimeType(record.mimeType);
    try {
      // All storage/provider I/O stays inside the durable retry boundary.
      const blob = await ctx.storage.get(record.storageId);
      if (!blob) {
        throw new Error("Gateway moderation: blob missing from storage");
      }
      const sampleBytes = new Uint8Array(
        await blob.slice(0, MODERATION_SNIFF_SAMPLE_BYTES).arrayBuffer(),
      );
      const plan = planFileModerationContent(
        record.mimeType,
        sniffMimeType(sampleBytes),
      );
      if (plan.failure) {
        throw new PermanentModerationError(
          plan.failure.message,
          plan.failure.category,
        );
      }
      effectiveMime = plan.effectiveMime;

      const items: Array<
        | { type: "text"; text: string }
        | { type: "image_url"; image_url: { url: string } }
      > = [{ type: "text", text: record.originalName }];
      if (plan.mode === "text") {
        const textSample = decodeBoundedTextSample(sampleBytes, blob.size);
        items.push({ type: "text", text: textSample });
      } else if (plan.mode === "image") {
        const url = await ctx.storage.getUrl(record.storageId);
        if (!url) {
          throw new Error(
            "Gateway moderation: image blob URL missing from storage",
          );
        }
        items.push({ type: "image_url", image_url: { url } });
      }

      const response = await getOpenAI().moderations.create({
        model: "omni-moderation-latest",
        input: items as OpenAI.ModerationCreateParams["input"],
      });
      const results: unknown = (
        response as { results?: unknown } | null | undefined
      )?.results;
      assertModerationResultsComplete(results, items.length);
      const aggregated = aggregateModerationResults(
        results.map((r) => ({
          flagged: r.flagged,
          categories: Object.entries(r.categories ?? {})
            .filter(([, value]) => value === true)
            .map(([key]) => MODERATION_CATEGORY_LABELS[key] ?? key),
        })),
      );

      await ctx.runMutation(
        internal.filesGateway.files.applyModerationInternal,
        {
          fileId: args.fileId,
          status: aggregated.flagged ? "flagged" : "clean",
          categories: aggregated.categories.join(", ") || undefined,
          mimeType: effectiveMime,
        },
      );
    } catch (error) {
      if (error instanceof PermanentModerationError) {
        console.error(
          "Gateway moderation rejected file content:",
          record._id,
          error.message,
        );
        await ctx.runMutation(
          internal.filesGateway.files.applyModerationInternal,
          {
            fileId: args.fileId,
            status: "failed",
            categories: error.category,
          },
        );
        return;
      }
      console.error("Gateway moderation failed:", error);
      if (attempt + 1 < MAX_FILE_MODERATION_ATTEMPTS) {
        await ctx.scheduler.runAfter(
          retryBackoffSeconds(attempt) * 1000,
          internal.filesGateway.files.moderateFileRecord,
          { fileId: args.fileId, attempt: attempt + 1 },
        );
      } else {
        await ctx.runMutation(
          internal.filesGateway.files.applyModerationInternal,
          {
            fileId: args.fileId,
            status: "failed",
            categories: "moderation-unavailable",
          },
        );
      }
    }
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
    const flaggedCutoff = now - STALE_FLAGGED_RETENTION_MS;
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
