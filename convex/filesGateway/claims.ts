// Shared files-gateway claim/resolve contract used by rebuilt modules.
// Claims are transactional and fail closed on pending/flagged/ineligible
// files; resolution never leaks flagged records and only returns storage URLs
// when gateway eligibility rules allow it.
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { isFileEligible, moderationBypassEnabled } from "./moderationPolicy";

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

/**
 * Claim tracked gateway files for a domain entity in the caller's
 * transaction. Returns claimed file metadata in deduped input order.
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

    // Idempotent re-claim by the same entity is allowed even when the actor
    // is a different authorized editor (e.g. another staff member editing an
    // event type that already references the image).
    if (record.status === "claimed") {
      const sameClaim =
        record.claimedByType === args.claimedByType &&
        record.claimedById === args.claimedById;
      if (sameClaim) {
        if (record.organizationId === undefined && args.organizationId) {
          await ctx.db.patch("fileRecords", record._id, {
            organizationId: args.organizationId,
          });
        }
        claimed.push({
          fileId: record._id,
          storageId: record.storageId,
          mimeType: record.mimeType,
          originalName: record.originalName,
        });
        continue;
      }
    }

    if (
      !args.actorIsPlatformAdmin &&
      !allowedUploaders.has(record.uploadedBy)
    ) {
      throw new ConvexError(
        "Unauthorized: you did not upload this file (you do not own this file).",
      );
    }

    if (record.status === "claimed") {
      throw new ConvexError("File has already been claimed by another record.");
    }
    await ctx.db.patch("fileRecords", record._id, {
      status: "claimed",
      claimedByType: args.claimedByType,
      claimedById: args.claimedById,
      ...(record.organizationId === undefined && args.organizationId
        ? { organizationId: args.organizationId }
        : {}),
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
  const records = await ctx.db
    .query("fileRecords")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .collect();
  if (records.length === 0) return null;
  const sorted = [...records].sort(compareRecords);
  const nonFlagged = sorted.filter(
    (r) => r.status !== "flagged" && r.moderationStatus !== "flagged",
  );
  if (nonFlagged.length === 0) return null;
  const chosen = nonFlagged.find((r) => isFileEligible(r)) ?? nonFlagged[0];
  if (!chosen) return null;
  return toResolvedFileRef(ctx, chosen);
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
  if (
    record.status !== "claimed" ||
    record.claimedByType !== claimedByType ||
    record.claimedById !== claimedById
  ) {
    return false;
  }
  await ctx.db.patch("fileRecords", record._id, {
    status: "pending",
    claimedByType: undefined,
    claimedById: undefined,
  });
  return true;
}

/**
 * Release gateway file claims held by one domain entity so the files can be
 * re-claimed later. Only records currently claimed by the matching entity are
 * touched; mismatched claims are ignored. Idempotent and never deletes blobs
 * (pending retention/purge owns blob cleanup).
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
  let released = 0;
  for (const storageId of args.storageIds) {
    if (seen.has(storageId)) continue;
    seen.add(storageId);
    const records = await ctx.db
      .query("fileRecords")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .collect();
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
