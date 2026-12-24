// Files-gateway domain service: owns fileRecords/storage persistence and
// business rules for upload tracking, authoritative metadata validation,
// access checks, moderation (scheduling, results, retries, purge), and the
// storage-id claim helper. Convex endpoints in ../files.ts stay thin
// authz/internal wrappers over these functions.
//
// Cross-domain callers should use the documented exports here instead of
// reading or writing `fileRecords` directly: getFileRecordById,
// getFileRecordByStorageId, listFileRecordsByIds, listFileRecordsByStorageId,
// resolveUploadMetadata, validateUploadMetadata, applyFileModeration,
// setFileModeration, moderateFileRecord, claimGatewayFiles, and
// purgeOrphanedFiles. Claim
// refcount (`fileClaims`) and `resolveFileRef*` work lives in ./claims.ts;
// storage-id claims route through its claimGatewayFileIds helper.
import { ConvexError } from "convex/values";
import OpenAI from "openai";
import { sniffMimeType } from "../../../shared/media";
import { hasPlatformPrivilege } from "../../../shared/policy";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "../../_generated/server";
import { ALLOWED_MIME_TYPES, MAX_FILE_SIZE_BYTES } from "../../constants";
import { enqueueFileModerationTask } from "../../content/service";
import { writeAudit } from "../../lib/audit";
import type { Actor } from "../../lib/authz";
import { assertBoundedRows } from "../../lib/boundedRows";
import { getOpenAiConfig } from "../../lib/config";
import {
  assertFileModerationTransition,
  type FileModerationStatus,
  fileModerationRetryAt,
  isModerationAttemptExhausted,
  MODERATION_LEASE_MS,
} from "../../lib/moderationState";
import {
  type ModerationInput,
  moderateInputs,
} from "../../lib/providers/openai";
import { isFileEligible } from "../moderationPolicy";
import { claimGatewayFileIds } from "./claims";

const GATEWAY_PURGE_GRACE_MS = 24 * 3600_000;
const STALE_FLAGGED_RETENTION_MS = 30 * 86_400_000;
const MAX_ORIGINAL_NAME_LENGTH = 255;
const MAX_CLIENT_TYPE_LENGTH = 255;
const MODERATION_SNIFF_SAMPLE_BYTES = 64 * 1024;
const MAX_MODERATION_TEXT_SAMPLE_BYTES = 40_000;
const MAX_MODERATION_TEXT_SAMPLE_CHARS = 10_000;
const MAX_AUDIT_DETAILS_LENGTH = 300;
const MAX_FILE_RECORDS_PER_STORAGE = 200;
const FILE_RECORDS_FOR_STORAGE_LABEL = "File records for storage blob";
const GENERIC_TEXT_MIMES = new Set(["text/plain", "application/json"]);
// Allowed types whose bytes are plain text and therefore sniff as text/plain
// or application/json (their declared subtype remains authoritative).
const TEXT_BACKED_ALLOWED_MIMES = new Set([
  "model/obj",
  "model/gltf+json",
  "model/stl",
  "image/vnd.dxf",
  "application/postscript",
]);

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type TrackUploadCtx = MutationCtx;
type ModerationApplyCtx = Pick<MutationCtx, "db" | "storage">;
type PurgeCtx = Pick<MutationCtx, "db" | "storage">;
type FileUrlReadCtx = Pick<QueryCtx, "db" | "storage">;

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareRecords(
  a: Pick<Doc<"fileRecords">, "_id" | "_creationTime">,
  b: Pick<Doc<"fileRecords">, "_id" | "_creationTime">,
): number {
  return a._creationTime - b._creationTime || compareIds(a._id, b._id);
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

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

/**
 * Load a files-gateway file record by id. Returns `null` when the record does
 * not exist. Cross-domain callers should use this source helper instead of
 * reading the `fileRecords` table directly.
 */
export async function getFileRecordById(
  ctx: DbCtx,
  fileId: Id<"fileRecords">,
): Promise<Doc<"fileRecords"> | null> {
  return await ctx.db.get("fileRecords", fileId);
}

/**
 * Load the first files-gateway record bound to a storage blob using the
 * `by_storage` index, or `null` when none exists. Preserves the historical
 * `.first()` lookup semantics for storage-level flagged/eligibility checks;
 * cross-domain callers should use this helper instead of querying the
 * `fileRecords` table directly.
 */
export async function getFileRecordByStorageId(
  ctx: DbCtx,
  storageId: Id<"_storage">,
): Promise<Doc<"fileRecords"> | null> {
  return await ctx.db
    .query("fileRecords")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .first();
}

/**
 * Load existing file records for the given ids in deduped input order,
 * omitting missing rows. Cross-domain callers should use this helper instead
 * of reading the `fileRecords` table directly.
 */
export async function listFileRecordsByIds(
  ctx: DbCtx,
  fileIds: ReadonlyArray<Id<"fileRecords">>,
): Promise<Array<Doc<"fileRecords">>> {
  const seen = new Set<Id<"fileRecords">>();
  const out: Array<Doc<"fileRecords">> = [];
  for (const fileId of fileIds) {
    if (seen.has(fileId)) continue;
    seen.add(fileId);
    const record = await ctx.db.get("fileRecords", fileId);
    if (record) out.push(record);
  }
  return out;
}

/**
 * List every gateway record bound to a storage blob, ordered oldest first
 * with deterministic id tie-break. Used for blob ownership/refcount decisions;
 * cross-domain callers should use this helper instead of querying the
 * `fileRecords` table directly. Claim refcount rows (`fileClaims`) are handled
 * separately in ../claims.ts.
 */
export async function listFileRecordsByStorageId(
  ctx: DbCtx,
  storageId: Id<"_storage">,
): Promise<Array<Doc<"fileRecords">>> {
  const rows = assertBoundedRows(
    await ctx.db
      .query("fileRecords")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .take(MAX_FILE_RECORDS_PER_STORAGE + 1),
    MAX_FILE_RECORDS_PER_STORAGE,
    FILE_RECORDS_FOR_STORAGE_LABEL,
  );
  return [...rows].sort(compareRecords);
}

/** True if another record claims the same blob — deleting it would destroy a live file. */
async function blobClaimedElsewhere(
  ctx: Pick<MutationCtx, "db">,
  storageId: Id<"_storage">,
  excludeFileId: Id<"fileRecords">,
): Promise<boolean> {
  const rows = assertBoundedRows(
    await ctx.db
      .query("fileRecords")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .take(MAX_FILE_RECORDS_PER_STORAGE + 1),
    MAX_FILE_RECORDS_PER_STORAGE,
    FILE_RECORDS_FOR_STORAGE_LABEL,
  );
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

/** Authoritative storage metadata resolved for an upload. */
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

/** Generate a one-time Convex storage upload URL for the authenticated actor. */
export async function generateUploadUrl(
  ctx: Pick<MutationCtx, "storage">,
): Promise<string> {
  return await ctx.storage.generateUploadUrl();
}

/** Arguments for `trackUpload`. */
export interface TrackUploadArgs {
  actorProfileId: Id<"userProfile">;
  /** Resolved actor org, falling back to the explicit request org. */
  organizationId?: Id<"organizations">;
  originalName: string;
  upload: Id<"_storage">;
  type?: string;
  size?: number;
}

/** Result returned by `trackUpload` (never includes storage ids). */
export type TrackUploadResult =
  | { fileId: Id<"fileRecords">; deduplicated: true }
  | { fileId: Id<"fileRecords"> };

/**
 * Track a completed upload: enforces one record per blob (same-uploader
 * pending retries return the existing record; any other duplicate is
 * rejected), validates filename/type/size hints and authoritative server
 * metadata, deletes rejected untracked blobs best-effort, inserts the pending
 * record, and schedules moderation when a provider key is configured (else
 * marks moderation `skipped`).
 */
export async function trackUpload(
  ctx: TrackUploadCtx,
  args: TrackUploadArgs,
): Promise<TrackUploadResult> {
  // Uniqueness: one record per blob. A legit retry by the uploader returns
  // the existing pending record; anyone else re-tracking a known blob is
  // rejected (prevents duplicate-record purge/flag blob destruction).
  const existingRecords = assertBoundedRows(
    await ctx.db
      .query("fileRecords")
      .withIndex("by_storage", (q) => q.eq("storageId", args.upload))
      .take(MAX_FILE_RECORDS_PER_STORAGE + 1),
    MAX_FILE_RECORDS_PER_STORAGE,
    FILE_RECORDS_FOR_STORAGE_LABEL,
  );
  if (existingRecords.length > 0) {
    const ownPending = existingRecords.find(
      (r) => r.uploadedBy === args.actorProfileId && r.status === "pending",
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

  const fileId = await ctx.db.insert("fileRecords", {
    organizationId: args.organizationId,
    storageId: args.upload,
    originalName: args.originalName,
    mimeType: validated.mimeType,
    status: "pending",
    moderationStatus: "pending",
    uploadedBy: args.actorProfileId,
  });

  if (getOpenAiConfig().apiKey) {
    await enqueueFileModerationTask(ctx, {
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      fileId,
    });
  } else {
    await ctx.db.patch("fileRecords", fileId, {
      moderationStatus: "skipped",
    });
  }
  return { fileId };
}

/** Arguments for `getFileUrl`. */
export interface GetFileUrlArgs {
  actor: Actor;
  fileId: Id<"fileRecords">;
}

/**
 * Resolve a storage URL for an eligible file when the actor is the uploader,
 * platform admin, or staff/owner/admin of the record's organization. Missing,
 * unauthorized, flagged, and ineligible records throw ConvexError.
 */
export async function getFileUrl(
  ctx: FileUrlReadCtx,
  args: GetFileUrlArgs,
): Promise<string | null> {
  const record = await ctx.db.get("fileRecords", args.fileId);
  if (!record) throw new ConvexError("File not found.");
  if (!canAccessRecord(args.actor, record)) {
    throw new ConvexError("Unauthorized: you do not have access to this file.");
  }
  if (record.status === "flagged" || record.moderationStatus === "flagged") {
    throw new ConvexError(
      "This file was removed for violating content policies.",
    );
  }
  if (!isFileEligible(record)) {
    throw new ConvexError("File is not available yet (moderation incomplete).");
  }
  return await ctx.storage.getUrl(record.storageId);
}

/** Privacy-safe status DTO returned by `getFileStatuses` (never storage ids). */
export interface FileStatusRow {
  fileId: Id<"fileRecords">;
  status: Doc<"fileRecords">["status"];
  moderationStatus: FileModerationStatus;
  moderationCategories: string | null;
  moderatedAt: number | null;
  fileName: string;
  eligible: boolean;
}

/** Arguments for `getFileStatuses`. */
export interface GetFileStatusesArgs {
  actor: Actor;
  fileIds: Id<"fileRecords">[];
}

/**
 * Return privacy-safe status rows for records the actor may access, skipping
 * missing/unrelated ids and preserving input order.
 */
export async function getFileStatuses(
  ctx: Pick<QueryCtx, "db">,
  args: GetFileStatusesArgs,
): Promise<FileStatusRow[]> {
  const out: FileStatusRow[] = [];
  for (const fileId of args.fileIds) {
    const record = await ctx.db.get("fileRecords", fileId);
    if (!record || !canAccessRecord(args.actor, record)) continue;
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
}

/** Arguments for `claimGatewayFiles`. */
export interface ClaimGatewayFilesArgs {
  storageIds: Id<"_storage">[];
  claimedByType: string;
  claimedById: string;
  actorProfileId: Id<"userProfile">;
  actorIsPlatformAdmin?: boolean;
  organizationId?: Id<"organizations">;
}

/**
 * Claim tracked uploads for a domain entity, in the caller's transaction.
 * Resolves each storage id to its gateway file record and delegates to the
 * ref-counted `claimGatewayFileIds` service so every claim is backed by a
 * `fileClaims` row (and legacy claims are adopted). Fails closed:
 * pending/failed/flagged moderation blocks claiming; only the uploader (or a
 * platform admin) may claim; double-claims are rejected unless by the same
 * entity (idempotent retry).
 */
export async function claimGatewayFiles(
  ctx: Pick<MutationCtx, "db">,
  args: ClaimGatewayFilesArgs,
): Promise<void> {
  for (const storageId of args.storageIds) {
    const record = await ctx.db
      .query("fileRecords")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .first();
    if (!record) throw new ConvexError(`Untracked file: ${storageId}`);
    await claimGatewayFileIds(ctx, {
      fileIds: [record._id],
      claimedByType: args.claimedByType,
      claimedById: args.claimedById,
      actorProfileId: args.actorProfileId,
      actorIsPlatformAdmin: args.actorIsPlatformAdmin,
      organizationId: args.organizationId,
    });
  }
}

function isAllowedCleanModerationMime(mimeType: string): boolean {
  const normalized = canonicalMimeType(mimeType);
  if (!normalized) return false;
  return (
    ALLOWED_MIME_TYPES.has(normalized) ||
    normalized.startsWith("text/") ||
    normalized === "application/json"
  );
}

/** Arguments for `applyFileModeration`. */
export interface ApplyFileModerationArgs {
  fileId: Id<"fileRecords">;
  status: FileModerationStatus;
  categories?: string;
  mimeType?: string;
  /**
   * Pass `moderationTaskId: undefined` explicitly to clear the shared target
   * pointer; omit the property to leave it untouched (matching the moderation
   * queue adapter contract).
   */
  moderationTaskId?: Id<"moderationTasks"> | undefined;
}

/**
 * Apply a moderation outcome to a file record (internal worker/staff path).
 *
 * Fails closed on a `clean` verdict for disallowed mime types (downgraded to
 * `failed`/`unsupported-mime`), patches moderation state/mime/timestamps,
 * deletes the blob on `flagged` unless another claimed record shares it,
 * clears `moderatedAt` when re-opening `pending`, and writes transition audit
 * rows without leaking file content.
 */
export async function applyFileModeration(
  ctx: ModerationApplyCtx,
  args: ApplyFileModerationArgs,
): Promise<void> {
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
  // Idempotent re-application of the same status is allowed (category/mime
  // corrections); any status change must be a valid file moderation transition.
  if (status !== previousStatus) {
    assertFileModerationTransition(previousStatus, status);
  }
  const now = Date.now();
  const taskPointerPatch = Object.hasOwn(args, "moderationTaskId")
    ? { moderationTaskId: args.moderationTaskId }
    : {};

  if (status === "flagged") {
    const claimedElsewhere = await blobClaimedElsewhere(
      ctx,
      record.storageId,
      record._id,
    );
    await ctx.db.patch("fileRecords", record._id, {
      status: "flagged",
      moderationStatus: "flagged",
      moderationCategories: categories,
      moderatedAt: now,
      ...(normalizedMime ? { mimeType: normalizedMime } : {}),
      ...taskPointerPatch,
    });
    let blobDeleted = false;
    if (!claimedElsewhere) {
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
    ...taskPointerPatch,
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
}

/**
 * Guarded legacy-only moderation apply: atomically verifies the record is
 * still an unmoderated legacy pending target (no durable task pointer, no
 * durable timestamps) before applying. A stale direct-worker result must never
 * overwrite a retry-created durable task or its verdict.
 */
export async function applyLegacyFileModeration(
  ctx: ModerationApplyCtx,
  args: ApplyFileModerationArgs,
): Promise<boolean> {
  const record = await ctx.db.get("fileRecords", args.fileId);
  if (
    !record ||
    record.moderatedAt !== undefined ||
    record.moderationStatus !== "pending" ||
    record.moderationTaskId !== undefined
  ) {
    return false;
  }
  await applyFileModeration(ctx, args);
  return true;
}

/**
 * Clear a file record's moderation task pointer when it still references the
 * given task. Returns `true` when the pointer was cleared. Cross-domain
 * boundary helper for moderation task deletion/retention and shared target
 * state-machine cleanup.
 */
export async function clearFileModerationTaskReference(
  ctx: Pick<MutationCtx, "db">,
  args: {
    fileId: Id<"fileRecords">;
    moderationTaskId: Id<"moderationTasks">;
  },
): Promise<boolean> {
  const record = await ctx.db.get("fileRecords", args.fileId);
  if (!record || record.moderationTaskId !== args.moderationTaskId) {
    return false;
  }
  await ctx.db.patch("fileRecords", record._id, {
    moderationTaskId: undefined,
  });
  return true;
}

/**
 * Admin/test correction path: set a moderation outcome explicitly (internal
 * only) by delegating to the `applyModerationInternal` endpoint so the same
 * fail-closed mime guard, blob cleanup, and audit logic runs transactionally.
 */
export async function setFileModeration(
  ctx: Pick<MutationCtx, "runMutation">,
  args: ApplyFileModerationArgs,
): Promise<void> {
  await ctx.runMutation(
    internal.filesGateway.files.applyModerationInternal,
    args,
  );
}

let openaiClient: OpenAI | null = null;
let openaiClientKey: string | undefined;
function getOpenAI(): OpenAI {
  const { apiKey } = getOpenAiConfig();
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

/**
 * Run the dedicated file moderation pipeline for a tracked record without
 * mutating it: sniff a bounded sample, enforce declared/effective MIME policy,
 * decode bounded text samples or fetch an image URL, and call OpenAI through
 * the shared provider adapter (single provider attempt per invocation).
 */
async function evaluateFileModeration(
  ctx: ActionCtx,
  record: Doc<"fileRecords">,
): Promise<{ effectiveMime: string; flagged: boolean; categories: string }> {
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
  const effectiveMime = plan.effectiveMime;

  const items: ModerationInput[] = [
    { type: "text", text: record.originalName },
  ];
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

  // Single provider attempt per durable action invocation: the queue/worker
  // scheduler owns retries/backoff across attempts; the adapter validates/
  // normalizes the complete response and sanitizes provider errors.
  const aggregated = await moderateInputs(items, {
    client: getOpenAI(),
    maxAttempts: 1,
  });
  return {
    effectiveMime,
    flagged: aggregated.flagged,
    categories: aggregated.categories.join(", "),
  };
}

async function recordFileTaskFailure(
  ctx: ActionCtx,
  args: {
    taskId: Id<"moderationTasks">;
    leaseUntil: number;
    error: string;
    permanent?: boolean;
    failureCategory: string;
  },
): Promise<void> {
  try {
    await ctx.runMutation(
      internal.content.moderationQueue.recordModerationFailure,
      {
        taskId: args.taskId,
        error: args.error,
        leaseUntil: args.leaseUntil,
        ...(args.permanent === true ? { permanent: true } : {}),
        failureCategory: args.failureCategory,
      },
    );
  } catch (recordError) {
    console.error("Gateway moderation failure record failed:", recordError);
  }
}

/**
 * Durable task-mode file moderation worker: claims the shared moderationTasks
 * lease, runs the dedicated files pipeline (no generic text moderation), and
 * applies outcomes/failures through the shared moderation state machine
 * (pointer-scoped clean/flagged, permanent policy failures, retry/backoff,
 * terminal failed after max attempts, or explicit skipped without a key).
 */
async function moderateFileRecordTask(
  ctx: ActionCtx,
  args: { fileId: Id<"fileRecords">; taskId: Id<"moderationTasks"> },
): Promise<void> {
  const claim = await ctx.runMutation(
    internal.content.moderationQueue.claimModerationTask,
    {
      taskId: args.taskId,
      now: Date.now(),
      leaseMs: MODERATION_LEASE_MS,
    },
  );
  if (!claim.claimed) return;
  const task = claim.task;
  if (task.targetType !== "fileRecord" || task.targetId !== args.fileId) {
    return;
  }
  const record = await ctx.runQuery(
    internal.filesGateway.files.getRecordInternal,
    { fileId: args.fileId },
  );
  if (!record) {
    await recordFileTaskFailure(ctx, {
      taskId: args.taskId,
      leaseUntil: claim.leaseUntil,
      error: "Gateway moderation target not found",
      permanent: true,
      failureCategory: "moderation-unavailable",
    });
    return;
  }
  if (record.moderatedAt || record.moderationStatus !== "pending") {
    // Stale internal task after a manual/staff verdict: settle without
    // overwriting the target's moderation outcome.
    await ctx.runMutation(
      internal.content.moderationQueue.abandonModerationTask,
      {
        taskId: args.taskId,
        leaseUntil: claim.leaseUntil,
      },
    );
    return;
  }
  if (!getOpenAiConfig().apiKey) {
    await ctx.runMutation(
      internal.content.moderationQueue.applyModerationTaskSkip,
      {
        taskId: args.taskId,
        leaseUntil: claim.leaseUntil,
      },
    );
    return;
  }
  try {
    const evaluated = await evaluateFileModeration(ctx, record);
    await ctx.runMutation(
      internal.content.moderationQueue.applyModerationTaskResult,
      {
        taskId: args.taskId,
        flagged: evaluated.flagged,
        categories: evaluated.categories,
        leaseUntil: claim.leaseUntil,
        mimeType: evaluated.effectiveMime,
      },
    );
  } catch (error) {
    if (error instanceof PermanentModerationError) {
      console.error(
        "Gateway moderation rejected file content:",
        record._id,
        error.message,
      );
      await recordFileTaskFailure(ctx, {
        taskId: args.taskId,
        leaseUntil: claim.leaseUntil,
        error: error.message,
        permanent: true,
        failureCategory: error.category,
      });
      return;
    }
    console.error("Gateway moderation failed:", error);
    await recordFileTaskFailure(ctx, {
      taskId: args.taskId,
      leaseUntil: claim.leaseUntil,
      error: error instanceof Error ? error.message : String(error),
      failureCategory: "moderation-unavailable",
    });
  }
}

/**
 * True when a file record is still an untracked legacy-moderation target:
 * present, pending, not yet moderated, and not owned by a durable task. The
 * legacy direct worker re-checks this before every mutation so a stale
 * attempt cannot overwrite a retry-created durable task/verdict.
 */
async function isLegacyModerationStillCurrent(
  ctx: ActionCtx,
  fileId: Id<"fileRecords">,
): Promise<boolean> {
  const current = await ctx.runQuery(
    internal.filesGateway.files.getRecordInternal,
    { fileId },
  );
  return (
    current !== null &&
    current.moderatedAt === undefined &&
    current.moderationStatus === "pending" &&
    current.moderationTaskId === undefined
  );
}

/**
 * Durable moderation action for a single file record. Two modes:
 * - Production task mode (`taskId`): claims/leases the durable filesGateway
 *   moderationTasks row and routes outcomes through the shared moderation
 *   state machine (retry/backoff/dead-letter/pointer/audit).
 * - Legacy/direct mode (no `taskId`): validates the attempt index, loads the
 *   record, no-ops for task-managed records (so a stale legacy retry cannot
 *   overwrite a durable task), marks `skipped` when no provider key is
 *   configured, and runs the dedicated magic-byte/MIME/image pipeline with
 *   attempt-based scheduler retries for compatibility with direct callers.
 * Both modes keep the files gateway fail-closed policy and audits.
 */
export async function moderateFileRecord(
  ctx: ActionCtx,
  args: {
    fileId: Id<"fileRecords">;
    attempt?: number;
    taskId?: Id<"moderationTasks">;
  },
): Promise<void> {
  const attempt = args.attempt ?? 0;
  if (!Number.isSafeInteger(attempt) || attempt < 0) {
    throw new ConvexError("attempt must be a non-negative integer");
  }
  if (args.taskId !== undefined) {
    await moderateFileRecordTask(ctx, {
      fileId: args.fileId,
      taskId: args.taskId,
    });
    return;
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
    record.moderationStatus !== "pending" ||
    record.moderationTaskId !== undefined
  ) {
    return;
  }

  if (!getOpenAiConfig().apiKey) {
    if (!(await isLegacyModerationStillCurrent(ctx, args.fileId))) return;
    await ctx.runMutation(
      internal.filesGateway.admin.applyLegacyModerationInternal,
      {
        fileId: args.fileId,
        status: "skipped",
      },
    );
    return;
  }

  try {
    const evaluated = await evaluateFileModeration(ctx, record);
    if (!(await isLegacyModerationStillCurrent(ctx, args.fileId))) return;
    await ctx.runMutation(
      internal.filesGateway.admin.applyLegacyModerationInternal,
      {
        fileId: args.fileId,
        status: evaluated.flagged ? "flagged" : "clean",
        categories: evaluated.categories || undefined,
        mimeType: evaluated.effectiveMime,
      },
    );
  } catch (error) {
    if (error instanceof PermanentModerationError) {
      console.error(
        "Gateway moderation rejected file content:",
        record._id,
        error.message,
      );
      if (!(await isLegacyModerationStillCurrent(ctx, args.fileId))) return;
      await ctx.runMutation(
        internal.filesGateway.admin.applyLegacyModerationInternal,
        {
          fileId: args.fileId,
          status: "failed",
          categories: error.category,
        },
      );
      return;
    }
    console.error("Gateway moderation failed:", error);
    if (!(await isLegacyModerationStillCurrent(ctx, args.fileId))) return;
    if (!isModerationAttemptExhausted(attempt + 1)) {
      const now = Date.now();
      await ctx.scheduler.runAfter(
        fileModerationRetryAt(now, attempt) - now,
        internal.filesGateway.files.moderateFileRecord,
        { fileId: args.fileId, attempt: attempt + 1 },
      );
    } else {
      await ctx.runMutation(
        internal.filesGateway.admin.applyLegacyModerationInternal,
        {
          fileId: args.fileId,
          status: "failed",
          categories: "moderation-unavailable",
        },
      );
    }
  }
}

/**
 * Grace-period cleanup for the files gateway: deletes pending uploads older
 * than `graceMs` (default 24h, validated to [0, 30 days]) including rows whose
 * moderation failed, deleting their blobs unless another claimed record shares
 * them, then sweeps flagged rows older than 30 days and audits batches that
 * changed anything. Per-record failures are logged and skipped.
 */
export async function purgeOrphanedFiles(
  ctx: PurgeCtx,
  args: { graceMs?: number },
): Promise<{ purged: number; flaggedSwept: number }> {
  const graceMs = args.graceMs ?? GATEWAY_PURGE_GRACE_MS;
  if (!Number.isInteger(graceMs) || graceMs < 0 || graceMs > 30 * 86_400_000) {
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
}
