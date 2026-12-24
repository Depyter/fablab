// Phase 4 comms: generic org-scoped conversations, threads, messages and
// read cursors. Every endpoint awaits an org + conversation membership check
// (staff tier may participate via policy; private conversations are
// member-only for non-staff). DTOs never expose emails or internal fields
// to non-staff.
import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  aggregateModerationResults,
  assertModerationResultsComplete,
} from "../../shared/media";
import {
  idempotencyKey as buildIdempotencyKey,
  retryBackoffSeconds,
} from "../../shared/notifications";
import { hasPlatformPrivilege, type Relationship } from "../../shared/policy";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "../_generated/server";
import { MODERATION_CATEGORY_LABELS } from "../constants";
import { claimGatewayFileIds, resolveFileRef } from "../filesGateway/claims";
import { textModerationBypassEnabled } from "../filesGateway/moderationPolicy";
import { writeAudit } from "../lib/audit";
import {
  type Actor,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  getSafeProfilePicUrl,
  isSuspendedProfile,
} from "../lib/profileHelpers";

type ReadCtx = { db: QueryCtx["db"] };
type WriteCtx = { db: MutationCtx["db"] };

const MAX_CLIENT_REQUEST_ID_LENGTH = 200;
const MAX_MEMBERS = 500;
const MAX_ATTACHMENTS_PER_MESSAGE = 10;
const MODERATION_TIMEOUT_MS = 10_000;
const MAX_MODERATION_ATTEMPTS = 3;
const MAX_THREADS_PER_CONVERSATION_LIST = 100;
const MAX_TOTAL_THREADS_PER_LIST = 2000;
const MAX_PAGINATED_MESSAGES = 100;
const MAX_PAGINATION_ROWS_READ = 1000;
const MAX_PAGINATION_BYTES_READ = 2_000_000;

type LegacyRole = "admin" | "maker" | "client";

function isStaffTier(role: Actor["orgRole"]): boolean {
  return role === "owner" || role === "admin" || role === "staff";
}

function legacyRoleFromOrgRole(
  role: Doc<"memberships">["role"] | Actor["orgRole"],
): LegacyRole {
  if (role === "owner" || role === "admin") return "admin";
  if (role === "staff") return "maker";
  return "client";
}

interface RoleProfileLike {
  privileges?: ReadonlyArray<string>;
}

/**
 * Effective legacy role for chat DTOs: platform.admin always maps to admin
 * (even for a member org role), org.create maps to maker when the org role
 * alone would be a client, and org roles keep their existing mapping.
 */
function legacyRoleFor(
  profile: RoleProfileLike,
  membershipRole: Doc<"memberships">["role"] | Actor["orgRole"] | null,
): LegacyRole {
  if (hasPlatformPrivilege(profile.privileges, "platform.admin")) {
    return "admin";
  }
  const fromMembership = legacyRoleFromOrgRole(membershipRole);
  if (fromMembership !== "client") return fromMembership;
  if (profile.privileges?.includes("org.create")) return "maker";
  return "client";
}

async function loadConversation(
  ctx: ReadCtx,
  conversationId: Id<"commsConversations">,
  organizationId: Id<"organizations">,
): Promise<Doc<"commsConversations">> {
  const conversation = await ctx.db.get("commsConversations", conversationId);
  if (!conversation || conversation.organizationId !== organizationId) {
    throw new ConvexError("Conversation not found in this organization");
  }
  return conversation;
}

async function loadThread(
  ctx: ReadCtx,
  threadId: Id<"commsThreads">,
  organizationId: Id<"organizations">,
): Promise<Doc<"commsThreads">> {
  const thread = await ctx.db.get("commsThreads", threadId);
  if (!thread || thread.organizationId !== organizationId) {
    throw new ConvexError("Thread not found in this organization");
  }
  return thread;
}

async function isConversationMember(
  ctx: ReadCtx,
  conversationId: Id<"commsConversations">,
  userProfileId: Id<"userProfile">,
): Promise<boolean> {
  const row = await ctx.db
    .query("commsMembers")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversationId", conversationId).eq("userProfileId", userProfileId),
    )
    .first();
  return row !== null;
}

async function requireConversationAccess(
  ctx: { db: QueryCtx["db"]; actor: Actor },
  conversation: Doc<"commsConversations">,
): Promise<void> {
  const member = await isConversationMember(
    ctx,
    conversation._id,
    ctx.actor.profile._id,
  );
  const relationship: Relationship =
    member || conversation.visibility === "org" ? "member" : "none";
  requirePolicy(ctx.actor, "chat.participate", relationship);
}

const CLOSED_BOOKING_STATUSES = new Set(["cancelled", "rejected", "claimed"]);
const TERMINAL_BOOKING_STATUSES = new Set([
  "cancelled",
  "rejected",
  "completed",
  "paid",
  "claimed",
]);

async function assertConversationWritable(
  ctx: Pick<ReadCtx, "db">,
  conversation: Doc<"commsConversations">,
): Promise<void> {
  if (conversation.archived) {
    throw new ConvexError("Conversation is archived");
  }
  if (conversation.linkedType === "booking" && conversation.linkedId) {
    const bookingId = ctx.db.normalizeId("bookings", conversation.linkedId);
    if (bookingId) {
      const booking = await ctx.db.get("bookings", bookingId);
      if (
        booking &&
        booking.organizationId === conversation.organizationId &&
        CLOSED_BOOKING_STATUSES.has(booking.status)
      ) {
        throw new ConvexError("Conversation is closed for this booking");
      }
    }
  }
}

export async function requireConversationForActor(
  ctx: { db: QueryCtx["db"]; actor: Actor },
  conversationId: Id<"commsConversations">,
  organizationId: Id<"organizations">,
): Promise<Doc<"commsConversations">> {
  const conversation = await loadConversation(
    ctx,
    conversationId,
    organizationId,
  );
  await requireConversationAccess(ctx, conversation);
  return conversation;
}

async function loadActiveOrgMember(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileId: Id<"userProfile">,
): Promise<{
  profile: Doc<"userProfile">;
  membership: Doc<"memberships">;
} | null> {
  const profile = await ctx.db.get("userProfile", profileId);
  if (!profile || isSuspendedProfile(profile)) return null;
  const membership = await ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) =>
      q.eq("organizationId", organizationId).eq("userProfileId", profileId),
    )
    .first();
  if (membership?.status !== "active") return null;
  return { profile, membership };
}

/** Returns the profile when it is an active, unsuspended org member. */
export async function isActiveOrgMemberProfile(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileId: Id<"userProfile">,
): Promise<Doc<"userProfile"> | null> {
  const active = await loadActiveOrgMember(ctx, organizationId, profileId);
  return active?.profile ?? null;
}

async function requireActiveOrgMember(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileId: Id<"userProfile">,
): Promise<Doc<"userProfile">> {
  // Non-distinguishing error oracle: missing profile, suspended profile,
  // non-member and suspended membership all return the same message.
  const profile = await isActiveOrgMemberProfile(
    ctx,
    organizationId,
    profileId,
  );
  if (!profile) {
    throw new ConvexError("User is not an active member of this organization");
  }
  return profile;
}

function requireConversationManagement(
  actor: Actor,
  conversation: Doc<"commsConversations">,
): void {
  if (isStaffTier(actor.orgRole)) return;
  if (
    conversation.createdBy !== undefined &&
    conversation.createdBy === actor.profile._id
  ) {
    return;
  }
  throw new ConvexError("Forbidden: insufficient-role");
}

function assertTitle(title: string, field: string): string {
  const trimmed = title.trim();
  if (!trimmed) throw new ConvexError(`${field} must not be empty`);
  if (trimmed.length > 200) {
    throw new ConvexError(`${field} must be at most 200 characters`);
  }
  return trimmed;
}

async function deleteMemberTraces(
  ctx: WriteCtx,
  conversationId: Id<"commsConversations">,
  userProfileId: Id<"userProfile">,
  knownThreadIds?: Array<Id<"commsThreads">>,
): Promise<void> {
  // Drain every presence row for this member/conversation and every read
  // cursor across every thread (not a capped sample). Loops are bounded per
  // query (100 rows) but continue until no matching rows remain.
  while (true) {
    const presenceRows = await ctx.db
      .query("commsPresence")
      .withIndex("by_conversation_user", (q) =>
        q
          .eq("conversationId", conversationId)
          .eq("userProfileId", userProfileId),
      )
      .take(100);
    for (const row of presenceRows) {
      await ctx.db.delete("commsPresence", row._id);
    }
    if (presenceRows.length < 100) break;
  }

  const threadIds = new Set<Id<"commsThreads">>(knownThreadIds ?? []);
  let cursor: string | null = null;
  while (true) {
    const page = await ctx.db
      .query("commsThreads")
      .withIndex("by_conversation", (q) =>
        q.eq("conversationId", conversationId),
      )
      .paginate({ numItems: 200, cursor });
    for (const thread of page.page) threadIds.add(thread._id);
    if (page.isDone) break;
    cursor = page.continueCursor;
  }
  for (const threadId of threadIds) {
    while (true) {
      const readRows = await ctx.db
        .query("commsReads")
        .withIndex("by_thread_user", (q) =>
          q.eq("threadId", threadId).eq("userProfileId", userProfileId),
        )
        .take(100);
      for (const row of readRows) {
        await ctx.db.delete("commsReads", row._id);
      }
      if (readRows.length < 100) break;
    }
  }
}

export const createConversation = authzMutation({
  rateLimit: "createConversation",
  args: {
    title: v.string(),
    kind: v.optional(
      v.union(v.literal("linked"), v.literal("channel"), v.literal("direct")),
    ),
    visibility: v.optional(v.union(v.literal("private"), v.literal("org"))),
    linkedType: v.optional(v.string()),
    linkedId: v.optional(v.string()),
    memberProfileIds: v.optional(v.array(v.id("userProfile"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "chat.participate", "member");
    // Linked conversations are system-managed (booking/entity sync); clients
    // must never be able to squat a link or pick linkedType/linkedId.
    if (args.linkedType !== undefined || args.linkedId !== undefined) {
      throw new ConvexError(
        "linkedType and linkedId are system-managed and cannot be supplied by clients",
      );
    }
    if (args.kind === "linked") {
      throw new ConvexError(
        "Linked conversations can only be created by the system",
      );
    }
    const title = assertTitle(args.title, "title");
    if ((args.memberProfileIds?.length ?? 0) > 100) {
      throw new ConvexError("At most 100 initial members are supported");
    }
    const memberIds = new Set<Id<"userProfile">>([
      ctx.actor.profile._id,
      ...(args.memberProfileIds ?? []),
    ]);
    for (const profileId of memberIds) {
      if (profileId === ctx.actor.profile._id) continue;
      await requireActiveOrgMember(ctx, org._id, profileId);
    }
    const conversationId = await ctx.db.insert("commsConversations", {
      organizationId: org._id,
      title,
      kind: args.kind ?? "channel",
      visibility: args.visibility ?? "private",
      createdBy: ctx.actor.profile._id,
      archived: false,
    });
    for (const userProfileId of memberIds) {
      await ctx.db.insert("commsMembers", {
        organizationId: org._id,
        conversationId,
        userProfileId,
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "conversation.created",
      targetType: "commsConversation",
      targetId: conversationId,
      details: title,
    });
    return { conversationId };
  },
});

export const addConversationMember = authzMutation({
  rateLimit: "conversationMembers",
  args: {
    conversationId: v.id("commsConversations"),
    userProfileId: v.id("userProfile"),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const conversation = await loadConversation(
      ctx,
      args.conversationId,
      org._id,
    );
    await requireConversationAccess(ctx, conversation);
    requireConversationManagement(ctx.actor, conversation);
    await assertConversationWritable(ctx, conversation);
    await requireActiveOrgMember(ctx, org._id, args.userProfileId);
    const existing = await ctx.db
      .query("commsMembers")
      .withIndex("by_conversation_user", (q) =>
        q
          .eq("conversationId", conversation._id)
          .eq("userProfileId", args.userProfileId),
      )
      .first();
    if (existing) {
      return { memberId: existing._id, alreadyMember: true };
    }
    const memberId = await ctx.db.insert("commsMembers", {
      organizationId: org._id,
      conversationId: conversation._id,
      userProfileId: args.userProfileId,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "conversation.memberAdded",
      targetType: "commsConversation",
      targetId: conversation._id,
      details: args.userProfileId,
    });
    return { memberId, alreadyMember: false };
  },
});

export const removeConversationMember = authzMutation({
  rateLimit: "conversationMembers",
  args: {
    conversationId: v.id("commsConversations"),
    userProfileId: v.id("userProfile"),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const conversation = await loadConversation(
      ctx,
      args.conversationId,
      org._id,
    );
    await requireConversationAccess(ctx, conversation);
    requireConversationManagement(ctx.actor, conversation);
    await assertConversationWritable(ctx, conversation);
    const existing = await ctx.db
      .query("commsMembers")
      .withIndex("by_conversation_user", (q) =>
        q
          .eq("conversationId", conversation._id)
          .eq("userProfileId", args.userProfileId),
      )
      .first();
    if (!existing) {
      throw new ConvexError("User is not a member of this conversation");
    }
    const remainingMembers = await ctx.db
      .query("commsMembers")
      .withIndex("by_conversation_user", (q) =>
        q.eq("conversationId", conversation._id),
      )
      .take(2);
    if (remainingMembers.length <= 1) {
      throw new ConvexError("Cannot remove the last member of a conversation");
    }
    await ctx.db.delete("commsMembers", existing._id);
    await deleteMemberTraces(ctx, conversation._id, args.userProfileId);
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "conversation.memberRemoved",
      targetType: "commsConversation",
      targetId: conversation._id,
      details: args.userProfileId,
    });
  },
});

type MessageDtoFile = {
  fileId: Id<"fileRecords">;
  fileUrl: string;
  fileType: string | null;
  originalName: string | null;
};

type MessageDtoCache = {
  profiles: Map<Id<"userProfile">, Doc<"userProfile"> | null>;
  roles: Map<Id<"userProfile">, LegacyRole | null>;
  picUrls: Map<Id<"userProfile">, string | null>;
  files: Map<Id<"fileRecords">, MessageDtoFile | null>;
};

type MessageDtoContext = {
  db: QueryCtx["db"];
  storage: QueryCtx["storage"];
};

function createMessageDtoCache(): MessageDtoCache {
  return {
    profiles: new Map(),
    roles: new Map(),
    picUrls: new Map(),
    files: new Map(),
  };
}

async function loadProfileCached(
  ctx: Pick<MessageDtoContext, "db">,
  cache: MessageDtoCache,
  profileId: Id<"userProfile">,
): Promise<Doc<"userProfile"> | null> {
  if (cache.profiles.has(profileId)) {
    return cache.profiles.get(profileId) ?? null;
  }
  const profile = await ctx.db.get("userProfile", profileId);
  cache.profiles.set(profileId, profile);
  return profile;
}

async function senderRoleCached(
  ctx: Pick<MessageDtoContext, "db">,
  organizationId: Id<"organizations">,
  cache: MessageDtoCache,
  profile: Doc<"userProfile">,
): Promise<LegacyRole> {
  if (cache.roles.has(profile._id)) {
    return cache.roles.get(profile._id) ?? "client";
  }
  const membership = await ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) =>
      q.eq("organizationId", organizationId).eq("userProfileId", profile._id),
    )
    .first();
  const role = legacyRoleFor(profile, membership?.role ?? null);
  cache.roles.set(profile._id, role);
  return role;
}

async function senderPicUrlCached(
  ctx: MessageDtoContext,
  cache: MessageDtoCache,
  profile: Doc<"userProfile">,
): Promise<string | null> {
  if (cache.picUrls.has(profile._id)) {
    return cache.picUrls.get(profile._id) ?? null;
  }
  const url = await getSafeProfilePicUrl(ctx, profile.profilePic);
  cache.picUrls.set(profile._id, url);
  return url;
}

async function resolveMessageFileCached(
  ctx: MessageDtoContext,
  cache: MessageDtoCache,
  fileId: Id<"fileRecords">,
): Promise<MessageDtoFile | null> {
  if (cache.files.has(fileId)) {
    return cache.files.get(fileId) ?? null;
  }
  const ref = await resolveFileRef(ctx, fileId);
  let resolved: MessageDtoFile | null = null;
  if (ref?.url) {
    resolved = {
      fileId: ref.fileId,
      fileUrl: ref.url,
      fileType: ref.mimeType ?? null,
      originalName: ref.originalName ?? null,
    };
  }
  cache.files.set(fileId, resolved);
  return resolved;
}

async function buildMessageDto(
  ctx: MessageDtoContext,
  organizationId: Id<"organizations">,
  cache: MessageDtoCache,
  message: Doc<"commsMessages">,
) {
  const hidden =
    message.moderationStatus === "pending" ||
    message.moderationStatus === "flagged" ||
    message.moderationStatus === "failed";
  let sender = "System";
  let senderRole: LegacyRole | null = null;
  let senderProfilePicUrl: string | null = null;
  if (message.senderKind === "user" && message.senderProfileId) {
    const profile = await loadProfileCached(
      ctx,
      cache,
      message.senderProfileId,
    );
    if (profile) {
      sender = profile.name;
      senderRole = await senderRoleCached(ctx, organizationId, cache, profile);
      senderProfilePicUrl = await senderPicUrlCached(ctx, cache, profile);
    } else {
      sender = "Unknown";
    }
  }

  const files: Array<MessageDtoFile> = [];
  if (!hidden && message.attachmentFileIds?.length) {
    const uniqueIds = [...new Set(message.attachmentFileIds)].slice(
      0,
      MAX_ATTACHMENTS_PER_MESSAGE,
    );
    for (const fileId of uniqueIds) {
      const resolved = await resolveMessageFileCached(ctx, cache, fileId);
      if (resolved) files.push(resolved);
    }
  }

  return {
    _id: message._id,
    _creationTime: message._creationTime,
    createdAt: message.createdAt ?? message._creationTime,
    conversationId: message.conversationId,
    threadId: message.threadId,
    senderKind: message.senderKind,
    senderProfileId: message.senderProfileId ?? null,
    sender,
    senderName: sender,
    senderRole,
    senderProfilePicUrl,
    content: hidden ? "" : message.content,
    moderationStatus: message.moderationStatus ?? null,
    files,
    fileUrl: files[0]?.fileUrl ?? null,
    fileType: files[0]?.fileType ?? null,
    originalName: files[0]?.originalName ?? null,
  };
}

export const listConversationMembers = authzQuery({
  args: { conversationId: v.id("commsConversations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const conversation = await requireConversationForActor(
      ctx,
      args.conversationId,
      org._id,
    );
    const showEmails = isStaffTier(ctx.actor.orgRole);
    const rows = await ctx.db
      .query("commsMembers")
      .withIndex("by_conversation_user", (q) =>
        q.eq("conversationId", conversation._id),
      )
      .take(200);
    const out = [];
    for (const row of rows) {
      const active = await loadActiveOrgMember(ctx, org._id, row.userProfileId);
      if (!active) continue;
      const { profile, membership } = active;
      out.push({
        _id: profile._id,
        userProfileId: profile._id,
        name: profile.name,
        role: legacyRoleFor(profile, membership.role),
        orgRole: membership.role,
        profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
        ...(showEmails ? { email: profile.email } : {}),
      });
    }
    out.sort((a, b) =>
      a.userProfileId < b.userProfileId
        ? -1
        : a.userProfileId > b.userProfileId
          ? 1
          : 0,
    );
    return out;
  },
});

export const listAddableMembers = authzQuery({
  args: {
    conversationId: v.id("commsConversations"),
    search: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const conversation = await loadConversation(
      ctx,
      args.conversationId,
      org._id,
    );
    await requireConversationAccess(ctx, conversation);
    requireConversationManagement(ctx.actor, conversation);
    const limit = args.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new ConvexError("limit must be an integer in [1, 200]");
    }
    const search = args.search?.trim().toLowerCase();
    const showEmails = isStaffTier(ctx.actor.orgRole);

    const existingMembers = await ctx.db
      .query("commsMembers")
      .withIndex("by_conversation_user", (q) =>
        q.eq("conversationId", conversation._id),
      )
      .take(MAX_MEMBERS);
    const existingMemberIds = new Set(
      existingMembers.map((row) => row.userProfileId),
    );

    const roleRows = [];
    const roles = ["owner", "admin", "staff", "member"] as const;
    for (const role of roles) {
      const rows = await ctx.db
        .query("memberships")
        .withIndex("by_org_role", (q) =>
          q.eq("organizationId", org._id).eq("role", role),
        )
        .take(MAX_MEMBERS + 1);
      if (rows.length > MAX_MEMBERS) {
        throw new ConvexError("Organization has too many members to list");
      }
      roleRows.push(...rows);
    }

    const candidates: Array<{
      profile: Doc<"userProfile">;
      orgRole: Doc<"memberships">["role"];
    }> = [];
    const seen = new Set<Id<"userProfile">>();
    for (const membership of roleRows) {
      if (membership.status !== "active") continue;
      if (membership.organizationId !== org._id) continue;
      if (existingMemberIds.has(membership.userProfileId)) continue;
      if (seen.has(membership.userProfileId)) continue;
      const profile = await ctx.db.get("userProfile", membership.userProfileId);
      if (!profile || isSuspendedProfile(profile)) continue;
      if (search) {
        const nameMatch = profile.name.toLowerCase().includes(search);
        const emailMatch =
          showEmails && profile.email.toLowerCase().includes(search);
        if (!nameMatch && !emailMatch) continue;
      }
      seen.add(profile._id);
      candidates.push({ profile, orgRole: membership.role });
    }
    candidates.sort((a, b) => {
      const aName = a.profile.name.toLowerCase();
      const bName = b.profile.name.toLowerCase();
      if (aName < bName) return -1;
      if (aName > bName) return 1;
      if (a.profile._id < b.profile._id) return -1;
      if (a.profile._id > b.profile._id) return 1;
      return 0;
    });
    const out = [];
    for (const candidate of candidates.slice(0, limit)) {
      out.push({
        _id: candidate.profile._id,
        userProfileId: candidate.profile._id,
        name: candidate.profile.name,
        role: legacyRoleFor(candidate.profile, candidate.orgRole),
        orgRole: candidate.orgRole,
        profilePicUrl: await getSafeProfilePicUrl(
          ctx,
          candidate.profile.profilePic,
        ),
        ...(showEmails ? { email: candidate.profile.email } : {}),
      });
    }
    return out;
  },
});

export const updateConversationTitle = authzMutation({
  rateLimit: "conversationMembers",
  args: {
    conversationId: v.id("commsConversations"),
    title: v.string(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const conversation = await loadConversation(
      ctx,
      args.conversationId,
      org._id,
    );
    await requireConversationAccess(ctx, conversation);
    requireConversationManagement(ctx.actor, conversation);
    await assertConversationWritable(ctx, conversation);
    const title = assertTitle(args.title, "title");
    await ctx.db.patch("commsConversations", conversation._id, { title });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "conversation.titleUpdated",
      targetType: "commsConversation",
      targetId: conversation._id,
      details: title,
    });
    return { conversationId: conversation._id, title };
  },
});

export const listConversations = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const isStaff = isStaffTier(ctx.actor.orgRole);
    const memberRows = await ctx.db
      .query("commsMembers")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", org._id)
          .eq("userProfileId", ctx.actor.profile._id),
      )
      .take(MAX_MEMBERS);
    const memberConversationIds = new Set(
      memberRows.map((row) => row.conversationId),
    );
    const compareActivityDesc = (
      a: Doc<"commsConversations">,
      b: Doc<"commsConversations">,
    ): number => {
      const aAt = a.lastMessageAt ?? a._creationTime;
      const bAt = b.lastMessageAt ?? b._creationTime;
      if (bAt !== aAt) return bAt - aAt;
      if (b._creationTime !== a._creationTime) {
        return b._creationTime - a._creationTime;
      }
      return a._id < b._id ? -1 : a._id > b._id ? 1 : 0;
    };
    let conversations: Array<Doc<"commsConversations">>;
    if (isStaff) {
      // Staff: query the whole org directly, bounded by index/caps. Include
      // empty conversations (no lastMessageAt yet) ordered by creation time.
      const withActivity = await ctx.db
        .query("commsConversations")
        .withIndex("by_org_activity", (q) => q.eq("organizationId", org._id))
        .order("desc")
        .take(200);
      const withoutActivity = await ctx.db
        .query("commsConversations")
        .withIndex("by_org_activity", (q) =>
          q.eq("organizationId", org._id).eq("lastMessageAt", undefined),
        )
        .order("desc")
        .take(200);
      const byId = new Map<
        Id<"commsConversations">,
        Doc<"commsConversations">
      >();
      for (const conversation of [...withActivity, ...withoutActivity]) {
        if (conversation.organizationId !== org._id) continue;
        byId.set(conversation._id, conversation);
      }
      conversations = [...byId.values()]
        .sort(compareActivityDesc)
        .slice(0, 200);
    } else {
      // Non-staff: filter to accessible conversations BEFORE applying limit.
      const byId = new Map<
        Id<"commsConversations">,
        Doc<"commsConversations">
      >();
      for (const row of memberRows) {
        const conversation = await ctx.db.get(
          "commsConversations",
          row.conversationId,
        );
        if (!conversation || conversation.organizationId !== org._id) continue;
        byId.set(conversation._id, conversation);
      }
      const orgVisible = await ctx.db
        .query("commsConversations")
        .withIndex("by_org_visibility", (q) =>
          q.eq("organizationId", org._id).eq("visibility", "org"),
        )
        .order("desc")
        .take(200);
      for (const conversation of orgVisible) {
        if (conversation.organizationId !== org._id) continue;
        byId.set(conversation._id, conversation);
      }
      conversations = [...byId.values()]
        .filter(
          (conversation) =>
            conversation.visibility === "org" ||
            memberConversationIds.has(conversation._id),
        )
        .sort(compareActivityDesc)
        .slice(0, 200);
    }
    const out = [];
    let remainingThreadBudget = MAX_TOTAL_THREADS_PER_LIST;
    for (const conversation of conversations) {
      const isMember = memberConversationIds.has(conversation._id);
      const linkedType = conversation.linkedType ?? null;
      const linkedId = conversation.linkedId ?? null;
      const bookingId =
        linkedType === "booking" && linkedId
          ? ctx.db.normalizeId("bookings", linkedId)
          : null;
      const threadTake = Math.min(
        MAX_THREADS_PER_CONVERSATION_LIST,
        remainingThreadBudget,
      );
      const threadRows =
        threadTake > 0
          ? await ctx.db
              .query("commsThreads")
              .withIndex("by_conversation", (q) =>
                q.eq("conversationId", conversation._id),
              )
              .order("desc")
              .take(threadTake)
          : [];
      remainingThreadBudget -= threadRows.length;
      const sortedThreads = [...threadRows].sort((a, b) => {
        const aAt = a.lastMessageAt ?? a._creationTime;
        const bAt = b.lastMessageAt ?? b._creationTime;
        if (bAt !== aAt) return bAt - aAt;
        if (b._creationTime !== a._creationTime) {
          return b._creationTime - a._creationTime;
        }
        return a._id < b._id ? -1 : a._id > b._id ? 1 : 0;
      });
      const threads = [];
      let unreadCount = 0;
      for (const thread of sortedThreads) {
        const read = await ctx.db
          .query("commsReads")
          .withIndex("by_thread_user", (q) =>
            q
              .eq("threadId", thread._id)
              .eq("userProfileId", ctx.actor.profile._id),
          )
          .first();
        const threadUnread = Math.max(
          0,
          thread.messageCount - (read?.lastReadMessageCount ?? 0),
        );
        unreadCount += threadUnread;
        threads.push({
          _id: thread._id,
          conversationId: thread.conversationId,
          title: thread.title,
          archived: thread.archived,
          lastMessageAt: thread.lastMessageAt ?? null,
          messageCount: thread.messageCount,
          unreadCount: threadUnread,
          linkedType,
          linkedId,
          bookingId,
        });
      }
      out.push({
        _id: conversation._id,
        conversationId: conversation._id,
        title: conversation.title,
        kind: conversation.kind,
        visibility: conversation.visibility,
        archived: conversation.archived,
        lastMessageAt: conversation.lastMessageAt ?? null,
        unreadCount,
        isMember,
        linkedType,
        linkedId,
        bookingId,
        threads,
      });
    }
    return out;
  },
});

export const createThread = authzMutation({
  rateLimit: "createThread",
  args: {
    conversationId: v.id("commsConversations"),
    title: v.string(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const conversation = await loadConversation(
      ctx,
      args.conversationId,
      org._id,
    );
    await requireConversationAccess(ctx, conversation);
    await assertConversationWritable(ctx, conversation);
    const title = assertTitle(args.title, "title");
    const threadId = await ctx.db.insert("commsThreads", {
      organizationId: org._id,
      conversationId: conversation._id,
      title,
      createdBy: ctx.actor.profile._id,
      archived: false,
      messageCount: 0,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "thread.created",
      targetType: "commsThread",
      targetId: threadId,
      details: title,
    });
    return { threadId };
  },
});

export const listThreads = authzQuery({
  args: {
    conversationId: v.id("commsConversations"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const conversation = await requireConversationForActor(
      ctx,
      args.conversationId,
      org._id,
    );
    const limit = args.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new ConvexError("limit must be an integer in [1, 200]");
    }
    const threads = await ctx.db
      .query("commsThreads")
      .withIndex("by_conversation", (q) =>
        q.eq("conversationId", conversation._id),
      )
      .order("desc")
      .take(limit);
    const out = [];
    for (const thread of threads) {
      const read = await ctx.db
        .query("commsReads")
        .withIndex("by_thread_user", (q) =>
          q
            .eq("threadId", thread._id)
            .eq("userProfileId", ctx.actor.profile._id),
        )
        .first();
      out.push({
        _id: thread._id,
        conversationId: thread.conversationId,
        title: thread.title,
        archived: thread.archived,
        lastMessageAt: thread.lastMessageAt ?? null,
        messageCount: thread.messageCount,
        unreadCount: Math.max(
          0,
          thread.messageCount - (read?.lastReadMessageCount ?? 0),
        ),
      });
    }
    return out;
  },
});

export const listMessages = authzQuery({
  args: {
    threadId: v.id("commsThreads"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const limit = args.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new ConvexError("limit must be an integer in [1, 100]");
    }
    const thread = await loadThread(ctx, args.threadId, org._id);
    await requireConversationForActor(ctx, thread.conversationId, org._id);
    const rows = await ctx.db
      .query("commsMessages")
      .withIndex("by_thread", (q) => q.eq("threadId", thread._id))
      .order("desc")
      .take(limit);
    const cache = createMessageDtoCache();
    const out = [];
    for (const message of [...rows].reverse()) {
      out.push(await buildMessageDto(ctx, org._id, cache, message));
    }
    return out;
  },
});

function sanitizeMessagePaginationOpts<
  T extends {
    numItems: number;
    cursor: string | null;
    maximumRowsRead?: number;
    maximumBytesRead?: number;
  },
>(opts: T): T {
  if (
    !Number.isSafeInteger(opts.numItems) ||
    opts.numItems < 1 ||
    opts.numItems > MAX_PAGINATED_MESSAGES
  ) {
    throw new ConvexError(
      `paginationOpts.numItems must be an integer in [1, ${MAX_PAGINATED_MESSAGES}]`,
    );
  }
  const clampPositive = (
    value: number | undefined,
    field: string,
    max: number,
  ): number | undefined => {
    if (value === undefined) return undefined;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new ConvexError(`${field} must be a positive safe integer`);
    }
    return Math.min(value, max);
  };
  const maximumRowsRead = clampPositive(
    opts.maximumRowsRead,
    "paginationOpts.maximumRowsRead",
    MAX_PAGINATION_ROWS_READ,
  );
  const maximumBytesRead = clampPositive(
    opts.maximumBytesRead,
    "paginationOpts.maximumBytesRead",
    MAX_PAGINATION_BYTES_READ,
  );
  return {
    ...opts,
    ...(maximumRowsRead !== undefined ? { maximumRowsRead } : {}),
    ...(maximumBytesRead !== undefined ? { maximumBytesRead } : {}),
  };
}

export const getMessagesPaginated = authzQuery({
  args: {
    conversationId: v.optional(v.id("commsConversations")),
    threadId: v.id("commsThreads"),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const paginationOpts = sanitizeMessagePaginationOpts(args.paginationOpts);
    const thread = await loadThread(ctx, args.threadId, org._id);
    if (
      args.conversationId !== undefined &&
      args.conversationId !== thread.conversationId
    ) {
      throw new ConvexError("Thread does not belong to this conversation");
    }
    await requireConversationForActor(ctx, thread.conversationId, org._id);
    const result = await ctx.db
      .query("commsMessages")
      .withIndex("by_thread_created", (q) => q.eq("threadId", thread._id))
      .order("desc")
      .paginate(paginationOpts);
    const cache = createMessageDtoCache();
    const page = [];
    for (const message of result.page) {
      if (
        message.organizationId !== org._id ||
        message.conversationId !== thread.conversationId
      ) {
        continue;
      }
      page.push(await buildMessageDto(ctx, org._id, cache, message));
    }
    return { ...result, page };
  },
});

export const sendMessage = authzMutation({
  rateLimit: "sendMessage",
  args: {
    conversationId: v.id("commsConversations"),
    threadId: v.id("commsThreads"),
    content: v.string(),
    clientRequestId: v.optional(v.string()),
    attachmentFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const conversation = await loadConversation(
      ctx,
      args.conversationId,
      org._id,
    );
    await requireConversationAccess(ctx, conversation);
    await assertConversationWritable(ctx, conversation);
    const thread = await loadThread(ctx, args.threadId, org._id);
    if (thread.conversationId !== conversation._id) {
      throw new ConvexError("Thread does not belong to this conversation");
    }
    if (thread.archived) throw new ConvexError("Thread is archived");
    const rawAttachmentIds = args.attachmentFileIds ?? [];
    if (rawAttachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new ConvexError(
        `At most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments are allowed per message`,
      );
    }
    const attachmentFileIds = [...new Set(rawAttachmentIds)];
    const content = args.content.trim();
    if (!content && attachmentFileIds.length === 0) {
      throw new ConvexError("Message content must not be empty");
    }
    if (content.length > 4000) {
      throw new ConvexError("Message content must be at most 4000 characters");
    }
    const trimmedRequestId = args.clientRequestId?.trim();
    if (
      trimmedRequestId !== undefined &&
      trimmedRequestId.length > MAX_CLIENT_REQUEST_ID_LENGTH
    ) {
      throw new ConvexError(
        `clientRequestId must be at most ${MAX_CLIENT_REQUEST_ID_LENGTH} characters`,
      );
    }
    const clientRequestId =
      trimmedRequestId && trimmedRequestId.length > 0
        ? trimmedRequestId
        : undefined;
    const dedupKey = clientRequestId
      ? buildIdempotencyKey([
          "message",
          ctx.actor.profile._id,
          conversation._id,
          thread._id,
          clientRequestId,
        ])
      : undefined;
    if (dedupKey) {
      const existing = await ctx.db
        .query("commsMessages")
        .withIndex("by_org_idempotency", (q) =>
          q.eq("organizationId", org._id).eq("idempotencyKey", dedupKey),
        )
        .first();
      if (existing) {
        return { messageId: existing._id, deduplicated: true };
      }
    }
    const now = Date.now();
    const bypassModeration = textModerationBypassEnabled();
    const hasProviderKey = Boolean(process.env.OPENAI_API_KEY);
    const moderationStatus: "clean" | "pending" | "failed" = bypassModeration
      ? "clean"
      : hasProviderKey
        ? "pending"
        : "failed";
    const messageId = await ctx.db.insert("commsMessages", {
      organizationId: org._id,
      conversationId: conversation._id,
      threadId: thread._id,
      senderKind: "user",
      senderProfileId: ctx.actor.profile._id,
      content,
      idempotencyKey: dedupKey,
      attachmentFileIds:
        attachmentFileIds.length > 0 ? attachmentFileIds : undefined,
      moderationStatus,
      createdAt: now,
    });
    if (attachmentFileIds.length > 0) {
      const claimed = await claimGatewayFileIds(ctx, {
        fileIds: attachmentFileIds,
        claimedByType: "commsMessage",
        claimedById: messageId,
        actorProfileId: ctx.actor.profile._id,
        organizationId: org._id,
      });
      if (claimed.length !== attachmentFileIds.length) {
        throw new ConvexError("Failed to claim one or more attachments");
      }
    }
    const nextCount = thread.messageCount + 1;
    await ctx.db.patch("commsThreads", thread._id, {
      messageCount: nextCount,
      lastMessageAt: now,
    });
    await ctx.db.patch("commsConversations", conversation._id, {
      lastMessageAt: now,
    });
    // A sender's own message is already read: upsert their read cursor.
    const senderRead = await ctx.db
      .query("commsReads")
      .withIndex("by_thread_user", (q) =>
        q.eq("threadId", thread._id).eq("userProfileId", ctx.actor.profile._id),
      )
      .first();
    if (senderRead) {
      await ctx.db.patch("commsReads", senderRead._id, {
        lastReadMessageCount: Math.max(
          senderRead.lastReadMessageCount,
          nextCount,
        ),
        lastReadAt: now,
      });
    } else {
      await ctx.db.insert("commsReads", {
        organizationId: org._id,
        threadId: thread._id,
        userProfileId: ctx.actor.profile._id,
        lastReadMessageCount: nextCount,
        lastReadAt: now,
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "message.sent",
      targetType: "commsMessage",
      targetId: messageId,
      details: thread._id,
    });
    if (moderationStatus === "pending") {
      await ctx.scheduler.runAfter(0, internal.comms.chat.moderateMessage, {
        messageId,
        attempt: 0,
      });
    }
    return { messageId, deduplicated: false };
  },
});

export const markThreadRead = authzMutation({
  rateLimit: "markThreadRead",
  args: {
    threadId: v.id("commsThreads"),
    // Optional client-observed message count; supports both common names.
    seenMessageCount: v.optional(v.number()),
    readUpToCount: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const thread = await loadThread(ctx, args.threadId, org._id);
    await requireConversationForActor(ctx, thread.conversationId, org._id);
    const provided = args.seenMessageCount ?? args.readUpToCount;
    if (
      provided !== undefined &&
      (!Number.isSafeInteger(provided) || provided < 0)
    ) {
      throw new ConvexError(
        "seenMessageCount must be a non-negative safe integer",
      );
    }
    const targetCount = Math.min(
      thread.messageCount,
      provided ?? thread.messageCount,
    );
    const existing = await ctx.db
      .query("commsReads")
      .withIndex("by_thread_user", (q) =>
        q.eq("threadId", thread._id).eq("userProfileId", ctx.actor.profile._id),
      )
      .first();
    const currentCount = existing?.lastReadMessageCount ?? 0;
    const newCount = Math.max(currentCount, targetCount);
    if (existing && newCount === existing.lastReadMessageCount) {
      return { threadId: thread._id, lastReadMessageCount: newCount };
    }
    if (!existing && newCount === 0) {
      return { threadId: thread._id, lastReadMessageCount: 0 };
    }
    const now = Date.now();
    if (existing) {
      await ctx.db.patch("commsReads", existing._id, {
        lastReadMessageCount: newCount,
        lastReadAt: now,
      });
    } else {
      await ctx.db.insert("commsReads", {
        organizationId: org._id,
        threadId: thread._id,
        userProfileId: ctx.actor.profile._id,
        lastReadMessageCount: newCount,
        lastReadAt: now,
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "thread.read",
      targetType: "commsThread",
      targetId: thread._id,
      details: String(newCount),
    });
    return { threadId: thread._id, lastReadMessageCount: newCount };
  },
});

export const getThreadStatus = authzQuery({
  args: { threadId: v.id("commsThreads") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const thread = await loadThread(ctx, args.threadId, org._id);
    const conversation = await requireConversationForActor(
      ctx,
      thread.conversationId,
      org._id,
    );
    if (conversation.linkedType !== "booking") return null;
    const bookingId = conversation.linkedId
      ? ctx.db.normalizeId("bookings", conversation.linkedId)
      : null;
    if (!bookingId) return null;
    const booking = await ctx.db.get("bookings", bookingId);
    if (!booking || booking.organizationId !== org._id) return null;
    if (thread.archived) return null;
    if (
      booking.status !== "cancelled" &&
      booking.status !== "rejected" &&
      booking.status !== "claimed"
    ) {
      return null;
    }
    return {
      bookingId: booking._id,
      status: booking.status,
      kind: booking.kind,
      type: booking.kind === "event" ? "WORKSHOP" : "FABRICATION",
      archivalDeadline: booking.archivalDeadline ?? null,
    };
  },
});

// ---------------------------------------------------------------------------
// Internal helpers used by the outbox consumers (system messages). These are
// generic writable helpers: callers pass data resolved from their own domain.
// ---------------------------------------------------------------------------

export async function ensureEntityConversation(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    linkedType: string;
    linkedId: string;
    title: string;
    memberProfileIds: Array<Id<"userProfile">>;
    createdBy?: Id<"userProfile">;
  },
): Promise<{
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads">;
}> {
  const existing = await ctx.db
    .query("commsConversations")
    .withIndex("by_org_linked", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("linkedType", args.linkedType)
        .eq("linkedId", args.linkedId),
    )
    .first();
  let conversationId: Id<"commsConversations">;
  const wasArchived = existing?.archived === true;
  let allowUnarchive = true;
  if (args.linkedType === "booking") {
    allowUnarchive = false;
    const linkedBookingId = ctx.db.normalizeId("bookings", args.linkedId);
    if (linkedBookingId) {
      const linkedBooking = await ctx.db.get("bookings", linkedBookingId);
      if (
        linkedBooking &&
        linkedBooking.organizationId === args.organizationId &&
        !TERMINAL_BOOKING_STATUSES.has(linkedBooking.status)
      ) {
        allowUnarchive = true;
      }
    }
  }
  const shouldUnarchive = wasArchived && allowUnarchive;
  if (existing) {
    conversationId = existing._id;
    // Linked conversations are system-owned/private. Reusing an existing
    // (possibly pre-fix org-visible or archived) row: force it private,
    // unarchive it only while the linked booking is non-terminal, and repair
    // linking metadata.
    const patch: Partial<Doc<"commsConversations">> = {};
    if (existing.visibility !== "private") patch.visibility = "private";
    if (existing.kind !== "linked") patch.kind = "linked";
    if (shouldUnarchive) patch.archived = false;
    if (existing.title !== args.title) patch.title = args.title;
    if (existing.linkedType !== args.linkedType) {
      patch.linkedType = args.linkedType;
    }
    if (existing.linkedId !== args.linkedId) patch.linkedId = args.linkedId;
    if (existing.createdBy === undefined && args.createdBy !== undefined) {
      patch.createdBy = args.createdBy;
    }
    if (Object.keys(patch).length > 0) {
      await ctx.db.patch("commsConversations", existing._id, patch);
    }
  } else {
    conversationId = await ctx.db.insert("commsConversations", {
      organizationId: args.organizationId,
      title: args.title,
      kind: "linked",
      visibility: "private",
      linkedType: args.linkedType,
      linkedId: args.linkedId,
      createdBy: args.createdBy,
      archived: false,
    });
  }

  const uniqueMembers = [...new Set(args.memberProfileIds)];
  const desiredMembers = new Set(uniqueMembers);
  const existingMembers = await ctx.db
    .query("commsMembers")
    .withIndex("by_conversation_user", (q) =>
      q.eq("conversationId", conversationId),
    )
    .take(MAX_MEMBERS);
  const existingMemberIds = new Set(
    existingMembers.map((row) => row.userProfileId),
  );
  const threads = await ctx.db
    .query("commsThreads")
    .withIndex("by_conversation", (q) => q.eq("conversationId", conversationId))
    .order("asc")
    .take(MAX_MEMBERS);
  if (shouldUnarchive) {
    for (const thread of threads) {
      if (thread.archived) {
        await ctx.db.patch("commsThreads", thread._id, { archived: false });
      }
    }
  }
  for (const row of existingMembers) {
    if (desiredMembers.has(row.userProfileId)) continue;
    await ctx.db.delete("commsMembers", row._id);
    await deleteMemberTraces(ctx, conversationId, row.userProfileId);
  }
  for (const userProfileId of uniqueMembers) {
    if (existingMemberIds.has(userProfileId)) continue;
    await ctx.db.insert("commsMembers", {
      organizationId: args.organizationId,
      conversationId,
      userProfileId,
    });
  }
  let threadId = threads[0]?._id;
  if (!threadId) {
    threadId = await ctx.db.insert("commsThreads", {
      organizationId: args.organizationId,
      conversationId,
      title: "Updates",
      archived: false,
      messageCount: 0,
    });
  }
  return { conversationId, threadId };
}

export async function postSystemMessage(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    conversationId: Id<"commsConversations">;
    threadId: Id<"commsThreads">;
    content: string;
    idempotencyKey: string;
  },
): Promise<{ messageId: Id<"commsMessages">; deduplicated: boolean }> {
  const existing = await ctx.db
    .query("commsMessages")
    .withIndex("by_org_idempotency", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("idempotencyKey", args.idempotencyKey),
    )
    .first();
  if (existing) {
    return { messageId: existing._id, deduplicated: true };
  }
  const thread = await ctx.db.get("commsThreads", args.threadId);
  if (
    !thread ||
    thread.organizationId !== args.organizationId ||
    thread.conversationId !== args.conversationId
  ) {
    throw new Error("System message target thread not found");
  }
  const conversation = await ctx.db.get(
    "commsConversations",
    args.conversationId,
  );
  if (!conversation || conversation.organizationId !== args.organizationId) {
    throw new Error("System message target conversation not found");
  }
  const now = Date.now();
  const messageId = await ctx.db.insert("commsMessages", {
    organizationId: args.organizationId,
    conversationId: args.conversationId,
    threadId: args.threadId,
    senderKind: "system",
    content: args.content,
    idempotencyKey: args.idempotencyKey,
    createdAt: now,
  });
  await ctx.db.patch("commsThreads", thread._id, {
    messageCount: thread.messageCount + 1,
    lastMessageAt: now,
  });
  await ctx.db.patch("commsConversations", conversation._id, {
    lastMessageAt: now,
  });
  return { messageId, deduplicated: false };
}

// ---------------------------------------------------------------------------
// Internal message moderation + booking archival consumer hooks.
// ---------------------------------------------------------------------------

export const getMessageInternal = internalQuery({
  args: { messageId: v.id("commsMessages") },
  handler: async (ctx, args) => {
    return await ctx.db.get("commsMessages", args.messageId);
  },
});

export const applyMessageModeration = internalMutation({
  args: {
    messageId: v.id("commsMessages"),
    status: v.union(
      v.literal("pending"),
      v.literal("clean"),
      v.literal("flagged"),
      v.literal("failed"),
    ),
    category: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const message = await ctx.db.get("commsMessages", args.messageId);
    if (!message) return;
    // Fail closed: never downgrade a flagged or failed message back to a
    // visible state. Pending/undefined/clean rows can transition so explicit
    // manual flagging and retry completion both work.
    if (message.moderationStatus === "flagged" && args.status !== "flagged") {
      return;
    }
    if (
      message.moderationStatus === "failed" &&
      (args.status === "clean" || args.status === "pending")
    ) {
      return;
    }
    await ctx.db.patch("commsMessages", message._id, {
      moderationStatus: args.status,
      ...(args.status === "flagged" && args.category
        ? { moderationCategory: args.category }
        : { moderationCategory: undefined }),
    });
  },
});

export const moderateMessage = internalAction({
  args: {
    messageId: v.id("commsMessages"),
    attempt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const attempt = args.attempt ?? 0;
    if (!Number.isSafeInteger(attempt) || attempt < 0) return;
    try {
      const message = await ctx.runQuery(
        internal.comms.chat.getMessageInternal,
        { messageId: args.messageId },
      );
      if (!message) return;
      if (
        message.moderationStatus !== undefined &&
        message.moderationStatus !== "pending"
      ) {
        return;
      }
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        throw new Error("OPENAI_API_KEY not configured");
      }
      if (!message.content.trim()) {
        await ctx.runMutation(internal.comms.chat.applyMessageModeration, {
          messageId: args.messageId,
          status: "clean",
        });
        return;
      }
      const response = await fetch("https://api.openai.com/v1/moderations", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "omni-moderation-latest",
          input: message.content,
        }),
        signal: AbortSignal.timeout(MODERATION_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(
          `OpenAI moderation request failed with status ${response.status}`,
        );
      }
      const payload = (await response.json()) as unknown;
      const resultsValue =
        typeof payload === "object" && payload !== null && "results" in payload
          ? (payload as { results?: unknown }).results
          : undefined;
      assertModerationResultsComplete(resultsValue, 1);
      const items = resultsValue.map((result) => {
        const categoriesObj =
          result.categories !== undefined
            ? (result.categories as Record<string, unknown>)
            : {};
        const categories = Object.entries(categoriesObj)
          .filter(([, flag]) => flag === true)
          .map(([key]) => MODERATION_CATEGORY_LABELS[key] ?? key);
        return {
          flagged: result.flagged === true || categories.length > 0,
          categories,
        };
      });
      const aggregated = aggregateModerationResults(items);
      const category = aggregated.categories.join(", ");
      await ctx.runMutation(internal.comms.chat.applyMessageModeration, {
        messageId: args.messageId,
        status: aggregated.flagged ? "flagged" : "clean",
        ...(aggregated.flagged && category ? { category } : {}),
      });
    } catch (e) {
      console.error("Message moderation failed:", e);
      const failures = attempt + 1;
      if (failures < MAX_MODERATION_ATTEMPTS) {
        const retryDelayMs = retryBackoffSeconds(attempt) * 1000;
        await ctx.scheduler.runAfter(
          retryDelayMs,
          internal.comms.chat.moderateMessage,
          { messageId: args.messageId, attempt: attempt + 1 },
        );
      } else {
        try {
          await ctx.runMutation(internal.comms.chat.applyMessageModeration, {
            messageId: args.messageId,
            status: "failed",
          });
        } catch (applyError) {
          console.error(
            "Failed to mark message moderation failed:",
            applyError,
          );
        }
      }
    }
  },
});

export const archiveConversationForBooking = internalMutation({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, args) => {
    const booking = await ctx.db.get("bookings", args.bookingId);
    if (!booking) return { archived: false, threadsArchived: 0 };
    if (
      booking.status !== "cancelled" &&
      booking.status !== "rejected" &&
      booking.status !== "claimed"
    ) {
      return { archived: false, threadsArchived: 0 };
    }
    const now = Date.now();
    if (
      booking.archivalDeadline !== undefined &&
      booking.archivalDeadline > now
    ) {
      return { archived: false, threadsArchived: 0 };
    }
    const conversations = await ctx.db
      .query("commsConversations")
      .withIndex("by_org_linked", (q) =>
        q
          .eq("organizationId", booking.organizationId)
          .eq("linkedType", "booking")
          .eq("linkedId", String(booking._id)),
      )
      .take(50);
    if (conversations.length === 0) {
      return { archived: false, threadsArchived: 0 };
    }
    let threadsArchived = 0;
    for (const conversation of conversations) {
      if (conversation.organizationId !== booking.organizationId) continue;
      const threads = await ctx.db
        .query("commsThreads")
        .withIndex("by_conversation", (q) =>
          q.eq("conversationId", conversation._id),
        )
        .take(MAX_MEMBERS);
      let archivedInConversation = 0;
      for (const thread of threads) {
        if (thread.archived) continue;
        await ctx.db.patch("commsThreads", thread._id, { archived: true });
        await postSystemMessage(ctx, {
          organizationId: conversation.organizationId,
          conversationId: conversation._id,
          threadId: thread._id,
          content: "This thread has been archived.",
          idempotencyKey: buildIdempotencyKey([
            "comms-archive",
            String(thread._id),
          ]),
        });
        await writeAudit(ctx, {
          organizationId: conversation.organizationId,
          action: "comms.threadArchived",
          targetType: "commsThread",
          targetId: thread._id,
          details: String(booking._id),
        });
        archivedInConversation++;
        threadsArchived++;
      }
      if (!conversation.archived) {
        await ctx.db.patch("commsConversations", conversation._id, {
          archived: true,
          ...(archivedInConversation > 0 ? { lastMessageAt: now } : {}),
        });
      } else if (archivedInConversation > 0) {
        await ctx.db.patch("commsConversations", conversation._id, {
          lastMessageAt: now,
        });
      }
    }
    return { archived: threadsArchived > 0, threadsArchived };
  },
});
