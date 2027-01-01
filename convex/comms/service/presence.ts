// Comms presence service: delegates room/session presence to @convex-dev/presence
// while keeping org/conversation authorization and member DTO projection here.
import { Presence } from "@convex-dev/presence";
import { ConvexError } from "convex/values";
import { components } from "../../_generated/api";
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { type Actor, requireOrganization } from "../../lib/authz";
import { compareStrings } from "../../lib/invariants";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";
import {
  findConversationMember,
  isActiveOrgMemberProfile,
  mapSequential,
  requireConversationForActor,
} from "./access";

const presence = new Presence<string, Id<"userProfile">>(components.presence);

const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const MIN_HEARTBEAT_INTERVAL_MS = 5_000;
const MAX_HEARTBEAT_INTERVAL_MS = 120_000;
const MAX_TOKEN_LENGTH = 128;
const MAX_PRESENCE_MEMBERS = 500;

type HeartbeatCtx = Pick<MutationCtx, "db" | "runQuery" | "runMutation"> & {
  actor: Actor;
};
type DisconnectCtx = Pick<MutationCtx, "runQuery" | "runMutation">;
type ListCtx = Pick<QueryCtx, "db" | "storage" | "runQuery"> & {
  actor: Actor;
};
type ComponentMutationCtx = Pick<MutationCtx, "runQuery" | "runMutation">;

export function presenceRoomId(
  organizationId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
): string {
  return `${organizationId}:${conversationId}`;
}

function assertNonEmptyToken(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TOKEN_LENGTH) {
    throw new ConvexError(
      `${field} must be a non-empty string of at most ${MAX_TOKEN_LENGTH} characters`,
    );
  }
  return trimmed;
}

export async function heartbeatPresence(
  ctx: HeartbeatCtx,
  args: {
    conversationId: Id<"commsConversations">;
    sessionId?: string;
    intervalMs?: number;
  },
): Promise<{ sessionToken: string }> {
  const org = requireOrganization(ctx.actor);
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  if (conversation.archived) {
    throw new ConvexError("Conversation is archived");
  }
  const intervalMs = args.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs < MIN_HEARTBEAT_INTERVAL_MS ||
    intervalMs > MAX_HEARTBEAT_INTERVAL_MS
  ) {
    throw new ConvexError(
      `intervalMs must be an integer in [${MIN_HEARTBEAT_INTERVAL_MS}, ${MAX_HEARTBEAT_INTERVAL_MS}]`,
    );
  }
  const roomId = presenceRoomId(org._id, conversation._id);
  const clientSession =
    args.sessionId !== undefined
      ? assertNonEmptyToken(args.sessionId, "sessionId")
      : "default";
  const sessionId = `${roomId}:${ctx.actor.profile._id}:${clientSession}`;
  const { sessionToken } = await presence.heartbeat(
    ctx,
    roomId,
    ctx.actor.profile._id,
    sessionId,
    intervalMs,
  );
  return { sessionToken };
}

export async function disconnectPresence(
  ctx: DisconnectCtx,
  args: { sessionToken: string },
): Promise<null> {
  const sessionToken = assertNonEmptyToken(args.sessionToken, "sessionToken");
  return await presence.disconnect(ctx, sessionToken);
}

export async function listPresenceForConversation(
  ctx: ListCtx,
  args: { conversationId: Id<"commsConversations"> },
) {
  const org = requireOrganization(ctx.actor);
  const conversation = await requireConversationForActor(
    ctx,
    args.conversationId,
    org._id,
  );
  const online = await presence.listRoom(
    ctx,
    presenceRoomId(org._id, conversation._id),
    true,
    MAX_PRESENCE_MEMBERS,
  );
  const entries = await mapSequential(online, async (entry) => {
    const userProfileId = ctx.db.normalizeId("userProfile", entry.userId);
    if (!userProfileId) return null;
    const member = await findConversationMember(
      ctx,
      conversation._id,
      userProfileId,
    );
    if (!member) return null;
    const profile = await isActiveOrgMemberProfile(ctx, org._id, userProfileId);
    if (!profile) return null;
    return {
      userProfileId,
      name: profile.name,
      profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
    };
  });
  return entries.sort((a, b) =>
    compareStrings(a.userProfileId, b.userProfileId),
  );
}

export async function removeMemberPresence(
  ctx: ComponentMutationCtx,
  organizationId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
  userProfileId: Id<"userProfile">,
): Promise<void> {
  await presence.removeRoomUser(
    ctx,
    presenceRoomId(organizationId, conversationId),
    userProfileId,
  );
}

export async function removeConversationPresence(
  ctx: ComponentMutationCtx,
  organizationId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
): Promise<void> {
  await presence.removeRoom(
    ctx,
    presenceRoomId(organizationId, conversationId),
  );
}
