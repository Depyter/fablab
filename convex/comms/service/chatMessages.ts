// Comms chat messages service: listing, pagination, sending, DTO projection,
// and message moderation state/actions.
import type { PaginationOptions } from "convex/server";
import { ConvexError } from "convex/values";
import { idempotencyKey as buildIdempotencyKey } from "../../../shared/notifications";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import {
  enqueueTargetModeration,
  isModerationStaff,
} from "../../content/service";
import {
  claimGatewayFileIds,
  resolveFileRef,
  textModerationBypassEnabled,
} from "../../filesGateway/service";
import {
  getMembershipForOrgUser,
  getProfileById,
} from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import {
  type Actor,
  requireOrganization,
  requirePolicy,
} from "../../lib/authz";
import { getOpenAiConfig } from "../../lib/config";
import {
  type DisplayLegacyRole,
  displayLegacyRoleFor,
} from "../../lib/displayRole";
import { resolveScanLimit } from "../../lib/invariants";
import {
  assertModerationStatus,
  assertModerationTransition,
  isModerationVisible,
  type ModerationStatus,
} from "../../lib/moderationState";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";
import {
  type ActorReadStorageCtx,
  assertConversationWritable,
  findReadRow,
  loadConversation,
  loadThread,
  mapSequential,
  type ReadCtx,
  requireConversationAccess,
  requireConversationForActor,
  type WriteCtx,
  writeReadCursor,
} from "./access";

const MAX_CLIENT_REQUEST_ID_LENGTH = 200;
const MAX_ATTACHMENTS_PER_MESSAGE = 10;
const MAX_PAGINATED_MESSAGES = 100;
const MAX_PAGINATION_ROWS_READ = 1000;
const MAX_PAGINATION_BYTES_READ = 2_000_000;
const MAX_MESSAGE_CONTENT_LENGTH = 4000;

type MessageDtoCache = {
  profiles: Map<Id<"userProfile">, Doc<"userProfile"> | null>;
  roles: Map<Id<"userProfile">, DisplayLegacyRole>;
  picUrls: Map<Id<"userProfile">, string | null>;
  files: Map<Id<"fileRecords">, Awaited<ReturnType<typeof resolveFileRef>>>;
};

type MessageDtoContext = Pick<ActorReadStorageCtx, "db" | "storage">;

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
  const profile = await getProfileById(ctx, profileId);
  cache.profiles.set(profileId, profile);
  return profile;
}

async function senderRoleCached(
  ctx: Pick<MessageDtoContext, "db">,
  organizationId: Id<"organizations">,
  cache: MessageDtoCache,
  profile: Doc<"userProfile">,
): Promise<DisplayLegacyRole> {
  const cached = cache.roles.get(profile._id);
  if (cached !== undefined) return cached;
  const membership = await getMembershipForOrgUser(
    ctx,
    organizationId,
    profile._id,
  );
  const role = displayLegacyRoleFor(
    membership?.role ?? null,
    profile.privileges,
  );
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
  expectedOrganizationId: Id<"organizations">,
) {
  if (cache.files.has(fileId)) {
    return cache.files.get(fileId) ?? null;
  }
  const ref = await resolveFileRef(ctx, fileId, { expectedOrganizationId });
  cache.files.set(fileId, ref);
  return ref;
}

type MessageDtoViewer = {
  profileId: Id<"userProfile">;
  isModerationStaffViewer: boolean;
};

function moderationStatusForViewer(
  viewer: MessageDtoViewer,
  message: Doc<"commsMessages">,
): ModerationStatus | null {
  if (
    viewer.isModerationStaffViewer ||
    message.senderProfileId === viewer.profileId
  ) {
    return message.moderationStatus ?? null;
  }
  return null;
}

async function buildMessageDto(
  ctx: MessageDtoContext,
  organizationId: Id<"organizations">,
  cache: MessageDtoCache,
  viewer: MessageDtoViewer,
  message: Doc<"commsMessages">,
) {
  const hidden = !isModerationVisible(message.moderationStatus);
  let sender = "System";
  let senderRole: DisplayLegacyRole | null = null;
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

  const files =
    hidden || !message.attachmentFileIds?.length
      ? []
      : await mapSequential(
          [...new Set(message.attachmentFileIds)].slice(
            0,
            MAX_ATTACHMENTS_PER_MESSAGE,
          ),
          async (
            fileId,
          ): Promise<{
            fileId: Id<"fileRecords">;
            fileUrl: string;
            fileType: string | null;
            originalName: string | null;
          } | null> => {
            const resolved = await resolveMessageFileCached(
              ctx,
              cache,
              fileId,
              organizationId,
            );
            if (!resolved?.url) return null;
            return {
              fileId: resolved.fileId,
              fileUrl: resolved.url,
              fileType: resolved.mimeType,
              originalName: resolved.originalName,
            };
          },
        );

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
    moderationStatus: moderationStatusForViewer(viewer, message),
    files,
    fileUrl: files[0]?.fileUrl ?? null,
    fileType: files[0]?.fileType ?? null,
    originalName: files[0]?.originalName ?? null,
  };
}

export async function listMessagesForActor(
  ctx: ActorReadStorageCtx,
  args: {
    threadId: Id<"commsThreads">;
    limit?: number;
  },
) {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "org.read");
  const limit = resolveScanLimit(args.limit, 100, { defaultLimit: 50 });
  const thread = await loadThread(ctx, args.threadId, org._id);
  await requireConversationForActor(ctx, thread.conversationId, org._id);
  const rows = await ctx.db
    .query("commsMessages")
    .withIndex("by_thread", (q) => q.eq("threadId", thread._id))
    .order("desc")
    .take(limit);
  const cache = createMessageDtoCache();
  const viewer: MessageDtoViewer = {
    profileId: ctx.actor.profile._id,
    isModerationStaffViewer: isModerationStaff(ctx.actor),
  };
  return await mapSequential([...rows].reverse(), (message) =>
    buildMessageDto(ctx, org._id, cache, viewer, message),
  );
}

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

export async function getMessagesPaginatedForActor(
  ctx: ActorReadStorageCtx,
  args: {
    conversationId?: Id<"commsConversations">;
    threadId: Id<"commsThreads">;
    paginationOpts: PaginationOptions;
  },
) {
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
  const viewer: MessageDtoViewer = {
    profileId: ctx.actor.profile._id,
    isModerationStaffViewer: isModerationStaff(ctx.actor),
  };
  const page = await mapSequential(result.page, async (message) => {
    if (
      message.organizationId !== org._id ||
      message.conversationId !== thread.conversationId
    ) {
      return null;
    }
    return await buildMessageDto(ctx, org._id, cache, viewer, message);
  });
  return { ...result, page };
}

type SendMessageCtx = MutationCtx & { actor: Actor };

export async function sendMessageForActor(
  ctx: SendMessageCtx,
  args: {
    conversationId: Id<"commsConversations">;
    threadId: Id<"commsThreads">;
    content: string;
    clientRequestId?: string;
    attachmentFileIds?: Array<Id<"fileRecords">>;
  },
) {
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
  if (content.length > MAX_MESSAGE_CONTENT_LENGTH) {
    throw new ConvexError(
      `Message content must be at most ${MAX_MESSAGE_CONTENT_LENGTH} characters`,
    );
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
  const hasProviderKey = Boolean(getOpenAiConfig().apiKey);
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
  const senderRead = await findReadRow(ctx, thread._id, ctx.actor.profile._id);
  await writeReadCursor(ctx, senderRead, {
    organizationId: org._id,
    threadId: thread._id,
    userProfileId: ctx.actor.profile._id,
    count: Math.max(senderRead?.lastReadMessageCount ?? 0, nextCount),
    now,
  });
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action: "message.sent",
    targetType: "commsMessage",
    targetId: messageId,
    details: thread._id,
  });
  if (moderationStatus === "pending") {
    await enqueueTargetModeration(ctx, {
      organizationId: org._id,
      targetType: "commsMessage",
      targetId: messageId,
      texts: [content],
    });
  }
  return { messageId, deduplicated: false };
}

export async function getMessageInternal(
  ctx: ReadCtx,
  args: { messageId: Id<"commsMessages"> },
): Promise<Doc<"commsMessages"> | null> {
  return await ctx.db.get("commsMessages", args.messageId);
}

interface MessageModerationTransitionArgs {
  messageId: Id<"commsMessages">;
  moderationStatus: ModerationStatus;
  moderationCategory?: string | undefined;
  organizationId?: Id<"organizations">;
  enforceLegacyDowngradeGuards: boolean;
  hasTaskPointerOverride?: boolean;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  clearTaskPointerOnStatusChange?: boolean;
}

async function applyMessageModerationTransition(
  ctx: WriteCtx,
  args: MessageModerationTransitionArgs,
): Promise<boolean> {
  const message = await ctx.db.get("commsMessages", args.messageId);
  if (!message) return false;
  if (
    args.organizationId !== undefined &&
    message.organizationId !== args.organizationId
  ) {
    return false;
  }
  assertModerationStatus(args.moderationStatus);
  const currentStatus = message.moderationStatus;
  if (args.enforceLegacyDowngradeGuards) {
    if (currentStatus === "flagged" && args.moderationStatus !== "flagged") {
      return false;
    }
    if (
      currentStatus === "failed" &&
      (args.moderationStatus === "clean" || args.moderationStatus === "pending")
    ) {
      return false;
    }
  }
  if (currentStatus !== undefined && currentStatus !== args.moderationStatus) {
    assertModerationTransition(currentStatus, args.moderationStatus);
  }
  const taskPointer =
    args.hasTaskPointerOverride === true
      ? { moderationTaskId: args.moderationTaskId }
      : args.clearTaskPointerOnStatusChange === true &&
          args.moderationStatus !== currentStatus
        ? { moderationTaskId: undefined }
        : {};
  await ctx.db.patch("commsMessages", message._id, {
    moderationStatus: args.moderationStatus,
    moderationCategory:
      args.moderationStatus === "flagged" && args.moderationCategory
        ? args.moderationCategory
        : undefined,
    ...taskPointer,
  });
  return true;
}

export async function applyMessageModerationState(
  ctx: WriteCtx,
  args: {
    messageId: Id<"commsMessages">;
    moderationStatus: ModerationStatus;
    moderationCategory?: string | undefined;
    moderationTaskId?: Id<"moderationTasks"> | undefined;
    organizationId?: Id<"organizations">;
  },
): Promise<boolean> {
  return await applyMessageModerationTransition(ctx, {
    messageId: args.messageId,
    moderationStatus: args.moderationStatus,
    moderationCategory: args.moderationCategory,
    organizationId: args.organizationId,
    enforceLegacyDowngradeGuards: false,
    hasTaskPointerOverride: Object.hasOwn(args, "moderationTaskId"),
    moderationTaskId: args.moderationTaskId,
  });
}

export async function clearMessageModerationTaskReference(
  ctx: WriteCtx,
  args: {
    messageId: Id<"commsMessages">;
    moderationTaskId: Id<"moderationTasks">;
  },
): Promise<boolean> {
  const message = await ctx.db.get("commsMessages", args.messageId);
  if (!message || message.moderationTaskId !== args.moderationTaskId) {
    return false;
  }
  await ctx.db.patch("commsMessages", message._id, {
    moderationTaskId: undefined,
  });
  return true;
}

export async function applyMessageModeration(
  ctx: WriteCtx,
  args: {
    messageId: Id<"commsMessages">;
    status: ModerationStatus;
    category?: string;
  },
): Promise<void> {
  await applyMessageModerationTransition(ctx, {
    messageId: args.messageId,
    moderationStatus: args.status,
    moderationCategory: args.category,
    enforceLegacyDowngradeGuards: true,
    clearTaskPointerOnStatusChange: true,
  });
}
