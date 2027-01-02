import { ConvexError } from "convex/values";
import { sniffMimeType } from "../../shared/media";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "../_generated/server";
import { env } from "../_generated/server";
import { ALLOWED_MIME_TYPES, MAX_FILE_SIZE_BYTES } from "../constants";
import { enqueueFileModerationTask } from "../content/helpers";
import {
  getProfileById,
  getProfileDisplayName,
  isProfileSuspendedProfile,
  resolveDefaultOrganizationMembershipForProfile,
} from "../identity/helpers";
import { writeAudit } from "../lib/audit";
import { assertBoundedRows } from "../lib/boundedRows";
import {
  compareByCreationAsc,
  compareByCreationDesc,
  compareStrings,
  resolveScanLimit,
  sliceLookaheadPage,
} from "../lib/invariants";
import type { FileModerationStatus } from "../lib/moderationState";
import { assertFileModerationTransition } from "../lib/moderationState";
import { sanitizeProviderErrorMessage } from "../lib/providers/errors";
import type { ModerationInput } from "../lib/providers/openai";
import { moderateInputs } from "../lib/providers/openai";
import { truncateUtf16Safe } from "../lib/text";
import { isFileEligible, moderationBypassEnabled } from "./moderationPolicy";

export * from "./moderationPolicy";

export const MAX_FILE_RECORDS_PER_STORAGE = 200;

export const FILE_RECORDS_FOR_STORAGE_LABEL = "File records for storage blob";

type StorageCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

export function isFlaggedFileRecord(
  record: Pick<Doc<"fileRecords">, "status" | "moderationStatus">,
): boolean {
  return record.status === "flagged" || record.moderationStatus === "flagged";
}

export async function loadStorageSiblings(
  ctx: StorageCtx,
  storageId: Id<"_storage">,
): Promise<Array<Doc<"fileRecords">> | null> {
  const records = await ctx.db
    .query("fileRecords")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .take(MAX_FILE_RECORDS_PER_STORAGE + 1);
  if (records.length === 0 || records.length > MAX_FILE_RECORDS_PER_STORAGE)
    return null;
  return [...records].sort(compareByCreationAsc);
}

export interface StorageSiblingClassification {
  hasFlagged: boolean;
  firstIneligible: Doc<"fileRecords"> | null;
}

export function classifyStorageSiblings(
  records: ReadonlyArray<Doc<"fileRecords">>,
): StorageSiblingClassification {
  let hasFlagged = false;
  let firstIneligible: Doc<"fileRecords"> | null = null;
  for (const record of records) {
    if (isFlaggedFileRecord(record)) hasFlagged = true;
    if (firstIneligible === null && !isFileEligible(record))
      firstIneligible = record;
  }
  return { hasFlagged, firstIneligible };
}

const MAX_FILE_CLAIMS_PER_FILE = 500;

const MAX_MATCHING_FILE_CLAIMS = 500;

const MAX_FILE_CLAIMS_PER_ENTITY = 1000;

const MAX_FILE_CLAIMS_PER_ORGANIZATION = 5000;

// Opaque error so callers cannot probe existence/ownership.
const CLAIM_FILE_UNAVAILABLE_MESSAGE =
  "Unauthorized: file not found, belongs to a different organization, or you did not upload this file (you do not own this file).";

export interface ClaimGatewayFileIdsArgs {
  fileIds: ReadonlyArray<Id<"fileRecords">>;
  claimedByType: string;
  claimedById: string;
  actorProfileId: Id<"userProfile">;
  allowedUploaderProfileIds?: Id<"userProfile">[];
  actorIsPlatformAdmin?: boolean;
  organizationId?: Id<"organizations">;
}

export interface ClaimedGatewayFile {
  fileId: Id<"fileRecords">;
  storageId: Id<"_storage">;
  mimeType: string;
  originalName: string;
}

export interface ResolvedFileRef {
  fileId: Id<"fileRecords">;
  storageId: Id<"_storage">;
  url: string | null;
  originalName: string;
  mimeType: string;
  status: Doc<"fileRecords">["status"];
  moderationStatus: Doc<"fileRecords">["moderationStatus"];
}

export interface ResolveFileRefOptions {
  expectedOrganizationId?: Id<"organizations">;
}

type ReadCtx = Pick<QueryCtx, "db" | "storage">;

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

type MutationDbCtx = Pick<MutationCtx, "db">;

function compareClaims(
  a: Pick<Doc<"fileClaims">, "_id" | "_creationTime" | "createdAt">,
  b: Pick<Doc<"fileClaims">, "_id" | "_creationTime" | "createdAt">,
): number {
  return (
    a.createdAt - b.createdAt ||
    a._creationTime - b._creationTime ||
    compareStrings(a._id, b._id)
  );
}

function pickPrimaryClaim(
  claims: ReadonlyArray<Doc<"fileClaims">>,
): Doc<"fileClaims"> | null {
  let primary: Doc<"fileClaims"> | null = null;
  for (const claim of claims) {
    if (primary === null || compareClaims(claim, primary) < 0) primary = claim;
  }
  return primary;
}

async function loadFileClaims(
  ctx: DbCtx,
  fileId: Id<"fileRecords">,
): Promise<Array<Doc<"fileClaims">>> {
  const rows = assertBoundedRows(
    await ctx.db
      .query("fileClaims")
      .withIndex("by_file", (q) => q.eq("fileId", fileId))
      .take(MAX_FILE_CLAIMS_PER_FILE + 1),
    MAX_FILE_CLAIMS_PER_FILE,
    "File claims for file",
  );
  return [...rows].sort(compareClaims);
}

async function loadMatchingClaims(
  ctx: DbCtx,
  fileId: Id<"fileRecords">,
  claimedByType: string,
  claimedById: string,
): Promise<Array<Doc<"fileClaims">>> {
  const rows = assertBoundedRows(
    await ctx.db
      .query("fileClaims")
      .withIndex("by_file_entity", (q) =>
        q
          .eq("fileId", fileId)
          .eq("claimedByType", claimedByType)
          .eq("claimedById", claimedById),
      )
      .take(MAX_MATCHING_FILE_CLAIMS + 1),
    MAX_MATCHING_FILE_CLAIMS,
    "Matching file claims",
  );
  return [...rows].sort(compareClaims);
}

export async function listFileClaimsForFile(
  ctx: DbCtx,
  fileId: Id<"fileRecords">,
): Promise<Array<Doc<"fileClaims">>> {
  return await loadFileClaims(ctx, fileId);
}

export interface ListFileClaimsForEntityArgs {
  claimedByType: string;
  claimedById: string;
}

export async function listFileClaimsForEntity(
  ctx: DbCtx,
  args: ListFileClaimsForEntityArgs,
): Promise<Array<Doc<"fileClaims">>> {
  const rows = assertBoundedRows(
    await ctx.db
      .query("fileClaims")
      .withIndex("by_entity", (q) =>
        q
          .eq("claimedByType", args.claimedByType)
          .eq("claimedById", args.claimedById),
      )
      .take(MAX_FILE_CLAIMS_PER_ENTITY + 1),
    MAX_FILE_CLAIMS_PER_ENTITY,
    "File claims for entity",
  );
  return [...rows].sort(
    (a, b) => compareStrings(a.fileId, b.fileId) || compareClaims(a, b),
  );
}

export interface ListFileClaimsForOrganizationArgs {
  organizationId: Id<"organizations">;
}

export async function listFileClaimsForOrganization(
  ctx: DbCtx,
  args: ListFileClaimsForOrganizationArgs,
): Promise<Array<Doc<"fileClaims">>> {
  const rows = assertBoundedRows(
    await ctx.db
      .query("fileClaims")
      .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
      .take(MAX_FILE_CLAIMS_PER_ORGANIZATION + 1),
    MAX_FILE_CLAIMS_PER_ORGANIZATION,
    "File claims for organization",
  );
  return [...rows].sort(
    (a, b) => compareStrings(a.fileId, b.fileId) || compareClaims(a, b),
  );
}

interface RecordClaimPatch {
  status?: Doc<"fileRecords">["status"];
  claimedByType?: string | undefined;
  claimedById?: string | undefined;
  organizationId?: Id<"organizations">;
}

function computeRecordClaimPatch(
  record: Doc<"fileRecords">,
  claims: ReadonlyArray<Doc<"fileClaims">>,
): RecordClaimPatch | null {
  if (isFlaggedFileRecord(record)) return null;
  const primary = pickPrimaryClaim(claims);
  if (primary !== null) {
    const nextOrganizationId = record.organizationId ?? primary.organizationId;
    const adoptOrganization =
      record.organizationId === undefined && nextOrganizationId !== undefined;
    if (
      record.status === "claimed" &&
      record.claimedByType === primary.claimedByType &&
      record.claimedById === primary.claimedById &&
      !adoptOrganization
    )
      return null;
    return {
      status: "claimed",
      claimedByType: primary.claimedByType,
      claimedById: primary.claimedById,
      ...(adoptOrganization ? { organizationId: nextOrganizationId } : {}),
    };
  }
  if (record.status === "claimed") {
    return {
      status: "pending",
      claimedByType: undefined,
      claimedById: undefined,
    };
  }
  if (record.claimedByType !== undefined || record.claimedById !== undefined)
    return { claimedByType: undefined, claimedById: undefined };
  return null;
}

async function syncRecordToClaims(
  ctx: MutationDbCtx,
  record: Doc<"fileRecords">,
  claims: ReadonlyArray<Doc<"fileClaims">>,
): Promise<boolean> {
  const patch = computeRecordClaimPatch(record, claims);
  if (patch === null) return false;
  await ctx.db.patch("fileRecords", record._id, patch);
  return true;
}

function assertClaimOrganization(
  args: ClaimGatewayFileIdsArgs,
  record: Doc<"fileRecords">,
): void {
  if (record.organizationId === undefined) return;
  if (!args.organizationId || record.organizationId !== args.organizationId)
    throw new ConvexError(CLAIM_FILE_UNAVAILABLE_MESSAGE);
}

function assertClaimModerationEligible(
  record: Doc<"fileRecords">,
  bypass: boolean,
): void {
  if (isFlaggedFileRecord(record)) {
    throw new ConvexError(
      "This file is flagged and was removed for violating content policies.",
    );
  }
  if (record.moderationStatus === "failed") {
    throw new ConvexError(
      "File moderation failed; staff must retry moderation before this file can be claimed.",
    );
  }
  if (record.moderationStatus === "pending") {
    throw new ConvexError(
      "File is still being moderated (moderation pending).",
    );
  }
  if (
    !isFileEligible(record) ||
    (record.moderationStatus === "skipped" && !bypass)
  ) {
    throw new ConvexError(
      "File moderation was skipped (no moderation key configured); refusing to claim.",
    );
  }
}

function toClaimedGatewayFile(record: Doc<"fileRecords">): ClaimedGatewayFile {
  return {
    fileId: record._id,
    storageId: record.storageId,
    mimeType: record.mimeType,
    originalName: record.originalName,
  };
}

export async function claimGatewayFileIds(
  ctx: Pick<MutationCtx, "db">,
  args: ClaimGatewayFileIdsArgs,
): Promise<ClaimedGatewayFile[]> {
  const allowedUploaders = new Set(
    args.allowedUploaderProfileIds ?? [args.actorProfileId],
  );
  const bypass = moderationBypassEnabled();
  const claimed: ClaimedGatewayFile[] = [];
  for (const fileId of new Set(args.fileIds)) {
    const record = await ctx.db.get("fileRecords", fileId);
    if (!record) throw new ConvexError(CLAIM_FILE_UNAVAILABLE_MESSAGE);
    const isUntagged = record.organizationId === undefined;
    // Tenant/ownership gates run before moderation-state errors (no oracle).
    assertClaimOrganization(args, record);
    const actorIsActualUploader = record.uploadedBy === args.actorProfileId;
    const actorIsAuthorizedUploader = allowedUploaders.has(record.uploadedBy);
    if (isUntagged && !actorIsActualUploader)
      throw new ConvexError(CLAIM_FILE_UNAVAILABLE_MESSAGE);
    const matchingClaims = await loadMatchingClaims(
      ctx,
      record._id,
      args.claimedByType,
      args.claimedById,
    );
    if (
      !actorIsAuthorizedUploader &&
      !args.actorIsPlatformAdmin &&
      matchingClaims.length === 0
    )
      throw new ConvexError(CLAIM_FILE_UNAVAILABLE_MESSAGE);
    assertClaimModerationEligible(record, bypass);
    const existingClaims = await loadFileClaims(ctx, record._id);
    const effectiveOrganizationId =
      record.organizationId ?? args.organizationId;
    if (matchingClaims.length > 0) {
      let updatedRecord = record;
      if (record.organizationId === undefined && args.organizationId) {
        await ctx.db.patch("fileRecords", record._id, {
          organizationId: args.organizationId,
        });
        updatedRecord = { ...record, organizationId: args.organizationId };
      }
      const primaryMatching = pickPrimaryClaim(matchingClaims);
      if (primaryMatching !== null) {
        for (const duplicate of matchingClaims) {
          if (duplicate._id !== primaryMatching._id)
            await ctx.db.delete("fileClaims", duplicate._id);
        }
        if (
          effectiveOrganizationId !== undefined &&
          primaryMatching.organizationId !== effectiveOrganizationId
        ) {
          await ctx.db.patch("fileClaims", primaryMatching._id, {
            organizationId: effectiveOrganizationId,
          });
        }
      }
      const currentClaims = await loadFileClaims(ctx, record._id);
      await syncRecordToClaims(ctx, updatedRecord, currentClaims);
      claimed.push(toClaimedGatewayFile(record));
      continue;
    }
    if (record.status === "claimed" || existingClaims.length > 0)
      throw new ConvexError("File has already been claimed by another record.");
    await ctx.db.patch("fileRecords", record._id, {
      status: "claimed",
      claimedByType: args.claimedByType,
      claimedById: args.claimedById,
      ...(record.organizationId === undefined && args.organizationId
        ? { organizationId: args.organizationId }
        : {}),
    });
    await ctx.db.insert("fileClaims", {
      fileId: record._id,
      organizationId: effectiveOrganizationId,
      claimedByType: args.claimedByType,
      claimedById: args.claimedById,
      createdAt: Date.now(),
    });
    claimed.push(toClaimedGatewayFile(record));
  }
  return claimed;
}

function buildResolvedFileRef(
  record: Doc<"fileRecords">,
  url: string | null,
): ResolvedFileRef {
  return {
    fileId: record._id,
    storageId: record.storageId,
    url,
    originalName: record.originalName,
    mimeType: record.mimeType,
    status: record.status,
    moderationStatus: record.moderationStatus,
  };
}

async function toResolvedFileRef(
  ctx: ReadCtx,
  record: Doc<"fileRecords">,
): Promise<ResolvedFileRef | null> {
  if (isFlaggedFileRecord(record)) return null;
  const eligible = isFileEligible(record);
  const url = eligible ? await ctx.storage.getUrl(record.storageId) : null;
  return buildResolvedFileRef(record, url);
}

export async function isFileStorageResolvable(
  ctx: DbCtx,
  storageId: Id<"_storage">,
): Promise<boolean> {
  const records = await loadStorageSiblings(ctx, storageId);
  if (records === null) return false;
  const status = classifyStorageSiblings(records);
  return !status.hasFlagged && status.firstIneligible === null;
}

async function loadCheckedStorageSiblings(
  ctx: DbCtx,
  storageId: Id<"_storage">,
  expectedOrganizationId?: Id<"organizations">,
): Promise<{
  siblings: Array<Doc<"fileRecords">>;
  status: ReturnType<typeof classifyStorageSiblings>;
} | null> {
  const siblings = await loadStorageSiblings(ctx, storageId);
  if (siblings === null) return null;
  if (
    expectedOrganizationId !== undefined &&
    siblings.some((s) => s.organizationId !== expectedOrganizationId)
  )
    return null;
  const status = classifyStorageSiblings(siblings);
  return status.hasFlagged ? null : { siblings, status };
}

export async function resolveFileRef(
  ctx: ReadCtx,
  fileId: Id<"fileRecords">,
  options?: ResolveFileRefOptions,
): Promise<ResolvedFileRef | null> {
  const record = await ctx.db.get("fileRecords", fileId);
  if (!record) return null;
  const expectedOrganizationId = options?.expectedOrganizationId;
  if (
    expectedOrganizationId !== undefined &&
    record.organizationId !== expectedOrganizationId
  )
    return null;
  const checked = await loadCheckedStorageSiblings(
    ctx,
    record.storageId,
    expectedOrganizationId,
  );
  if (checked === null) return null;
  if (checked.status.firstIneligible !== null)
    return buildResolvedFileRef(record, null);
  return await toResolvedFileRef(ctx, record);
}

export async function resolveFileRefForStorageId(
  ctx: ReadCtx,
  storageId: Id<"_storage">,
  options?: ResolveFileRefOptions,
): Promise<ResolvedFileRef | null> {
  const checked = await loadCheckedStorageSiblings(
    ctx,
    storageId,
    options?.expectedOrganizationId,
  );
  if (checked === null) return null;
  const chosen = checked.status.firstIneligible ?? checked.siblings[0];
  if (!chosen) return null;
  return await toResolvedFileRef(ctx, chosen);
}

export interface ReleaseGatewayFileClaimsArgs {
  fileIds: Id<"fileRecords">[];
  claimedByType: string;
  claimedById: string;
}

export interface ReleaseGatewayFileClaimsByStorageIdsArgs {
  storageIds: Id<"_storage">[];
  claimedByType: string;
  claimedById: string;
}

async function releaseMatchedClaim(
  ctx: Pick<MutationCtx, "db">,
  record: Doc<"fileRecords">,
  claimedByType: string,
  claimedById: string,
): Promise<boolean> {
  const matchingClaims = await loadMatchingClaims(
    ctx,
    record._id,
    claimedByType,
    claimedById,
  );
  if (matchingClaims.length === 0) return false;
  const liveClaims = await loadFileClaims(ctx, record._id);
  const matchingIds = new Set(matchingClaims.map((claim) => claim._id));
  const remaining = liveClaims.filter((claim) => !matchingIds.has(claim._id));
  for (const claim of matchingClaims) {
    await ctx.db.delete("fileClaims", claim._id);
  }
  await syncRecordToClaims(ctx, record, remaining);
  return true;
}

async function releaseRecordList(
  ctx: Pick<MutationCtx, "db">,
  records: ReadonlyArray<Doc<"fileRecords"> | null>,
  claimedByType: string,
  claimedById: string,
): Promise<number> {
  let released = 0;
  for (const record of records) {
    if (
      record &&
      (await releaseMatchedClaim(ctx, record, claimedByType, claimedById))
    )
      released += 1;
  }
  return released;
}

export async function releaseGatewayFileClaims(
  ctx: Pick<MutationCtx, "db">,
  args: ReleaseGatewayFileClaimsArgs,
): Promise<number> {
  const records: Array<Doc<"fileRecords"> | null> = [];
  for (const fileId of new Set(args.fileIds)) {
    records.push(await ctx.db.get("fileRecords", fileId));
  }
  return await releaseRecordList(
    ctx,
    records,
    args.claimedByType,
    args.claimedById,
  );
}

export async function releaseGatewayFileClaimsByStorageIds(
  ctx: Pick<MutationCtx, "db">,
  args: ReleaseGatewayFileClaimsByStorageIdsArgs,
): Promise<number> {
  const records: Array<Doc<"fileRecords">> = [];
  for (const storageId of new Set(args.storageIds)) {
    records.push(
      ...assertBoundedRows(
        await ctx.db
          .query("fileRecords")
          .withIndex("by_storage", (q) => q.eq("storageId", storageId))
          .take(MAX_FILE_RECORDS_PER_STORAGE + 1),
        MAX_FILE_RECORDS_PER_STORAGE,
        FILE_RECORDS_FOR_STORAGE_LABEL,
      ),
    );
  }
  return await releaseRecordList(
    ctx,
    records,
    args.claimedByType,
    args.claimedById,
  );
}

export interface ReleaseFileClaimsForEntityArgs {
  claimedByType: string;
  claimedById: string;
  organizationId?: Id<"organizations">;
}

export async function releaseFileClaimsForEntity(
  ctx: Pick<MutationCtx, "db">,
  args: ReleaseFileClaimsForEntityArgs,
): Promise<number> {
  const rows = assertBoundedRows(
    await ctx.db
      .query("fileClaims")
      .withIndex("by_entity", (q) =>
        q
          .eq("claimedByType", args.claimedByType)
          .eq("claimedById", args.claimedById),
      )
      .take(MAX_FILE_CLAIMS_PER_ENTITY + 1),
    MAX_FILE_CLAIMS_PER_ENTITY,
    "File claims for entity release",
  );
  const fileIds = new Set<Id<"fileRecords">>();
  for (const row of rows) {
    if (
      args.organizationId !== undefined &&
      row.organizationId !== args.organizationId
    )
      continue;
    fileIds.add(row.fileId);
  }
  const records: Array<Doc<"fileRecords"> | null> = [];
  for (const fileId of [...fileIds].sort(compareStrings)) {
    records.push(await ctx.db.get("fileRecords", fileId));
  }
  return await releaseRecordList(
    ctx,
    records,
    args.claimedByType,
    args.claimedById,
  );
}

export async function resolveFileRefsForStorageIds(
  ctx: ReadCtx,
  storageIds: Id<"_storage">[],
  options?: ResolveFileRefOptions,
): Promise<ResolvedFileRef[]> {
  const refs = await Promise.all(
    storageIds.map((storageId) =>
      resolveFileRefForStorageId(ctx, storageId, options),
    ),
  );
  return refs.filter((ref): ref is ResolvedFileRef => ref !== null);
}

const filesQueries = internal.filesGateway.queries;
const filesMutations = internal.filesGateway.mutations;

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
  const sanitized = sanitizeProviderErrorMessage(error, {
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

export async function getFileRecordForModeration(
  ctx: DbCtx,
  targetId: string,
): Promise<Doc<"fileRecords"> | null> {
  const fileId = ctx.db.normalizeId("fileRecords", targetId);
  return fileId ? await getFileRecordById(ctx, fileId) : null;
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
  if (env.OPENAI_API_KEY?.trim()) {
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
    await ctx.runMutation(filesMutations.resolveUploadIntentInternal, args);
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
      filesQueries.getFileRecordsByStorageInternal,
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
    filesMutations.beginUploadIntentInternal,
    uploadArgs,
  );
  const existingRecords = await ctx.runQuery(
    filesQueries.getFileRecordsByStorageInternal,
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
      await ctx.runQuery(filesQueries.resolveUploadMetadataInternal, {
        storageId: args.upload,
      }),
    );
  } catch (error) {
    await onFailure(error, true);
    throw error;
  }
  try {
    return await ctx.runMutation(filesMutations.insertTrackedUploadInternal, {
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
  await ctx.runMutation(filesMutations.applyModerationInternal, args);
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
  const apiKey = env.OPENAI_API_KEY?.trim() || undefined;
  if (!apiKey) throw new Error("OPENAI_API_KEY is not configured");
  const aggregated = await moderateInputs(items, { apiKey });
  return {
    effectiveMime: plan.effectiveMime,
    flagged: aggregated.flagged,
    categories: aggregated.categories.join(", "),
  };
}

export type FileModerationEvaluation =
  | {
      kind: "result";
      flagged: boolean;
      categories: string;
      mimeType: string;
    }
  | { kind: "skipped" }
  | { kind: "superseded" }
  | { kind: "permanentFailure"; error: string; category: string };

/** Evaluate one file moderation task without mutating task/target state. */
export async function evaluateFileModerationTask(
  ctx: ActionCtx,
  args: { targetId: string; taskId: Id<"moderationTasks"> },
): Promise<FileModerationEvaluation> {
  const record = await ctx.runQuery(
    filesQueries.getRecordForModerationInternal,
    {
      targetId: args.targetId,
    },
  );
  if (!record) {
    return {
      kind: "permanentFailure",
      error: "Gateway moderation target not found",
      category: "moderation-unavailable",
    };
  }
  if (
    record.moderatedAt ||
    record.moderationStatus !== "pending" ||
    record.moderationTaskId !== args.taskId
  ) {
    return { kind: "superseded" };
  }
  if (!env.OPENAI_API_KEY?.trim()) {
    return { kind: "skipped" };
  }
  try {
    const evaluated = await evaluateFileModeration(ctx, record);
    return {
      kind: "result",
      flagged: evaluated.flagged,
      categories: evaluated.categories,
      mimeType: evaluated.effectiveMime,
    };
  } catch (error) {
    if (error instanceof PermanentModerationError) {
      logGatewayError(
        "Gateway moderation rejected file content:",
        error,
        record._id,
      );
      return {
        kind: "permanentFailure",
        error: error.message,
        category: error.category,
      };
    }
    logGatewayError("Gateway moderation failed:", error);
    throw error;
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

const MAX_LIST_LIMIT = 100;

const CANDIDATE_SCAN_LIMIT = 300;

const MAX_INBOX_FILES_SCAN_LIMIT = 200;

const DEFAULT_INBOX_FLAGGED_RECENT_LIMIT = 10;

const MAX_INBOX_FLAGGED_RECENT_LIMIT = 200;

type RetryCtx = MutationCtx;

export type FileRecordStatus = Doc<"fileRecords">["status"];

export type FileRecordModerationStatus = Doc<"fileRecords">["moderationStatus"];

export interface ModeratableFileRow {
  fileId: Id<"fileRecords">;
  originalName: string;
  mimeType: string;
  status: FileRecordStatus;
  moderationStatus: FileRecordModerationStatus;
  moderationCategories: string | null;
  uploadedByName: string;
  organizationId: Id<"organizations"> | null;
  createdAt: number;
}

export interface StaffRecordVisibilityArgs {
  organizationId: Id<"organizations">;
  /** @deprecated Ignored; visibility is uploader-default-org scoped. */
  actorIsPlatformAdmin?: boolean;
  record: Doc<"fileRecords">;
}

async function uploaderDisplayName(
  ctx: DbCtx,
  cache: Map<Id<"userProfile">, string>,
  profileId: Id<"userProfile">,
  fallback: string,
): Promise<string> {
  let name = cache.get(profileId);
  if (name === undefined) {
    name = await getProfileDisplayName(ctx, profileId, fallback);
    cache.set(profileId, name);
  }
  return name;
}

export async function canStaffSeeRecord(
  ctx: DbCtx,
  args: StaffRecordVisibilityArgs,
): Promise<boolean> {
  const { organizationId, record } = args;
  if (record.organizationId !== undefined) {
    return record.organizationId === organizationId;
  }
  const uploader = await getProfileById(ctx, record.uploadedBy);
  if (!uploader || isProfileSuspendedProfile(uploader)) return false;
  const defaultMembership =
    await resolveDefaultOrganizationMembershipForProfile(
      ctx,
      record.uploadedBy,
    );
  return defaultMembership?.organization._id === organizationId;
}

export interface ListModeratableFilesArgs {
  organizationId: Id<"organizations">;
  /** @deprecated Ignored; visibility is uploader-default-org scoped. */
  actorIsPlatformAdmin?: boolean;
  moderationStatus?: FileRecordModerationStatus;
  status?: FileRecordStatus;
  limit?: number;
}

export async function listModeratableFiles(
  ctx: DbCtx,
  args: ListModeratableFilesArgs,
): Promise<ModeratableFileRow[]> {
  const limit = resolveScanLimit(args.limit, MAX_LIST_LIMIT, {
    defaultLimit: 50,
  });
  const statuses: Array<Doc<"fileRecords">["status"]> =
    args.status !== undefined
      ? [args.status]
      : ["pending", "claimed", "flagged"];
  const rowGroups = await Promise.all([
    ctx.db
      .query("fileRecords")
      .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
      .order("desc")
      .take(CANDIDATE_SCAN_LIMIT),
    ...statuses.map((status) =>
      ctx.db
        .query("fileRecords")
        .withIndex("by_status", (q) => q.eq("status", status))
        .order("desc")
        .take(CANDIDATE_SCAN_LIMIT),
    ),
  ]);
  const byId = new Map<Id<"fileRecords">, Doc<"fileRecords">>();
  for (const rows of rowGroups) {
    for (const row of rows) byId.set(row._id, row);
  }
  const visible: Array<Doc<"fileRecords">> = [];
  for (const record of byId.values()) {
    if (
      args.moderationStatus !== undefined &&
      record.moderationStatus !== args.moderationStatus
    )
      continue;
    if (args.status !== undefined && record.status !== args.status) continue;
    const visibleToStaff = await canStaffSeeRecord(ctx, {
      organizationId: args.organizationId,
      record,
    });
    if (visibleToStaff) visible.push(record);
  }
  visible.sort(compareByCreationDesc);
  const uploaderNames = new Map<Id<"userProfile">, string>();
  const out: ModeratableFileRow[] = [];
  for (const record of visible.slice(0, limit)) {
    out.push({
      fileId: record._id,
      originalName: record.originalName,
      mimeType: record.mimeType,
      status: record.status,
      moderationStatus: record.moderationStatus,
      moderationCategories: record.moderationCategories ?? null,
      uploadedByName: await uploaderDisplayName(
        ctx,
        uploaderNames,
        record.uploadedBy,
        "Unknown uploader",
      ),
      organizationId: record.organizationId ?? null,
      createdAt: record._creationTime,
    });
  }
  return out;
}

export interface StaffInboxFlaggedFileDto {
  fileId: Id<"fileRecords">;
  originalName: string;
  mimeType: string;
  uploadedByName: string;
  createdAt: number;
}

export interface GetStaffInboxFilesAttentionProjectionArgs {
  organizationId: Id<"organizations">;
  /** @deprecated Ignored; visibility is uploader-default-org scoped. */
  actorIsPlatformAdmin?: boolean;
  scanLimit?: number;
  recentLimit?: number;
}

export interface StaffInboxFilesAttentionProjection {
  flagged: StaffInboxFlaggedFileDto[];
  flaggedCount: number;
  pendingCount: number;
  countsCapped: boolean;
  truncated: boolean;
}

export async function getStaffInboxFilesAttentionProjection(
  ctx: DbCtx,
  args: GetStaffInboxFilesAttentionProjectionArgs,
): Promise<StaffInboxFilesAttentionProjection> {
  const scanLimit = resolveScanLimit(
    args.scanLimit,
    MAX_INBOX_FILES_SCAN_LIMIT,
    { defaultLimit: MAX_INBOX_FILES_SCAN_LIMIT, field: "scanLimit" },
  );
  const recentLimit = resolveScanLimit(
    args.recentLimit,
    MAX_INBOX_FLAGGED_RECENT_LIMIT,
    {
      defaultLimit: DEFAULT_INBOX_FLAGGED_RECENT_LIMIT,
      field: "recentLimit",
    },
  );
  const project = async (rows: Promise<Array<Doc<"fileRecords">>>) =>
    sliceLookaheadPage(await rows, scanLimit);
  const [taggedPage, flaggedPage, pendingPage] = await Promise.all([
    project(
      ctx.db
        .query("fileRecords")
        .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
        .order("desc")
        .take(scanLimit + 1),
    ),
    project(
      ctx.db
        .query("fileRecords")
        .withIndex("by_status", (q) => q.eq("status", "flagged"))
        .order("desc")
        .take(scanLimit + 1),
    ),
    project(
      ctx.db
        .query("fileRecords")
        .withIndex("by_status", (q) => q.eq("status", "pending"))
        .order("desc")
        .take(scanLimit + 1),
    ),
  ]);
  const countsCapped =
    taggedPage.truncated || flaggedPage.truncated || pendingPage.truncated;
  const visibilityCache = new Map<Id<"userProfile">, boolean>();
  const visibleToStaff = async (file: Doc<"fileRecords">): Promise<boolean> => {
    const cached = visibilityCache.get(file.uploadedBy);
    if (cached !== undefined) return cached;
    const visible = await canStaffSeeRecord(ctx, {
      organizationId: args.organizationId,
      record: file,
    });
    visibilityCache.set(file.uploadedBy, visible);
    return visible;
  };
  const flaggedById = new Map<Id<"fileRecords">, Doc<"fileRecords">>();
  for (const file of taggedPage.rows) {
    if (file.moderationStatus === "flagged") flaggedById.set(file._id, file);
  }
  for (const file of flaggedPage.rows) {
    if (
      file.organizationId === undefined &&
      file.moderationStatus === "flagged" &&
      (await visibleToStaff(file))
    )
      flaggedById.set(file._id, file);
  }
  const flaggedCombined = [...flaggedById.values()].sort(compareByCreationDesc);
  const uploaderNames = new Map<Id<"userProfile">, string>();
  const flagged: StaffInboxFlaggedFileDto[] = [];
  for (const file of flaggedCombined.slice(0, recentLimit)) {
    flagged.push({
      fileId: file._id,
      originalName: file.originalName,
      mimeType: file.mimeType,
      uploadedByName: await uploaderDisplayName(
        ctx,
        uploaderNames,
        file.uploadedBy,
        "Unknown",
      ),
      createdAt: file._creationTime,
    });
  }
  let pendingCount = taggedPage.rows.filter(
    (file) => file.moderationStatus === "pending",
  ).length;
  for (const file of pendingPage.rows) {
    if (
      file.organizationId === undefined &&
      file.moderationStatus === "pending" &&
      (await visibleToStaff(file))
    )
      pendingCount += 1;
  }
  return {
    flagged,
    flaggedCount: flaggedCombined.length,
    pendingCount,
    countsCapped,
    truncated: countsCapped || flaggedCombined.length > recentLimit,
  };
}

export interface RetryFileModerationArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  /** @deprecated Ignored; visibility is uploader-default-org scoped. */
  actorIsPlatformAdmin?: boolean;
  fileId: Id<"fileRecords">;
}

export interface RetryFileModerationResult {
  fileId: Id<"fileRecords">;
  scheduled: true;
}

export async function retryFileModeration(
  ctx: RetryCtx,
  args: RetryFileModerationArgs,
): Promise<RetryFileModerationResult> {
  const record = await getFileRecordById(ctx, args.fileId);
  const visible =
    record !== null &&
    (await canStaffSeeRecord(ctx, {
      organizationId: args.organizationId,
      record,
    }));
  if (!visible) throw new ConvexError("File not found in this organization");
  if (record.moderationStatus === "clean") {
    throw new ConvexError("File is already moderated clean");
  }
  if (record.status === "flagged" || record.moderationStatus === "flagged") {
    throw new ConvexError(
      "Flagged files cannot be re-moderated: the blob is removed when a file is flagged",
    );
  }
  await enqueueFileModerationTask(ctx, {
    ...(record.organizationId !== undefined
      ? { organizationId: record.organizationId }
      : {}),
    fileId: record._id,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "files.moderationRetryScheduled",
    targetType: "fileRecords",
    targetId: record._id,
    details: `previous=${record.moderationStatus}`,
  });
  return { fileId: record._id, scheduled: true };
}
