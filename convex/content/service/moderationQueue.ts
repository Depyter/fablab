// Phase 7 content moderation queue domain service: owns moderationTasks table
// access and business rules (text bounds/normalization, target text
// extraction, target moderation state adapters, enqueue/supersede, lease
// claim, result application, retry/backoff/dead-letter, retention purge,
// retry orchestration, audits, and queued worker provider calls). Convex
// endpoints in ../moderationQueue.ts stay thin authz/internal/validator
// wrappers over these functions; cross-domain callers should use the exported
// enqueue/gather/text helpers instead of reading or writing moderationTasks or
// target moderation fields directly.
//
// Cross-domain target-table reads/writes route through the moderation target
// registry in ./moderationTargets, which in turn calls the owning domain
// service APIs (events/catalog/bookings/comms/files). Generic text queueing
// covers event types, catalog resources/materials, bookings, and comms
// messages. File uploads enqueue fileRecord tasks via
// enqueueFileModerationTask; the dedicated files gateway worker claims/leases
// those task rows and routes clean/flagged/failed/skipped outcomes through the
// same claim/apply/failure/retry/purge state machine while keeping its
// magic-byte/MIME/image pipeline. fileRecord targets still fail closed for
// generic text queueing/retry. Public visibility always uses the strict
// fail-closed `isModerationVisible` gate (only `clean` is visible; file records
// may additionally use the explicit skipped bypass).
import { ConvexError } from "convex/values";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../../_generated/server";
import { moderateFileRecord } from "../../filesGateway/service";
import { writeAudit } from "../../lib/audit";
import { getOpenAiConfig } from "../../lib/config";
import {
  isModerationAttemptExhausted,
  isModerationLeaseActive,
  MODERATION_LEASE_MS,
  type ModerationStatus,
  moderationLeaseUntil,
  moderationRetryAt,
} from "../../lib/moderationState";
import { moderateInputs } from "../../lib/providers/openai";
import {
  MODERATION_LIMITS,
  moderateTextItems,
  sanitizeModerationErrorMessage,
  textModerationBypassEnabled,
} from "./moderation";
import {
  getModerationTargetAdapter,
  type ModerationReadCtx,
  type ModerationTargetAdapter,
  type ModerationTargetState,
  type ModerationTargetType,
  type ModerationWriteCtx,
} from "./moderationTargets";

export {
  bookingModerationTexts,
  catalogMaterialModerationTexts,
  catalogResourceModerationTexts,
  commsMessageModerationTexts,
  eventTypeModerationTexts,
} from "./moderationTargets";
export type { ModerationTargetType };

// Lazy accessors avoid reading re-exported moderation limits during circular
// barrel initialization (filesGateway/service -> admin -> content/service).
function maxQueueTexts(): number {
  return MODERATION_LIMITS.maxTexts;
}
function maxQueueTextLength(): number {
  return MODERATION_LIMITS.maxTextLength;
}
function maxQueueTotalTextLength(): number {
  return MODERATION_LIMITS.maxTotalTextLength;
}
const MAX_ERROR_LENGTH = 500;
const MAX_AUDIT_ERROR_LENGTH = 300;
const DEFAULT_DUE_LIMIT = 25;
const MAX_DUE_LIMIT = 200;
/** Max tasks attempted per due-sweep action invocation. */
const MAX_DUE_BATCH_TASKS = 10;
/** Wall-clock budget before a due-sweep action schedules continuation. */
const MAX_DUE_BATCH_WALL_CLOCK_MS = 50_000;
const MAX_SUPERSEDE_FAILED = 50;
const DEFAULT_PURGE_LIMIT = 200;
const MAX_PURGE_LIMIT = 1_000;
const TARGET_NOT_FOUND_MESSAGE =
  "Moderation target not found in this organization";
const MALFORMED_MISSING_ORG_MESSAGE =
  "Moderation task is malformed: missing organizationId";
const MALFORMED_INVALID_TARGET_MESSAGE =
  "Moderation task is malformed: invalid targetId";
const TARGET_ID_TABLES = {
  eventType: "eventTypes",
  catalogResource: "catalogResources",
  catalogMaterial: "catalogMaterials",
  booking: "bookings",
  commsMessage: "commsMessages",
  fileRecord: "fileRecords",
} as const satisfies Record<ModerationTargetType, string>;
const TERMINAL_TASK_STATUSES = [
  "clean",
  "flagged",
  "failed",
  "skipped",
  "superseded",
] as const;

type ReadDbCtx = ModerationReadCtx;
// Adapter write paths delegate to domain service APIs that take full
// mutation contexts (e.g. events/service apply/clear helpers).
type WriteDbCtx = ModerationWriteCtx;

/** Stored moderationTasks status union (includes terminal `superseded`). */
export type ModerationTaskStatus = Doc<"moderationTasks">["status"];

/** Result shape returned by the durable single-task moderation worker. */
export interface ModerationTaskProcessResult {
  processed: boolean;
  status: ModerationTaskStatus | "missing" | "skipped";
  flagged?: boolean;
  applied?: boolean;
  error?: string;
}

/** Result of claiming a pending moderation task lease. */
export type ClaimModerationTaskResult =
  | { claimed: false }
  | {
      claimed: true;
      leaseUntil: number;
      task: Doc<"moderationTasks"> & { leaseUntil: number };
    };

/** Result of a staff retry request for a moderation target. */
export interface RetryTargetModerationResult {
  taskId: Id<"moderationTasks"> | null;
  bypassed?: true;
}

/** Result counters for the due-task sweep worker. */
export interface ProcessDueModerationTasksResult {
  processed: number;
  skipped: number;
  errors: number;
}

/**
 * Validate and normalize queued text values: enforce max item count, per-item
 * length, and total length bounds, then trim and drop blank entries while
 * preserving order.
 */
export function normalizeModerationTexts(texts: string[]): string[] {
  const maxTexts = maxQueueTexts();
  const maxTextLength = maxQueueTextLength();
  const maxTotalTextLength = maxQueueTotalTextLength();
  if (texts.length > maxTexts) {
    throw new ConvexError(`texts must contain at most ${maxTexts} values`);
  }
  let totalLength = 0;
  for (const raw of texts) {
    if (typeof raw !== "string") {
      throw new ConvexError("texts must be strings");
    }
    if (raw.length > maxTextLength) {
      throw new ConvexError(
        `each text must be at most ${maxTextLength} characters`,
      );
    }
    totalLength += raw.length;
    if (totalLength > maxTotalTextLength) {
      throw new ConvexError(
        `texts must contain at most ${maxTotalTextLength} characters in total`,
      );
    }
  }
  const out: string[] = [];
  for (const raw of texts) {
    const trimmed = raw.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function safeErrorMessage(
  error: unknown,
  maxLength = MAX_ERROR_LENGTH,
): string {
  return sanitizeModerationErrorMessage(error, maxLength);
}

function isValidOrganizationId(value: unknown): value is Id<"organizations"> {
  return typeof value === "string" && value.length > 0;
}

/**
 * Text moderation tasks always require an organization and a normalizable
 * target id; only untagged fileRecord tasks (pre-claim uploads) may omit the
 * organization. Malformed rows fail closed without reaching a provider call.
 */
function malformedTextModerationReason(
  ctx: Pick<ReadDbCtx, "db">,
  task: Pick<
    Doc<"moderationTasks">,
    "targetType" | "targetId" | "organizationId"
  >,
): string | null {
  if (task.targetType === "fileRecord") return null;
  if (!isValidOrganizationId(task.organizationId)) {
    return MALFORMED_MISSING_ORG_MESSAGE;
  }
  const table = TARGET_ID_TABLES[task.targetType];
  if (ctx.db.normalizeId(table, task.targetId) === null) {
    return MALFORMED_INVALID_TARGET_MESSAGE;
  }
  return null;
}

async function failMalformedTextModerationTask(
  ctx: WriteDbCtx,
  task: Doc<"moderationTasks">,
  lastError: string,
): Promise<Doc<"moderationTasks">> {
  const patch = {
    status: "failed" as const,
    attempts: task.attempts + 1,
    lastError,
    texts: [],
    leaseUntil: undefined,
  };
  await ctx.db.patch("moderationTasks", task._id, patch);
  return { ...task, ...patch };
}

function isTargetOrganizationMismatchError(error: unknown): boolean {
  return (
    error instanceof ConvexError &&
    error.message.includes("organization mismatch")
  );
}

/**
 * Target types whose owning domains expose direct raw-by-id service loaders,
 * so a mismatch error from loadState can be attributed to a real foreign row.
 * catalog/eventTypes currently lack raw loaders; their scoped miss maps to the
 * same mismatch error, so worker apply/failure treats it as a missing target
 * (no target mutation, no lease-retry loop) until raw loaders are added.
 */
const TARGET_TYPES_WITH_DIRECT_RAW_LOADERS: ReadonlySet<ModerationTargetType> =
  new Set(["booking", "commsMessage", "fileRecord"]);

/**
 * Shared queue target-state loader: maps adapter mismatch errors (foreign or
 * scoped-miss rows) and missing/foreign states to the single uniform
 * not-found contract before any task/org probing occurs.
 */
async function loadModerationTargetStateOrNotFound(
  ctx: ModerationReadCtx,
  adapter: ModerationTargetAdapter,
  targetId: string,
  organizationId: Id<"organizations">,
): Promise<ModerationTargetState> {
  let state: ModerationTargetState;
  try {
    state = await adapter.loadState(ctx, targetId, organizationId);
  } catch (error) {
    if (isTargetOrganizationMismatchError(error)) {
      throw new ConvexError(TARGET_NOT_FOUND_MESSAGE);
    }
    throw error;
  }
  if (!state.exists || state.organizationId !== organizationId) {
    throw new ConvexError(TARGET_NOT_FOUND_MESSAGE);
  }
  return state;
}

function resolveLeaseCheckNow(now: number | undefined): number {
  const resolved = now ?? Date.now();
  if (typeof resolved !== "number" || !Number.isFinite(resolved)) {
    throw new ConvexError("now must be a finite timestamp");
  }
  return resolved;
}

function assertActiveLease(
  task: { leaseUntil?: number },
  leaseUntil: number,
  now: number | undefined,
): void {
  if (task.leaseUntil !== leaseUntil) {
    throw new ConvexError("Moderation task lease is stale");
  }
  if (!isModerationLeaseActive(task.leaseUntil, resolveLeaseCheckNow(now))) {
    throw new ConvexError("Moderation task lease has expired");
  }
}

const COMMS_MODERATION_TIMEOUT_MS = 10_000;

/**
 * Chat messages retain the existing fetch-based shared provider adapter path
 * (`moderateInputs` without an injected SDK client) while using the same
 * durable task state machine. Blank attachment-only messages settle clean
 * without a provider call.
 */
async function moderateCommsMessageTexts(
  texts: string[],
): Promise<{ flagged: boolean; categories: string }> {
  const inputs = texts
    .filter((text) => text.trim().length > 0)
    .map((text) => ({ type: "text" as const, text }));
  if (inputs.length === 0) {
    return { flagged: false, categories: "" };
  }
  const { apiKey } = getOpenAiConfig();
  if (!apiKey) {
    throw new ConvexError("OPENAI_API_KEY is not configured");
  }
  const aggregated = await moderateInputs(inputs, {
    apiKey,
    maxAttempts: 1,
    timeoutMs: COMMS_MODERATION_TIMEOUT_MS,
  });
  return {
    flagged: aggregated.flagged,
    categories: aggregated.categories.join(", "),
  };
}

/**
 * Rebuild the current moderation text list for a target, or return null when
 * the target id is invalid or the row no longer exists. Routes through the
 * target adapter registry (events/catalog/bookings domain service APIs).
 */
export async function gatherTargetTexts(
  ctx: ReadDbCtx,
  targetType: ModerationTargetType,
  targetId: string,
  organizationId?: Id<"organizations">,
): Promise<string[] | null> {
  return await getModerationTargetAdapter(targetType).gatherTexts(
    ctx,
    targetId,
    organizationId,
  );
}

function assertGenericTextQueueSupported(
  adapter: ModerationTargetAdapter,
  targetType: ModerationTargetType,
  operation: "enqueue" | "retry",
): void {
  if (!adapter.supportsGenericTextQueue) {
    throw new ConvexError(
      operation === "retry"
        ? `${targetType} targets use the files gateway moderation pipeline and do not support generic text moderation retry; use retryFileModeration instead`
        : `${targetType} targets use the files gateway moderation pipeline and do not support generic text moderation enqueue; use the files gateway moderation pipeline instead`,
    );
  }
}

/**
 * Apply the explicit text-moderation bypass verdict (clean + clear task
 * pointer) through legal transitions only: terminal outcome states reopen to
 * `pending` first (enqueue/edit or failed retry), then settle `clean`.
 */
async function applyModerationBypassClean(
  ctx: WriteDbCtx,
  adapter: ModerationTargetAdapter,
  targetId: string,
  currentStatus: string | undefined,
  organizationId: Id<"organizations">,
): Promise<void> {
  if (currentStatus === "flagged" || currentStatus === "failed") {
    await adapter.applyState(
      ctx,
      targetId,
      {
        moderationStatus: "pending",
        moderationCategory: undefined,
      },
      organizationId,
    );
  }
  await adapter.applyState(
    ctx,
    targetId,
    {
      moderationStatus: "clean",
      moderationCategory: undefined,
      moderationTaskId: undefined,
    },
    organizationId,
  );
}

async function supersedePendingAndFailedTasks(
  ctx: WriteDbCtx,
  targetType: ModerationTargetType,
  targetId: string,
  exceptTaskId?: Id<"moderationTasks">,
): Promise<void> {
  const pending = await ctx.db
    .query("moderationTasks")
    .withIndex("by_target_status", (q) =>
      q
        .eq("targetType", targetType)
        .eq("targetId", targetId)
        .eq("status", "pending"),
    )
    .take(MAX_SUPERSEDE_FAILED);
  const failed = await ctx.db
    .query("moderationTasks")
    .withIndex("by_target_status", (q) =>
      q
        .eq("targetType", targetType)
        .eq("targetId", targetId)
        .eq("status", "failed"),
    )
    .take(MAX_SUPERSEDE_FAILED);
  for (const task of [...pending, ...failed]) {
    if (task._id === exceptTaskId) continue;
    await ctx.db.patch("moderationTasks", task._id, {
      status: "superseded",
      texts: [],
      leaseUntil: undefined,
      lastError: undefined,
    });
  }
}

/**
 * Cross-domain service entry point: enqueue text moderation for an owned
 * target. Validates org ownership and queue text bounds, supersedes existing
 * pending/failed tasks for the target, honors the explicit
 * ALLOW_UNMODERATED_TEXT=true bypass (marking the target clean and returning
 * undefined), otherwise inserts a fresh pending task, marks the target pending
 * with its task id, and schedules immediate worker processing.
 */
export async function enqueueTargetModeration(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    targetType: ModerationTargetType;
    targetId: string;
    texts: string[];
  },
): Promise<Id<"moderationTasks"> | undefined> {
  const adapter = getModerationTargetAdapter(args.targetType);
  assertGenericTextQueueSupported(adapter, args.targetType, "enqueue");
  if (!isValidOrganizationId(args.organizationId)) {
    throw new ConvexError(
      "organizationId is required for text moderation targets",
    );
  }
  const normalizedTexts = normalizeModerationTexts(args.texts);
  const state = await loadModerationTargetStateOrNotFound(
    ctx,
    adapter,
    args.targetId,
    args.organizationId,
  );
  if (textModerationBypassEnabled()) {
    await supersedePendingAndFailedTasks(ctx, args.targetType, args.targetId);
    await applyModerationBypassClean(
      ctx,
      adapter,
      args.targetId,
      state.moderationStatus,
      args.organizationId,
    );
    return undefined;
  }

  await supersedePendingAndFailedTasks(ctx, args.targetType, args.targetId);

  const taskId = await ctx.db.insert("moderationTasks", {
    organizationId: args.organizationId,
    targetType: args.targetType,
    targetId: args.targetId,
    texts: normalizedTexts,
    status: "pending",
    attempts: 0,
    nextAttemptAt: Date.now(),
  });
  await adapter.applyState(
    ctx,
    args.targetId,
    {
      moderationStatus: "pending",
      moderationCategory: undefined,
      moderationTaskId: taskId,
    },
    args.organizationId,
  );
  await ctx.scheduler.runAfter(
    0,
    internal.content.moderationQueue.processModerationTask,
    { taskId },
  );
  return taskId;
}

/**
 * Cross-domain service entry point for file uploads: enqueue the dedicated
 * files-gateway moderation pipeline on a durable moderationTasks row. Unlike
 * generic text queueing this never inspects/moderates `texts` (file moderation
 * keeps the magic-byte/MIME/image pipeline in the files worker), but shares the
 * same task row, target pointer, lease/retry/dead-letter state machine, and
 * retention cleanup. `organizationId` is optional because pre-claim uploads
 * may be untagged. Schedules the dedicated file worker with the durable task
 * id (never the attempt-only legacy path).
 */
export async function enqueueFileModerationTask(
  ctx: MutationCtx,
  args: {
    organizationId?: Id<"organizations">;
    fileId: Id<"fileRecords">;
  },
): Promise<Id<"moderationTasks">> {
  const adapter = getModerationTargetAdapter("fileRecord");
  const state = await adapter.loadState(ctx, args.fileId, args.organizationId);
  if (!state.exists || state.organizationId !== args.organizationId) {
    throw new ConvexError("Moderation target not found in this organization");
  }
  await supersedePendingAndFailedTasks(ctx, "fileRecord", args.fileId);
  const taskId = await ctx.db.insert("moderationTasks", {
    ...(args.organizationId !== undefined
      ? { organizationId: args.organizationId }
      : {}),
    targetType: "fileRecord",
    targetId: args.fileId,
    texts: [],
    status: "pending",
    attempts: 0,
    nextAttemptAt: Date.now(),
  });
  await adapter.applyState(
    ctx,
    args.fileId,
    {
      moderationStatus: "pending",
      moderationCategory: undefined,
      moderationTaskId: taskId,
    },
    args.organizationId,
  );
  await ctx.scheduler.runAfter(
    0,
    internal.filesGateway.files.moderateFileRecord,
    { fileId: args.fileId, taskId },
  );
  return taskId;
}

/** Load a moderation task row by id (internal query/debug support). */
export async function getModerationTask(
  ctx: ReadDbCtx,
  args: { taskId: Id<"moderationTasks"> },
): Promise<Doc<"moderationTasks"> | null> {
  return await ctx.db.get("moderationTasks", args.taskId);
}

/**
 * Load due pending moderation tasks ordered by nextAttemptAt, validating the
 * limit into [1, MAX_DUE_LIMIT] (default DEFAULT_DUE_LIMIT).
 */
export async function getDueModerationTasks(
  ctx: ReadDbCtx,
  args: { now: number; limit?: number },
): Promise<Array<Doc<"moderationTasks">>> {
  const limit = args.limit ?? DEFAULT_DUE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DUE_LIMIT) {
    throw new ConvexError(`limit must be an integer in [1, ${MAX_DUE_LIMIT}]`);
  }
  // Scan a bounded look-ahead window and skip actively leased rows so a
  // leased prefix cannot fill the due list and starve unleased work.
  const scanLimit = Math.min(
    MAX_DUE_LIMIT * 4,
    Math.max(limit * 4, limit + 50),
  );
  const raw = await ctx.db
    .query("moderationTasks")
    .withIndex("by_status_next", (q) =>
      q.eq("status", "pending").lte("nextAttemptAt", args.now),
    )
    .order("asc")
    .take(scanLimit);
  return raw
    .filter((task) => !isModerationLeaseActive(task.leaseUntil, args.now))
    .slice(0, limit);
}

/**
 * Claim a pending moderation task by writing a lease deadline. Validates
 * `now` and `leaseMs`; refuses non-pending tasks, tasks not yet due, and
 * tasks with an active lease. Returns the leased task snapshot on success.
 */
export async function claimModerationTask(
  ctx: WriteDbCtx,
  args: {
    taskId: Id<"moderationTasks">;
    now: number;
    leaseMs: number;
  },
): Promise<ClaimModerationTaskResult> {
  if (!Number.isFinite(args.now)) {
    throw new ConvexError("now must be a finite timestamp");
  }
  if (!Number.isSafeInteger(args.leaseMs) || args.leaseMs < 1) {
    throw new ConvexError("leaseMs must be a positive integer");
  }
  const task = await ctx.db.get("moderationTasks", args.taskId);
  if (task?.status !== "pending") {
    return { claimed: false as const };
  }
  const malformedReason = malformedTextModerationReason(ctx, task);
  if (malformedReason !== null) {
    await failMalformedTextModerationTask(ctx, task, malformedReason);
    return { claimed: false as const };
  }
  if (task.nextAttemptAt > args.now) {
    return { claimed: false as const };
  }
  if (isModerationLeaseActive(task.leaseUntil, args.now)) {
    return { claimed: false as const };
  }
  const leaseUntil = moderationLeaseUntil(args.now, args.leaseMs);
  await ctx.db.patch("moderationTasks", task._id, { leaseUntil });
  return {
    claimed: true as const,
    leaseUntil,
    task: { ...task, leaseUntil },
  };
}

type OwnedActiveLeaseContext = {
  ready: true;
  task: Doc<"moderationTasks">;
  adapter: ModerationTargetAdapter;
  state: ModerationTargetState;
  now: number;
};

async function loadOwnedActiveLeaseTaskAndTarget(
  ctx: WriteDbCtx,
  args: {
    taskId: Id<"moderationTasks">;
    leaseUntil: number;
    now?: number | undefined;
    assertTask?: (task: Doc<"moderationTasks">) => void;
  },
): Promise<
  | { ready: false; task: Doc<"moderationTasks"> | null }
  | OwnedActiveLeaseContext
> {
  const task = await ctx.db.get("moderationTasks", args.taskId);
  if (task?.status !== "pending") {
    return { ready: false, task };
  }
  const now = resolveLeaseCheckNow(args.now);
  assertActiveLease(task, args.leaseUntil, now);
  args.assertTask?.(task);
  const malformedReason = malformedTextModerationReason(ctx, task);
  if (malformedReason !== null) {
    const failed = await failMalformedTextModerationTask(
      ctx,
      task,
      malformedReason,
    );
    return { ready: false, task: failed };
  }
  const adapter = getModerationTargetAdapter(task.targetType);
  let state: ModerationTargetState;
  try {
    state = await adapter.loadState(ctx, task.targetId, task.organizationId);
  } catch (error) {
    if (
      isTargetOrganizationMismatchError(error) &&
      !TARGET_TYPES_WITH_DIRECT_RAW_LOADERS.has(task.targetType)
    ) {
      // Scoped-only loaders without a raw by-id API cannot distinguish a
      // deleted target from a foreign one; settle without applying to the
      // target instead of leaving the task leased for repeated retries.
      state = { exists: false };
    } else {
      throw error;
    }
  }
  if (state.exists && state.organizationId !== task.organizationId) {
    throw new ConvexError("Moderation target organization mismatch");
  }
  return { ready: true, task, adapter, state, now };
}

function canApplyTaskOutcomeToTarget(
  task: Doc<"moderationTasks">,
  state: ModerationTargetState,
): boolean {
  return (
    state.exists &&
    state.moderationTaskId === task._id &&
    (task.targetType !== "fileRecord" || state.moderationStatus === "pending")
  );
}

/**
 * Apply a worker moderation outcome to a leased task. Rejects stale leases and
 * target organization mismatches, marks the task clean/flagged and clears
 * texts/lease/error, patches the target only when it still points at this
 * task, and audits flagged or bypassed applications.
 */
export async function applyModerationTaskResult(
  ctx: WriteDbCtx,
  args: {
    taskId: Id<"moderationTasks">;
    flagged: boolean;
    categories: string;
    leaseUntil: number;
    bypassed?: boolean;
    /** Effective MIME for fileRecord outcomes (fail-closed clean guard). */
    mimeType?: string;
    /** Clock used for lease-expiry validation (defaults to Date.now()). */
    now?: number;
  },
): Promise<{ applied: boolean }> {
  const loaded = await loadOwnedActiveLeaseTaskAndTarget(ctx, args);
  if (!loaded.ready) {
    return { applied: false };
  }
  const { task, adapter, state } = loaded;
  const isFileTarget = task.targetType === "fileRecord";
  const status: ModerationStatus = args.flagged ? "flagged" : "clean";
  const categories = args.categories;
  await ctx.db.patch("moderationTasks", task._id, {
    status,
    categories,
    texts: [],
    leaseUntil: undefined,
    lastError: undefined,
    attempts: 0,
  });
  let applied = false;
  if (canApplyTaskOutcomeToTarget(task, state)) {
    applied = await adapter.applyState(
      ctx,
      task.targetId,
      {
        moderationStatus: status,
        moderationCategory: isFileTarget
          ? categories || undefined
          : args.flagged
            ? categories || undefined
            : undefined,
        ...(isFileTarget && args.mimeType !== undefined
          ? { mimeType: args.mimeType }
          : {}),
      },
      task.organizationId,
    );
  }
  if (applied && args.flagged) {
    await writeAudit(ctx, {
      organizationId: task.organizationId,
      action: "moderation.flagged",
      targetType: task.targetType,
      targetId: task.targetId,
      details: `categories=${categories}`,
    });
  } else if (applied && args.bypassed) {
    await writeAudit(ctx, {
      organizationId: task.organizationId,
      action: "moderation.bypassed",
      targetType: task.targetType,
      targetId: task.targetId,
      details: "ALLOW_UNMODERATED_TEXT=true",
    });
  }
  return { applied };
}

/**
 * Settle a fileRecord moderation task without a provider verdict (missing
 * provider key after enqueue): marks the lease-matched task `skipped` and
 * applies the explicit `skipped` file moderation status (which still remains
 * ineligible unless ALLOW_UNMODERATED_FILES=true). Non-file targets are
 * rejected because their status machine has no skipped state.
 */
export async function applyModerationTaskSkip(
  ctx: WriteDbCtx,
  args: {
    taskId: Id<"moderationTasks">;
    leaseUntil: number;
    /** Clock used for lease-expiry validation (defaults to Date.now()). */
    now?: number;
  },
): Promise<{ applied: boolean }> {
  const loaded = await loadOwnedActiveLeaseTaskAndTarget(ctx, {
    ...args,
    assertTask: (task) => {
      if (task.targetType !== "fileRecord") {
        throw new ConvexError(
          "Only fileRecord moderation tasks support skipped",
        );
      }
    },
  });
  if (!loaded.ready) {
    return { applied: false };
  }
  const { task, adapter, state } = loaded;
  await ctx.db.patch("moderationTasks", task._id, {
    status: "skipped",
    texts: [],
    leaseUntil: undefined,
    lastError: undefined,
    attempts: 0,
  });
  let applied = false;
  if (canApplyTaskOutcomeToTarget(task, state)) {
    applied = await adapter.applyState(
      ctx,
      task.targetId,
      {
        moderationStatus: "skipped",
        moderationCategory: undefined,
      },
      task.organizationId,
    );
  }
  return { applied };
}

/**
 * Abandon a lease-matched task whose target is no longer pending (stale
 * internal action after a manual/staff verdict): marks the task terminal
 * `superseded`, clears its lease/texts, and clears the target pointer iff it
 * still refers to this task. Never overwrites the target's moderation verdict.
 */
export async function abandonModerationTask(
  ctx: WriteDbCtx,
  args: {
    taskId: Id<"moderationTasks">;
    leaseUntil: number;
    /** Clock used for lease-expiry validation (defaults to Date.now()). */
    now?: number;
  },
): Promise<{ abandoned: boolean }> {
  const loaded = await loadOwnedActiveLeaseTaskAndTarget(ctx, args);
  if (!loaded.ready) {
    return { abandoned: false };
  }
  const { task, adapter, state } = loaded;
  await ctx.db.patch("moderationTasks", task._id, {
    status: "superseded",
    texts: [],
    leaseUntil: undefined,
    lastError: undefined,
  });
  if (state.exists && state.moderationTaskId === task._id) {
    await adapter.clearTaskReference(ctx, task.targetId, task._id);
  }
  return { abandoned: true };
}

/**
 * Record a worker failure for a leased task. Rejects stale leases and target
 * organization mismatches; increments attempts and either marks the task and
 * target failed (dead-letter, or immediately when `permanent`) with a
 * truncated redacted error audit, or schedules a retry using the shared backoff
 * schedule (routing fileRecord retries to the dedicated files worker).
 */
export async function recordModerationFailure(
  ctx: MutationCtx,
  args: {
    taskId: Id<"moderationTasks">;
    error: string;
    leaseUntil: number;
    /** Terminal failure immediately (permanent policy/provider rejection). */
    permanent?: boolean;
    /**
     * Outcome category stored on terminal failure (and applied to the target).
     * Omitted for generic text targets to preserve existing undefined category.
     */
    failureCategory?: string;
    /** Clock used for lease-expiry validation (defaults to Date.now()). */
    now?: number;
  },
): Promise<{ attempts: number; status: ModerationTaskStatus }> {
  const loaded = await loadOwnedActiveLeaseTaskAndTarget(ctx, args);
  if (!loaded.ready) {
    return {
      attempts: loaded.task?.attempts ?? 0,
      status: loaded.task?.status ?? "failed",
    };
  }
  const { task, adapter, state, now } = loaded;
  const attempts = task.attempts + 1;
  const lastError = safeErrorMessage(args.error, MAX_ERROR_LENGTH);
  const terminal =
    args.permanent === true || isModerationAttemptExhausted(attempts);
  if (terminal) {
    await ctx.db.patch("moderationTasks", task._id, {
      status: "failed",
      attempts,
      lastError,
      texts: [],
      leaseUntil: undefined,
      ...(args.failureCategory !== undefined
        ? { categories: args.failureCategory }
        : {}),
    });
    if (canApplyTaskOutcomeToTarget(task, state)) {
      await adapter.applyState(
        ctx,
        task.targetId,
        {
          moderationStatus: "failed",
          moderationCategory: args.failureCategory,
        },
        task.organizationId,
      );
    }
    await writeAudit(ctx, {
      organizationId: task.organizationId,
      action: "moderation.failed",
      targetType: task.targetType,
      targetId: task.targetId,
      details: `error=${safeErrorMessage(args.error, MAX_AUDIT_ERROR_LENGTH)}`,
    });
    return { attempts, status: "failed" };
  }
  const retryAt = moderationRetryAt(now, attempts);
  const delay = retryAt - now;
  await ctx.db.patch("moderationTasks", task._id, {
    attempts,
    lastError,
    nextAttemptAt: retryAt,
    leaseUntil: undefined,
  });
  if (task.targetType === "fileRecord") {
    const fileId = ctx.db.normalizeId("fileRecords", task.targetId);
    if (fileId) {
      await ctx.scheduler.runAfter(
        delay,
        internal.filesGateway.files.moderateFileRecord,
        { fileId, taskId: task._id },
      );
      return { attempts, status: "pending" };
    }
  }
  await ctx.scheduler.runAfter(
    delay,
    internal.content.moderationQueue.processModerationTask,
    { taskId: task._id },
  );
  return { attempts, status: "pending" };
}

/**
 * Durable worker action for a single moderation task: fileRecord tasks are
 * dispatched to the dedicated files-gateway pipeline (magic-byte/MIME/image,
 * never generic text moderation). Text tasks claim a lease, honor the explicit
 * text-moderation bypass (applying clean without a provider call), call the
 * shared OpenAI adapter (chat keeps its fetch-based adapter path; content uses
 * moderateTextItems), and apply the result. Provider failures are redacted and
 * recorded through recordModerationFailure, preserving retry/dead-letter
 * semantics; a failed failure-recording attempt returns skipped.
 */
export async function processModerationTask(
  ctx: ActionCtx,
  args: { taskId: Id<"moderationTasks"> },
): Promise<ModerationTaskProcessResult> {
  // File records keep the dedicated magic-byte/MIME/image pipeline: route due
  // fileRecord tasks to the files worker without claiming them as text tasks.
  const taskRef = await ctx.runQuery(
    internal.content.moderationQueue.getModerationTask,
    { taskId: args.taskId },
  );
  if (!taskRef) {
    return { processed: false, status: "skipped" };
  }
  if (taskRef.targetType === "fileRecord") {
    if (taskRef.status !== "pending") {
      return { processed: false, status: "skipped" };
    }
    // Run the dedicated files worker in-process so cron sweeps/direct
    // callers observe the lease-managed outcome; it never runs text
    // moderation. Wrap unexpected errors like text-task failures instead of
    // propagating or scheduling an immediate retry loop.
    try {
      await moderateFileRecord(ctx, {
        fileId: taskRef.targetId as Id<"fileRecords">,
        taskId: taskRef._id,
      });
    } catch (error) {
      return {
        processed: false,
        status: "skipped",
        error: safeErrorMessage(error),
      };
    }
    const after = await ctx.runQuery(
      internal.content.moderationQueue.getModerationTask,
      { taskId: args.taskId },
    );
    if (!after) return { processed: false, status: "skipped" };
    const progressed =
      after.status !== taskRef.status || after.attempts !== taskRef.attempts;
    if (!progressed) {
      return { processed: false, status: "skipped" };
    }
    return {
      processed: true,
      status: after.status,
      flagged: after.status === "flagged",
    };
  }
  const claim = await ctx.runMutation(
    internal.content.moderationQueue.claimModerationTask,
    {
      taskId: args.taskId,
      now: Date.now(),
      leaseMs: MODERATION_LEASE_MS,
    },
  );
  if (!claim.claimed) {
    return { processed: false, status: "skipped" };
  }
  const task = claim.task;
  try {
    if (textModerationBypassEnabled()) {
      // Flag flipped on after enqueue: apply clean without touching the
      // provider (no key or network call needed).
      const applied = await ctx.runMutation(
        internal.content.moderationQueue.applyModerationTaskResult,
        {
          taskId: args.taskId,
          flagged: false,
          categories: "",
          leaseUntil: claim.leaseUntil,
          bypassed: true,
          now: Date.now(),
        },
      );
      return {
        processed: true,
        status: "clean",
        flagged: false,
        applied: applied.applied,
      };
    }
    const result =
      task.targetType === "commsMessage"
        ? await moderateCommsMessageTexts(task.texts)
        : await moderateTextItems(task.texts);
    const applied = await ctx.runMutation(
      internal.content.moderationQueue.applyModerationTaskResult,
      {
        taskId: args.taskId,
        flagged: result.flagged,
        categories: result.categories,
        leaseUntil: claim.leaseUntil,
        now: Date.now(),
      },
    );
    return {
      processed: true,
      status: result.flagged ? "flagged" : "clean",
      flagged: result.flagged,
      applied: applied.applied,
    };
  } catch (error) {
    const message = safeErrorMessage(error);
    try {
      const failure = await ctx.runMutation(
        internal.content.moderationQueue.recordModerationFailure,
        {
          taskId: args.taskId,
          error: message,
          leaseUntil: claim.leaseUntil,
          now: Date.now(),
        },
      );
      return {
        processed: false,
        status: failure.status,
        error: message,
      };
    } catch (recordError) {
      return {
        processed: false,
        status: "skipped",
        error: safeErrorMessage(recordError),
      };
    }
  }
}

/**
 * Cron sweep action: loads due pending tasks via getDueModerationTasks and
 * processes each through processModerationTask, counting processed/skipped/
 * error outcomes and logging per-task exceptions without aborting the sweep.
 */
export async function processDueModerationTasks(
  ctx: ActionCtx,
  args: { limit?: number; now?: number },
): Promise<ProcessDueModerationTasksResult> {
  const requestedLimit = args.limit ?? DEFAULT_DUE_LIMIT;
  const sweepNow = args.now ?? Date.now();
  const due = await ctx.runQuery(
    internal.content.moderationQueue.getDueModerationTasks,
    {
      now: sweepNow,
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
    },
  );
  const startedAt = Date.now();
  let processed = 0;
  let skipped = 0;
  let errors = 0;
  let attempted = 0;
  let stoppedEarly = false;
  for (let index = 0; index < due.length; index += 1) {
    if (
      attempted >= MAX_DUE_BATCH_TASKS ||
      Date.now() - startedAt >= MAX_DUE_BATCH_WALL_CLOCK_MS
    ) {
      stoppedEarly = true;
      break;
    }
    const task = due[index];
    if (!task) continue;
    // A concurrently leased task is skipped without consuming task budget or
    // scheduling a tight continuation loop.
    if (isModerationLeaseActive(task.leaseUntil, sweepNow)) continue;
    attempted += 1;
    try {
      const result = await processModerationTask(ctx, { taskId: task._id });
      if (result.processed) {
        processed++;
      } else if (result.error) {
        errors++;
      } else {
        skipped++;
      }
    } catch (error) {
      errors++;
      console.error(
        "Moderation task processing failed",
        task._id,
        safeErrorMessage(error),
      );
    }
  }
  const mayHaveUnfetchedDue = due.length >= requestedLimit;
  const madeProgress = processed > 0 || errors > 0;
  if (stoppedEarly || (mayHaveUnfetchedDue && madeProgress)) {
    await ctx.scheduler.runAfter(
      0,
      internal.content.moderationQueue.processDueModerationTasks,
      {
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.now !== undefined ? { now: args.now } : {}),
      },
    );
  }
  return { processed, skipped, errors };
}

async function findLatestRetryableTask(
  ctx: ReadDbCtx,
  args: {
    organizationId: Id<"organizations">;
    targetType: ModerationTargetType;
    targetId: string;
    preferredTaskId?: Id<"moderationTasks">;
  },
): Promise<Doc<"moderationTasks"> | null> {
  if (args.preferredTaskId) {
    const preferred = await ctx.db.get("moderationTasks", args.preferredTaskId);
    if (
      preferred &&
      preferred.organizationId === args.organizationId &&
      // A corrupt/stale target pointer must never revive a task owned by a
      // different target (same org included): fall through to the
      // target-scoped search below (or a fresh enqueue) in that case.
      preferred.targetType === args.targetType &&
      preferred.targetId === args.targetId &&
      (preferred.status === "failed" || preferred.status === "pending")
    ) {
      return preferred;
    }
  }
  const pending = await ctx.db
    .query("moderationTasks")
    .withIndex("by_target_status", (q) =>
      q
        .eq("targetType", args.targetType)
        .eq("targetId", args.targetId)
        .eq("status", "pending"),
    )
    .take(1);
  const failed = await ctx.db
    .query("moderationTasks")
    .withIndex("by_target_status", (q) =>
      q
        .eq("targetType", args.targetType)
        .eq("targetId", args.targetId)
        .eq("status", "failed"),
    )
    .take(MAX_SUPERSEDE_FAILED);
  const candidates = [...pending, ...failed]
    .filter((task) => task.organizationId === args.organizationId)
    .sort((a, b) => b._creationTime - a._creationTime);
  return candidates[0] ?? null;
}

async function findActiveTaskLease(
  ctx: ReadDbCtx,
  targetType: ModerationTargetType,
  targetId: string,
  now: number,
): Promise<Id<"moderationTasks"> | null> {
  const pending = await ctx.db
    .query("moderationTasks")
    .withIndex("by_target_status", (q) =>
      q
        .eq("targetType", targetType)
        .eq("targetId", targetId)
        .eq("status", "pending"),
    )
    .take(MAX_SUPERSEDE_FAILED);
  for (const task of pending) {
    if (isModerationLeaseActive(task.leaseUntil, now)) {
      return task._id;
    }
  }
  return null;
}

/**
 * Staff retry orchestration for a failed/pending moderation target: verifies
 * org ownership and retryable state, honors the explicit bypass (marking the
 * target clean and auditing bypassed retry), rejects active leases, rebuilds
 * texts, revives the latest retryable task (or enqueues a fresh one after
 * retention purge), supersedes other pending/failed tasks, patches target
 * state, schedules processing, and audits the retry. Authorization checks stay
 * in the endpoint wrapper; the caller passes the authenticated org/profile ids.
 */
export async function retryTargetModeration(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    targetType: ModerationTargetType;
    targetId: string;
  },
): Promise<RetryTargetModerationResult> {
  const adapter = getModerationTargetAdapter(args.targetType);
  assertGenericTextQueueSupported(adapter, args.targetType, "retry");
  if (!isValidOrganizationId(args.organizationId)) {
    throw new ConvexError(
      "organizationId is required for text moderation targets",
    );
  }
  const state = await loadModerationTargetStateOrNotFound(
    ctx,
    adapter,
    args.targetId,
    args.organizationId,
  );
  if (
    state.moderationStatus !== "failed" &&
    state.moderationStatus !== "pending"
  ) {
    throw new ConvexError(
      "Only pending or failed moderation targets can be retried",
    );
  }
  if (textModerationBypassEnabled()) {
    await supersedePendingAndFailedTasks(ctx, args.targetType, args.targetId);
    await applyModerationBypassClean(
      ctx,
      adapter,
      args.targetId,
      state.moderationStatus,
      args.organizationId,
    );
    await writeAudit(ctx, {
      organizationId: args.organizationId,
      actorProfileId: args.actorProfileId,
      action: "moderation.retried",
      targetType: args.targetType,
      targetId: args.targetId,
      details: "bypassed=ALLOW_UNMODERATED_TEXT",
    });
    return { taskId: null, bypassed: true };
  }
  const now = Date.now();
  if (await findActiveTaskLease(ctx, args.targetType, args.targetId, now)) {
    throw new ConvexError(
      "Moderation task is currently leased for processing; wait for the lease to expire before retrying",
    );
  }
  const texts = await gatherTargetTexts(
    ctx,
    args.targetType,
    args.targetId,
    args.organizationId,
  );
  if (!texts) {
    throw new ConvexError("Moderation target not found in this organization");
  }
  const normalizedTexts = normalizeModerationTexts(texts);
  const task = await findLatestRetryableTask(ctx, {
    organizationId: args.organizationId,
    targetType: args.targetType,
    targetId: args.targetId,
    preferredTaskId: state.moderationTaskId,
  });
  if (!task) {
    // Retention purge may have deleted the failed task while the target
    // stayed failed. Enqueue a fresh task from current texts (superseding is
    // handled inside enqueueTargetModeration).
    const freshTaskId = await enqueueTargetModeration(ctx, {
      organizationId: args.organizationId,
      targetType: args.targetType,
      targetId: args.targetId,
      texts,
    });
    if (!freshTaskId) {
      throw new ConvexError("Unable to enqueue moderation task");
    }
    await writeAudit(ctx, {
      organizationId: args.organizationId,
      actorProfileId: args.actorProfileId,
      action: "moderation.retried",
      targetType: args.targetType,
      targetId: args.targetId,
    });
    return { taskId: freshTaskId };
  }
  // Keep one active task per target: supersede any other pending/failed
  // tasks before reviving the chosen one.
  await supersedePendingAndFailedTasks(
    ctx,
    args.targetType,
    args.targetId,
    task._id,
  );
  await ctx.db.patch("moderationTasks", task._id, {
    status: "pending",
    attempts: 0,
    nextAttemptAt: now,
    leaseUntil: undefined,
    lastError: undefined,
    categories: undefined,
    texts: normalizedTexts,
  });
  await adapter.applyState(
    ctx,
    args.targetId,
    {
      moderationStatus: "pending",
      moderationCategory: undefined,
      moderationTaskId: task._id,
    },
    args.organizationId,
  );
  await ctx.scheduler.runAfter(
    0,
    internal.content.moderationQueue.processModerationTask,
    { taskId: task._id },
  );
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "moderation.retried",
    targetType: args.targetType,
    targetId: args.targetId,
  });
  return { taskId: task._id };
}

/**
 * Retention purge: validates maxAgeMs/limit bounds, scans terminal tasks
 * ordered by creation time, clears target moderationTaskId references still
 * pointing at deleted tasks, and deletes expired rows.
 */
export async function purgeModerationTasks(
  ctx: WriteDbCtx,
  args: { maxAgeMs: number; limit?: number },
): Promise<{ deleted: number }> {
  if (!Number.isSafeInteger(args.maxAgeMs) || args.maxAgeMs < 0) {
    throw new ConvexError("maxAgeMs must be a non-negative integer");
  }
  const limit = args.limit ?? DEFAULT_PURGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PURGE_LIMIT) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_PURGE_LIMIT}]`,
    );
  }
  const cutoff = Date.now() - args.maxAgeMs;
  let deleted = 0;
  for (const status of TERMINAL_TASK_STATUSES) {
    const rows = await ctx.db
      .query("moderationTasks")
      .withIndex("by_status", (q) => q.eq("status", status))
      .order("asc")
      .take(limit);
    for (const row of rows) {
      if (row._creationTime >= cutoff) continue;
      await getModerationTargetAdapter(row.targetType).clearTaskReference(
        ctx,
        row.targetId,
        row._id,
      );
      await ctx.db.delete("moderationTasks", row._id);
      deleted++;
    }
  }
  return { deleted };
}
