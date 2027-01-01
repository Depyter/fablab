// Staff moderation queue. Untagged uploads are scoped to the uploader's default
// active org; suspended/missing uploaders are hidden.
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
import { compareByCreationDesc, resolveScanLimit } from "../../lib/invariants";
import { isModerationLeaseActive } from "../../lib/moderationState";
import { toLookaheadRowsPage } from "../../lib/pagination";
import { getFileRecordById } from "./files";

export { getFileRecordById };

const MAX_LIST_LIMIT = 100;
const CANDIDATE_SCAN_LIMIT = 300;
const MAX_INBOX_FILES_SCAN_LIMIT = 200;
const DEFAULT_INBOX_FLAGGED_RECENT_LIMIT = 10;
const MAX_INBOX_FLAGGED_RECENT_LIMIT = 200;
type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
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
    toLookaheadRowsPage(await rows, scanLimit);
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
