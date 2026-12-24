// Phase 4/7 comms chat access domain service: owns shared conversation/thread
// access gates, active organization-member checks, member trace cleanup, and
// title validation used by the chat endpoints and cross-domain consumers.
// The compatible convex/comms/chat.ts module re-exports the cross-domain
// helpers (`requireConversationForActor`, `isActiveOrgMemberProfile`) for
// presence/outbox callers.
//
// Cross-domain booking and identity reads route through the bookings and
// identity service APIs; only comms table access lives in this module.
import { ConvexError } from "convex/values";
import type { Relationship } from "../../../shared/policy";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { getBookingById } from "../../bookings/service";
import {
  getMembershipForOrgUser,
  getProfileById,
  isActiveOrgMembership,
  isProfileSuspendedProfile,
} from "../../identity/service";
import { type Actor, actorIsStaffTier, requirePolicy } from "../../lib/authz";

const CLOSED_BOOKING_STATUSES = new Set(["cancelled", "rejected", "claimed"]);

/** Maximum conversation members read/scanned by chat listings and syncs. */
export const MAX_MEMBERS = 500;

/** Minimal db context for chat read helpers and access gates. */
export type ReadCtx = { db: QueryCtx["db"] };

/** Minimal db context for chat write helpers and access gates. */
export type WriteCtx = { db: MutationCtx["db"] };

/** Read context carrying the authz-resolved actor. */
export type ActorReadCtx = ReadCtx & { actor: Actor };

/** Write context carrying the authz-resolved actor. */
export type ActorWriteCtx = WriteCtx & { actor: Actor };

/** Query context with storage access for DTO profile-picture resolution. */
export type ActorReadStorageCtx = Pick<QueryCtx, "db" | "storage"> & {
  actor: Actor;
};

/**
 * Remove every direct comms membership row for an organization member during
 * identity offboarding. Queries `by_org_user` in bounded batches (100 rows per
 * query, draining until no rows remain) and deletes only `commsMembers` rows;
 * presence/read-cursor traces are intentionally left untouched to match the
 * existing offboarding behavior (they grant no conversation access once the
 * membership rows are gone). Returns the number of member rows removed.
 */
export async function removeOrgMemberCommsAccess(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    userProfileId: Id<"userProfile">;
  },
): Promise<{ removedMemberRows: number }> {
  let removedMemberRows = 0;
  while (true) {
    const rows = await ctx.db
      .query("commsMembers")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("userProfileId", args.userProfileId),
      )
      .take(100);
    for (const row of rows) {
      await ctx.db.delete("commsMembers", row._id);
      removedMemberRows += 1;
    }
    if (rows.length < 100) break;
  }
  return { removedMemberRows };
}

/**
 * Load a conversation by id scoped to an organization. Throws
 * `Conversation not found in this organization` when missing or owned by
 * another organization. Cross-domain callers should use this source helper
 * instead of reading `commsConversations` directly.
 */
export async function loadConversation(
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

/**
 * Load a thread by id scoped to an organization. Throws
 * `Thread not found in this organization` when missing or owned by another
 * organization. Cross-domain callers should use this source helper instead of
 * reading `commsThreads` directly.
 */
export async function loadThread(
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

/**
 * Require `chat.participate` for the actor on an already-loaded conversation:
 * explicit conversation membership or org-visible conversations give policy
 * relationship `member`; staff tier / platform admins are allowed by the
 * shared policy engine. Private non-member callers fail with
 * `Forbidden: not-a-room-member`.
 */
export async function requireConversationAccess(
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

/**
 * Throw when a conversation is archived, or when it is linked to a booking in
 * a closed (`cancelled`/`rejected`/`claimed`) status inside the same
 * organization. Booking reads route through the bookings service API.
 */
export async function assertConversationWritable(
  ctx: Pick<ReadCtx, "db">,
  conversation: Doc<"commsConversations">,
): Promise<void> {
  if (conversation.archived) {
    throw new ConvexError("Conversation is archived");
  }
  if (conversation.linkedType === "booking" && conversation.linkedId) {
    const bookingId = ctx.db.normalizeId("bookings", conversation.linkedId);
    if (bookingId) {
      const booking = await getBookingById(ctx, {
        bookingId,
        organizationId: conversation.organizationId,
      });
      if (booking && CLOSED_BOOKING_STATUSES.has(booking.status)) {
        throw new ConvexError("Conversation is closed for this booking");
      }
    }
  }
}

/**
 * Load a conversation scoped to the organization and enforce awaited
 * `chat.participate` access for the actor (explicit member or org-visible via
 * relationship `member`; staff-tier/platform-admin policy allowed). Throws
 * `Conversation not found in this organization` for missing or cross-org ids
 * and `Forbidden: not-a-room-member` when denied. Exported as the cross-domain
 * conversation access API and re-exported from `convex/comms/chat.ts` for
 * presence/outbox callers.
 */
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

/**
 * Load the unsuspended profile and active membership for a profile id inside
 * an organization; returns `null` when the profile is missing or suspended, or
 * when the membership is absent/non-active. Identity reads route through the
 * identity service API.
 */
export async function loadActiveOrgMember(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileId: Id<"userProfile">,
): Promise<{
  profile: Doc<"userProfile">;
  membership: Doc<"memberships">;
} | null> {
  const profile = await getProfileById(ctx, profileId);
  if (!profile || isProfileSuspendedProfile(profile)) return null;
  const membership = await getMembershipForOrgUser(
    ctx,
    organizationId,
    profileId,
  );
  if (!membership || !isActiveOrgMembership(membership)) return null;
  return { profile, membership };
}

/**
 * Return the profile when it is an active, non-suspended member of the
 * organization, otherwise `null`. Cross-domain API re-exported from
 * `convex/comms/chat.ts` (presence uses it to filter listings to active org
 * members).
 */
export async function isActiveOrgMemberProfile(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileId: Id<"userProfile">,
): Promise<Doc<"userProfile"> | null> {
  const active = await loadActiveOrgMember(ctx, organizationId, profileId);
  return active?.profile ?? null;
}

/**
 * Require an active, unsuspended organization member for a target profile;
 * throws a single non-distinguishing error for missing/suspended profiles,
 * non-members, and suspended memberships.
 */
export async function requireActiveOrgMember(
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

/**
 * Require conversation management rights: staff tier (owner/admin/staff or
 * platform.admin via `actorIsStaffTier`) or the conversation creator. Throws
 * `Forbidden: insufficient-role` otherwise.
 */
export function requireConversationManagement(
  actor: Actor,
  conversation: Doc<"commsConversations">,
): void {
  if (actorIsStaffTier(actor)) return;
  if (
    conversation.createdBy !== undefined &&
    conversation.createdBy === actor.profile._id
  ) {
    return;
  }
  throw new ConvexError("Forbidden: insufficient-role");
}

/**
 * Trim and validate a conversation/thread title: must be non-empty and at
 * most 200 characters; throws `ConvexError` naming the supplied field.
 */
export function assertTitle(title: string, field: string): string {
  const trimmed = title.trim();
  if (!trimmed) throw new ConvexError(`${field} must not be empty`);
  if (trimmed.length > 200) {
    throw new ConvexError(`${field} must be at most 200 characters`);
  }
  return trimmed;
}

/**
 * Delete all presence rows for the member/conversation and every read cursor
 * across every thread in the conversation (bounded 100-row loops draining
 * until no matching rows remain; the thread scan paginates past old caps).
 * Used on member removal and entity conversation member synchronization.
 */
export async function deleteMemberTraces(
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
