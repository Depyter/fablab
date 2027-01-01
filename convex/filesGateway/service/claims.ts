// Ref-counted fileClaims lifecycle, legacy projection, release, and reconciliation.
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { assertBoundedRows } from "../../lib/boundedRows";
import { compareStrings, resolveScanLimit } from "../../lib/invariants";
import {
  createScopedTimeIdCursorCodec,
  decodeCursorTimeFields,
  decodeEnvelopeCursor,
  decodeJsonCursorObject,
  encodeCursorTimeFields,
  encodeEnvelopeCursor,
  timeIdTieBreakFilter,
  toLookaheadRowsPage,
} from "../../lib/pagination";
import { isFileEligible, moderationBypassEnabled } from "../moderationPolicy";
import {
  classifyStorageSiblings,
  FILE_RECORDS_FOR_STORAGE_LABEL,
  isFlaggedFileRecord,
  loadStorageSiblings,
  MAX_FILE_RECORDS_PER_STORAGE,
} from "./storage";

const MAX_FILE_CLAIMS_PER_FILE = 500;
const MAX_MATCHING_FILE_CLAIMS = 500;
const MAX_FILE_CLAIMS_PER_ENTITY = 1000;
const MAX_ENTITY_CLAIM_SCAN = 1000;
const MAX_FILE_CLAIMS_PER_ORGANIZATION = 5000;
export const DEFAULT_FILE_CLAIMS_RECONCILE_LIMIT = 500;
export const MAX_FILE_CLAIMS_RECONCILE_LIMIT = 500;
const ENTITY_CLAIM_RECORDS_LABEL = "File records for entity claim release";
const FILE_CLAIMS_RECONCILE_CURSOR_KIND = "fileClaimsReconcile";
const CLAIMS_PAGE_CURSOR_KEYS = new Set([
  "creationTime",
  "creationTimeFraction",
  "id",
  "fileId",
]);
// Opaque error so callers cannot probe existence/ownership.
const CLAIM_FILE_UNAVAILABLE_MESSAGE =
  "Unauthorized: file not found, belongs to a different organization, or you did not upload this file (you do not own this file).";
const recordsCursorCodec = createScopedTimeIdCursorCodec<"fileRecords">(
  "file claims records",
);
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
interface FileClaimsPageCursor {
  creationTime: number;
  id: Id<"fileClaims">;
  fileId?: Id<"fileRecords">;
}
function decodeFileClaimsPageCursor(
  ctx: Pick<MutationCtx, "db">,
  raw: string,
): FileClaimsPageCursor {
  const message = "Invalid file claims page cursor";
  const obj = decodeJsonCursorObject(raw, message);
  if (Object.keys(obj).some((key) => !CLAIMS_PAGE_CURSOR_KEYS.has(key)))
    throw new ConvexError(message);
  const creationTime = decodeCursorTimeFields(obj, message);
  const rawId = obj.id;
  if (typeof rawId !== "string") throw new ConvexError(message);
  const id = ctx.db.normalizeId("fileClaims", rawId);
  if (id === null) throw new ConvexError(message);
  if (obj.fileId === undefined) return { creationTime, id };
  if (typeof obj.fileId !== "string") throw new ConvexError(message);
  const fileId = ctx.db.normalizeId("fileRecords", obj.fileId);
  if (fileId === null) throw new ConvexError(message);
  return { creationTime, id, fileId };
}
function encodeFileClaimsPageCursor(
  claim: Doc<"fileClaims">,
  includeFileId: boolean,
): string {
  return JSON.stringify({
    ...(includeFileId ? { fileId: claim.fileId } : {}),
    ...encodeCursorTimeFields(claim._creationTime),
    id: claim._id,
  });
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
function isFileClaimsOverflowError(error: unknown): boolean {
  return (
    error instanceof ConvexError &&
    error.message.includes("File claims for file exceeds")
  );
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
    const legacySameClaim =
      record.status === "claimed" &&
      record.claimedByType === args.claimedByType &&
      record.claimedById === args.claimedById;
    if (
      !actorIsAuthorizedUploader &&
      !args.actorIsPlatformAdmin &&
      matchingClaims.length === 0 &&
      !legacySameClaim
    )
      throw new ConvexError(CLAIM_FILE_UNAVAILABLE_MESSAGE);
    assertClaimModerationEligible(record, bypass);
    const existingClaims = await loadFileClaims(ctx, record._id);
    const effectiveOrganizationId =
      record.organizationId ?? args.organizationId;
    if (matchingClaims.length > 0 || legacySameClaim) {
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
      } else {
        await ctx.db.insert("fileClaims", {
          fileId: record._id,
          organizationId: effectiveOrganizationId,
          claimedByType: args.claimedByType,
          claimedById: args.claimedById,
          createdAt: Date.now(),
        });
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
  const legacyMatch =
    record.status === "claimed" &&
    record.claimedByType === claimedByType &&
    record.claimedById === claimedById;
  const legacyProjectionPresent =
    record.claimedByType !== undefined || record.claimedById !== undefined;
  const projectionMatchesRequest =
    record.claimedByType === claimedByType &&
    record.claimedById === claimedById;
  if (matchingClaims.length === 0) {
    if (!legacyMatch) return false;
    const remaining = await loadFileClaims(ctx, record._id);
    await syncRecordToClaims(ctx, record, remaining);
    return true;
  }
  const liveClaims = await loadFileClaims(ctx, record._id);
  // Refuse tampered projections matching no live claim.
  if (legacyProjectionPresent && !projectionMatchesRequest) {
    const projectionMatchesLiveClaim = liveClaims.some(
      (claim) =>
        claim.claimedByType === record.claimedByType &&
        claim.claimedById === record.claimedById,
    );
    if (!projectionMatchesLiveClaim) return false;
  }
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
  const legacyRecords = assertBoundedRows(
    await ctx.db
      .query("fileRecords")
      .withIndex("by_claimed_entity", (q) =>
        q
          .eq("claimedByType", args.claimedByType)
          .eq("claimedById", args.claimedById),
      )
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => q.eq(q.field("status"), "claimed"))
      .take(MAX_ENTITY_CLAIM_SCAN + 1),
    MAX_ENTITY_CLAIM_SCAN,
    ENTITY_CLAIM_RECORDS_LABEL,
  );
  for (const record of legacyRecords) {
    if (
      args.organizationId !== undefined &&
      record.organizationId !== args.organizationId
    )
      continue;
    if (fileIds.has(record._id)) continue;
    const matchingClaims = await loadMatchingClaims(
      ctx,
      record._id,
      args.claimedByType,
      args.claimedById,
    );
    if (matchingClaims.length > 0) continue;
    fileIds.add(record._id);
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
export type FileClaimLivenessTarget = Pick<
  Doc<"fileClaims">,
  "fileId" | "organizationId" | "claimedByType" | "claimedById"
> & {
  _id: Id<"fileClaims"> | Id<"fileRecords">;
};
export type FileClaimEntityLiveness = (
  claim: FileClaimLivenessTarget,
) => boolean | Promise<boolean>;
export interface FileClaimsDetectedDrift {
  orphaned: number;
  deadEntities: number;
  invalid: number;
  duplicates: number;
  adoptable: number;
  recordsUpdated: number;
}
export interface ReconcileFileClaimsArgs {
  isEntityAlive?: FileClaimEntityLiveness;
  organizationId?: Id<"organizations">;
  limit?: number;
  cursor?: string;
  fix?: boolean;
  includeStats?: boolean;
  includeOrgBreakdown?: boolean;
}
export interface FileClaimsOrganizationChanges {
  organizationId?: Id<"organizations">;
  adopted: number;
  removedOrphaned: number;
  removedDeadEntities: number;
  removedInvalid: number;
  deduped: number;
  recordsUpdated: number;
}
export interface ReconcileFileClaimsResult {
  adopted: number;
  removedOrphaned: number;
  removedDeadEntities: number;
  removedInvalid: number;
  deduped: number;
  recordsUpdated: number;
  truncated?: boolean;
  nextCursor?: string;
  scannedClaims?: number;
  detected?: FileClaimsDetectedDrift;
  changesByOrg?: Array<FileClaimsOrganizationChanges>;
}
interface FileClaimsCursorState {
  claimsCursor?: string;
  recordsCursor?: string;
  recordsClaimedCursor?: string;
  recordsPendingCursor?: string;
  claimsDone?: boolean;
  recordsDone?: boolean;
  recordsClaimedDone?: boolean;
  recordsPendingDone?: boolean;
}
interface ClaimsReconcileAccumulator {
  fix: boolean;
  scopeOrganizationId?: Id<"organizations">;
  isEntityAlive?: FileClaimEntityLiveness;
  actionAdopted: number;
  actionRemovedOrphaned: number;
  actionRemovedDeadEntities: number;
  actionRemovedInvalid: number;
  actionDeduped: number;
  actionRecordsUpdated: number;
  scannedClaims: number;
  detected: FileClaimsDetectedDrift;
  changesByOrg: Map<string, FileClaimsOrganizationChanges>;
}
type FileClaimsOrgChangeField =
  | "adopted"
  | "removedOrphaned"
  | "removedDeadEntities"
  | "removedInvalid"
  | "deduped"
  | "recordsUpdated";
const UNSCOPED_ORG_KEY = "\u0000unscoped";
const CURSOR_STRING_KEYS = [
  "claimsCursor",
  "recordsCursor",
  "recordsClaimedCursor",
  "recordsPendingCursor",
] as const;
const CURSOR_BOOL_KEYS = [
  "claimsDone",
  "recordsDone",
  "recordsClaimedDone",
  "recordsPendingDone",
] as const;
function recordOrgChange(
  acc: ClaimsReconcileAccumulator,
  organizationId: Id<"organizations"> | undefined,
  field: FileClaimsOrgChangeField,
  count = 1,
): void {
  if (count <= 0) return;
  const key = organizationId ?? UNSCOPED_ORG_KEY;
  let bucket = acc.changesByOrg.get(key);
  if (bucket === undefined) {
    bucket = {
      ...(organizationId !== undefined ? { organizationId } : {}),
      adopted: 0,
      removedOrphaned: 0,
      removedDeadEntities: 0,
      removedInvalid: 0,
      deduped: 0,
      recordsUpdated: 0,
    };
    acc.changesByOrg.set(key, bucket);
  }
  bucket[field] += count;
}
function decodeFileClaimsCursor(
  raw: string | undefined,
): FileClaimsCursorState {
  if (raw === undefined) return {};
  const message = "Invalid file claims reconciliation cursor";
  const obj =
    decodeEnvelopeCursor(raw, FILE_CLAIMS_RECONCILE_CURSOR_KIND) ??
    decodeJsonCursorObject(raw, message);
  const state: FileClaimsCursorState = {};
  for (const key of CURSOR_STRING_KEYS) {
    const value = obj[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw new ConvexError(message);
    state[key] = value;
  }
  for (const key of CURSOR_BOOL_KEYS) {
    const value = obj[key];
    if (value === undefined) continue;
    if (typeof value !== "boolean") throw new ConvexError(message);
    state[key] = value;
  }
  return state;
}
function encodeFileClaimsCursor(state: FileClaimsCursorState): string {
  const out: Record<string, string | boolean> = {};
  for (const key of CURSOR_STRING_KEYS) {
    const value = state[key];
    if (value !== undefined) out[key] = value;
  }
  for (const key of CURSOR_BOOL_KEYS) {
    const value = state[key];
    if (value !== undefined) out[key] = value;
  }
  return encodeEnvelopeCursor(FILE_CLAIMS_RECONCILE_CURSOR_KIND, out);
}
function claimEntityKey(claim: {
  claimedByType: string;
  claimedById: string;
}): string {
  return `${claim.claimedByType}\u0000${claim.claimedById}`;
}
function recordNeedsClaimProjection(
  record: Doc<"fileRecords">,
  claims: ReadonlyArray<Doc<"fileClaims">>,
): boolean {
  return computeRecordClaimPatch(record, claims) !== null;
}
async function tryLoadFileClaims(
  ctx: Pick<MutationCtx, "db">,
  fileId: Id<"fileRecords">,
): Promise<Array<Doc<"fileClaims">> | null> {
  try {
    return await loadFileClaims(ctx, fileId);
  } catch (error) {
    if (isFileClaimsOverflowError(error)) return null;
    throw error;
  }
}
const CLAIM_DRIFT_REMOVAL = {
  duplicates: { action: "actionDeduped", change: "deduped" },
  orphaned: { action: "actionRemovedOrphaned", change: "removedOrphaned" },
  invalid: { action: "actionRemovedInvalid", change: "removedInvalid" },
  deadEntities: {
    action: "actionRemovedDeadEntities",
    change: "removedDeadEntities",
  },
} as const;
type ClaimDriftRemoval = keyof typeof CLAIM_DRIFT_REMOVAL;
async function removeClaimForDrift(
  ctx: Pick<MutationCtx, "db">,
  acc: ClaimsReconcileAccumulator,
  claim: Doc<"fileClaims">,
  drift: ClaimDriftRemoval,
  organizationId: Id<"organizations"> | undefined,
  deletedIds: Set<Id<"fileClaims">>,
): Promise<void> {
  acc.detected[drift] += 1;
  if (acc.fix) {
    await ctx.db.delete("fileClaims", claim._id);
    const counters = CLAIM_DRIFT_REMOVAL[drift];
    acc[counters.action] += 1;
    recordOrgChange(acc, organizationId, counters.change);
  }
  deletedIds.add(claim._id);
}
async function processClaimGroup(
  ctx: Pick<MutationCtx, "db">,
  acc: ClaimsReconcileAccumulator,
  fileId: Id<"fileRecords">,
  filePageRows: ReadonlyArray<Doc<"fileClaims">>,
): Promise<void> {
  const scopeOrg = acc.scopeOrganizationId;
  const allClaims = await tryLoadFileClaims(ctx, fileId);
  if (allClaims === null) return;
  const record = await ctx.db.get("fileRecords", fileId);
  const scopedClaims =
    scopeOrg !== undefined
      ? allClaims.filter((claim) => claim.organizationId === scopeOrg)
      : allClaims;
  const primaryByKey = new Map<string, Id<"fileClaims">>();
  for (const claim of scopedClaims) {
    const key = claimEntityKey(claim);
    if (!primaryByKey.has(key)) primaryByKey.set(key, claim._id);
  }
  const deletedClaimIds = new Set<Id<"fileClaims">>();
  const drop = async (
    claim: Doc<"fileClaims">,
    drift: ClaimDriftRemoval,
    organizationId: Id<"organizations"> | undefined,
  ) => {
    await removeClaimForDrift(
      ctx,
      acc,
      claim,
      drift,
      organizationId,
      deletedClaimIds,
    );
  };
  for (const claim of filePageRows) {
    const primaryId = primaryByKey.get(claimEntityKey(claim));
    if (primaryId !== undefined && primaryId !== claim._id) {
      await drop(
        claim,
        "duplicates",
        claim.organizationId ?? record?.organizationId,
      );
    }
  }
  const livePageRows = filePageRows.filter(
    (claim) => !deletedClaimIds.has(claim._id),
  );
  if (!record) {
    for (const claim of livePageRows) {
      await drop(claim, "orphaned", claim.organizationId);
    }
    return;
  }
  if (isFlaggedFileRecord(record)) {
    for (const claim of livePageRows) {
      await drop(
        claim,
        "invalid",
        claim.organizationId ?? record.organizationId,
      );
    }
    return;
  }
  for (const claim of livePageRows) {
    const alive = acc.isEntityAlive ? await acc.isEntityAlive(claim) : true;
    if (!alive) {
      await drop(
        claim,
        "deadEntities",
        claim.organizationId ?? record.organizationId,
      );
    }
  }
  if (scopeOrg !== undefined && record.organizationId !== scopeOrg) return;
  const survivingClaims = allClaims.filter(
    (claim) => !deletedClaimIds.has(claim._id),
  );
  if (!recordNeedsClaimProjection(record, survivingClaims)) return;
  acc.detected.recordsUpdated += 1;
  if (acc.fix) {
    const patched = await syncRecordToClaims(ctx, record, survivingClaims);
    if (patched) {
      acc.actionRecordsUpdated += 1;
      recordOrgChange(
        acc,
        record.organizationId ??
          pickPrimaryClaim(survivingClaims)?.organizationId,
        "recordsUpdated",
      );
    }
  }
}
async function scanClaimsPhase(
  ctx: Pick<MutationCtx, "db">,
  acc: ClaimsReconcileAccumulator,
  cursorState: FileClaimsCursorState,
  limit: number,
): Promise<boolean> {
  const scopeOrg = acc.scopeOrganizationId;
  const claimsPageCursor =
    cursorState.claimsCursor !== undefined
      ? decodeFileClaimsPageCursor(ctx, cursorState.claimsCursor)
      : null;
  let rawClaims: Array<Doc<"fileClaims">>;
  if (scopeOrg !== undefined) {
    rawClaims = await ctx.db
      .query("fileClaims")
      .withIndex("by_org", (q) => {
        const base = q.eq("organizationId", scopeOrg);
        return claimsPageCursor !== null
          ? base.gte("_creationTime", claimsPageCursor.creationTime)
          : base;
      })
      .order("asc")
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter(
        (q) =>
          claimsPageCursor === null ||
          timeIdTieBreakFilter(q, claimsPageCursor),
      )
      .take(limit + 1);
  } else if (claimsPageCursor === null) {
    rawClaims = await ctx.db
      .query("fileClaims")
      .withIndex("by_file")
      .order("asc")
      .take(limit + 1);
  } else {
    const fileIdCursor = claimsPageCursor.fileId;
    if (fileIdCursor === undefined)
      throw new ConvexError("Invalid file claims page cursor");
    const sameFile = await ctx.db
      .query("fileClaims")
      .withIndex("by_file", (q) =>
        q
          .eq("fileId", fileIdCursor)
          .gte("_creationTime", claimsPageCursor.creationTime),
      )
      .order("asc")
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => timeIdTieBreakFilter(q, claimsPageCursor))
      .take(limit + 1);
    if (sameFile.length > limit) {
      rawClaims = sameFile;
    } else {
      const remaining = limit - sameFile.length;
      const laterFiles = await ctx.db
        .query("fileClaims")
        .withIndex("by_file", (q) => q.gt("fileId", fileIdCursor))
        .order("asc")
        .take(remaining + 1);
      rawClaims = [...sameFile, ...laterFiles];
    }
  }
  const page = toLookaheadRowsPage(rawClaims, limit, (claim) =>
    encodeFileClaimsPageCursor(claim, scopeOrg === undefined),
  );
  if (page.nextCursor !== undefined) {
    delete cursorState.claimsDone;
    cursorState.claimsCursor = page.nextCursor;
  } else {
    cursorState.claimsDone = true;
    delete cursorState.claimsCursor;
  }
  acc.scannedClaims += page.rows.length;
  const rowsByFile = new Map<Id<"fileRecords">, Array<Doc<"fileClaims">>>();
  for (const claim of page.rows) {
    const group = rowsByFile.get(claim.fileId);
    if (group) group.push(claim);
    else rowsByFile.set(claim.fileId, [claim]);
  }
  for (const [fileId, filePageRows] of rowsByFile) {
    await processClaimGroup(ctx, acc, fileId, filePageRows);
  }
  return !page.truncated;
}
async function adoptLegacyClaim(
  ctx: Pick<MutationCtx, "db">,
  acc: ClaimsReconcileAccumulator,
  record: Doc<"fileRecords">,
  ownerType: string,
  ownerId: string,
): Promise<boolean> {
  if (!acc.fix) {
    const candidate: FileClaimLivenessTarget = {
      _id: record._id,
      fileId: record._id,
      ...(record.organizationId !== undefined
        ? { organizationId: record.organizationId }
        : {}),
      claimedByType: ownerType,
      claimedById: ownerId,
    };
    const alive = acc.isEntityAlive ? await acc.isEntityAlive(candidate) : true;
    if (alive) acc.detected.adoptable += 1;
    else {
      acc.detected.deadEntities += 1;
      acc.detected.recordsUpdated += 1;
    }
    return true;
  }
  const insertedId = await ctx.db.insert("fileClaims", {
    fileId: record._id,
    ...(record.organizationId !== undefined
      ? { organizationId: record.organizationId }
      : {}),
    claimedByType: ownerType,
    claimedById: ownerId,
    createdAt: Date.now(),
  });
  const inserted = await ctx.db.get("fileClaims", insertedId);
  if (!inserted) throw new ConvexError("Failed to adopt legacy file claim");
  const alive = acc.isEntityAlive ? await acc.isEntityAlive(inserted) : true;
  if (!alive) {
    await ctx.db.delete("fileClaims", insertedId);
    acc.detected.deadEntities += 1;
    acc.actionRemovedDeadEntities += 1;
    recordOrgChange(acc, record.organizationId, "removedDeadEntities");
    return false;
  }
  acc.detected.adoptable += 1;
  acc.actionAdopted += 1;
  recordOrgChange(acc, record.organizationId, "adopted");
  if (await syncRecordToClaims(ctx, record, [inserted])) {
    acc.detected.recordsUpdated += 1;
    acc.actionRecordsUpdated += 1;
    recordOrgChange(acc, record.organizationId, "recordsUpdated");
  }
  return true;
}
async function repairRecordProjection(
  ctx: Pick<MutationCtx, "db">,
  acc: ClaimsReconcileAccumulator,
  record: Doc<"fileRecords">,
): Promise<void> {
  const existingClaims = await tryLoadFileClaims(ctx, record._id);
  if (existingClaims === null || existingClaims.length > 0) return;
  const ownerType = record.claimedByType;
  const ownerId = record.claimedById;
  if (
    record.status === "claimed" &&
    ownerType !== undefined &&
    ownerId !== undefined
  ) {
    acc.scannedClaims += 1;
    if (await adoptLegacyClaim(ctx, acc, record, ownerType, ownerId)) return;
  }
  if (record.status === "claimed") {
    acc.detected.recordsUpdated += 1;
    if (acc.fix) {
      await ctx.db.patch("fileRecords", record._id, {
        status: "pending",
        claimedByType: undefined,
        claimedById: undefined,
      });
      acc.actionRecordsUpdated += 1;
      recordOrgChange(acc, record.organizationId, "recordsUpdated");
    }
  }
  if (record.status === "pending" && recordNeedsClaimProjection(record, [])) {
    acc.detected.recordsUpdated += 1;
    if (acc.fix && (await syncRecordToClaims(ctx, record, []))) {
      acc.actionRecordsUpdated += 1;
      recordOrgChange(acc, record.organizationId, "recordsUpdated");
    }
  }
}
async function scanRecordsPhase(
  ctx: Pick<MutationCtx, "db">,
  acc: ClaimsReconcileAccumulator,
  cursorState: FileClaimsCursorState,
  limit: number,
): Promise<{ recordsClaimedDone: boolean; recordsPendingDone: boolean }> {
  const scopeOrg = acc.scopeOrganizationId;
  let recordsClaimedDone =
    cursorState.recordsClaimedDone ?? cursorState.recordsDone === true;
  let recordsPendingDone =
    cursorState.recordsPendingDone ?? cursorState.recordsDone === true;
  cursorState.recordsClaimedCursor ??= cursorState.recordsCursor;
  delete cursorState.recordsCursor;
  delete cursorState.recordsDone;
  delete cursorState.recordsClaimedDone;
  delete cursorState.recordsPendingDone;
  for (const recordStatus of ["claimed", "pending"] as const) {
    const cursorKey =
      recordStatus === "claimed"
        ? "recordsClaimedCursor"
        : "recordsPendingCursor";
    const statusDone =
      recordStatus === "claimed" ? recordsClaimedDone : recordsPendingDone;
    if (statusDone) {
      if (recordStatus === "claimed") delete cursorState.recordsClaimedCursor;
      else delete cursorState.recordsPendingCursor;
      continue;
    }
    const rawRecordsCursor = cursorState[cursorKey];
    const recordsPageCursor =
      rawRecordsCursor !== undefined
        ? recordsCursorCodec.decode(rawRecordsCursor, {
            normalizeId: (id) => ctx.db.normalizeId("fileRecords", id),
          })
        : null;
    let rawRecords: Array<Doc<"fileRecords">>;
    if (scopeOrg !== undefined) {
      rawRecords = await ctx.db
        .query("fileRecords")
        .withIndex("by_org_status", (q) => {
          const base = q
            .eq("organizationId", scopeOrg)
            .eq("status", recordStatus);
          return recordsPageCursor !== null
            ? base.gte("_creationTime", recordsPageCursor.creationTime)
            : base;
        })
        .order("asc")
        // eslint-disable-next-line @convex-dev/no-filter-in-query
        .filter(
          (q) =>
            recordsPageCursor === null ||
            timeIdTieBreakFilter(q, recordsPageCursor),
        )
        .take(limit + 1);
    } else {
      rawRecords = await ctx.db
        .query("fileRecords")
        .withIndex("by_status", (q) => {
          const base = q.eq("status", recordStatus);
          return recordsPageCursor !== null
            ? base.gte("_creationTime", recordsPageCursor.creationTime)
            : base;
        })
        .order("asc")
        // eslint-disable-next-line @convex-dev/no-filter-in-query
        .filter(
          (q) =>
            recordsPageCursor === null ||
            timeIdTieBreakFilter(q, recordsPageCursor),
        )
        .take(limit + 1);
    }
    const page = toLookaheadRowsPage(rawRecords, limit, (record) =>
      recordsCursorCodec.encode(record),
    );
    if (page.nextCursor !== undefined) {
      if (recordStatus === "claimed") {
        cursorState.recordsClaimedCursor = page.nextCursor;
        delete cursorState.recordsClaimedDone;
      } else {
        cursorState.recordsPendingCursor = page.nextCursor;
        delete cursorState.recordsPendingDone;
      }
    } else if (recordStatus === "claimed") {
      cursorState.recordsClaimedDone = true;
      delete cursorState.recordsClaimedCursor;
    } else {
      cursorState.recordsPendingDone = true;
      delete cursorState.recordsPendingCursor;
    }
    if (recordStatus === "claimed") {
      recordsClaimedDone = page.nextCursor === undefined;
    } else {
      recordsPendingDone = page.nextCursor === undefined;
    }
    for (const record of page.rows) {
      await repairRecordProjection(ctx, acc, record);
    }
  }
  return { recordsClaimedDone, recordsPendingDone };
}

export async function reconcileFileClaims(
  ctx: Pick<MutationCtx, "db">,
  args: ReconcileFileClaimsArgs = {},
): Promise<ReconcileFileClaimsResult> {
  const fix = args.fix ?? true;
  const limit = resolveScanLimit(args.limit, MAX_FILE_CLAIMS_RECONCILE_LIMIT, {
    defaultLimit: DEFAULT_FILE_CLAIMS_RECONCILE_LIMIT,
  });
  const cursorState = decodeFileClaimsCursor(args.cursor);
  const acc: ClaimsReconcileAccumulator = {
    fix,
    ...(args.organizationId !== undefined
      ? { scopeOrganizationId: args.organizationId }
      : {}),
    ...(args.isEntityAlive !== undefined
      ? { isEntityAlive: args.isEntityAlive }
      : {}),
    actionAdopted: 0,
    actionRemovedOrphaned: 0,
    actionRemovedDeadEntities: 0,
    actionRemovedInvalid: 0,
    actionDeduped: 0,
    actionRecordsUpdated: 0,
    scannedClaims: 0,
    detected: {
      orphaned: 0,
      deadEntities: 0,
      invalid: 0,
      duplicates: 0,
      adoptable: 0,
      recordsUpdated: 0,
    },
    changesByOrg: new Map(),
  };
  let claimsDone = cursorState.claimsDone === true;
  if (!claimsDone) {
    claimsDone = await scanClaimsPhase(ctx, acc, cursorState, limit);
  } else {
    delete cursorState.claimsCursor;
  }
  const { recordsClaimedDone, recordsPendingDone } = await scanRecordsPhase(
    ctx,
    acc,
    cursorState,
    limit,
  );
  const recordsDone = recordsClaimedDone && recordsPendingDone;
  const result: ReconcileFileClaimsResult = {
    adopted: acc.actionAdopted,
    removedOrphaned: acc.actionRemovedOrphaned,
    removedDeadEntities: acc.actionRemovedDeadEntities,
    removedInvalid: acc.actionRemovedInvalid,
    deduped: acc.actionDeduped,
    recordsUpdated: acc.actionRecordsUpdated,
  };
  if (!claimsDone || !recordsDone) {
    result.truncated = true;
    if (claimsDone) {
      cursorState.claimsDone = true;
      delete cursorState.claimsCursor;
    }
    if (recordsDone) {
      cursorState.recordsClaimedDone = true;
      cursorState.recordsPendingDone = true;
      delete cursorState.recordsClaimedCursor;
      delete cursorState.recordsPendingCursor;
      delete cursorState.recordsCursor;
      delete cursorState.recordsDone;
    }
    result.nextCursor = encodeFileClaimsCursor(cursorState);
  }
  if (args.includeStats || !fix) {
    result.scannedClaims = acc.scannedClaims;
    result.detected = { ...acc.detected };
  }
  if (args.includeOrgBreakdown) {
    result.changesByOrg = [...acc.changesByOrg.entries()]
      .sort(([a], [b]) => compareStrings(a, b))
      .map(([, bucket]) => ({ ...bucket }));
  }
  return result;
}
