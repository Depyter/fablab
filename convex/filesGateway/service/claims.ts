// Ref-counted fileClaims lifecycle and release (fileClaims is the source of truth).
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { assertBoundedRows } from "../../lib/boundedRows";
import { compareStrings } from "../../lib/invariants";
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
