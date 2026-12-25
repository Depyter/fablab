// Files-gateway claims domain service: owns ref-counted entity claims
// (`fileClaims`) over gateway `fileRecords`, legacy claim adoption/projection,
// eligibility/ownership guards, release lifecycle, reconciliation, and
// resolver helpers. Convex callers keep importing ../claims.ts, which is a
// thin re-export shim over this module.
//
// Invariants:
// - At most one `fileClaims` row exists per (fileId, claimedByType, claimedById).
// - For non-flagged records, `fileRecords.status === "claimed"` iff at least
//   one live claim exists; legacy `claimedByType`/`claimedById` mirror the
//   oldest remaining claim for existing readers.
// - Releasing an entity's claim deletes only that entity's row; the record
//   becomes pending again only when the last claim is released.
// - Existing claimGatewayFileIds callers remain exclusive per record: a
//   different entity claiming an already-claimed record is rejected. Multiple
//   rows are still handled safely by release/reconcile (legacy/multi-holder
//   data and future non-exclusive callers).
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { assertBoundedRows } from "../../lib/boundedRows";
import { isFileEligible, moderationBypassEnabled } from "../moderationPolicy";

const MAX_FILE_CLAIMS_PER_FILE = 500;
const MAX_MATCHING_FILE_CLAIMS = 500;
const MAX_FILE_CLAIMS_PER_ENTITY = 1000;
const MAX_FILE_CLAIMS_PER_ORGANIZATION = 5000;
const MAX_FILE_RECORDS_PER_STORAGE = 200;
const FILE_RECORDS_FOR_STORAGE_LABEL = "File records for storage blob";

export interface ClaimGatewayFileIdsArgs {
  fileIds: Id<"fileRecords">[];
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

type ReadCtx = Pick<QueryCtx, "db" | "storage">;
type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type MutationDbCtx = Pick<MutationCtx, "db">;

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

function compareClaims(
  a: Pick<Doc<"fileClaims">, "_id" | "_creationTime" | "createdAt">,
  b: Pick<Doc<"fileClaims">, "_id" | "_creationTime" | "createdAt">,
): number {
  return (
    a.createdAt - b.createdAt ||
    a._creationTime - b._creationTime ||
    compareIds(a._id, b._id)
  );
}

interface TimeIdCursor {
  creationTime: number;
  id: string;
}

interface FileClaimsPageCursor extends TimeIdCursor {
  fileId?: string;
}

function decodeTimeIdCursor(raw: string, label: string): TimeIdCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConvexError(`Invalid ${label} cursor`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConvexError(`Invalid ${label} cursor`);
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.creationTime !== "number" ||
    !Number.isFinite(obj.creationTime) ||
    typeof obj.id !== "string"
  ) {
    throw new ConvexError(`Invalid ${label} cursor`);
  }
  return { creationTime: obj.creationTime, id: obj.id };
}

function encodeTimeIdCursor(row: {
  _creationTime: number;
  _id: string;
}): string {
  return JSON.stringify({
    creationTime: row._creationTime,
    id: row._id,
  });
}

function decodeFileClaimsPageCursor(raw: string): FileClaimsPageCursor {
  const cursor = decodeTimeIdCursor(raw, "file claims page");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConvexError("Invalid file claims page cursor");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConvexError("Invalid file claims page cursor");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.fileId !== undefined) {
    if (typeof obj.fileId !== "string") {
      throw new ConvexError("Invalid file claims page cursor");
    }
    return { ...cursor, fileId: obj.fileId };
  }
  return cursor;
}

function encodeFileClaimsPageCursor(
  claim: Doc<"fileClaims">,
  includeFileId: boolean,
): string {
  return JSON.stringify({
    ...(includeFileId ? { fileId: claim.fileId } : {}),
    creationTime: claim._creationTime,
    id: claim._id,
  });
}

function pickPrimaryClaim(
  claims: ReadonlyArray<Doc<"fileClaims">>,
): Doc<"fileClaims"> | null {
  let primary: Doc<"fileClaims"> | null = null;
  for (const claim of claims) {
    if (primary === null || compareClaims(claim, primary) < 0) {
      primary = claim;
    }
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

/**
 * List active claims for a file in deterministic order (oldest claim first:
 * createdAt, creation time, id). Returns a copy safe for callers to inspect.
 */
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

/**
 * List every claim held by one domain entity using the by_entity index,
 * ordered deterministically by file id then claim age/id.
 */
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
    (a, b) => compareIds(a.fileId, b.fileId) || compareClaims(a, b),
  );
}

export interface ListFileClaimsForOrganizationArgs {
  organizationId: Id<"organizations">;
}

/**
 * List claims tagged with an organization using the by_org index, ordered
 * deterministically by file id then claim age/id.
 */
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
    (a, b) => compareIds(a.fileId, b.fileId) || compareClaims(a, b),
  );
}

/**
 * Project the current claim rows onto the legacy `fileRecords` fields:
 * - claims remain -> status claimed with the oldest claim as legacy owner
 * - no claims and status claimed -> status pending with owner fields cleared
 * - flagged records are never resurrected or mutated
 * Returns true when a fileRecords patch was written.
 */
async function syncRecordToClaims(
  ctx: MutationDbCtx,
  record: Doc<"fileRecords">,
  claims: ReadonlyArray<Doc<"fileClaims">>,
): Promise<boolean> {
  if (record.status === "flagged" || record.moderationStatus === "flagged") {
    return false;
  }
  const primary = pickPrimaryClaim(claims);
  if (primary !== null) {
    const nextOrganizationId = record.organizationId ?? primary.organizationId;
    const needsPatch =
      record.status !== "claimed" ||
      record.claimedByType !== primary.claimedByType ||
      record.claimedById !== primary.claimedById ||
      (record.organizationId === undefined && nextOrganizationId !== undefined);
    if (!needsPatch) return false;
    await ctx.db.patch("fileRecords", record._id, {
      status: "claimed",
      claimedByType: primary.claimedByType,
      claimedById: primary.claimedById,
      ...(record.organizationId === undefined &&
      nextOrganizationId !== undefined
        ? { organizationId: nextOrganizationId }
        : {}),
    });
    return true;
  }
  if (record.status === "claimed") {
    await ctx.db.patch("fileRecords", record._id, {
      status: "pending",
      claimedByType: undefined,
      claimedById: undefined,
    });
    return true;
  }
  if (record.claimedByType !== undefined || record.claimedById !== undefined) {
    await ctx.db.patch("fileRecords", record._id, {
      claimedByType: undefined,
      claimedById: undefined,
    });
    return true;
  }
  return false;
}

/**
 * Claim tracked gateway files for a domain entity in the caller's
 * transaction. Returns claimed file metadata in deduped input order.
 *
 * Each successful claim is backed by a unique `fileClaims` row for
 * (fileId, claimedByType, claimedById). Re-claiming by the same entity is
 * idempotent and adopts legacy claimed records that predate claim rows.
 */
export async function claimGatewayFileIds(
  ctx: Pick<MutationCtx, "db">,
  args: ClaimGatewayFileIdsArgs,
): Promise<ClaimedGatewayFile[]> {
  const seen = new Set<Id<"fileRecords">>();
  const orderedFileIds: Id<"fileRecords">[] = [];
  for (const fileId of args.fileIds) {
    if (seen.has(fileId)) continue;
    seen.add(fileId);
    orderedFileIds.push(fileId);
  }

  const allowedUploaders = new Set(
    args.allowedUploaderProfileIds ?? [args.actorProfileId],
  );
  const bypass = moderationBypassEnabled();
  const claimed: ClaimedGatewayFile[] = [];

  for (const fileId of orderedFileIds) {
    const record = await ctx.db.get("fileRecords", fileId);
    if (!record) throw new ConvexError(`File not found: ${fileId}`);
    if (record.status === "flagged" || record.moderationStatus === "flagged") {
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

    if (record.organizationId !== undefined) {
      if (!args.organizationId) {
        throw new ConvexError(
          "Organization context required to claim this file",
        );
      }
      if (record.organizationId !== args.organizationId) {
        throw new ConvexError("File belongs to a different organization");
      }
    }

    const matchingClaims = await loadMatchingClaims(
      ctx,
      record._id,
      args.claimedByType,
      args.claimedById,
    );
    const existingClaims = await loadFileClaims(ctx, record._id);
    const legacySameClaim =
      record.status === "claimed" &&
      record.claimedByType === args.claimedByType &&
      record.claimedById === args.claimedById;

    // Idempotent re-claim by the same entity is allowed even when the actor
    // is a different authorized editor (e.g. another staff member editing an
    // event type that already references the image).
    if (matchingClaims.length > 0 || legacySameClaim) {
      const effectiveOrganizationId =
        record.organizationId ?? args.organizationId;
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
          if (duplicate._id !== primaryMatching._id) {
            await ctx.db.delete("fileClaims", duplicate._id);
          }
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
      claimed.push({
        fileId: record._id,
        storageId: record.storageId,
        mimeType: record.mimeType,
        originalName: record.originalName,
      });
      continue;
    }

    if (
      !args.actorIsPlatformAdmin &&
      !allowedUploaders.has(record.uploadedBy)
    ) {
      throw new ConvexError(
        "Unauthorized: you did not upload this file (you do not own this file).",
      );
    }

    // Preserve the existing exclusive-claim contract: one entity owns a
    // fileRecord; different-entity claims fail once claimed. Any existing
    // fileClaims row also blocks a different entity even if the legacy
    // projection drifted.
    if (record.status === "claimed" || existingClaims.length > 0) {
      throw new ConvexError("File has already been claimed by another record.");
    }

    const effectiveOrganizationId =
      record.organizationId ?? args.organizationId;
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

    claimed.push({
      fileId: record._id,
      storageId: record.storageId,
      mimeType: record.mimeType,
      originalName: record.originalName,
    });
  }

  return claimed;
}

async function toResolvedFileRef(
  ctx: ReadCtx,
  record: Doc<"fileRecords">,
): Promise<ResolvedFileRef | null> {
  if (record.status === "flagged" || record.moderationStatus === "flagged") {
    return null;
  }
  const eligible = isFileEligible(record);
  const url = eligible ? await ctx.storage.getUrl(record.storageId) : null;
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

/**
 * Resolve a gateway file record. Returns null when missing or flagged; for
 * an existing but ineligible record (pending/skipped without bypass), the
 * ref is returned with `url: null`.
 */
export async function resolveFileRef(
  ctx: ReadCtx,
  fileId: Id<"fileRecords">,
): Promise<ResolvedFileRef | null> {
  const record = await ctx.db.get("fileRecords", fileId);
  if (!record) return null;
  return toResolvedFileRef(ctx, record);
}

/**
 * Resolve a storage blob via its gateway record(s). Deterministic: prefers an
 * eligible record, otherwise the oldest non-flagged record; returns null when
 * no non-flagged record exists.
 */
export async function resolveFileRefForStorageId(
  ctx: ReadCtx,
  storageId: Id<"_storage">,
): Promise<ResolvedFileRef | null> {
  const records = assertBoundedRows(
    await ctx.db
      .query("fileRecords")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .take(MAX_FILE_RECORDS_PER_STORAGE + 1),
    MAX_FILE_RECORDS_PER_STORAGE,
    FILE_RECORDS_FOR_STORAGE_LABEL,
  );
  if (records.length === 0) return null;
  const sorted = [...records].sort(compareRecords);
  const nonFlagged = sorted.filter(
    (r) => r.status !== "flagged" && r.moderationStatus !== "flagged",
  );
  if (nonFlagged.length === 0) return null;
  const chosen = nonFlagged.find((r) => isFileEligible(r)) ?? nonFlagged[0];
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
    // Legacy claimed records without claim rows are released only through
    // their exact legacy owner fields. Tampered projections refuse.
    if (!legacyMatch) return false;
    const remaining = await loadFileClaims(ctx, record._id);
    await syncRecordToClaims(ctx, record, remaining);
    return true;
  }

  // Load all live claims before mutating so bound failures fail closed before
  // any delete. Legacy owner fields are a tamper-detection projection of the
  // oldest claim. When a requested matching row exists, allow release only if
  // the projection is absent, matches the requested holder, or matches another
  // live claim row (e.g. releasing a secondary holder while the primary
  // projection remains). A projection that matches no live claim row is
  // treated as tampered and refused.
  const liveClaims = await loadFileClaims(ctx, record._id);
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

/**
 * Release gateway file claims held by one domain entity so the files can be
 * re-claimed later. Deletes only matching `fileClaims` rows; legacy claimed
 * records without rows are released through their legacy owner fields.
 * The record returns to pending only when no other claims remain. Mismatched
 * claims are ignored. Idempotent and never deletes blobs (pending
 * retention/purge owns blob cleanup).
 */
export async function releaseGatewayFileClaims(
  ctx: Pick<MutationCtx, "db">,
  args: ReleaseGatewayFileClaimsArgs,
): Promise<number> {
  const seen = new Set<Id<"fileRecords">>();
  let released = 0;
  for (const fileId of args.fileIds) {
    if (seen.has(fileId)) continue;
    seen.add(fileId);
    const record = await ctx.db.get("fileRecords", fileId);
    if (!record) continue;
    if (
      await releaseMatchedClaim(
        ctx,
        record,
        args.claimedByType,
        args.claimedById,
      )
    ) {
      released += 1;
    }
  }
  return released;
}

/**
 * Storage-id variant of `releaseGatewayFileClaims`. Resolves every record
 * bound to each unique storage id (all matching records if duplicates exist)
 * and releases those held by the matching entity. Never deletes blobs.
 */
export async function releaseGatewayFileClaimsByStorageIds(
  ctx: Pick<MutationCtx, "db">,
  args: ReleaseGatewayFileClaimsByStorageIdsArgs,
): Promise<number> {
  const seen = new Set<Id<"_storage">>();
  const recordsByStorageId: Array<Array<Doc<"fileRecords">>> = [];
  // Resolve every blob's records before releasing anything so an over-bound
  // blob fails closed before any claim deletion.
  for (const storageId of args.storageIds) {
    if (seen.has(storageId)) continue;
    seen.add(storageId);
    const records = assertBoundedRows(
      await ctx.db
        .query("fileRecords")
        .withIndex("by_storage", (q) => q.eq("storageId", storageId))
        .take(MAX_FILE_RECORDS_PER_STORAGE + 1),
      MAX_FILE_RECORDS_PER_STORAGE,
      FILE_RECORDS_FOR_STORAGE_LABEL,
    );
    recordsByStorageId.push(records);
  }
  let released = 0;
  for (const records of recordsByStorageId) {
    for (const record of records) {
      if (
        await releaseMatchedClaim(
          ctx,
          record,
          args.claimedByType,
          args.claimedById,
        )
      ) {
        released += 1;
      }
    }
  }
  return released;
}

export interface ReleaseFileClaimsForEntityArgs {
  claimedByType: string;
  claimedById: string;
  organizationId?: Id<"organizations">;
}

/**
 * Release every claim held by one entity (optionally limited to claims tagged
 * with `organizationId`), returning the number of file records released.
 * Uses the by_entity index plus a by_status claimed scan for legacy claims
 * that predate fileClaims rows, and never deletes blobs. Idempotent.
 */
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
    ) {
      continue;
    }
    fileIds.add(row.fileId);
  }
  // Legacy claimed records without a matching fileClaims row still mirror
  // their owner in fileRecords fields. Scan claimed records in bounded
  // indexed keyset pages so this stays bounded instead of a global collect.
  const LEGACY_RECORD_PAGE_SIZE = 200;
  let legacyCursor: TimeIdCursor | null = null;
  for (;;) {
    const raw = await ctx.db
      .query("fileRecords")
      .withIndex("by_status", (q) => {
        const base = q.eq("status", "claimed");
        return legacyCursor !== null
          ? base.gte("_creationTime", legacyCursor.creationTime)
          : base;
      })
      .order("asc")
      // Keyset cursor tie-break skips same-key rows after the cursor;
      // the index range already seeks to the cursor key.
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) => {
        if (legacyCursor === null) return true;
        return q.or(
          q.gt(q.field("_creationTime"), legacyCursor.creationTime),
          q.and(
            q.eq(q.field("_creationTime"), legacyCursor.creationTime),
            q.gt(q.field("_id"), legacyCursor.id as Id<"fileRecords">),
          ),
        );
      })
      .take(LEGACY_RECORD_PAGE_SIZE + 1);
    const pageRows =
      raw.length > LEGACY_RECORD_PAGE_SIZE
        ? raw.slice(0, LEGACY_RECORD_PAGE_SIZE)
        : raw;
    for (const record of pageRows) {
      if (
        record.claimedByType !== args.claimedByType ||
        record.claimedById !== args.claimedById
      ) {
        continue;
      }
      if (
        args.organizationId !== undefined &&
        record.organizationId !== args.organizationId
      ) {
        continue;
      }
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
    if (raw.length <= LEGACY_RECORD_PAGE_SIZE) break;
    const last = pageRows[pageRows.length - 1];
    if (last === undefined) break;
    legacyCursor = {
      creationTime: last._creationTime,
      id: last._id,
    };
  }
  let released = 0;
  for (const fileId of [...fileIds].sort(compareIds)) {
    const record = await ctx.db.get("fileRecords", fileId);
    if (!record) continue;
    if (
      await releaseMatchedClaim(
        ctx,
        record,
        args.claimedByType,
        args.claimedById,
      )
    ) {
      released += 1;
    }
  }
  return released;
}

/**
 * Resolve multiple storage IDs in input order, omitting missing/flagged
 * records. Ineligible-but-existing records are included with `url: null`.
 */
export async function resolveFileRefsForStorageIds(
  ctx: ReadCtx,
  storageIds: Id<"_storage">[],
): Promise<ResolvedFileRef[]> {
  const refs: ResolvedFileRef[] = [];
  for (const storageId of storageIds) {
    const ref = await resolveFileRefForStorageId(ctx, storageId);
    if (ref !== null) refs.push(ref);
  }
  return refs;
}

export const DEFAULT_FILE_CLAIMS_RECONCILE_LIMIT = 500;
export const MAX_FILE_CLAIMS_RECONCILE_LIMIT = 500;

export type FileClaimEntityLiveness = (
  claim: Doc<"fileClaims">,
) => boolean | Promise<boolean>;

/** Detected (would-repair) claim drift counts, populated in dry-run/stats mode. */
export interface FileClaimsDetectedDrift {
  /** Claims whose fileRecord no longer exists. */
  orphaned: number;
  /** Claims whose entity liveness check returned false. */
  deadEntities: number;
  /** Claims whose fileRecord is flagged. */
  invalid: number;
  /** Duplicate claim rows that should be removed (oldest kept). */
  duplicates: number;
  /** Legacy claimed records with owner fields but no claim row. */
  adoptable: number;
  /** fileRecord projection patches needed to match surviving claims. */
  recordsUpdated: number;
}

export interface ReconcileFileClaimsArgs {
  /**
   * Optional caller-supplied liveness check (cross-domain entity existence).
   * Claims for entities reported dead are deleted and their record
   * projections repaired. Omit to perform structural reconciliation only.
   */
  isEntityAlive?: FileClaimEntityLiveness;
  /** Restrict scans and writes to claims/records tagged with this org. */
  organizationId?: Id<"organizations">;
  /** Per-page row cap in [1, MAX_FILE_CLAIMS_RECONCILE_LIMIT] (default 500). */
  limit?: number;
  /** Opaque continuation cursor from a previous result's `nextCursor`. */
  cursor?: string;
  /** Repair drift when true (default); false inspects without writing. */
  fix?: boolean;
  /** Populate `scannedClaims`/`detected` even in fix mode. */
  includeStats?: boolean;
  /** Attribute applied changes to per-org buckets in `changesByOrg`. */
  includeOrgBreakdown?: boolean;
}

/** Applied claim-reconciliation changes attributed to one organization. */
export interface FileClaimsOrganizationChanges {
  /** Owning organization; absent for unscoped claims/records. */
  organizationId?: Id<"organizations">;
  adopted: number;
  removedOrphaned: number;
  removedDeadEntities: number;
  removedInvalid: number;
  deduped: number;
  recordsUpdated: number;
}

export interface ReconcileFileClaimsResult {
  /** Legacy claimed records backfilled with a fileClaims row. */
  adopted: number;
  /** Rows deleted because the referenced fileRecord no longer exists. */
  removedOrphaned: number;
  /** Rows deleted because `isEntityAlive` returned false. */
  removedDeadEntities: number;
  /** Rows deleted because the fileRecord is flagged. */
  removedInvalid: number;
  /** Duplicate rows removed, keeping the oldest row per (file, entity). */
  deduped: number;
  /** fileRecords rows patched to restore claim projection consistency. */
  recordsUpdated: number;
  /** True when more claims or claimed/pending records exist past `limit`. */
  truncated?: boolean;
  /** Opaque continuation cursor when `truncated` is true. */
  nextCursor?: string;
  /** Claim rows (including adopted legacies) inspected in this chunk. */
  scannedClaims?: number;
  /** Detected drift counts for this chunk (populated in dry-run/stats mode). */
  detected?: FileClaimsDetectedDrift;
  /** Applied changes grouped by owning org (populated on request). */
  changesByOrg?: Array<FileClaimsOrganizationChanges>;
}

interface FileClaimsCursorState {
  claimsCursor?: string;
  /** Legacy single records cursor (the claimed-status scan); still decoded. */
  recordsCursor?: string;
  recordsClaimedCursor?: string;
  recordsPendingCursor?: string;
  claimsDone?: boolean;
  /** Legacy records-done flag (both status scans); still decoded. */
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

function resolveFileClaimsReconcileLimit(limit: number | undefined): number {
  const resolved = limit ?? DEFAULT_FILE_CLAIMS_RECONCILE_LIMIT;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    resolved > MAX_FILE_CLAIMS_RECONCILE_LIMIT
  ) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_FILE_CLAIMS_RECONCILE_LIMIT}]`,
    );
  }
  return resolved;
}

function decodeFileClaimsCursor(
  raw: string | undefined,
): FileClaimsCursorState {
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConvexError("Invalid file claims reconciliation cursor");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConvexError("Invalid file claims reconciliation cursor");
  }
  const obj = parsed as Record<string, unknown>;
  const state: FileClaimsCursorState = {};
  if (obj.claimsCursor !== undefined) {
    if (typeof obj.claimsCursor !== "string") {
      throw new ConvexError("Invalid file claims reconciliation cursor");
    }
    state.claimsCursor = obj.claimsCursor;
  }
  if (obj.recordsCursor !== undefined) {
    if (typeof obj.recordsCursor !== "string") {
      throw new ConvexError("Invalid file claims reconciliation cursor");
    }
    state.recordsCursor = obj.recordsCursor;
  }
  if (obj.claimsDone !== undefined) {
    if (typeof obj.claimsDone !== "boolean") {
      throw new ConvexError("Invalid file claims reconciliation cursor");
    }
    state.claimsDone = obj.claimsDone;
  }
  if (obj.recordsDone !== undefined) {
    if (typeof obj.recordsDone !== "boolean") {
      throw new ConvexError("Invalid file claims reconciliation cursor");
    }
    state.recordsDone = obj.recordsDone;
  }
  for (const key of ["recordsClaimedCursor", "recordsPendingCursor"] as const) {
    if (obj[key] !== undefined) {
      if (typeof obj[key] !== "string") {
        throw new ConvexError("Invalid file claims reconciliation cursor");
      }
      state[key] = obj[key];
    }
  }
  for (const key of ["recordsClaimedDone", "recordsPendingDone"] as const) {
    if (obj[key] !== undefined) {
      if (typeof obj[key] !== "boolean") {
        throw new ConvexError("Invalid file claims reconciliation cursor");
      }
      state[key] = obj[key];
    }
  }
  return state;
}

function encodeFileClaimsCursor(state: FileClaimsCursorState): string {
  const out: Record<string, string | boolean> = {};
  if (state.claimsCursor !== undefined) out.claimsCursor = state.claimsCursor;
  if (state.recordsCursor !== undefined) {
    out.recordsCursor = state.recordsCursor;
  }
  if (state.recordsClaimedCursor !== undefined) {
    out.recordsClaimedCursor = state.recordsClaimedCursor;
  }
  if (state.recordsPendingCursor !== undefined) {
    out.recordsPendingCursor = state.recordsPendingCursor;
  }
  if (state.claimsDone !== undefined) out.claimsDone = state.claimsDone;
  if (state.recordsDone !== undefined) out.recordsDone = state.recordsDone;
  if (state.recordsClaimedDone !== undefined) {
    out.recordsClaimedDone = state.recordsClaimedDone;
  }
  if (state.recordsPendingDone !== undefined) {
    out.recordsPendingDone = state.recordsPendingDone;
  }
  return JSON.stringify(out);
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
  if (record.status === "flagged" || record.moderationStatus === "flagged") {
    return false;
  }
  const primary = pickPrimaryClaim(claims);
  if (primary !== null) {
    const nextOrganizationId = record.organizationId ?? primary.organizationId;
    return (
      record.status !== "claimed" ||
      record.claimedByType !== primary.claimedByType ||
      record.claimedById !== primary.claimedById ||
      (record.organizationId === undefined && nextOrganizationId !== undefined)
    );
  }
  if (record.status === "claimed") return true;
  return record.claimedByType !== undefined || record.claimedById !== undefined;
}

/**
 * Reconcile ref-counted file claims against fileRecords with bounded,
 * paginated scans:
 * - deduplicates identical (fileId, entity) claim rows keeping the oldest
 * - removes claim rows whose fileRecord is gone or flagged
 * - optionally removes claim rows whose entity is dead via `isEntityAlive`
 * - adopts legacy claimed records that have no claim row
 * - repairs fileRecords status/legacy owner fields from surviving claims
 *   (resets claimed records that have neither a claim row nor legacy owner
 *   metadata back to pending, and clears stale legacy owner fields on
 *   pending records that have no claim rows)
 *
 * With `organizationId`, only claims/records tagged with that organization
 * are scanned, deduped, released, or projected. With `fix: false`, scans and
 * reports detected drift without writing. Returns `truncated`/`nextCursor`
 * when either table has another page.
 *
 * Idempotent: a second run with stable inputs changes nothing.
 */
export async function reconcileFileClaims(
  ctx: Pick<MutationCtx, "db">,
  args: ReconcileFileClaimsArgs = {},
): Promise<ReconcileFileClaimsResult> {
  const fix = args.fix ?? true;
  const limit = resolveFileClaimsReconcileLimit(args.limit);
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
  const scopeOrg = acc.scopeOrganizationId;
  let claimsDone = cursorState.claimsDone === true;

  if (!claimsDone) {
    const claimsPageCursor =
      cursorState.claimsCursor !== undefined
        ? decodeFileClaimsPageCursor(cursorState.claimsCursor)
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
        // Keyset cursor tie-break skips same-key rows after the cursor;
        // the index range already seeks to the cursor key.
        // eslint-disable-next-line @convex-dev/no-filter-in-query
        .filter((q) => {
          if (claimsPageCursor === null) return true;
          return q.or(
            q.gt(q.field("_creationTime"), claimsPageCursor.creationTime),
            q.and(
              q.eq(q.field("_creationTime"), claimsPageCursor.creationTime),
              q.gt(q.field("_id"), claimsPageCursor.id as Id<"fileClaims">),
            ),
          );
        })
        .take(limit + 1);
    } else {
      const fileIdCursor = claimsPageCursor?.fileId;
      if (claimsPageCursor !== null && fileIdCursor === undefined) {
        throw new ConvexError("Invalid file claims page cursor");
      }
      if (fileIdCursor === undefined) {
        rawClaims = await ctx.db
          .query("fileClaims")
          .withIndex("by_file")
          .order("asc")
          .take(limit + 1);
      } else if (claimsPageCursor === null) {
        rawClaims = await ctx.db
          .query("fileClaims")
          .withIndex("by_file")
          .order("asc")
          .take(limit + 1);
      } else {
        // Resume strictly within the cursor file from its creation-time
        // boundary (equality on fileId avoids re-scanning earlier same-file
        // prefix rows), then continue into subsequent files with gt.
        const sameFile = await ctx.db
          .query("fileClaims")
          .withIndex("by_file", (q) =>
            q
              .eq("fileId", fileIdCursor as Id<"fileRecords">)
              .gte("_creationTime", claimsPageCursor.creationTime),
          )
          .order("asc")
          // Keyset cursor tie-break skips same-time rows at/before cursor id.
          // eslint-disable-next-line @convex-dev/no-filter-in-query
          .filter((q) =>
            q.or(
              q.gt(q.field("_creationTime"), claimsPageCursor.creationTime),
              q.and(
                q.eq(q.field("_creationTime"), claimsPageCursor.creationTime),
                q.gt(q.field("_id"), claimsPageCursor.id as Id<"fileClaims">),
              ),
            ),
          )
          .take(limit + 1);
        if (sameFile.length > limit) {
          rawClaims = sameFile;
        } else {
          const remaining = limit - sameFile.length;
          const laterFiles = await ctx.db
            .query("fileClaims")
            .withIndex("by_file", (q) =>
              q.gt("fileId", fileIdCursor as Id<"fileRecords">),
            )
            .order("asc")
            .take(remaining + 1);
          rawClaims = [...sameFile, ...laterFiles];
        }
      }
    }
    const claimsTruncated = rawClaims.length > limit;
    const pageRows = claimsTruncated ? rawClaims.slice(0, limit) : rawClaims;
    const lastClaim = pageRows[pageRows.length - 1];
    if (claimsTruncated && lastClaim !== undefined) {
      claimsDone = false;
      delete cursorState.claimsDone;
      cursorState.claimsCursor = encodeFileClaimsPageCursor(
        lastClaim,
        scopeOrg === undefined,
      );
    } else {
      claimsDone = true;
      cursorState.claimsDone = true;
      delete cursorState.claimsCursor;
    }
    acc.scannedClaims += pageRows.length;

    const rowsByFile = new Map<Id<"fileRecords">, Array<Doc<"fileClaims">>>();
    for (const claim of pageRows) {
      const group = rowsByFile.get(claim.fileId);
      if (group) group.push(claim);
      else rowsByFile.set(claim.fileId, [claim]);
    }

    for (const [fileId, filePageRows] of rowsByFile) {
      const allClaims = await loadFileClaims(ctx, fileId);
      const record = await ctx.db.get("fileRecords", fileId);
      const scopedClaims =
        scopeOrg !== undefined
          ? allClaims.filter((claim) => claim.organizationId === scopeOrg)
          : allClaims;
      const primaryByKey = new Map<string, Id<"fileClaims">>();
      const grouped = new Map<string, Array<Doc<"fileClaims">>>();
      for (const claim of scopedClaims) {
        const key = claimEntityKey(claim);
        const group = grouped.get(key);
        if (group) group.push(claim);
        else grouped.set(key, [claim]);
      }
      for (const [key, group] of grouped) {
        const sorted = [...group].sort(compareClaims);
        const primary = sorted[0];
        if (primary) primaryByKey.set(key, primary._id);
      }

      const deletedClaimIds = new Set<Id<"fileClaims">>();
      for (const claim of filePageRows) {
        const primaryId = primaryByKey.get(claimEntityKey(claim));
        if (primaryId !== undefined && primaryId !== claim._id) {
          acc.detected.duplicates += 1;
          if (fix) {
            await ctx.db.delete("fileClaims", claim._id);
            acc.actionDeduped += 1;
            recordOrgChange(
              acc,
              claim.organizationId ?? record?.organizationId,
              "deduped",
            );
          }
          deletedClaimIds.add(claim._id);
        }
      }
      const livePageRows = filePageRows.filter(
        (claim) => !deletedClaimIds.has(claim._id),
      );
      if (!record) {
        for (const claim of livePageRows) {
          acc.detected.orphaned += 1;
          if (fix) {
            await ctx.db.delete("fileClaims", claim._id);
            acc.actionRemovedOrphaned += 1;
            recordOrgChange(acc, claim.organizationId, "removedOrphaned");
          }
          deletedClaimIds.add(claim._id);
        }
        continue;
      }
      if (
        record.status === "flagged" ||
        record.moderationStatus === "flagged"
      ) {
        for (const claim of livePageRows) {
          acc.detected.invalid += 1;
          if (fix) {
            await ctx.db.delete("fileClaims", claim._id);
            acc.actionRemovedInvalid += 1;
            recordOrgChange(
              acc,
              claim.organizationId ?? record.organizationId,
              "removedInvalid",
            );
          }
          deletedClaimIds.add(claim._id);
        }
        continue;
      }
      for (const claim of livePageRows) {
        const alive = acc.isEntityAlive ? await acc.isEntityAlive(claim) : true;
        if (!alive) {
          acc.detected.deadEntities += 1;
          if (fix) {
            await ctx.db.delete("fileClaims", claim._id);
            acc.actionRemovedDeadEntities += 1;
            recordOrgChange(
              acc,
              claim.organizationId ?? record.organizationId,
              "removedDeadEntities",
            );
          }
          deletedClaimIds.add(claim._id);
        }
      }

      const canPatchRecord =
        scopeOrg === undefined || record.organizationId === scopeOrg;
      if (!canPatchRecord) continue;
      const survivingClaims = allClaims.filter(
        (claim) => !deletedClaimIds.has(claim._id),
      );
      if (!recordNeedsClaimProjection(record, survivingClaims)) continue;
      acc.detected.recordsUpdated += 1;
      if (fix) {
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
  } else {
    delete cursorState.claimsCursor;
  }

  // Records phase: claimed records first (legacy adoption / reset to
  // pending), then pending records carrying stale legacy owner fields with
  // no claim rows (projection repair). Each status scan is an independent
  // bounded keyset page, so one call reads at most one page per status.
  // Legacy cursors stored one records cursor/done flag for the claimed
  // scan; migrate them onto the claimed-status fields.
  let recordsClaimedDone =
    cursorState.recordsClaimedDone ?? cursorState.recordsDone === true;
  let recordsPendingDone =
    cursorState.recordsPendingDone ?? cursorState.recordsDone === true;
  if (
    cursorState.recordsClaimedCursor === undefined &&
    cursorState.recordsCursor !== undefined
  ) {
    cursorState.recordsClaimedCursor = cursorState.recordsCursor;
  }
  delete cursorState.recordsCursor;
  delete cursorState.recordsDone;
  delete cursorState.recordsClaimedDone;
  delete cursorState.recordsPendingDone;

  for (const recordStatus of ["claimed", "pending"] as const) {
    const cursorKey =
      recordStatus === "claimed"
        ? "recordsClaimedCursor"
        : "recordsPendingCursor";
    const doneKey =
      recordStatus === "claimed" ? "recordsClaimedDone" : "recordsPendingDone";
    const statusDone =
      recordStatus === "claimed" ? recordsClaimedDone : recordsPendingDone;
    if (statusDone) {
      delete cursorState[cursorKey];
      continue;
    }
    const rawRecordsCursor = cursorState[cursorKey];
    const recordsPageCursor =
      rawRecordsCursor !== undefined
        ? decodeTimeIdCursor(rawRecordsCursor, "file claims records")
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
        // Keyset cursor tie-break skips same-key rows after the cursor;
        // the index range already seeks to the cursor key.
        // eslint-disable-next-line @convex-dev/no-filter-in-query
        .filter((q) => {
          if (recordsPageCursor === null) return true;
          return q.or(
            q.gt(q.field("_creationTime"), recordsPageCursor.creationTime),
            q.and(
              q.eq(q.field("_creationTime"), recordsPageCursor.creationTime),
              q.gt(q.field("_id"), recordsPageCursor.id as Id<"fileRecords">),
            ),
          );
        })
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
        // Keyset cursor tie-break skips same-key rows after the cursor;
        // the index range already seeks to the cursor key.
        // eslint-disable-next-line @convex-dev/no-filter-in-query
        .filter((q) => {
          if (recordsPageCursor === null) return true;
          return q.or(
            q.gt(q.field("_creationTime"), recordsPageCursor.creationTime),
            q.and(
              q.eq(q.field("_creationTime"), recordsPageCursor.creationTime),
              q.gt(q.field("_id"), recordsPageCursor.id as Id<"fileRecords">),
            ),
          );
        })
        .take(limit + 1);
    }
    const recordsTruncated = rawRecords.length > limit;
    const pageRows = recordsTruncated ? rawRecords.slice(0, limit) : rawRecords;
    const lastRecord = pageRows[pageRows.length - 1];
    if (recordsTruncated && lastRecord !== undefined) {
      if (recordStatus === "claimed") recordsClaimedDone = false;
      else recordsPendingDone = false;
      delete cursorState[doneKey];
      cursorState[cursorKey] = encodeTimeIdCursor(lastRecord);
    } else {
      if (recordStatus === "claimed") recordsClaimedDone = true;
      else recordsPendingDone = true;
      cursorState[doneKey] = true;
      delete cursorState[cursorKey];
    }
    for (const record of pageRows) {
      const existingClaims = await loadFileClaims(ctx, record._id);
      if (existingClaims.length > 0) continue;
      const ownerType = record.claimedByType;
      const ownerId = record.claimedById;
      if (
        record.status === "claimed" &&
        ownerType !== undefined &&
        ownerId !== undefined
      ) {
        acc.scannedClaims += 1;
        if (fix) {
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
          if (!inserted) {
            throw new Error("Failed to adopt legacy file claim");
          }
          const alive = acc.isEntityAlive
            ? await acc.isEntityAlive(inserted)
            : true;
          if (alive) {
            acc.detected.adoptable += 1;
            acc.actionAdopted += 1;
            recordOrgChange(acc, record.organizationId, "adopted");
            const patched = await syncRecordToClaims(ctx, record, [inserted]);
            if (patched) {
              acc.detected.recordsUpdated += 1;
              acc.actionRecordsUpdated += 1;
              recordOrgChange(acc, record.organizationId, "recordsUpdated");
            }
            continue;
          }
          await ctx.db.delete("fileClaims", insertedId);
          acc.detected.deadEntities += 1;
          acc.actionRemovedDeadEntities += 1;
          recordOrgChange(acc, record.organizationId, "removedDeadEntities");
        } else {
          const candidate = {
            _id: record._id as unknown as Id<"fileClaims">,
            _creationTime: record._creationTime,
            fileId: record._id,
            ...(record.organizationId !== undefined
              ? { organizationId: record.organizationId }
              : {}),
            claimedByType: ownerType,
            claimedById: ownerId,
            createdAt: Date.now(),
          } as Doc<"fileClaims">;
          const alive = acc.isEntityAlive
            ? await acc.isEntityAlive(candidate)
            : true;
          if (alive) {
            acc.detected.adoptable += 1;
          } else {
            acc.detected.deadEntities += 1;
            acc.detected.recordsUpdated += 1;
          }
          continue;
        }
      }
      if (record.status === "claimed") {
        acc.detected.recordsUpdated += 1;
        if (fix) {
          await ctx.db.patch("fileRecords", record._id, {
            status: "pending",
            claimedByType: undefined,
            claimedById: undefined,
          });
          acc.actionRecordsUpdated += 1;
          recordOrgChange(acc, record.organizationId, "recordsUpdated");
        }
      }
      if (
        record.status === "pending" &&
        recordNeedsClaimProjection(record, [])
      ) {
        // Pending records normally carry no legacy owner fields. A stale
        // projection here has no claim rows (records with rows were synced
        // to claimed in the claims phase above), so clear the projection
        // in place instead of resurrecting or adopting a claim. Flagged
        // records never reach here: recordNeedsClaimProjection is false
        // for them and syncRecordToClaims refuses to mutate them.
        acc.detected.recordsUpdated += 1;
        if (fix) {
          const patched = await syncRecordToClaims(ctx, record, []);
          if (patched) {
            acc.actionRecordsUpdated += 1;
            recordOrgChange(acc, record.organizationId, "recordsUpdated");
          }
        }
      }
    }
  }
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
      .sort(([a], [b]) => compareIds(a, b))
      .map(([, bucket]) => ({ ...bucket }));
  }
  return result;
}

/**
 * Alias for `reconcileFileClaims` emphasizing orphaned/dead-entity cleanup.
 */
export async function reconcileOrphanedClaims(
  ctx: Pick<MutationCtx, "db">,
  args: ReconcileFileClaimsArgs = {},
): Promise<ReconcileFileClaimsResult> {
  return await reconcileFileClaims(ctx, args);
}
