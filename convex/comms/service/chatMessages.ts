// Phase 4/7 comms chat messages domain service: owns message listing,
// pagination, sending, DTO projection (privacy redaction, attachment
// resolution, display-role mapping), and message moderation state/actions for
// the thin endpoint wrappers in ../chat.ts.
//
// Cross-domain identity reads and filesGateway claim/resolution route through
// their domain service APIs; only comms table access lives in this module.
import type { PaginationOptions, PaginationResult } from "convex/server";
import { ConvexError } from "convex/values";
import {
  idempotencyKey as buildIdempotencyKey,
  retryBackoffSeconds,
} from "../../../shared/notifications";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../../_generated/server";
import {
  enqueueTargetModeration,
  sanitizeModerationErrorMessage,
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
import {
  assertModerationStatus,
  assertModerationTransition,
  isModerationAttemptExhausted,
  isModerationVisible,
  type ModerationStatus,
} from "../../lib/moderationState";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";
import { ProviderError } from "../../lib/providers/errors";
import {
  moderateInputs,
  type OpenAiModerationClient,
} from "../../lib/providers/openai";
import {
  type ActorReadStorageCtx,
  assertConversationWritable,
  loadConversation,
  loadThread,
  type ReadCtx,
  requireConversationAccess,
  requireConversationForActor,
  type WriteCtx,
} from "./access";

const MAX_CLIENT_REQUEST_ID_LENGTH = 200;
const MAX_ATTACHMENTS_PER_MESSAGE = 10;
const MODERATION_TIMEOUT_MS = 10_000;
const MAX_PAGINATED_MESSAGES = 100;
const MAX_PAGINATION_ROWS_READ = 1000;
const MAX_PAGINATION_BYTES_READ = 2_000_000;

/** Message attachment reference resolved through the files gateway. */
export interface MessageDtoFile {
  fileId: Id<"fileRecords">;
  fileUrl: string;
  fileType: string | null;
  originalName: string | null;
}

/** Message row returned by `listMessages` / `getMessagesPaginated`. */
export interface MessageDto {
  _id: Id<"commsMessages">;
  _creationTime: number;
  createdAt: number;
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads">;
  senderKind: Doc<"commsMessages">["senderKind"];
  senderProfileId: Id<"userProfile"> | null;
  sender: string;
  senderName: string;
  senderRole: DisplayLegacyRole | null;
  senderProfilePicUrl: string | null;
  content: string;
  moderationStatus: Doc<"commsMessages">["moderationStatus"] | null;
  files: Array<MessageDtoFile>;
  fileUrl: string | null;
  fileType: string | null;
  originalName: string | null;
}

type MessageDtoCache = {
  profiles: Map<Id<"userProfile">, Doc<"userProfile"> | null>;
  roles: Map<Id<"userProfile">, DisplayLegacyRole | null>;
  picUrls: Map<Id<"userProfile">, string | null>;
  files: Map<Id<"fileRecords">, MessageDtoFile | null>;
};

type MessageDtoContext = {
  db: ActorReadStorageCtx["db"];
  storage: ActorReadStorageCtx["storage"];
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
  if (cache.roles.has(profile._id)) {
    return cache.roles.get(profile._id) ?? "client";
  }
  const membership = await getMembershipForOrgUser(
    ctx,
    organizationId,
    profile._id,
  );
  // Display-only compatibility mapping; authorization never uses this role.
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
): Promise<MessageDto> {
  // Fail closed through the shared moderation gate: only clean rows are
  // visible; undefined/pending/flagged/failed rows hide content/attachments.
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

/**
 * List the most recent messages for an authorized conversation member
 * (requires `org.read` policy, org-scoped thread + conversation access, and a
 * limit in [1, 100] default 50), returning the last `limit` rows in ascending
 * creation order with cache-shared DTO projection.
 */
export async function listMessagesForActor(
  ctx: ActorReadStorageCtx,
  args: {
    threadId: Id<"commsThreads">;
    limit?: number;
  },
): Promise<Array<MessageDto>> {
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
  const out: Array<MessageDto> = [];
  for (const message of [...rows].reverse()) {
    out.push(await buildMessageDto(ctx, org._id, cache, message));
  }
  return out;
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

/**
 * Paginate messages for a thread newest-first using the immutable
 * `by_thread_created` ordering. Validates/clamps pagination bounds (numItems
 * in [1, 100], bounded rows/bytes), verifies optional conversation pairing,
 * enforces conversation access, and drops cross-org/cross-conversation rows
 * before DTO projection.
 */
export async function getMessagesPaginatedForActor(
  ctx: ActorReadStorageCtx,
  args: {
    conversationId?: Id<"commsConversations">;
    threadId: Id<"commsThreads">;
    paginationOpts: PaginationOptions;
  },
): Promise<PaginationResult<MessageDto>> {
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
  const page: Array<MessageDto> = [];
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
}

type SendMessageCtx = MutationCtx & { actor: Actor };

/**
 * Send a user message into a writable conversation thread: validates content,
 * bounds, attachments (deduped, gateway-claimed in the same transaction),
 * optional per-actor/conversation/thread `clientRequestId` idempotency,
 * moderation-driven status (`clean` on bypass, `pending` with provider key,
 * `failed` without one), updates thread/conversation activity timestamps,
 * upserts the sender's read cursor, writes the `message.sent` audit row, and
 * enqueues a durable shared-queue moderation task (targetType commsMessage,
 * pointer on the message, generic processModerationTask worker) when pending.
 */
export async function sendMessageForActor(
  ctx: SendMessageCtx,
  args: {
    conversationId: Id<"commsConversations">;
    threadId: Id<"commsThreads">;
    content: string;
    clientRequestId?: string;
    attachmentFileIds?: Array<Id<"fileRecords">>;
  },
): Promise<{
  messageId: Id<"commsMessages">;
  deduplicated: boolean;
}> {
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
    await enqueueTargetModeration(ctx, {
      organizationId: org._id,
      targetType: "commsMessage",
      targetId: messageId,
      texts: [content],
    });
  }
  return { messageId, deduplicated: false };
}

/**
 * Load a comms message row by id for moderation workers (returns `null` when
 * missing). Cross-domain callers should use this source helper instead of
 * reading `commsMessages` directly.
 */
export async function getMessageInternal(
  ctx: ReadCtx,
  args: { messageId: Id<"commsMessages"> },
): Promise<Doc<"commsMessages"> | null> {
  return await ctx.db.get("commsMessages", args.messageId);
}

/** Arguments for `applyMessageModerationState`. */
export interface ApplyMessageModerationStateArgs {
  messageId: Id<"commsMessages">;
  moderationStatus: ModerationStatus;
  moderationCategory?: string | undefined;
  /**
   * Pass `moderationTaskId: undefined` explicitly to clear the shared target
   * pointer; omit the property to leave it untouched (matching the moderation
   * queue adapter contract).
   */
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  /** When provided, the patch only applies to the org-owned message. */
  organizationId?: Id<"organizations">;
}

/**
 * Shared moderation-target state helper for comms messages: applies a status,
 * category, and optional task pointer using the shared moderation transition
 * matrix (including explicit retry reopen `failed -> pending`). Returns `false`
 * when the message is missing or fails an explicit org scope.
 */
export async function applyMessageModerationState(
  ctx: WriteCtx,
  args: ApplyMessageModerationStateArgs,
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
  if (
    message.moderationStatus !== undefined &&
    message.moderationStatus !== args.moderationStatus
  ) {
    assertModerationTransition(message.moderationStatus, args.moderationStatus);
  }
  const patch: {
    moderationStatus: ModerationStatus;
    moderationCategory: string | undefined;
    moderationTaskId?: Id<"moderationTasks"> | undefined;
  } = {
    moderationStatus: args.moderationStatus,
    moderationCategory:
      args.moderationStatus === "flagged" && args.moderationCategory
        ? args.moderationCategory
        : undefined,
  };
  if (Object.hasOwn(args, "moderationTaskId")) {
    patch.moderationTaskId = args.moderationTaskId;
  }
  await ctx.db.patch("commsMessages", message._id, patch);
  return true;
}

/**
 * Clear a message's moderation task pointer when it still references the given
 * task. Returns `true` when the pointer was cleared. Cross-domain boundary
 * helper for moderation task deletion/retention and shared target cleanup.
 */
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

/**
 * Apply a moderation status transition to a message row (internal worker/admin
 * entry point). Fail-closed legacy state guards: `flagged` can only stay
 * flagged (allowing category updates), and `failed` can only move to `failed`
 * or `flagged`; pending/clean/legacy-unset rows may transition to any status.
 * Category is stored only for flagged outcomes and cleared otherwise. A
 * dedicated-worker transition clears any stale shared queue task pointer so
 * the generic queue cannot later overwrite the result.
 */
export async function applyMessageModeration(
  ctx: WriteCtx,
  args: {
    messageId: Id<"commsMessages">;
    status: ModerationStatus;
    category?: string;
  },
): Promise<void> {
  const message = await ctx.db.get("commsMessages", args.messageId);
  if (!message) return;
  assertModerationStatus(args.status);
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
  if (
    message.moderationStatus !== undefined &&
    message.moderationStatus !== args.status
  ) {
    assertModerationTransition(message.moderationStatus, args.status);
  }
  const patch: {
    moderationStatus: ModerationStatus;
    moderationCategory: string | undefined;
    moderationTaskId?: Id<"moderationTasks"> | undefined;
  } = {
    moderationStatus: args.status,
    moderationCategory:
      args.status === "flagged" && args.category ? args.category : undefined,
  };
  if (args.status !== message.moderationStatus) {
    patch.moderationTaskId = undefined;
  }
  await ctx.db.patch("commsMessages", message._id, patch);
}

/** Optional injectable OpenAI moderation client override for worker tests. */
export interface ModerateMessageOptions {
  client?: OpenAiModerationClient;
}

/**
 * Legacy/direct durable message moderation action for compatibility and
 * retry callers (the production sendMessage path now enqueues a shared
 * moderationTasks row and uses the generic processModerationTask worker):
 * validates the attempt index, loads the message, early-returns for
 * missing/non-pending rows, marks blank content clean, otherwise calls the
 * shared OpenAI provider adapter (single provider request per invocation;
 * adapter validates/normalizes all-results and uses the same fetch path as
 * global fetch for configurable endpoints) and applies flagged/clean.
 * Failures retry with scheduler backoff (`retryBackoffSeconds`) and transition
 * to `failed` after three attempts.
 */
export async function moderateMessageAction(
  ctx: ActionCtx,
  args: {
    messageId: Id<"commsMessages">;
    attempt?: number;
  },
  options?: ModerateMessageOptions,
): Promise<void> {
  const attempt = args.attempt ?? 0;
  if (!Number.isSafeInteger(attempt) || attempt < 0) return;
  try {
    const message = await ctx.runQuery(internal.comms.chat.getMessageInternal, {
      messageId: args.messageId,
    });
    if (!message) return;
    if (
      message.moderationStatus !== undefined &&
      message.moderationStatus !== "pending"
    ) {
      return;
    }
    const { apiKey } = getOpenAiConfig();
    if (!apiKey && !options?.client) {
      throw new Error("OPENAI_API_KEY not configured");
    }
    if (!message.content.trim()) {
      await ctx.runMutation(internal.comms.chat.applyMessageModeration, {
        messageId: args.messageId,
        status: "clean",
      });
      return;
    }
    // Single provider attempt per durable action invocation: the scheduler
    // owns retries/backoff; the shared adapter validates/normalizes complete
    // results and sanitizes provider errors.
    const aggregated = await moderateInputs(
      [{ type: "text", text: message.content }],
      {
        ...(apiKey !== undefined ? { apiKey } : {}),
        ...(options?.client !== undefined ? { client: options.client } : {}),
        maxAttempts: 1,
        timeoutMs: MODERATION_TIMEOUT_MS,
      },
    );
    const category = aggregated.categories.join(", ");
    await ctx.runMutation(internal.comms.chat.applyMessageModeration, {
      messageId: args.messageId,
      status: aggregated.flagged ? "flagged" : "clean",
      ...(aggregated.flagged && category ? { category } : {}),
    });
  } catch (e) {
    // Log only the sanitized ProviderError message — never the raw error
    // object, whose message/cause could carry provider bodies or secrets.
    // Non-provider errors collapse to a fixed generic string.
    const safeMessage =
      e instanceof ProviderError
        ? sanitizeModerationErrorMessage(e)
        : "unexpected moderation error";
    console.error("Message moderation failed:", safeMessage);
    const failures = attempt + 1;
    if (!isModerationAttemptExhausted(failures)) {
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
          applyError instanceof ProviderError
            ? sanitizeModerationErrorMessage(applyError)
            : "unexpected moderation error",
        );
      }
    }
  }
}
