// Files-gateway fileRecords persistence, moderation, claims, and purge.
import { ConvexError } from "convex/values";
import { sniffMimeType } from "../../../shared/media";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "../../_generated/server";
import { ALLOWED_MIME_TYPES, MAX_FILE_SIZE_BYTES } from "../../constants";
import { enqueueFileModerationTask } from "../../content/service";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import { getOpenAiConfig } from "../../lib/config";
import { compareByCreationAsc } from "../../lib/invariants";
import {
  assertFileModerationTransition,
  type FileModerationStatus,
  fileModerationRetryAt,
  isModerationAttemptExhausted,
  MODERATION_LEASE_MS,
} from "../../lib/moderationState";
import {
  safeErrorMessage,
  sanitizeProviderErrorMessage,
} from "../../lib/providers/errors";
import {
  getOpenAiClient,
  type ModerationInput,
  moderateInputs,
} from "../../lib/providers/openai";
import { truncateUtf16Safe } from "../../lib/text";
import { isFileEligible } from "../moderationPolicy";
import { claimGatewayFileIds, isFileStorageResolvable } from "./claims";
import {
  classifyStorageSiblings,
  FILE_RECORDS_FOR_STORAGE_LABEL,
  isFlaggedFileRecord,
  loadStorageSiblings,
  MAX_FILE_RECORDS_PER_STORAGE,
} from "./storage";

const filesApi = internal.filesGateway.files;
const adminApi = internal.filesGateway.admin;
const moderationQueue = internal.content.moderationQueue;
const ALREADY_TRACKED_MESSAGE = "This uploaded file is already tracked";
const FILE_REMOVED_MESSAGE =
  "This file was removed for violating content policies.";
const FILE_UNAVAILABLE_MESSAGE =
  "File is not available yet (moderation incomplete).";
const GATEWAY_PURGE_GRACE_MS = 24 * 3600_000;
const STALE_FLAGGED_RETENTION_MS = 30 * 86_400_000;
const MAX_NAME_OR_TYPE_LENGTH = 255;
const MODERATION_SNIFF_SAMPLE_BYTES = 64 * 1024;
const MAX_MODERATION_TEXT_SAMPLE_BYTES = 40_000;
const MAX_MODERATION_TEXT_SAMPLE_CHARS = 10_000;
const MAX_AUDIT_DETAILS_LENGTH = 300;
const MAX_FILE_STATUS_IDS = 500;
const MAX_SAFE_LOG_ERROR_LENGTH = 200;
const GENERIC_TEXT_MIMES = new Set(["text/plain", "application/json"]);
const TEXT_BACKED_ALLOWED_MIMES = new Set([
  "model/obj",
  "model/gltf+json",
  "model/stl",
  "application/step",
  "image/vnd.dxf",
  "application/postscript",
]);
type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type TrackUploadCtx = MutationCtx;
type ModerationApplyCtx = Pick<MutationCtx, "db" | "storage">;
type PurgeCtx = Pick<MutationCtx, "db" | "storage">;
type FileUrlReadCtx = Pick<QueryCtx, "db" | "storage">;
type MetadataCtx =
  Pick<QueryCtx, "db" | "storage"> | Pick<MutationCtx, "db" | "storage">;
interface FileGatewayActor {
  profile: { _id: Id<"userProfile"> };
  organization: { _id: Id<"organizations"> } | null;
  orgRole: "owner" | "admin" | "staff" | "member" | null;
  platformAdmin: boolean;
}
function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
function canAccessRecord(
  actor: FileGatewayActor,
  record: Doc<"fileRecords">,
): boolean {
  if (record.uploadedBy === actor.profile._id) return true;
  const role = actor.orgRole;
  return (
    record.organizationId !== undefined &&
    actor.organization?._id === record.organizationId &&
    role !== null &&
    (actor.platformAdmin ||
      role === "owner" ||
      role === "admin" ||
      role === "staff")
  );
}
function logGatewayError(
  message: string,
  error: unknown,
  contextId?: string,
): void {
  const sanitized = sanitizeProviderErrorMessage(safeErrorMessage(error), {
    maxLength: MAX_SAFE_LOG_ERROR_LENGTH,
  });
  if (contextId === undefined) console.error(message, sanitized);
  else console.error(message, contextId, sanitized);
}

export async function getFileRecordById(
  ctx: DbCtx,
  fileId: Id<"fileRecords">,
): Promise<Doc<"fileRecords"> | null> {
  return await ctx.db.get("fileRecords", fileId);
}

export async function getFileRecordByStorageId(
  ctx: DbCtx,
  storageId: Id<"_storage">,
): Promise<Doc<"fileRecords"> | null> {
  return await ctx.db
    .query("fileRecords")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .first();
}
type EligibleStorageUrlCtx = {
  db: DbCtx["db"];
  storage: { getUrl(storageId: Id<"_storage">): Promise<string | null> };
};
export interface GetEligibleStorageUrlArgs {
  storageId: Id<"_storage"> | undefined;
}

export async function getEligibleStorageUrl(
  ctx: EligibleStorageUrlCtx,
  args: GetEligibleStorageUrlArgs,
): Promise<string | null> {
  const storageId = args.storageId;
  if (!storageId) return null;
  const records = await loadStorageSiblings(ctx, storageId);
  if (records === null) return null;
  if (classifyStorageSiblings(records).firstIneligible !== null) return null;
  return await ctx.storage.getUrl(storageId);
}
async function loadStorageRows(
  ctx: DbCtx,
  storageId: Id<"_storage">,
): Promise<Array<Doc<"fileRecords">>> {
  return assertBoundedRows(
    await ctx.db
      .query("fileRecords")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .take(MAX_FILE_RECORDS_PER_STORAGE + 1),
    MAX_FILE_RECORDS_PER_STORAGE,
    FILE_RECORDS_FOR_STORAGE_LABEL,
  );
}

export async function listFileRecordsByStorageId(
  ctx: DbCtx,
  storageId: Id<"_storage">,
): Promise<Array<Doc<"fileRecords">>> {
  return [...(await loadStorageRows(ctx, storageId))].sort(
    compareByCreationAsc,
  );
}
async function blobHasLiveOwnerElsewhere(
  ctx: Pick<MutationCtx, "db">,
  storageId: Id<"_storage">,
  excludeFileId: Id<"fileRecords">,
): Promise<boolean> {
  const rows = await loadStorageRows(ctx, storageId);
  return rows.some(
    (record) => record._id !== excludeFileId && !isFlaggedFileRecord(record),
  );
}
function truncateAuditDetails(details: string): string {
  return truncateUtf16Safe(details, MAX_AUDIT_DETAILS_LENGTH);
}
function canonicalMimeType(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  return (raw.split(";")[0] ?? "").trim().toLowerCase();
}
const UPLOAD_VALIDATION_ERROR_CODE = "upload-validation";
class UploadValidationError extends ConvexError<{
  code: typeof UPLOAD_VALIDATION_ERROR_CODE;
  message: string;
}> {
  constructor(message: string) {
    super({ code: UPLOAD_VALIDATION_ERROR_CODE, message });
    this.name = "UploadValidationError";
    this.message = message;
  }
}
function isUploadValidationError(
  error: unknown,
): error is UploadValidationError {
  if (error instanceof UploadValidationError) return true;
  if (!(error instanceof ConvexError)) return false;
  const data: unknown = error.data;
  return (
    typeof data === "object" &&
    data !== null &&
    "code" in data &&
    (data as { code?: unknown }).code === UPLOAD_VALIDATION_ERROR_CODE
  );
}
function failUpload(message: string): never {
  throw new UploadValidationError(message);
}
function validateUploadInputs(args: TrackUploadArgs): void {
  if (args.originalName.trim().length === 0) {
    failUpload("originalName must be a non-empty string");
  }
  if (Array.from(args.originalName).length > MAX_NAME_OR_TYPE_LENGTH) {
    failUpload(
      `originalName must be at most ${MAX_NAME_OR_TYPE_LENGTH} characters`,
    );
  }
  if (hasControlChars(args.originalName)) {
    failUpload("originalName must not contain control characters");
  }
  const type = args.type;
  if (type !== undefined) {
    if (type.length > MAX_NAME_OR_TYPE_LENGTH) {
      failUpload(`type must be at most ${MAX_NAME_OR_TYPE_LENGTH} characters`);
    }
    if (hasControlChars(type)) {
      failUpload("type must not contain control characters");
    }
  }
  const size = args.size;
  if (size !== undefined) {
    if (!Number.isSafeInteger(size) || size <= 0) {
      failUpload("File size must be a positive safe integer.");
    }
    if (size > MAX_FILE_SIZE_BYTES)
      failUpload("File exceeds the 100 MB limit.");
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
async function readStoredMetadata(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  storageId: Id<"_storage">,
): Promise<UploadFileMetadata | null> {
  const doc = await ctx.db.system.get("_storage", storageId);
  return doc ? { size: doc.size, contentType: doc.contentType ?? null } : null;
}

export async function resolveUploadMetadata(
  ctx: MetadataCtx,
  storageId: Id<"_storage">,
): Promise<UploadFileMetadata | null> {
  const storageMaybe: { getMetadata?: unknown } = ctx.storage;
  if (typeof storageMaybe.getMetadata !== "function")
    return await readStoredMetadata(ctx, storageId);
  try {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- intentional production getMetadata probe with _storage fallback under convex-test
    const metadata = await ctx.storage.getMetadata(storageId);
    if (!metadata) return null;
    return {
      size: metadata.size,
      contentType: metadata.contentType ?? null,
    };
  } catch (error) {
    if (!isConvexTestUnsupportedMetadataError(error)) {
      logGatewayError("Gateway metadata lookup failed:", error);
      throw new ConvexError("Unable to verify uploaded file metadata.");
    }
    return await readStoredMetadata(ctx, storageId);
  }
}
export function validateUploadMetadata(metadata: UploadFileMetadata): {
  size: number;
  mimeType: string;
} {
  const size = metadata.size;
  if (!Number.isSafeInteger(size) || size <= 0) {
    failUpload("Uploaded file size is invalid.");
  }
  if (size > MAX_FILE_SIZE_BYTES) failUpload("File exceeds the 100 MB limit.");
  const mimeType = canonicalMimeType(metadata.contentType);
  if (!mimeType)
    failUpload("Uploaded file content type could not be verified.");
  if (mimeType.length > MAX_NAME_OR_TYPE_LENGTH) {
    failUpload("Uploaded file content type is invalid.");
  }
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    failUpload(`File type not allowed: ${mimeType}`);
  }
  return { size, mimeType };
}
function requireValidUploadMetadata(metadata: UploadFileMetadata | null): {
  size: number;
  mimeType: string;
} {
  if (!metadata) failUpload("Uploaded file not found in storage.");
  return validateUploadMetadata(metadata);
}
function findOwnPendingUpload(
  records: ReadonlyArray<Doc<"fileRecords">>,
  actorProfileId: Id<"userProfile">,
): Doc<"fileRecords"> | null {
  return (
    records.find(
      (record) =>
        record.uploadedBy === actorProfileId && record.status === "pending",
    ) ?? null
  );
}
export interface BeginUploadIntentResult {
  intentId: Id<"uploadIntents">;
  status: Doc<"uploadIntents">["status"];
  fileId?: Id<"fileRecords">;
  failureReason?: string;
}

export async function beginUploadIntent(
  ctx: Pick<MutationCtx, "db">,
  args: TrackUploadArgs,
): Promise<BeginUploadIntentResult> {
  const existing = await ctx.db
    .query("uploadIntents")
    .withIndex("by_storage_uploader", (q) =>
      q.eq("storageId", args.upload).eq("uploadedBy", args.actorProfileId),
    )
    .first();
  if (existing) {
    return {
      intentId: existing._id,
      status: existing.status,
      ...(existing.fileId !== undefined ? { fileId: existing.fileId } : {}),
      ...(existing.failureReason !== undefined
        ? { failureReason: existing.failureReason }
        : {}),
    };
  }
  const intentId = await ctx.db.insert("uploadIntents", {
    storageId: args.upload,
    uploadedBy: args.actorProfileId,
    ...(args.organizationId !== undefined
      ? { organizationId: args.organizationId }
      : {}),
    originalName: truncateUtf16Safe(args.originalName, MAX_NAME_OR_TYPE_LENGTH),
    ...(args.type !== undefined
      ? { clientType: truncateUtf16Safe(args.type, MAX_NAME_OR_TYPE_LENGTH) }
      : {}),
    ...(args.size !== undefined && Number.isSafeInteger(args.size)
      ? { clientSize: args.size }
      : {}),
    status: "pending",
    createdAt: Date.now(),
  });
  return { intentId, status: "pending" };
}
export interface ResolveUploadIntentArgs {
  intentId: Id<"uploadIntents">;
  status: "tracked" | "rejected" | "expired";
  fileId?: Id<"fileRecords">;
  failureReason?: string;
}

export async function resolveUploadIntent(
  ctx: Pick<MutationCtx, "db">,
  args: ResolveUploadIntentArgs,
): Promise<void> {
  const intent = await ctx.db.get("uploadIntents", args.intentId);
  if (!intent) return;
  if (intent.status === "rejected" || intent.status === "expired") return;
  if (intent.status === "tracked" && args.status !== "tracked") return;
  await ctx.db.patch("uploadIntents", args.intentId, {
    status: args.status,
    resolvedAt: Date.now(),
    ...(args.fileId !== undefined ? { fileId: args.fileId } : {}),
    ...(args.failureReason !== undefined
      ? { failureReason: truncateAuditDetails(args.failureReason) }
      : {}),
  });
}

export async function generateUploadUrl(
  ctx: Pick<MutationCtx, "storage">,
): Promise<string> {
  return await ctx.storage.generateUploadUrl();
}
export interface TrackUploadArgs {
  actorProfileId: Id<"userProfile">;
  organizationId?: Id<"organizations">;
  originalName: string;
  upload: Id<"_storage">;
  type?: string;
  size?: number;
}
export type TrackUploadResult =
  | { fileId: Id<"fileRecords">; deduplicated: true }
  | { fileId: Id<"fileRecords"> };
export interface InsertTrackedUploadArgs extends TrackUploadArgs {
  intentId?: Id<"uploadIntents">;
}

export async function insertTrackedUpload(
  ctx: TrackUploadCtx,
  args: InsertTrackedUploadArgs,
): Promise<TrackUploadResult> {
  const existingRecords = await loadStorageRows(ctx, args.upload);
  if (existingRecords.length > 0) {
    const ownPending = findOwnPendingUpload(
      existingRecords,
      args.actorProfileId,
    );
    if (ownPending) {
      if (args.intentId !== undefined) {
        await resolveUploadIntent(ctx, {
          intentId: args.intentId,
          status: "tracked",
          fileId: ownPending._id,
        });
      }
      return { fileId: ownPending._id, deduplicated: true };
    }
    throw new ConvexError(ALREADY_TRACKED_MESSAGE);
  }
  validateUploadInputs(args);
  // Server metadata is authoritative; never fall back to client hints.
  const validated = requireValidUploadMetadata(
    await resolveUploadMetadata(ctx, args.upload),
  );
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
    await ctx.db.patch("fileRecords", fileId, { moderationStatus: "skipped" });
  }
  if (args.intentId !== undefined) {
    await resolveUploadIntent(ctx, {
      intentId: args.intentId,
      status: "tracked",
      fileId,
    });
  }
  return { fileId };
}

export async function trackUpload(
  ctx: TrackUploadCtx,
  args: TrackUploadArgs,
): Promise<TrackUploadResult> {
  return await insertTrackedUpload(ctx, args);
}
function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
async function resolveIntentFromAction(
  ctx: ActionCtx,
  args: ResolveUploadIntentArgs,
): Promise<void> {
  try {
    await ctx.runMutation(filesApi.resolveUploadIntentInternal, args);
  } catch (error) {
    logGatewayError("Failed to resolve upload intent:", error, args.intentId);
  }
}
// Rejected uploads are cleaned up from the action (outside a throwing
// transaction); tracked blobs are never deleted.
async function rejectUploadFromAction(
  ctx: ActionCtx,
  args: {
    intentId: Id<"uploadIntents">;
    storageId: Id<"_storage">;
    error: unknown;
  },
): Promise<void> {
  try {
    const existing = await ctx.runQuery(
      filesApi.getFileRecordsByStorageInternal,
      { storageId: args.storageId },
    );
    if (existing.length === 0) await ctx.storage.delete(args.storageId);
  } catch (error) {
    logGatewayError(
      "Failed to clean up rejected upload:",
      error,
      args.storageId,
    );
    return;
  }
  await resolveIntentFromAction(ctx, {
    intentId: args.intentId,
    status: "rejected",
    failureReason: errorMessageOf(args.error),
  });
}
async function handleTrackActionFailure(
  ctx: ActionCtx,
  intentId: Id<"uploadIntents">,
  storageId: Id<"_storage">,
  error: unknown,
  resolveMissingWithoutDelete: boolean,
): Promise<void> {
  const message = errorMessageOf(error);
  const alreadyTracked = message.includes(ALREADY_TRACKED_MESSAGE);
  if (
    alreadyTracked ||
    (resolveMissingWithoutDelete &&
      message === "Uploaded file not found in storage.")
  ) {
    await resolveIntentFromAction(ctx, {
      intentId,
      status: "rejected",
      failureReason: alreadyTracked ? ALREADY_TRACKED_MESSAGE : message,
    });
    return;
  }
  if (isUploadValidationError(error))
    await rejectUploadFromAction(ctx, { intentId, storageId, error });
}

export async function trackUploadAction(
  ctx: ActionCtx,
  args: TrackUploadArgs,
): Promise<TrackUploadResult> {
  const uploadArgs = {
    actorProfileId: args.actorProfileId,
    ...(args.organizationId !== undefined
      ? { organizationId: args.organizationId }
      : {}),
    originalName: args.originalName,
    upload: args.upload,
    ...(args.type !== undefined ? { type: args.type } : {}),
    ...(args.size !== undefined ? { size: args.size } : {}),
  };
  const intent = await ctx.runMutation(
    filesApi.beginUploadIntentInternal,
    uploadArgs,
  );
  const existingRecords = await ctx.runQuery(
    filesApi.getFileRecordsByStorageInternal,
    { storageId: args.upload },
  );
  if (existingRecords.length > 0) {
    const ownPending = findOwnPendingUpload(
      existingRecords,
      args.actorProfileId,
    );
    if (ownPending) {
      await resolveIntentFromAction(ctx, {
        intentId: intent.intentId,
        status: "tracked",
        fileId: ownPending._id,
      });
      return { fileId: ownPending._id, deduplicated: true };
    }
    const error = new ConvexError(ALREADY_TRACKED_MESSAGE);
    await resolveIntentFromAction(ctx, {
      intentId: intent.intentId,
      status: "rejected",
      failureReason: error.message,
    });
    throw error;
  }
  if (intent.status === "rejected" && intent.failureReason !== undefined)
    throw new ConvexError(intent.failureReason);
  const onFailure = (error: unknown, allowMissing: boolean) =>
    handleTrackActionFailure(
      ctx,
      intent.intentId,
      args.upload,
      error,
      allowMissing,
    );
  try {
    validateUploadInputs(args);
    requireValidUploadMetadata(
      await ctx.runQuery(filesApi.resolveUploadMetadataInternal, {
        storageId: args.upload,
      }),
    );
  } catch (error) {
    await onFailure(error, true);
    throw error;
  }
  try {
    return await ctx.runMutation(filesApi.insertTrackedUploadInternal, {
      ...uploadArgs,
      intentId: intent.intentId,
    });
  } catch (error) {
    await onFailure(error, false);
    throw error;
  }
}
export interface GetFileUrlArgs {
  actor: FileGatewayActor;
  fileId: Id<"fileRecords">;
}

export async function getFileUrl(
  ctx: FileUrlReadCtx,
  args: GetFileUrlArgs,
): Promise<string | null> {
  const record = await ctx.db.get("fileRecords", args.fileId);
  if (!record) throw new ConvexError("File not found.");
  if (!canAccessRecord(args.actor, record))
    throw new ConvexError("Unauthorized: you do not have access to this file.");
  if (record.status === "flagged" || record.moderationStatus === "flagged")
    throw new ConvexError(FILE_REMOVED_MESSAGE);
  if (!isFileEligible(record)) throw new ConvexError(FILE_UNAVAILABLE_MESSAGE);
  const siblings = await loadStorageSiblings(ctx, record.storageId);
  if (siblings === null) throw new ConvexError(FILE_UNAVAILABLE_MESSAGE);
  const siblingStatus = classifyStorageSiblings(siblings);
  if (siblingStatus.hasFlagged) throw new ConvexError(FILE_REMOVED_MESSAGE);
  if (siblingStatus.firstIneligible !== null)
    throw new ConvexError(FILE_UNAVAILABLE_MESSAGE);
  return await ctx.storage.getUrl(record.storageId);
}
export interface FileStatusRow {
  fileId: Id<"fileRecords">;
  status: Doc<"fileRecords">["status"];
  moderationStatus: FileModerationStatus;
  moderationCategories: string | null;
  moderatedAt: number | null;
  fileName: string;
  eligible: boolean;
}
export interface GetFileStatusesArgs {
  actor: FileGatewayActor;
  fileIds: Id<"fileRecords">[];
}

export async function getFileStatuses(
  ctx: Pick<QueryCtx, "db">,
  args: GetFileStatusesArgs,
): Promise<FileStatusRow[]> {
  const uniqueIds = [...new Set(args.fileIds)];
  if (uniqueIds.length > MAX_FILE_STATUS_IDS) {
    throw new ConvexError(
      `At most ${MAX_FILE_STATUS_IDS} unique fileIds are allowed`,
    );
  }
  const storageResolvable = new Map<Id<"_storage">, boolean>();
  const out: FileStatusRow[] = [];
  for (const fileId of uniqueIds) {
    const record = await ctx.db.get("fileRecords", fileId);
    if (!record || !canAccessRecord(args.actor, record)) continue;
    let resolvable = storageResolvable.get(record.storageId);
    if (resolvable === undefined) {
      resolvable = await isFileStorageResolvable(ctx, record.storageId);
      storageResolvable.set(record.storageId, resolvable);
    }
    out.push({
      fileId: record._id,
      status: record.status,
      moderationStatus: record.moderationStatus,
      moderationCategories: record.moderationCategories ?? null,
      moderatedAt: record.moderatedAt ?? null,
      fileName: record.originalName,
      eligible: resolvable && isFileEligible(record),
    });
  }
  return out;
}
export interface ClaimGatewayFilesArgs {
  storageIds: Id<"_storage">[];
  claimedByType: string;
  claimedById: string;
  actorProfileId: Id<"userProfile">;
  actorIsPlatformAdmin?: boolean;
  organizationId?: Id<"organizations">;
}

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
export interface ApplyFileModerationArgs {
  fileId: Id<"fileRecords">;
  status: FileModerationStatus;
  categories?: string;
  mimeType?: string;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
}
async function auditModeration(
  ctx: ModerationApplyCtx,
  record: Doc<"fileRecords">,
  action: string,
  details: string,
): Promise<void> {
  await writeAudit(ctx, {
    organizationId: record.organizationId,
    actorProfileId: record.uploadedBy,
    action,
    targetType: "fileRecords",
    targetId: record._id,
    details: truncateAuditDetails(details),
  });
}

export async function applyFileModeration(
  ctx: ModerationApplyCtx,
  args: ApplyFileModerationArgs,
): Promise<void> {
  const record = await ctx.db.get("fileRecords", args.fileId);
  if (!record) return;
  let status = args.status;
  let categories = args.categories;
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
  if (status !== previousStatus)
    assertFileModerationTransition(previousStatus, status);
  const now = Date.now();
  const taskPointerPatch = Object.hasOwn(args, "moderationTaskId")
    ? { moderationTaskId: args.moderationTaskId }
    : {};
  if (status === "flagged") {
    const liveOwnerElsewhere = await blobHasLiveOwnerElsewhere(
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
    if (!liveOwnerElsewhere) {
      await ctx.storage.delete(record.storageId);
      blobDeleted = true;
    }
    if (previousStatus !== "flagged") {
      await auditModeration(
        ctx,
        record,
        "files.moderationFlagged",
        `previous=${previousStatus} categories=${categories ?? ""} blobDeleted=${blobDeleted}`,
      );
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
    await auditModeration(
      ctx,
      record,
      action,
      `previous=${previousStatus}${categories ? ` categories=${categories}` : ""}${normalizedMime ? ` mime=${normalizedMime}` : ""}`,
    );
  }
}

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
  )
    return false;
  await applyFileModeration(ctx, args);
  return true;
}

export async function clearFileModerationTaskReference(
  ctx: Pick<MutationCtx, "db">,
  args: {
    fileId: Id<"fileRecords">;
    moderationTaskId: Id<"moderationTasks">;
  },
): Promise<boolean> {
  const record = await ctx.db.get("fileRecords", args.fileId);
  if (!record || record.moderationTaskId !== args.moderationTaskId)
    return false;
  await ctx.db.patch("fileRecords", record._id, {
    moderationTaskId: undefined,
  });
  return true;
}

export async function setFileModeration(
  ctx: Pick<MutationCtx, "runMutation">,
  args: ApplyFileModerationArgs,
): Promise<void> {
  await ctx.runMutation(filesApi.applyModerationInternal, args);
}
type ModerationMode = "text" | "image" | "filename";
export interface ModerationContentPlan {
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
function mimeMode(mimeType: string): ModerationMode {
  return isTextModeMime(mimeType) || TEXT_BACKED_ALLOWED_MIMES.has(mimeType)
    ? "text"
    : mimeType.startsWith("image/")
      ? "image"
      : "filename";
}
export function planFileModerationContent(
  declaredRaw: string,
  sniffedRaw: string | null,
): ModerationContentPlan {
  const declared = canonicalMimeType(declaredRaw);
  const sniffed = sniffedRaw ? canonicalMimeType(sniffedRaw) : null;
  const declaredAllowed =
    declared.length > 0 && ALLOWED_MIME_TYPES.has(declared);
  const declaredTextLike =
    declared.startsWith("text/") || declared === "application/json";
  const fail = (
    effectiveMime: string,
    category: string,
    message: string,
    mode: ModerationMode = "filename",
  ): ModerationContentPlan => ({
    effectiveMime,
    mode,
    failure: { category, message },
  });
  if (declared === "image/svg+xml" || sniffed === "image/svg+xml")
    return { effectiveMime: "image/svg+xml", mode: "text" };
  if (sniffed === null) {
    if (!declaredAllowed && !declaredTextLike) {
      return fail(
        declared,
        "unsupported-mime",
        `File type is not allowed for moderation: ${declared || "<missing>"}`,
      );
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
    if (declaredTextLike || TEXT_BACKED_ALLOWED_MIMES.has(declared))
      return { effectiveMime: declared, mode: "text" };
    return fail(
      sniffed,
      "mime-mismatch",
      `Declared content type ${declared || "<missing>"} does not match detected text content.`,
      "text",
    );
  }
  if (!ALLOWED_MIME_TYPES.has(sniffed)) {
    return fail(
      sniffed,
      "unsupported-mime",
      `Detected file type is not allowed: ${sniffed}`,
    );
  }
  if (!declaredAllowed && !declaredTextLike) {
    return fail(
      declared,
      "unsupported-mime",
      `Declared file type is not allowed: ${declared || "<missing>"}`,
    );
  }
  if (declared !== sniffed) {
    return fail(
      sniffed,
      "mime-mismatch",
      `Declared content type ${declared} does not match detected content type ${sniffed}.`,
      sniffed.startsWith("image/") ? "image" : "filename",
    );
  }
  return { effectiveMime: sniffed, mode: mimeMode(sniffed) };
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
async function evaluateFileModeration(
  ctx: ActionCtx,
  record: Doc<"fileRecords">,
): Promise<{ effectiveMime: string; flagged: boolean; categories: string }> {
  const blob = await ctx.storage.get(record.storageId);
  if (!blob)
    throw new ConvexError("Gateway moderation: blob missing from storage");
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
  const items: ModerationInput[] = [
    { type: "text", text: record.originalName },
  ];
  if (plan.mode === "text") {
    items.push({
      type: "text",
      text: decodeBoundedTextSample(sampleBytes, blob.size),
    });
  } else if (plan.mode === "image") {
    const url = await ctx.storage.getUrl(record.storageId);
    if (!url) {
      throw new ConvexError(
        "Gateway moderation: image blob URL missing from storage",
      );
    }
    items.push({ type: "image_url", image_url: { url } });
  }
  const { apiKey } = getOpenAiConfig();
  if (!apiKey) throw new Error("OPENAI_API_KEY is not configured");
  const aggregated = await moderateInputs(items, {
    client: getOpenAiClient(apiKey),
    maxAttempts: 1,
  });
  return {
    effectiveMime: plan.effectiveMime,
    flagged: aggregated.flagged,
    categories: aggregated.categories.join(", "),
  };
}
export type FileModerationTaskStatus = Doc<"moderationTasks">["status"];
export interface FileModerationTaskOutcome {
  processed: boolean;
  status: FileModerationTaskStatus | "skipped";
  flagged?: boolean;
  error?: string;
}
const FILE_TASK_SKIPPED: FileModerationTaskOutcome = {
  processed: false,
  status: "skipped",
};
async function failFileTaskAttempt(
  ctx: ActionCtx,
  args: {
    taskId: Id<"moderationTasks">;
    leaseUntil: number;
    error: string;
    permanent?: boolean;
    failureCategory: string;
  },
): Promise<FileModerationTaskOutcome> {
  try {
    const failure = await ctx.runMutation(
      moderationQueue.recordModerationFailure,
      {
        taskId: args.taskId,
        error: args.error,
        leaseUntil: args.leaseUntil,
        ...(args.permanent === true ? { permanent: true } : {}),
        failureCategory: args.failureCategory,
      },
    );
    return { processed: true, status: failure.status, flagged: false };
  } catch (error) {
    logGatewayError("Gateway moderation failure record failed:", error);
    return FILE_TASK_SKIPPED;
  }
}
async function moderateFileRecordTask(
  ctx: ActionCtx,
  args: { fileId: string; taskId: Id<"moderationTasks"> },
): Promise<FileModerationTaskOutcome> {
  const claim = await ctx.runMutation(moderationQueue.claimModerationTask, {
    taskId: args.taskId,
    now: Date.now(),
    leaseMs: MODERATION_LEASE_MS,
  });
  if (!claim.claimed) return FILE_TASK_SKIPPED;
  const task = claim.task;
  const fileId = claim.fileRecordTargetId;
  if (
    task.targetType !== "fileRecord" ||
    task.targetId !== args.fileId ||
    fileId === undefined
  )
    return FILE_TASK_SKIPPED;
  const lease = { taskId: args.taskId, leaseUntil: claim.leaseUntil };
  const record = await ctx.runQuery(filesApi.getRecordInternal, { fileId });
  if (!record) {
    return await failFileTaskAttempt(ctx, {
      ...lease,
      error: "Gateway moderation target not found",
      permanent: true,
      failureCategory: "moderation-unavailable",
    });
  }
  if (record.moderatedAt || record.moderationStatus !== "pending") {
    const abandoned = await ctx.runMutation(
      moderationQueue.abandonModerationTask,
      lease,
    );
    return abandoned.abandoned
      ? { processed: true, status: "superseded", flagged: false }
      : FILE_TASK_SKIPPED;
  }
  if (!getOpenAiConfig().apiKey) {
    await ctx.runMutation(moderationQueue.applyModerationTaskSkip, lease);
    return { processed: true, status: "skipped", flagged: false };
  }
  try {
    const evaluated = await evaluateFileModeration(ctx, record);
    await ctx.runMutation(moderationQueue.applyModerationTaskResult, {
      ...lease,
      flagged: evaluated.flagged,
      categories: evaluated.categories,
      mimeType: evaluated.effectiveMime,
    });
    return {
      processed: true,
      status: evaluated.flagged ? "flagged" : "clean",
      flagged: evaluated.flagged,
    };
  } catch (error) {
    if (error instanceof PermanentModerationError) {
      logGatewayError(
        "Gateway moderation rejected file content:",
        error,
        record._id,
      );
      return await failFileTaskAttempt(ctx, {
        ...lease,
        error: error.message,
        permanent: true,
        failureCategory: error.category,
      });
    }
    logGatewayError("Gateway moderation failed:", error);
    return await failFileTaskAttempt(ctx, {
      ...lease,
      error: errorMessageOf(error),
      failureCategory: "moderation-unavailable",
    });
  }
}

export async function runFileModerationTask(
  ctx: ActionCtx,
  args: { fileId: Id<"fileRecords"> | string; taskId: Id<"moderationTasks"> },
): Promise<FileModerationTaskOutcome> {
  return await moderateFileRecordTask(ctx, args);
}
async function isLegacyModerationStillCurrent(
  ctx: ActionCtx,
  fileId: Id<"fileRecords">,
): Promise<boolean> {
  const current = await ctx.runQuery(filesApi.getRecordInternal, { fileId });
  return (
    current !== null &&
    current.moderatedAt === undefined &&
    current.moderationStatus === "pending" &&
    current.moderationTaskId === undefined
  );
}

export async function moderateFileRecord(
  ctx: ActionCtx,
  args: {
    fileId: Id<"fileRecords">;
    attempt?: number;
    taskId?: Id<"moderationTasks">;
  },
): Promise<void> {
  const attempt = args.attempt ?? 0;
  if (!Number.isSafeInteger(attempt) || attempt < 0)
    throw new ConvexError("attempt must be a non-negative integer");
  if (args.taskId !== undefined) {
    await moderateFileRecordTask(ctx, {
      fileId: args.fileId,
      taskId: args.taskId,
    });
    return;
  }
  const fileId = args.fileId;
  const record = await ctx.runQuery(filesApi.getRecordInternal, { fileId });
  if (
    !record ||
    record.moderatedAt ||
    record.moderationStatus !== "pending" ||
    record.moderationTaskId !== undefined
  )
    return;
  const applyLegacy = async (result: {
    status: "clean" | "flagged" | "failed" | "skipped" | "pending";
    categories?: string;
    mimeType?: string;
  }): Promise<boolean> => {
    if (!(await isLegacyModerationStillCurrent(ctx, fileId))) return false;
    await ctx.runMutation(adminApi.applyLegacyModerationInternal, {
      fileId,
      ...result,
    });
    return true;
  };
  if (!getOpenAiConfig().apiKey) {
    await applyLegacy({ status: "skipped" });
    return;
  }
  try {
    const evaluated = await evaluateFileModeration(ctx, record);
    await applyLegacy({
      status: evaluated.flagged ? "flagged" : "clean",
      categories: evaluated.categories || undefined,
      mimeType: evaluated.effectiveMime,
    });
  } catch (error) {
    if (error instanceof PermanentModerationError) {
      logGatewayError(
        "Gateway moderation rejected file content:",
        error,
        record._id,
      );
      await applyLegacy({ status: "failed", categories: error.category });
      return;
    }
    logGatewayError("Gateway moderation failed:", error);
    if (!(await isLegacyModerationStillCurrent(ctx, fileId))) return;
    if (!isModerationAttemptExhausted(attempt + 1)) {
      const now = Date.now();
      await ctx.scheduler.runAfter(
        fileModerationRetryAt(now, attempt) - now,
        filesApi.moderateFileRecord,
        { fileId, attempt: attempt + 1 },
      );
    } else {
      await ctx.runMutation(adminApi.applyLegacyModerationInternal, {
        fileId,
        status: "failed",
        categories: "moderation-unavailable",
      });
    }
  }
}

export async function purgeOrphanedFiles(
  ctx: PurgeCtx,
  args: { graceMs?: number },
): Promise<{ purged: number; flaggedSwept: number }> {
  const graceMs = args.graceMs ?? GATEWAY_PURGE_GRACE_MS;
  if (!Number.isInteger(graceMs) || graceMs < 0 || graceMs > 30 * 86_400_000)
    throw new ConvexError("graceMs must be an integer in [0, 30 days]");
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
      if (!(await blobHasLiveOwnerElsewhere(ctx, record.storageId, record._id)))
        await ctx.storage.delete(record.storageId);
      await ctx.db.delete("fileRecords", record._id);
      purged++;
    } catch (error) {
      logGatewayError("Gateway purge failed for record", error, record._id);
    }
  }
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
  const staleIntents = await ctx.db
    .query("uploadIntents")
    .withIndex("by_status_createdAt", (q) =>
      q.eq("status", "pending").lt("createdAt", cutoff),
    )
    .order("asc")
    .take(500);
  let intentsExpired = 0;
  for (const intent of staleIntents) {
    try {
      const records = await listFileRecordsByStorageId(ctx, intent.storageId);
      if (records.length > 0) {
        const own = records.find((r) => r.uploadedBy === intent.uploadedBy);
        await ctx.db.patch("uploadIntents", intent._id, {
          status: "tracked",
          resolvedAt: now,
          ...(own !== undefined ? { fileId: own._id } : {}),
        });
        continue;
      }
      await ctx.storage.delete(intent.storageId);
      await ctx.db.patch("uploadIntents", intent._id, {
        status: "expired",
        resolvedAt: now,
        failureReason:
          "Pending upload intent expired before tracking completed.",
      });
      intentsExpired++;
    } catch (error) {
      logGatewayError(
        "Gateway upload-intent sweep failed for intent",
        error,
        intent._id,
      );
    }
  }
  if (purged > 0 || flaggedSwept > 0 || intentsExpired > 0) {
    await writeAudit(ctx, {
      action: "files.purged",
      targetType: "fileRecords",
      targetId: "batch",
      details:
        intentsExpired > 0
          ? `purged=${purged} flaggedSwept=${flaggedSwept} uploadIntentsExpired=${intentsExpired}`
          : `purged=${purged} flaggedSwept=${flaggedSwept}`,
    });
  }
  return { purged, flaggedSwept };
}
