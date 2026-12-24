// Staff moderation queue for the files gateway (admin /admin/files page).
//
// Listing is staff-tier only (org.read plus owner/admin/staff, mirroring
// isModerationStaff in content/moderation.ts). Storage ids are never
// returned: flagged blobs are deleted at flag time and must never be
// resolvable from this queue.
//
// Visibility: files tagged with the actor's organization, plus untagged
// (pre-claim) uploads by active, unsuspended members whose DEFAULT active
// organization (oldest active membership in an active org, mirroring authz)
// is the staff organization. Platform admins retain visibility. Untagged
// uploads whose uploader belongs to multiple orgs are therefore not visible
// to staff of a non-default org. Files tagged with another organization are
// never visible.
import { ConvexError, v } from "convex/values";
import { hasPlatformPrivilege } from "../../shared/policy";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { writeAudit } from "../lib/audit";
import {
  type Actor,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
  resolveDefaultOrganizationMembership,
} from "../lib/authz";
import { isSuspendedProfile } from "../lib/profileHelpers";

type DbCtx = Pick<QueryCtx, "db" | "auth"> | Pick<MutationCtx, "db" | "auth">;

const MAX_LIST_LIMIT = 100;
const CANDIDATE_SCAN_LIMIT = 300;

function isStaffTier(actor: Actor): boolean {
  if (hasPlatformPrivilege(actor.profile.privileges, "platform.admin")) {
    return true;
  }
  return (
    actor.orgRole === "owner" ||
    actor.orgRole === "admin" ||
    actor.orgRole === "staff"
  );
}

function requireStaffTier(ctx: { actor: Actor }): Doc<"organizations"> {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  if (!isStaffTier(ctx.actor)) {
    throw new ConvexError("Forbidden: insufficient-role");
  }
  return org;
}

async function canStaffSeeRecord(
  ctx: DbCtx,
  actor: Actor,
  organizationId: Id<"organizations">,
  record: Doc<"fileRecords">,
): Promise<boolean> {
  if (record.organizationId !== undefined) {
    return record.organizationId === organizationId;
  }
  // Untagged pre-claim uploads: visible to staff of the uploader's org,
  // but never when the uploader's profile is currently suspended (an
  // expired ban lifts via isSuspendedProfile). Missing profile = hidden.
  const uploader = await ctx.db.get("userProfile", record.uploadedBy);
  if (!uploader || isSuspendedProfile(uploader)) {
    return false;
  }
  if (hasPlatformPrivilege(actor.profile.privileges, "platform.admin")) {
    return true;
  }
  // Untagged upload visibility is pinned to the uploader's default active
  // organization so staff of one org cannot browse another org's untagged
  // uploads merely because the uploader is also a member there.
  const defaultMembership = await resolveDefaultOrganizationMembership(
    ctx,
    record.uploadedBy,
  );
  return defaultMembership?.organization._id === organizationId;
}

export const listModeratableFiles = authzQuery({
  args: {
    moderationStatus: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("clean"),
        v.literal("flagged"),
        v.literal("failed"),
        v.literal("skipped"),
      ),
    ),
    status: v.optional(
      v.union(v.literal("pending"), v.literal("claimed"), v.literal("flagged")),
    ),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireStaffTier(ctx);
    const limit = args.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      throw new ConvexError(
        `limit must be an integer in [1, ${MAX_LIST_LIMIT}]`,
      );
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
        .withIndex("by_org", (q) => q.eq("organizationId", org._id))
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
      if (!(await canStaffSeeRecord(ctx, ctx.actor, org._id, record))) {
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
    const out = [];
    for (const record of visible.slice(0, limit)) {
      let uploadedByName = uploaderNames.get(record.uploadedBy);
      if (uploadedByName === undefined) {
        const uploader = await ctx.db.get("userProfile", record.uploadedBy);
        uploadedByName = uploader?.name ?? "Unknown uploader";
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
  },
});

export const retryFileModeration = authzMutation({
  rateLimit: "retryFileModeration",
  args: { fileId: v.id("fileRecords") },
  handler: async (ctx, args) => {
    const org = requireStaffTier(ctx);
    const record = await ctx.db.get("fileRecords", args.fileId);
    if (
      !record ||
      !(await canStaffSeeRecord(ctx, ctx.actor, org._id, record))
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
    // moderateFileRecord no-ops once moderatedAt is set, so reset to pending
    // before scheduling the retry.
    await ctx.db.patch("fileRecords", record._id, {
      moderationStatus: "pending",
      moderatedAt: undefined,
      moderationCategories: undefined,
    });
    await ctx.scheduler.runAfter(
      0,
      internal.filesGateway.files.moderateFileRecord,
      { fileId: record._id },
    );
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "files.moderationRetryScheduled",
      targetType: "fileRecords",
      targetId: record._id,
      details: `previous=${record.moderationStatus}`,
    });
    return { fileId: record._id, scheduled: true as const };
  },
});
