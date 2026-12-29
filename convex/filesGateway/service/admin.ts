// Files-gateway staff moderation domain service: owns fileRecords table
// reads/writes and business rules for the admin moderation queue (staff
// visibility, candidate scans, filters, ordering, DTO projection, retry
// state transitions, scheduling, and audit). Convex endpoints in ../admin.ts
// stay thin authz/args wrappers over these functions.
//
// Visibility: files tagged with the staff organization, plus untagged
// (pre-claim) uploads by active, unsuspended members whose DEFAULT active
// organization (oldest active membership in an active org, mirroring authz)
// is the staff organization. Platform admins follow the same uploader
// default-org rule for untagged uploads (no foreign-org bypass). Untagged
// uploads whose uploader belongs to multiple orgs are therefore not visible
// to staff of a non-default org. Files tagged with another organization are
// never visible.
//
// Uploader suspension/default-org/name lookups route through the identity
// domain service API; this service owns only files-gateway table access.
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import {
  enqueueFileModerationTask,
  getModerationTask,
} from "../../content/service";
import {
  getProfileById,
  getProfileDisplayName,
  isProfileSuspendedProfile,
  resolveDefaultOrganizationMembershipForProfile,
} from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import { isModerationLeaseActive } from "../../lib/moderationState";
import { getFileRecordById } from "./files";

export { getFileRecordById };

const MAX_LIST_LIMIT = 100;
const CANDIDATE_SCAN_LIMIT = 300;
const DEFAULT_INBOX_FILES_SCAN_LIMIT = 200;
const MAX_INBOX_FILES_SCAN_LIMIT = 200;
const DEFAULT_INBOX_FLAGGED_RECENT_LIMIT = 10;
const MAX_INBOX_FLAGGED_RECENT_LIMIT = 200;

function resolveInboxFilesProjectionLimit(
  value: number | undefined,
  fallback: number,
  field: string,
  max: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > max) {
    throw new ConvexError(`${field} must be an integer in [1, ${max}]`);
  }
  return resolved;
}

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type RetryCtx = MutationCtx;

/** File record status filter accepted by the moderation queue. */
export type FileRecordStatus = Doc<"fileRecords">["status"];

/** Moderation status filter accepted by the moderation queue. */
export type FileRecordModerationStatus = Doc<"fileRecords">["moderationStatus"];

/** Privacy-safe row returned by `listModeratableFiles` (never storage ids). */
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
  actorIsPlatformAdmin: boolean;
  record: Doc<"fileRecords">;
}

/**
 * True when staff of `organizationId` may see `record` in the moderation
 * queue. Org-tagged records are visible only to their own organization.
 * Untagged pre-claim uploads are hidden when the uploader profile is missing
 * or currently suspended, and visible only to staff of the uploader's default
 * active organization (platform admins included; no foreign-org bypass).
 */
export async function canStaffSeeRecord(
  ctx: DbCtx,
  args: StaffRecordVisibilityArgs,
): Promise<boolean> {
  const { organizationId, record } = args;
  if (record.organizationId !== undefined) {
    return record.organizationId === organizationId;
  }
  // Untagged pre-claim uploads: visible to staff of the uploader's org,
  // but never when the uploader's profile is currently suspended (an
  // expired ban lifts via isProfileSuspendedProfile). Missing profile = hidden.
  const uploader = await getProfileById(ctx, record.uploadedBy);
  if (!uploader || isProfileSuspendedProfile(uploader)) {
    return false;
  }
  // Untagged upload visibility is pinned to the uploader's default active
  // organization so staff of one org cannot browse another org's untagged
  // uploads merely because the uploader is also a member there. Platform
  // admins are scoped identically for untagged records.
  const defaultMembership =
    await resolveDefaultOrganizationMembershipForProfile(
      ctx,
      record.uploadedBy,
    );
  return defaultMembership?.organization._id === organizationId;
}

export interface ListModeratableFilesArgs {
  organizationId: Id<"organizations">;
  actorIsPlatformAdmin: boolean;
  moderationStatus?: FileRecordModerationStatus;
  status?: FileRecordStatus;
  limit?: number;
}

/**
 * List files visible to staff of an organization for moderation.
 *
 * Combines the org-indexed scan and status-indexed scans (bounded to 300
 * candidate rows each), applies the moderation/status filters and staff
 * visibility rules, sorts newest first with deterministic id tie-break, and
 * returns at most `limit` (default 50, validated in [1, 100]) privacy-safe
 * DTO rows that never include storage ids.
 */
export async function listModeratableFiles(
  ctx: DbCtx,
  args: ListModeratableFilesArgs,
): Promise<ModeratableFileRow[]> {
  const limit = args.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new ConvexError(`limit must be an integer in [1, ${MAX_LIST_LIMIT}]`);
  }

  // Candidate scan: the org index covers claimed/tagged files; the status
  // index surfaces untagged pre-claim uploads. Post-filtering enforces
  // organization visibility and both status dimensions.
  const byId = new Map<Id<"fileRecords">, Doc<"fileRecords">>();
  const addAll = (rows: Array<Doc<"fileRecords">>) => {
    for (const row of rows) byId.set(row._id, row);
  };
  addAll(
    await ctx.db
      .query("fileRecords")
      .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
      .order("desc")
      .take(CANDIDATE_SCAN_LIMIT),
  );
  const statuses: Array<Doc<"fileRecords">["status"]> =
    args.status !== undefined
      ? [args.status]
      : ["pending", "claimed", "flagged"];
  for (const status of statuses) {
    addAll(
      await ctx.db
        .query("fileRecords")
        .withIndex("by_status", (q) => q.eq("status", status))
        .order("desc")
        .take(CANDIDATE_SCAN_LIMIT),
    );
  }

  const visible: Array<Doc<"fileRecords">> = [];
  for (const record of byId.values()) {
    if (
      args.moderationStatus !== undefined &&
      record.moderationStatus !== args.moderationStatus
    ) {
      continue;
    }
    if (args.status !== undefined && record.status !== args.status) {
      continue;
    }
    if (
      !(await canStaffSeeRecord(ctx, {
        organizationId: args.organizationId,
        actorIsPlatformAdmin: args.actorIsPlatformAdmin,
        record,
      }))
    ) {
      continue;
    }
    visible.push(record);
  }
  visible.sort(
    (a, b) =>
      b._creationTime - a._creationTime ||
      (a._id < b._id ? 1 : a._id > b._id ? -1 : 0),
  );

  const uploaderNames = new Map<Id<"userProfile">, string>();
  const out: ModeratableFileRow[] = [];
  for (const record of visible.slice(0, limit)) {
    let uploadedByName = uploaderNames.get(record.uploadedBy);
    if (uploadedByName === undefined) {
      uploadedByName = await getProfileDisplayName(
        ctx,
        record.uploadedBy,
        "Unknown uploader",
      );
      uploaderNames.set(record.uploadedBy, uploadedByName);
    }
    out.push({
      fileId: record._id,
      originalName: record.originalName,
      mimeType: record.mimeType,
      status: record.status,
      moderationStatus: record.moderationStatus,
      moderationCategories: record.moderationCategories ?? null,
      uploadedByName,
      organizationId: record.organizationId ?? null,
      createdAt: record._creationTime,
    });
  }
  return out;
}

/** Privacy-safe flagged upload row projected for the staff inbox. */
export interface StaffInboxFlaggedFileDto {
  fileId: Id<"fileRecords">;
  originalName: string;
  mimeType: string;
  uploadedByName: string;
  createdAt: number;
}

/** Arguments for the bounded staff-inbox files-attention projection. */
export interface GetStaffInboxFilesAttentionProjectionArgs {
  organizationId: Id<"organizations">;
  actorIsPlatformAdmin: boolean;
  /** Candidate scan cap per index window (default 200, max 200). */
  scanLimit?: number;
  /** Number of recent flagged rows returned (default 10, max 200). */
  recentLimit?: number;
}

/** Bounded files-attention counts and recent flagged uploads for the inbox. */
export interface StaffInboxFilesAttentionProjection {
  flagged: StaffInboxFlaggedFileDto[];
  flaggedCount: number;
  pendingCount: number;
  countsCapped: boolean;
  truncated: boolean;
}

/**
 * Bounded files-attention projection for the staff inbox: org-tagged uploads
 * through `by_org` plus untagged pre-claim uploads through `by_status`
 * (`flagged` and `pending`), each capped at `scanLimit` rows (default 200).
 * Counts describe the bounded scan windows and `countsCapped` flags a hit cap
 * (`rows.length > scanLimit` via `+1` look-ahead); `truncated` also reports when the combined visible
 * flagged set exceeds `recentLimit` rows (default 10). Untagged uploads are
 * included only when staff can see the record via the files-gateway visibility
 * rule (uploader exists/unsuspended and uploader default active org matches
 * the queried org, including for platform admins). Tagged files from another
 * organization are never included. Returned rows never expose storage ids.
 */
export async function getStaffInboxFilesAttentionProjection(
  ctx: DbCtx,
  args: GetStaffInboxFilesAttentionProjectionArgs,
): Promise<StaffInboxFilesAttentionProjection> {
  const scanLimit = resolveInboxFilesProjectionLimit(
    args.scanLimit,
    DEFAULT_INBOX_FILES_SCAN_LIMIT,
    "scanLimit",
    MAX_INBOX_FILES_SCAN_LIMIT,
  );
  const recentLimit = resolveInboxFilesProjectionLimit(
    args.recentLimit,
    DEFAULT_INBOX_FLAGGED_RECENT_LIMIT,
    "recentLimit",
    MAX_INBOX_FLAGGED_RECENT_LIMIT,
  );
  const taggedFileRows = await ctx.db
    .query("fileRecords")
    .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
    .order("desc")
    .take(scanLimit + 1);
  const untaggedFlaggedRows = await ctx.db
    .query("fileRecords")
    .withIndex("by_status", (q) => q.eq("status", "flagged"))
    .order("desc")
    .take(scanLimit + 1);
  const untaggedPendingRows = await ctx.db
    .query("fileRecords")
    .withIndex("by_status", (q) => q.eq("status", "pending"))
    .order("desc")
    .take(scanLimit + 1);
  const countsCapped =
    taggedFileRows.length > scanLimit ||
    untaggedFlaggedRows.length > scanLimit ||
    untaggedPendingRows.length > scanLimit;
  const taggedFiles = taggedFileRows.slice(0, scanLimit);
  const untaggedFlaggedCandidates = untaggedFlaggedRows.slice(0, scanLimit);
  const untaggedPendingCandidates = untaggedPendingRows.slice(0, scanLimit);

  const visibilityCache = new Map<Id<"userProfile">, boolean>();
  const canStaffSeeUntaggedUpload = async (
    file: Doc<"fileRecords">,
  ): Promise<boolean> => {
    const cached = visibilityCache.get(file.uploadedBy);
    if (cached !== undefined) return cached;
    const visible = await canStaffSeeRecord(ctx, {
      organizationId: args.organizationId,
      actorIsPlatformAdmin: args.actorIsPlatformAdmin,
      record: file,
    });
    visibilityCache.set(file.uploadedBy, visible);
    return visible;
  };

  const flaggedById = new Map<Id<"fileRecords">, Doc<"fileRecords">>();
  for (const file of taggedFiles) {
    if (file.moderationStatus === "flagged") {
      flaggedById.set(file._id, file);
    }
  }
  for (const file of untaggedFlaggedCandidates) {
    if (file.organizationId !== undefined) continue;
    if (file.moderationStatus !== "flagged") continue;
    if (!(await canStaffSeeUntaggedUpload(file))) continue;
    flaggedById.set(file._id, file);
  }
  const flaggedCombined = [...flaggedById.values()].sort(
    (a, b) =>
      b._creationTime - a._creationTime ||
      (a._id < b._id ? 1 : a._id > b._id ? -1 : 0),
  );

  const uploaderNames = new Map<Id<"userProfile">, string>();
  const flagged: StaffInboxFlaggedFileDto[] = [];
  for (const file of flaggedCombined.slice(0, recentLimit)) {
    let uploadedByName = uploaderNames.get(file.uploadedBy);
    if (uploadedByName === undefined) {
      uploadedByName = await getProfileDisplayName(
        ctx,
        file.uploadedBy,
        "Unknown",
      );
      uploaderNames.set(file.uploadedBy, uploadedByName);
    }
    flagged.push({
      fileId: file._id,
      originalName: file.originalName,
      mimeType: file.mimeType,
      uploadedByName,
      createdAt: file._creationTime,
    });
  }

  let pendingCount = taggedFiles.filter(
    (file) => file.moderationStatus === "pending",
  ).length;
  for (const file of untaggedPendingCandidates) {
    if (file.organizationId !== undefined) continue;
    if (file.moderationStatus !== "pending") continue;
    if (!(await canStaffSeeUntaggedUpload(file))) continue;
    pendingCount++;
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
  actorIsPlatformAdmin: boolean;
  fileId: Id<"fileRecords">;
}

/** Result returned when a moderation retry has been scheduled. */
export interface RetryFileModerationResult {
  fileId: Id<"fileRecords">;
  scheduled: true;
}

/**
 * True when the record's durable moderation task currently holds an
 * unexpired processing lease. Cross-domain task reads route through the
 * content moderation service API rather than touching moderationTasks
 * directly.
 */
async function hasActiveFileModerationLease(
  ctx: RetryCtx,
  record: Doc<"fileRecords">,
  now: number,
): Promise<boolean> {
  if (record.moderationTaskId === undefined) return false;
  const task = await getModerationTask(ctx, {
    taskId: record.moderationTaskId,
  });
  if (task?.targetType !== "fileRecord" || task.targetId !== record._id) {
    return false;
  }
  return (
    task.status === "pending" && isModerationLeaseActive(task.leaseUntil, now)
  );
}

/**
 * Reset a staff-visible file record into the durable moderation task state
 * machine: reject while an existing task lease is active, supersede the
 * record's existing pending/failed moderationTasks, create a fresh pending
 * task via `enqueueFileModerationTask` (which sets the record pointer to the
 * new task id and schedules the dedicated task worker with that taskId), and
 * write the `files.moderationRetryScheduled` audit row in the same
 * transaction. Without a provider key the durable worker settles the task as
 * `skipped`; with ALLOW_UNMODERATED_FILES the skipped outcome remains
 * explicitly gated by the shared eligibility bypass.
 *
 * Rejects missing, cross-organization, or staff-invisible records with
 * "File not found in this organization", already-clean records as final,
 * flagged records (blob already deleted) as final, and active leased tasks
 * with a wait-for-lease error.
 */
export async function retryFileModeration(
  ctx: RetryCtx,
  args: RetryFileModerationArgs,
): Promise<RetryFileModerationResult> {
  const record = await getFileRecordById(ctx, args.fileId);
  if (
    !record ||
    !(await canStaffSeeRecord(ctx, {
      organizationId: args.organizationId,
      actorIsPlatformAdmin: args.actorIsPlatformAdmin,
      record,
    }))
  ) {
    throw new ConvexError("File not found in this organization");
  }
  // Already-clean is final too: re-moderating a clean verdict only
  // burns a worker run and could flip an eligible file to skipped.
  if (record.moderationStatus === "clean") {
    throw new ConvexError("File is already moderated clean");
  }
  // Flagged is final: the blob is deleted when a file is flagged, so
  // re-moderation has nothing to judge (and must not resurrect it).
  if (record.status === "flagged" || record.moderationStatus === "flagged") {
    throw new ConvexError(
      "Flagged files cannot be re-moderated: the blob is removed when a file is flagged",
    );
  }
  // Reject while a worker holds an active lease so a retry cannot supersede
  // an in-flight task and trigger duplicate provider calls.
  if (await hasActiveFileModerationLease(ctx, record, Date.now())) {
    throw new ConvexError(
      "Moderation task is currently leased for processing; wait for the lease to expire before retrying",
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
