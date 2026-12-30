// Files-gateway domain service: owns fileRecords/storage persistence and
// business rules for upload tracking, authoritative metadata validation,
// access checks, moderation (scheduling, results, retries, purge), and the
// storage-id claim helper. Convex endpoints in ../files.ts stay thin
// authz/internal wrappers over these functions.
//
// Cross-domain callers should use the documented exports here instead of
// reading or writing `fileRecords` directly: getFileRecordById,
// getFileRecordByStorageId, getEligibleStorageUrl,
// listFileRecordsByStorageId,
// resolveUploadMetadata, validateUploadMetadata, applyFileModeration,
// setFileModeration, moderateFileRecord, claimGatewayFiles,
// purgeOrphanedFiles, and the two-phase upload tracking helpers
// (beginUploadIntent / resolveUploadIntent / insertTrackedUpload /
// trackUploadAction). Claim
// refcount (`fileClaims`) and `resolveFileRef*` work lives in ./claims.ts;
// storage-id claims route through its claimGatewayFileIds helper.
import { ConvexError } from "convex/values";
import { sniffMimeType } from "../../../shared/media";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "../../_generated/server";
import { ALLOWED_MIME_TYPES, MAX_FILE_SIZE_BYTES } from "../../constants";
import { enqueueFileModerationTask } from "../../content/service";
import { writeAudit } from "../../lib/audit";
import type { Actor } from "../../lib/authz";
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

const GATEWAY_PURGE_GRACE_MS = 24 * 3600_000;
const STALE_FLAGGED_RETENTION_MS = 30 * 86_400_000;
const MAX_ORIGINAL_NAME_LENGTH = 255;
const MAX_CLIENT_TYPE_LENGTH = 255;
const MODERATION_SNIFF_SAMPLE_BYTES = 64 * 1024;
const MAX_MODERATION_TEXT_SAMPLE_BYTES = 40_000;
const MAX_MODERATION_TEXT_SAMPLE_CHARS = 10_000;
const MAX_AUDIT_DETAILS_LENGTH = 300;
const MAX_FILE_STATUS_IDS = 500;
const MAX_SAFE_LOG_ERROR_LENGTH = 200;
const GENERIC_TEXT_MIMES = new Set(["text/plain", "application/json"]);
// Allowed types whose bytes are plain text and therefore sniff as text/plain
// or application/json (their declared subtype remains authoritative).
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

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function canAccessRecord(actor: Actor, record: Doc<"fileRecords">): boolean {
  if (record.uploadedBy === actor.profile._id) return true;
  if (
    record.organizationId !== undefined &&
    actor.organization?._id === record.organizationId &&
    actor.orgRole !== null &&
    (actor.platformAdmin ||
      actor.orgRole === "owner" ||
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

type EligibleStorageUrlCtx = {
  db: DbCtx["db"];
  storage: { getUrl(storageId: Id<"_storage">): Promise<string | null> };
};

/** Arguments for `getEligibleStorageUrl`. */
export interface GetEligibleStorageUrlArgs {
  storageId: Id<"_storage"> | undefined;
}

/**
 * Resolve a storage URL for a raw storage blob, or `null` unless every
 * gateway record bound to the blob exists and `isFileEligible` (clean, or
 * skipped with the explicit unmoderated-files bypass; pending/flagged/failed
 * and missing records are never eligible). Inspects all `by_storage` sibling
 * records so a clean record can never leak a blob that also has a flagged or
 * otherwise ineligible sibling binding; overflow past the bounded per-storage
 * cap fails closed. This is the only sanctioned way for cross-domain callers
 * to turn a storage id (e.g. a profile picture) into a URL; they must not call
 * `ctx.storage.*` directly.
 */
export async function getEligibleStorageUrl(
  ctx: EligibleStorageUrlCtx,
  args: GetEligibleStorageUrlArgs,
): Promise<string | null> {
  const storageId = args.storageId;
  if (!storageId) return null;
  const records = await loadStorageSiblings(ctx, storageId);
  if (records === null) return null;
  if (!classifyStorageSiblings(records).allEligible) return null;
  return await ctx.storage.getUrl(storageId);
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
  return [...rows].sort(compareByCreationAsc);
}

/**
 * True if any other non-flagged record shares the same blob — deleting it
 * would destroy a live file. Legacy duplicate bindings make every sibling
 * status a live owner (pending/clean/failed/skipped/claimed, with or without
 * a claim row); only siblings flagged on either field allow deletion.
 */
async function blobHasLiveOwnerElsewhere(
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

/** Typed rejection for client/metadata validation failures on untracked blobs. */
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

function validateOriginalName(originalName: string): void {
  if (originalName.trim().length === 0) {
    throw new UploadValidationError("originalName must be a non-empty string");
  }
  if (Array.from(originalName).length > MAX_ORIGINAL_NAME_LENGTH) {
    throw new UploadValidationError(
      `originalName must be at most ${MAX_ORIGINAL_NAME_LENGTH} characters`,
    );
  }
  if (hasControlChars(originalName)) {
    throw new UploadValidationError(
      "originalName must not contain control characters",
    );
  }
}

function validateClientTypeHint(type: string | undefined): void {
  if (type === undefined) return;
  if (type.length > MAX_CLIENT_TYPE_LENGTH) {
    throw new UploadValidationError(
      `type must be at most ${MAX_CLIENT_TYPE_LENGTH} characters`,
    );
  }
  if (hasControlChars(type)) {
    throw new UploadValidationError("type must not contain control characters");
  }
}

function validateClientSizeHint(size: number | undefined): void {
  if (size === undefined) return;
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new UploadValidationError(
      "File size must be a positive safe integer.",
    );
  }
  if (size > MAX_FILE_SIZE_BYTES) {
    throw new UploadValidationError("File exceeds the 100 MB limit.");
  }
}

function validateUploadInputs(args: TrackUploadArgs): void {
  validateOriginalName(args.originalName);
  validateClientTypeHint(args.type);
  validateClientSizeHint(args.size);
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
  ctx: Pick<QueryCtx, "db" | "storage"> | Pick<MutationCtx, "db" | "storage">,
  storageId: Id<"_storage">,
): Promise<UploadFileMetadata | null> {
  const storageMaybe: { getMetadata?: unknown } = ctx.storage;
  if (typeof storageMaybe.getMetadata !== "function") {
    const doc = await ctx.db.system.get("_storage", storageId);
    return doc
      ? { size: doc.size, contentType: doc.contentType ?? null }
      : null;
  }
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
      console.error(
        "Gateway metadata lookup failed:",
        sanitizeProviderErrorMessage(safeErrorMessage(error), {
          maxLength: MAX_SAFE_LOG_ERROR_LENGTH,
        }),
      );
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
    throw new UploadValidationError("Uploaded file size is invalid.");
  }
  if (size > MAX_FILE_SIZE_BYTES) {
    throw new UploadValidationError("File exceeds the 100 MB limit.");
  }
  const mimeType = canonicalMimeType(metadata.contentType);
  if (!mimeType) {
    throw new UploadValidationError(
      "Uploaded file content type could not be verified.",
    );
  }
  if (mimeType.length > MAX_CLIENT_TYPE_LENGTH) {
    throw new UploadValidationError("Uploaded file content type is invalid.");
  }
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new UploadValidationError(`File type not allowed: ${mimeType}`);
  }
  return { size, mimeType };
}

function requireValidUploadMetadata(metadata: UploadFileMetadata | null): {
  size: number;
  mimeType: string;
} {
  if (!metadata) {
    throw new UploadValidationError("Uploaded file not found in storage.");
  }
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

// Rejected-upload cleanup is durable and two-phase (see `trackUploadAction`):
// mutations roll back storage mutations when they throw, so the in-mutation
// delete this helper used to perform could never persist. The intent mutation
// commits an `uploadIntents` row in its own transaction; the action then deletes the
// rejected blob outside any throwing transaction and resolves the intent. A
// blind `_storage` sweep is unsafe because direct storage references exist
// outside `fileRecords`, so the purge only ever deletes blobs owned by a
// stale pending intent with no fileRecord bound to it.

/** Result of phase 1 (`beginUploadIntent`): the intent row for this upload. */
export interface BeginUploadIntentResult {
  intentId: Id<"uploadIntents">;
  status: Doc<"uploadIntents">["status"];
  fileId?: Id<"fileRecords">;
  failureReason?: string;
}

/**
 * First step of trackUpload: record (or reuse) the pending upload intent for
 * `(storageId, uploadedBy)`. Runs in its own mutation so the row commits
 * before the action validates anything. Idempotent: a retry for the same
 * blob+uploader returns the existing intent whatever its status (the action
 * replays `rejected` failure reasons and re-checks dedup against
 * `fileRecords` for `tracked` intents). Client hints are stored truncated
 * and only when storable (a non-safe-integer size hint, e.g. NaN, is omitted
 * rather than persisted); they are audit data, never authoritative.
 */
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
    originalName: truncateUtf16Safe(
      args.originalName,
      MAX_ORIGINAL_NAME_LENGTH,
    ),
    ...(args.type !== undefined
      ? {
          clientType: truncateUtf16Safe(args.type, MAX_CLIENT_TYPE_LENGTH),
        }
      : {}),
    ...(args.size !== undefined && Number.isSafeInteger(args.size)
      ? { clientSize: args.size }
      : {}),
    status: "pending",
    createdAt: Date.now(),
  });
  return { intentId, status: "pending" };
}

/** Arguments for `resolveUploadIntent`. */
export interface ResolveUploadIntentArgs {
  intentId: Id<"uploadIntents">;
  status: "tracked" | "rejected" | "expired";
  fileId?: Id<"fileRecords">;
  failureReason?: string;
}

/**
 * Resolve an upload intent to a terminal status. `rejected`/`expired` are
 * terminal (later resolves are no-ops, so an already-tracked intent is never
 * rewritten to rejected by a duplicate retry); a `tracked` intent may be
 * re-resolved to `tracked` with a fresh fileId (e.g. after the old record
 * was purged and the same blob is tracked again).
 */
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

/** Arguments for `insertTrackedUpload`: trackUpload args plus the phase-1 intent. */
export interface InsertTrackedUploadArgs extends TrackUploadArgs {
  intentId?: Id<"uploadIntents">;
}

/**
 * Second-phase insert (mutation): the historical trackUpload body minus blob
 * deletion. Enforces one record per blob (same-uploader pending retries
 * return the existing record; any other duplicate is rejected), re-validates
 * filename/type/size hints and authoritative server metadata, inserts the
 * pending record, resolves the phase-1 intent to `tracked` in the same
 * transaction, and schedules moderation when a provider key is configured
 * (else marks moderation `skipped`). Validation failures here throw WITHOUT
 * deleting the blob — the calling action owns durable cleanup; a throw in
 * this mutation must never destroy a blob another actor may have tracked.
 */
export async function insertTrackedUpload(
  ctx: TrackUploadCtx,
  args: InsertTrackedUploadArgs,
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
      return {
        fileId: ownPending._id,
        deduplicated: true,
      };
    }
    throw new ConvexError("This uploaded file is already tracked");
  }

  validateUploadInputs(args);

  // Server metadata is authoritative in production. Never fall back to
  // client-reported size/type on errors, missing metadata, or null types.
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
    await ctx.db.patch("fileRecords", fileId, {
      moderationStatus: "skipped",
    });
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

/**
 * Backwards-compatible in-transaction trackUpload core. The public endpoint
 * is now `trackUploadAction` (two-phase); this alias remains for direct
 * service callers and performs no blob cleanup on failure.
 */
export async function trackUpload(
  ctx: TrackUploadCtx,
  args: TrackUploadArgs,
): Promise<TrackUploadResult> {
  return await insertTrackedUpload(ctx, args);
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Best-effort intent resolution from the action. A failed resolve leaves the
 * intent `pending`, so the purge sweep retries cleanup after the grace
 * period instead of losing track of the blob.
 */
async function resolveIntentFromAction(
  ctx: ActionCtx,
  args: ResolveUploadIntentArgs,
): Promise<void> {
  try {
    await ctx.runMutation(
      internal.filesGateway.files.resolveUploadIntentInternal,
      args,
    );
  } catch (error) {
    console.error(
      "Failed to resolve upload intent:",
      args.intentId,
      sanitizeProviderErrorMessage(safeErrorMessage(error), {
        maxLength: MAX_SAFE_LOG_ERROR_LENGTH,
      }),
    );
  }
}

/**
 * Durably reject an upload from the action: re-check blob ownership (another
 * actor may have tracked the same blob since our pre-check — never delete a
 * tracked blob), delete the untracked blob in the action (outside the
 * transaction that is about to throw, so the delete persists), then resolve
 * the intent `rejected`. If the delete itself fails the intent stays
 * `pending` for the purge sweep.
 */
async function rejectUploadFromAction(
  ctx: ActionCtx,
  args: {
    intentId: Id<"uploadIntents">;
    storageId: Id<"_storage">;
    error: unknown;
    deleteBlob: boolean;
  },
): Promise<void> {
  if (args.deleteBlob) {
    try {
      const existing = await ctx.runQuery(
        internal.filesGateway.files.getFileRecordsByStorageInternal,
        { storageId: args.storageId },
      );
      if (existing.length === 0) {
        await ctx.storage.delete(args.storageId);
      }
    } catch (error) {
      console.error(
        "Failed to clean up rejected upload:",
        args.storageId,
        sanitizeProviderErrorMessage(safeErrorMessage(error), {
          maxLength: MAX_SAFE_LOG_ERROR_LENGTH,
        }),
      );
      return;
    }
  }
  await resolveIntentFromAction(ctx, {
    intentId: args.intentId,
    status: "rejected",
    failureReason: errorMessageOf(args.error),
  });
}

/**
 * Two-phase trackUpload (public action endpoint):
 * 1. Commit an upload intent (mutation, idempotent per blob+uploader).
 * 2. Short-circuit dedup/already-tracked before any validation or deletion;
 *    already-tracked never deletes.
 * 3. Validate name/hints and authoritative metadata purely (metadata via an
 *    internal query, since actions have no db/`_storage` fallback). On
 *    validation failure, delete the untracked blob from the action — which
 *    persists even though we then throw — resolve the intent `rejected`, and
 *    rethrow the original ConvexError unchanged.
 * 4. Insert via `insertTrackedUpload` (uniqueness re-checked there, intent
 *    resolved `tracked` atomically with the fileRecord).
 * Transient metadata/insert failures (other than validation/already-tracked)
 * leave the intent `pending` for the purge sweep rather than deleting a blob
 * whose state is unknown.
 */
export async function trackUploadAction(
  ctx: ActionCtx,
  args: TrackUploadArgs,
): Promise<TrackUploadResult> {
  const intent = await ctx.runMutation(
    internal.filesGateway.files.beginUploadIntentInternal,
    {
      actorProfileId: args.actorProfileId,
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      originalName: args.originalName,
      upload: args.upload,
      ...(args.type !== undefined ? { type: args.type } : {}),
      ...(args.size !== undefined ? { size: args.size } : {}),
    },
  );

  const existingRecords = await ctx.runQuery(
    internal.filesGateway.files.getFileRecordsByStorageInternal,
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
    const error = new ConvexError("This uploaded file is already tracked");
    await resolveIntentFromAction(ctx, {
      intentId: intent.intentId,
      status: "rejected",
      failureReason: error.message,
    });
    throw error;
  }

  // A retry of an already-rejected upload replays the original failure:
  // its blob was deleted durably, so re-validating would only report
  // "not found" instead of the real rejection reason.
  if (intent.status === "rejected" && intent.failureReason !== undefined) {
    throw new ConvexError(intent.failureReason);
  }

  try {
    validateUploadInputs(args);
    requireValidUploadMetadata(
      await ctx.runQuery(
        internal.filesGateway.files.resolveUploadMetadataInternal,
        { storageId: args.upload },
      ),
    );
  } catch (error) {
    const message = errorMessageOf(error);
    // Missing blob: nothing to delete. Unverifiable metadata (transient
    // backend failure): leave the intent pending for the sweep so the blob
    // stays untouched on lookup failure.
    if (message === "Uploaded file not found in storage.") {
      await resolveIntentFromAction(ctx, {
        intentId: intent.intentId,
        status: "rejected",
        failureReason: message,
      });
    } else if (isUploadValidationError(error)) {
      await rejectUploadFromAction(ctx, {
        intentId: intent.intentId,
        storageId: args.upload,
        error,
        deleteBlob: true,
      });
    }
    throw error;
  }

  try {
    return await ctx.runMutation(
      internal.filesGateway.files.insertTrackedUploadInternal,
      {
        actorProfileId: args.actorProfileId,
        ...(args.organizationId !== undefined
          ? { organizationId: args.organizationId }
          : {}),
        originalName: args.originalName,
        upload: args.upload,
        ...(args.type !== undefined ? { type: args.type } : {}),
        ...(args.size !== undefined ? { size: args.size } : {}),
        intentId: intent.intentId,
      },
    );
  } catch (error) {
    const message = errorMessageOf(error);
    if (message.includes("This uploaded file is already tracked")) {
      // Lost a race to another tracker: never delete their blob.
      await resolveIntentFromAction(ctx, {
        intentId: intent.intentId,
        status: "rejected",
        failureReason: "This uploaded file is already tracked",
      });
    } else if (isUploadValidationError(error)) {
      await rejectUploadFromAction(ctx, {
        intentId: intent.intentId,
        storageId: args.upload,
        error,
        deleteBlob: true,
      });
    }
    // Any other insert failure leaves the intent pending for the sweep.
    throw error;
  }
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
  const siblings = await loadStorageSiblings(ctx, record.storageId);
  if (siblings === null) {
    throw new ConvexError("File is not available yet (moderation incomplete).");
  }
  const siblingStatus = classifyStorageSiblings(siblings);
  if (siblingStatus.hasFlagged) {
    throw new ConvexError(
      "This file was removed for violating content policies.",
    );
  }
  if (siblingStatus.hasIneligible) {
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
 * missing/unrelated ids and preserving first-seen input order. Duplicate ids
 * are deduped before enforcing the 500-unique-id cap; `eligible` matches
 * actual storage resolvability (all bounded storage siblings must exist and
 * be eligible, with no flagged sibling or per-storage overflow).
 */
export async function getFileStatuses(
  ctx: Pick<QueryCtx, "db">,
  args: GetFileStatusesArgs,
): Promise<FileStatusRow[]> {
  const seen = new Set<Id<"fileRecords">>();
  const uniqueIds: Id<"fileRecords">[] = [];
  for (const fileId of args.fileIds) {
    if (seen.has(fileId)) continue;
    seen.add(fileId);
    uniqueIds.push(fileId);
  }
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
 * deletes the blob on `flagged` unless another non-flagged record shares it,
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

/**
 * Decide how a file is moderated without letting a client downgrade SVG or
 * other text to filename-only, or letting a mismatched/disallowed sniffed type
 * be marked clean. Exported as a pure function so the exhaustive
 * allowed-MIME composition matrix (sniff -> plan) can be tested directly.
 */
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
    mode:
      isTextModeMime(sniffed) || TEXT_BACKED_ALLOWED_MIMES.has(sniffed)
        ? "text"
        : sniffed.startsWith("image/")
          ? "image"
          : "filename",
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
    throw new ConvexError("Gateway moderation: blob missing from storage");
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
      throw new ConvexError(
        "Gateway moderation: image blob URL missing from storage",
      );
    }
    items.push({ type: "image_url", image_url: { url } });
  }

  // Single provider attempt per durable action invocation: the queue/worker
  // scheduler owns retries/backoff across attempts; the adapter validates/
  // normalizes the complete response and sanitizes provider errors.
  const { apiKey } = getOpenAiConfig();
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not configured");
  }
  const aggregated = await moderateInputs(items, {
    client: getOpenAiClient(apiKey),
    maxAttempts: 1,
  });
  return {
    effectiveMime,
    flagged: aggregated.flagged,
    categories: aggregated.categories.join(", "),
  };
}

export type FileModerationTaskStatus = Doc<"moderationTasks">["status"];

/** Outcome of a single durable task-mode file moderation attempt. */
export interface FileModerationTaskOutcome {
  processed: boolean;
  status: FileModerationTaskStatus | "skipped";
  flagged?: boolean;
  error?: string;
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
): Promise<{ attempts: number; status: FileModerationTaskStatus } | null> {
  try {
    return await ctx.runMutation(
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
    console.error(
      "Gateway moderation failure record failed:",
      sanitizeProviderErrorMessage(safeErrorMessage(recordError), {
        maxLength: MAX_SAFE_LOG_ERROR_LENGTH,
      }),
    );
    return null;
  }
}

const FILE_TASK_SKIPPED: FileModerationTaskOutcome = {
  processed: false,
  status: "skipped",
};

/**
 * Durable task-mode file moderation worker: claims the shared moderationTasks
 * lease, runs the dedicated files pipeline (no generic text moderation), and
 * applies outcomes/failures through the shared moderation state machine
 * (pointer-scoped clean/flagged, permanent policy failures, retry/backoff,
 * terminal failed after max attempts, or explicit skipped without a key).
 */
async function moderateFileRecordTask(
  ctx: ActionCtx,
  args: { fileId: string; taskId: Id<"moderationTasks"> },
): Promise<FileModerationTaskOutcome> {
  const claim = await ctx.runMutation(
    internal.content.moderationQueue.claimModerationTask,
    {
      taskId: args.taskId,
      now: Date.now(),
      leaseMs: MODERATION_LEASE_MS,
    },
  );
  if (!claim.claimed) return FILE_TASK_SKIPPED;
  const task = claim.task;
  const fileId = claim.fileRecordTargetId;
  if (
    task.targetType !== "fileRecord" ||
    task.targetId !== args.fileId ||
    fileId === undefined
  ) {
    return FILE_TASK_SKIPPED;
  }
  const record = await ctx.runQuery(
    internal.filesGateway.files.getRecordInternal,
    { fileId },
  );
  if (!record) {
    const failure = await recordFileTaskFailure(ctx, {
      taskId: args.taskId,
      leaseUntil: claim.leaseUntil,
      error: "Gateway moderation target not found",
      permanent: true,
      failureCategory: "moderation-unavailable",
    });
    return failure === null
      ? FILE_TASK_SKIPPED
      : { processed: true, status: failure.status, flagged: false };
  }
  if (record.moderatedAt || record.moderationStatus !== "pending") {
    // Stale internal task after a manual/staff verdict: settle without
    // overwriting the target's moderation outcome.
    const abandoned = await ctx.runMutation(
      internal.content.moderationQueue.abandonModerationTask,
      {
        taskId: args.taskId,
        leaseUntil: claim.leaseUntil,
      },
    );
    return abandoned.abandoned
      ? { processed: true, status: "superseded", flagged: false }
      : FILE_TASK_SKIPPED;
  }
  if (!getOpenAiConfig().apiKey) {
    await ctx.runMutation(
      internal.content.moderationQueue.applyModerationTaskSkip,
      {
        taskId: args.taskId,
        leaseUntil: claim.leaseUntil,
      },
    );
    return { processed: true, status: "skipped", flagged: false };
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
    const status = evaluated.flagged ? "flagged" : "clean";
    return { processed: true, status, flagged: evaluated.flagged };
  } catch (error) {
    if (error instanceof PermanentModerationError) {
      console.error(
        "Gateway moderation rejected file content:",
        record._id,
        sanitizeProviderErrorMessage(safeErrorMessage(error), {
          maxLength: MAX_SAFE_LOG_ERROR_LENGTH,
        }),
      );
      const failure = await recordFileTaskFailure(ctx, {
        taskId: args.taskId,
        leaseUntil: claim.leaseUntil,
        error: error.message,
        permanent: true,
        failureCategory: error.category,
      });
      return failure === null
        ? FILE_TASK_SKIPPED
        : { processed: true, status: failure.status, flagged: false };
    }
    console.error(
      "Gateway moderation failed:",
      sanitizeProviderErrorMessage(safeErrorMessage(error), {
        maxLength: MAX_SAFE_LOG_ERROR_LENGTH,
      }),
    );
    const failure = await recordFileTaskFailure(ctx, {
      taskId: args.taskId,
      leaseUntil: claim.leaseUntil,
      error: error instanceof Error ? error.message : String(error),
      failureCategory: "moderation-unavailable",
    });
    return failure === null
      ? FILE_TASK_SKIPPED
      : { processed: true, status: failure.status, flagged: false };
  }
}

/**
 * Run one durable file-moderation task attempt and report its outcome without
 * requiring callers to re-read the task row.
 */
export async function runFileModerationTask(
  ctx: ActionCtx,
  args: { fileId: Id<"fileRecords"> | string; taskId: Id<"moderationTasks"> },
): Promise<FileModerationTaskOutcome> {
  return await moderateFileRecordTask(ctx, args);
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
        sanitizeProviderErrorMessage(safeErrorMessage(error), {
          maxLength: MAX_SAFE_LOG_ERROR_LENGTH,
        }),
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
    console.error(
      "Gateway moderation failed:",
      sanitizeProviderErrorMessage(safeErrorMessage(error), {
        maxLength: MAX_SAFE_LOG_ERROR_LENGTH,
      }),
    );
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
 * moderation failed, deleting their blobs unless another non-flagged record
 * shares them, then sweeps flagged rows older than 30 days, then sweeps
 * pending upload intents older than `graceMs` (default 24h) that never resolved (crash between
 * phase 1 and phase 2, or a failed action-side delete): their blobs are
 * deleted only when no fileRecord is bound to them — an intent whose blob
 * did get tracked is resolved `tracked` instead. Audits batches that changed
 * anything. Per-record failures are logged and skipped.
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
      if (
        !(await blobHasLiveOwnerElsewhere(ctx, record.storageId, record._id))
      ) {
        await ctx.storage.delete(record.storageId);
      }
      await ctx.db.delete("fileRecords", record._id);
      purged++;
    } catch (e) {
      console.error(
        "Gateway purge failed for record",
        record._id,
        sanitizeProviderErrorMessage(safeErrorMessage(e), {
          maxLength: MAX_SAFE_LOG_ERROR_LENGTH,
        }),
      );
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
  // Stale pending upload intents: blobs phase 1 committed but phase 2 never
  // resolved (action crashed, delete failed, transient insert error). The
  // index bounds the scan to pending+old rows and the batch is capped. Uses
  // the same grace cutoff as pending records (24h by default).
  const intentCutoff = cutoff;
  const staleIntents = await ctx.db
    .query("uploadIntents")
    .withIndex("by_status_createdAt", (q) =>
      q.eq("status", "pending").lt("createdAt", intentCutoff),
    )
    .order("asc")
    .take(500);
  let intentsExpired = 0;
  for (const intent of staleIntents) {
    try {
      const records = await listFileRecordsByStorageId(ctx, intent.storageId);
      if (records.length > 0) {
        // The blob did get tracked despite the unresolved intent; resolving
        // (not deleting) preserves the live file.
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
    } catch (e) {
      console.error(
        "Gateway upload-intent sweep failed for intent",
        intent._id,
        sanitizeProviderErrorMessage(safeErrorMessage(e), {
          maxLength: MAX_SAFE_LOG_ERROR_LENGTH,
        }),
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
