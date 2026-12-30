// Content moderation queue service: owns `moderationTasks` and its state
// machine (bounds, enqueue/supersede, lease claim, outcomes, retry/backoff/
// dead-letter, retention purge, retry orchestration, audits, provider calls).
// Target table access routes exclusively through ./moderationTargets.
import { ConvexError } from "convex/values";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../../_generated/server";
import { runFileModerationTask } from "../../filesGateway/service";
import { writeAudit } from "../../lib/audit";
import { getOpenAiConfig } from "../../lib/config";
import { resolveScanLimit } from "../../lib/invariants";
import {
  isModerationAttemptExhausted,
  isModerationLeaseActive,
  MODERATION_LEASE_MS,
  type ModerationStatus,
  moderationLeaseUntil,
  moderationRetryAt,
} from "../../lib/moderationState";
import { moderateInputs } from "../../lib/providers/openai";
import { MODERATION_LIMITS } from "./limits";
import {
  moderateTextItems,
  sanitizeModerationErrorMessage,
  textModerationBypassEnabled,
} from "./moderation";
import { purgeModerationTasks } from "./moderationPurge";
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
export { purgeModerationTasks };

const MAX_AUDIT_ERROR_LENGTH = 300;
const DEFAULT_DUE_LIMIT = 25;
const MAX_DUE_LIMIT = 200;
const MAX_DUE_BATCH_TASKS = 10;
const MAX_DUE_BATCH_WALL_CLOCK_MS = 50_000;
const MAX_SUPERSEDE_FAILED = 50;
const TARGET_NOT_FOUND_MESSAGE =
  "Moderation target not found in this organization";
const MALFORMED_MISSING_ORG_MESSAGE =
  "Moderation task is malformed: missing organizationId";
const MALFORMED_INVALID_TARGET_MESSAGE =
  "Moderation task is malformed: invalid targetId";
const COMMS_MODERATION_TIMEOUT_MS = 10_000;
const TARGET_ID_TABLES = {
  eventType: "eventTypes",
  catalogResource: "catalogResources",
  catalogMaterial: "catalogMaterials",
  booking: "bookings",
  commsMessage: "commsMessages",
  fileRecord: "fileRecords",
} as const satisfies Record<ModerationTargetType, string>;
type ReadDbCtx = ModerationReadCtx;
type WriteDbCtx = ModerationWriteCtx;
export type ModerationTaskStatus = Doc<"moderationTasks">["status"];
export type ModerationTaskProcessResult = {
  processed: boolean;
  status: ModerationTaskStatus | "missing" | "skipped";
  flagged?: boolean;
  applied?: boolean;
  error?: string;
};
export type ClaimModerationTaskResult =
  | { claimed: false }
  | {
      claimed: true;
      leaseUntil: number;
      fileRecordTargetId?: Id<"fileRecords">;
      task: Doc<"moderationTasks"> & { leaseUntil: number };
    };
export type RetryTargetModerationResult = {
  taskId: Id<"moderationTasks"> | null;
  bypassed?: true;
};
export type ProcessDueModerationTasksResult = {
  processed: number;
  skipped: number;
  errors: number;
};
/** Validate count/per-item/total bounds, then trim and drop blank entries. */
export function normalizeModerationTexts(texts: string[]): string[] {
  const { maxTexts, maxTextLength, maxTotalTextLength } = MODERATION_LIMITS;
  if (texts.length > maxTexts) {
    throw new ConvexError(`texts must contain at most ${maxTexts} values`);
  }
  let totalLength = 0;
  const out: string[] = [];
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
    const trimmed = raw.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}
function isValidOrganizationId(value: unknown): value is Id<"organizations"> {
  return typeof value === "string" && value.length > 0;
}
// Text tasks require org + normalizable target id; untagged pre-claim
// fileRecord tasks may omit org. Malformed rows fail without provider calls.
function malformedTextModerationReason(
  ctx: Pick<ReadDbCtx, "db">,
  task: Pick<
    Doc<"moderationTasks">,
    "targetType" | "targetId" | "organizationId"
  >,
): string | null {
  if (task.targetType === "fileRecord") {
    return ctx.db.normalizeId("fileRecords", task.targetId) === null
      ? MALFORMED_INVALID_TARGET_MESSAGE
      : null;
  }
  if (!isValidOrganizationId(task.organizationId)) {
    return MALFORMED_MISSING_ORG_MESSAGE;
  }
  const table = TARGET_ID_TABLES[task.targetType];
  return ctx.db.normalizeId(table, task.targetId) === null
    ? MALFORMED_INVALID_TARGET_MESSAGE
    : null;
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
// Only these targets expose raw by-id loaders, so a mismatch error means a real
// foreign row; scoped-only loaders map scoped misses to missing in worker paths.
const TARGET_TYPES_WITH_DIRECT_RAW_LOADERS: ReadonlySet<ModerationTargetType> =
  new Set(["booking", "commsMessage", "fileRecord"]);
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
function clearTaskLeasePatch(
  status: ModerationTaskStatus,
  extra: { categories?: string; attempts?: number } = {},
) {
  return {
    status,
    texts: [],
    leaseUntil: undefined,
    lastError: undefined,
    ...extra,
  };
}
async function queryTargetTasks(
  ctx: ReadDbCtx,
  targetType: ModerationTargetType,
  targetId: string,
  status: ModerationTaskStatus,
  limit: number,
): Promise<Array<Doc<"moderationTasks">>> {
  return await ctx.db
    .query("moderationTasks")
    .withIndex("by_target_status", (q) =>
      q
        .eq("targetType", targetType)
        .eq("targetId", targetId)
        .eq("status", status),
    )
    .take(limit);
}
async function writeModerationAudit(
  ctx: MutationCtx,
  target: {
    organizationId?: Id<"organizations">;
    actorProfileId?: Id<"userProfile">;
    targetType: ModerationTargetType;
    targetId: string;
  },
  action:
    | "moderation.flagged"
    | "moderation.bypassed"
    | "moderation.failed"
    | "moderation.retried",
  details?: string,
): Promise<void> {
  await writeAudit(ctx, {
    organizationId: target.organizationId,
    ...(target.actorProfileId !== undefined
      ? { actorProfileId: target.actorProfileId }
      : {}),
    action,
    targetType: target.targetType,
    targetId: target.targetId,
    ...(details !== undefined ? { details } : {}),
  });
}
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
  if (adapter.supportsGenericTextQueue) return;
  throw new ConvexError(
    operation === "retry"
      ? `${targetType} targets use the files gateway moderation pipeline and do not support generic text moderation retry; use retryFileModeration instead`
      : `${targetType} targets use the files gateway moderation pipeline and do not support generic text moderation enqueue; use the files gateway moderation pipeline instead`,
  );
}
// Bypass settles clean through legal transitions: terminal outcome states
// reopen to pending first.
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
      { moderationStatus: "pending", moderationCategory: undefined },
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
  const pending = await queryTargetTasks(
    ctx,
    targetType,
    targetId,
    "pending",
    MAX_SUPERSEDE_FAILED,
  );
  const failed = await queryTargetTasks(
    ctx,
    targetType,
    targetId,
    "failed",
    MAX_SUPERSEDE_FAILED,
  );
  for (const task of [...pending, ...failed]) {
    if (task._id !== exceptTaskId) {
      await ctx.db.patch(
        "moderationTasks",
        task._id,
        clearTaskLeasePatch("superseded"),
      );
    }
  }
}
async function provisionPendingTask(
  ctx: MutationCtx,
  args: {
    organizationId?: Id<"organizations">;
    targetType: ModerationTargetType;
    targetId: string;
    texts: string[];
    fileId?: Id<"fileRecords">;
  },
  adapter: ModerationTargetAdapter,
): Promise<Id<"moderationTasks">> {
  const taskId = await ctx.db.insert("moderationTasks", {
    ...(args.organizationId !== undefined
      ? { organizationId: args.organizationId }
      : {}),
    targetType: args.targetType,
    targetId: args.targetId,
    texts: args.texts,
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
  if (args.fileId !== undefined) {
    await ctx.scheduler.runAfter(
      0,
      internal.filesGateway.files.moderateFileRecord,
      { fileId: args.fileId, taskId },
    );
  } else {
    await ctx.scheduler.runAfter(
      0,
      internal.content.moderationQueue.processModerationTask,
      { taskId },
    );
  }
  return taskId;
}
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
  await supersedePendingAndFailedTasks(ctx, args.targetType, args.targetId);
  if (textModerationBypassEnabled()) {
    await applyModerationBypassClean(
      ctx,
      adapter,
      args.targetId,
      state.moderationStatus,
      args.organizationId,
    );
    return undefined;
  }
  return await provisionPendingTask(
    ctx,
    { ...args, texts: normalizedTexts },
    adapter,
  );
}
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
    throw new ConvexError(TARGET_NOT_FOUND_MESSAGE);
  }
  await supersedePendingAndFailedTasks(ctx, "fileRecord", args.fileId);
  return await provisionPendingTask(
    ctx,
    {
      organizationId: args.organizationId,
      targetType: "fileRecord",
      targetId: args.fileId,
      texts: [],
      fileId: args.fileId,
    },
    adapter,
  );
}
export async function getModerationTask(
  ctx: ReadDbCtx,
  args: { taskId: Id<"moderationTasks"> },
): Promise<Doc<"moderationTasks"> | null> {
  return await ctx.db.get("moderationTasks", args.taskId);
}
export async function getDueModerationTasks(
  ctx: ReadDbCtx,
  args: { now: number; limit?: number },
): Promise<Array<Doc<"moderationTasks">>> {
  const limit = resolveScanLimit(args.limit, MAX_DUE_LIMIT, {
    defaultLimit: DEFAULT_DUE_LIMIT,
  });
  // Bounded look-ahead skips leased rows so a leased prefix cannot starve work.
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
  if (task?.status !== "pending") return { claimed: false as const };
  const malformedReason = malformedTextModerationReason(ctx, task);
  if (malformedReason !== null) {
    await failMalformedTextModerationTask(ctx, task, malformedReason);
    return { claimed: false as const };
  }
  if (
    task.nextAttemptAt > args.now ||
    isModerationLeaseActive(task.leaseUntil, args.now)
  ) {
    return { claimed: false as const };
  }
  const leaseUntil = moderationLeaseUntil(args.now, args.leaseMs);
  await ctx.db.patch("moderationTasks", task._id, { leaseUntil });
  const fileRecordTargetId =
    task.targetType === "fileRecord"
      ? ctx.db.normalizeId("fileRecords", task.targetId)
      : null;
  return {
    claimed: true as const,
    leaseUntil,
    ...(fileRecordTargetId !== null ? { fileRecordTargetId } : {}),
    task: { ...task, leaseUntil },
  };
}
async function loadOwnedActiveLeaseTaskAndTarget(
  ctx: WriteDbCtx,
  args: {
    taskId: Id<"moderationTasks">;
    leaseUntil: number;
    now?: number | undefined;
    assertTask?: (task: Doc<"moderationTasks">) => void;
  },
) {
  const task = await ctx.db.get("moderationTasks", args.taskId);
  if (task?.status !== "pending") {
    return { ready: false as const, task };
  }
  const now = args.now ?? Date.now();
  if (!Number.isFinite(now)) {
    throw new ConvexError("now must be a finite timestamp");
  }
  if (task.leaseUntil !== args.leaseUntil) {
    throw new ConvexError("Moderation task lease is stale");
  }
  if (!isModerationLeaseActive(task.leaseUntil, now)) {
    throw new ConvexError("Moderation task lease has expired");
  }
  args.assertTask?.(task);
  const malformedReason = malformedTextModerationReason(ctx, task);
  if (malformedReason !== null) {
    const failed = await failMalformedTextModerationTask(
      ctx,
      task,
      malformedReason,
    );
    return { ready: false as const, task: failed };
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
      // Scoped-only loaders cannot distinguish deleted from foreign; settle
      // without applying instead of cycling retries.
      state = { exists: false };
    } else {
      throw error;
    }
  }
  if (state.exists && state.organizationId !== task.organizationId) {
    throw new ConvexError("Moderation target organization mismatch");
  }
  return { ready: true as const, task, adapter, state, now };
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
export async function applyModerationTaskResult(
  ctx: WriteDbCtx,
  args: {
    taskId: Id<"moderationTasks">;
    flagged: boolean;
    categories: string;
    leaseUntil: number;
    bypassed?: boolean;
    mimeType?: string;
    now?: number;
  },
): Promise<{ applied: boolean }> {
  const loaded = await loadOwnedActiveLeaseTaskAndTarget(ctx, args);
  if (!loaded.ready) return { applied: false };
  const { task, adapter, state } = loaded;
  const isFileTarget = task.targetType === "fileRecord";
  const status: ModerationStatus = args.flagged ? "flagged" : "clean";
  const categories = args.categories;
  await ctx.db.patch(
    "moderationTasks",
    task._id,
    clearTaskLeasePatch(status, { categories, attempts: 0 }),
  );
  if (!canApplyTaskOutcomeToTarget(task, state)) return { applied: false };
  const applied = await adapter.applyState(
    ctx,
    task.targetId,
    {
      moderationStatus: status,
      moderationCategory:
        isFileTarget || args.flagged ? categories || undefined : undefined,
      ...(isFileTarget && args.mimeType !== undefined
        ? { mimeType: args.mimeType }
        : {}),
    },
    task.organizationId,
  );
  if (applied && args.flagged) {
    await writeModerationAudit(
      ctx,
      task,
      "moderation.flagged",
      `categories=${categories}`,
    );
  } else if (applied && args.bypassed) {
    await writeModerationAudit(
      ctx,
      task,
      "moderation.bypassed",
      "ALLOW_UNMODERATED_TEXT=true",
    );
  }
  return { applied };
}
export async function applyModerationTaskSkip(
  ctx: WriteDbCtx,
  args: {
    taskId: Id<"moderationTasks">;
    leaseUntil: number;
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
  if (!loaded.ready) return { applied: false };
  const { task, adapter, state } = loaded;
  await ctx.db.patch(
    "moderationTasks",
    task._id,
    clearTaskLeasePatch("skipped", { attempts: 0 }),
  );
  if (!canApplyTaskOutcomeToTarget(task, state)) return { applied: false };
  const applied = await adapter.applyState(
    ctx,
    task.targetId,
    { moderationStatus: "skipped", moderationCategory: undefined },
    task.organizationId,
  );
  return { applied };
}
export async function abandonModerationTask(
  ctx: WriteDbCtx,
  args: {
    taskId: Id<"moderationTasks">;
    leaseUntil: number;
    now?: number;
  },
): Promise<{ abandoned: boolean }> {
  const loaded = await loadOwnedActiveLeaseTaskAndTarget(ctx, args);
  if (!loaded.ready) return { abandoned: false };
  const { task, adapter, state } = loaded;
  await ctx.db.patch(
    "moderationTasks",
    task._id,
    clearTaskLeasePatch("superseded"),
  );
  if (state.exists && state.moderationTaskId === task._id) {
    await adapter.clearTaskReference(ctx, task.targetId, task._id);
  }
  return { abandoned: true };
}
export async function recordModerationFailure(
  ctx: MutationCtx,
  args: {
    taskId: Id<"moderationTasks">;
    error: string;
    leaseUntil: number;
    permanent?: boolean;
    failureCategory?: string;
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
  const lastError = sanitizeModerationErrorMessage(args.error);
  if (args.permanent === true || isModerationAttemptExhausted(attempts)) {
    await ctx.db.patch("moderationTasks", task._id, {
      status: "failed" as const,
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
    await writeModerationAudit(
      ctx,
      task,
      "moderation.failed",
      `error=${sanitizeModerationErrorMessage(
        args.error,
        MAX_AUDIT_ERROR_LENGTH,
      )}`,
    );
    return { attempts, status: "failed" };
  }
  const retryAt = moderationRetryAt(now, attempts);
  await ctx.db.patch("moderationTasks", task._id, {
    attempts,
    lastError,
    nextAttemptAt: retryAt,
    leaseUntil: undefined,
  });
  const fileTargetId =
    task.targetType === "fileRecord"
      ? ctx.db.normalizeId("fileRecords", task.targetId)
      : null;
  if (fileTargetId !== null) {
    await ctx.scheduler.runAfter(
      retryAt - now,
      internal.filesGateway.files.moderateFileRecord,
      { fileId: fileTargetId, taskId: task._id },
    );
  } else {
    await ctx.scheduler.runAfter(
      retryAt - now,
      internal.content.moderationQueue.processModerationTask,
      { taskId: task._id },
    );
  }
  return { attempts, status: "pending" };
}
function skippedTask(error?: string): ModerationTaskProcessResult {
  return {
    processed: false,
    status: "skipped",
    ...(error !== undefined ? { error } : {}),
  };
}
export async function processModerationTask(
  ctx: ActionCtx,
  args: { taskId: Id<"moderationTasks"> },
): Promise<ModerationTaskProcessResult> {
  const taskRef = await ctx.runQuery(
    internal.content.moderationQueue.getModerationTask,
    { taskId: args.taskId },
  );
  if (!taskRef) return skippedTask();
  if (taskRef.targetType === "fileRecord") {
    if (taskRef.status !== "pending") return skippedTask();
    // Dedicated file pipeline runs in-process so callers observe the lease outcome.
    try {
      const outcome = await runFileModerationTask(ctx, {
        fileId: taskRef.targetId,
        taskId: taskRef._id,
      });
      if (!outcome.processed) return skippedTask(outcome.error);
      return {
        processed: true,
        status: outcome.status,
        ...(outcome.flagged !== undefined ? { flagged: outcome.flagged } : {}),
      };
    } catch (error) {
      return skippedTask(sanitizeModerationErrorMessage(error));
    }
  }
  const claim = await ctx.runMutation(
    internal.content.moderationQueue.claimModerationTask,
    { taskId: args.taskId, now: Date.now(), leaseMs: MODERATION_LEASE_MS },
  );
  if (!claim.claimed) return skippedTask();
  const task = claim.task;
  try {
    if (textModerationBypassEnabled()) {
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
    let result: { flagged: boolean; categories: string };
    if (task.targetType === "commsMessage") {
      const inputs = task.texts
        .filter((text) => text.trim().length > 0)
        .map((text) => ({ type: "text" as const, text }));
      const apiKey = getOpenAiConfig().apiKey;
      if (inputs.length === 0) {
        result = { flagged: false, categories: "" };
      } else if (!apiKey) {
        throw new ConvexError("OPENAI_API_KEY is not configured");
      } else {
        const aggregated = await moderateInputs(inputs, {
          apiKey,
          maxAttempts: 1,
          timeoutMs: COMMS_MODERATION_TIMEOUT_MS,
        });
        result = {
          flagged: aggregated.flagged,
          categories: aggregated.categories.join(", "),
        };
      }
    } else {
      result = await moderateTextItems(task.texts);
    }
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
    const message = sanitizeModerationErrorMessage(error);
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
      return { processed: false, status: failure.status, error: message };
    } catch (recordError) {
      return skippedTask(sanitizeModerationErrorMessage(recordError));
    }
  }
}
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
  for (const task of due) {
    if (
      attempted >= MAX_DUE_BATCH_TASKS ||
      Date.now() - startedAt >= MAX_DUE_BATCH_WALL_CLOCK_MS
    ) {
      stoppedEarly = true;
      break;
    }
    // Actively leased tasks are skipped without consuming budget.
    if (isModerationLeaseActive(task.leaseUntil, sweepNow)) continue;
    attempted += 1;
    try {
      const result = await processModerationTask(ctx, { taskId: task._id });
      if (result.processed) processed++;
      else if (result.error) errors++;
      else skipped++;
    } catch (error) {
      errors++;
      console.error(
        "Moderation task processing failed",
        task._id,
        sanitizeModerationErrorMessage(error),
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
    await writeModerationAudit(
      ctx,
      args,
      "moderation.retried",
      "bypassed=ALLOW_UNMODERATED_TEXT",
    );
    return { taskId: null, bypassed: true };
  }
  const now = Date.now();
  const pendingTasks = await queryTargetTasks(
    ctx,
    args.targetType,
    args.targetId,
    "pending",
    MAX_SUPERSEDE_FAILED,
  );
  if (pendingTasks.some((t) => isModerationLeaseActive(t.leaseUntil, now))) {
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
  if (!texts) throw new ConvexError(TARGET_NOT_FOUND_MESSAGE);
  const normalizedTexts = normalizeModerationTexts(texts);
  let task: Doc<"moderationTasks"> | null = null;
  if (state.moderationTaskId) {
    const preferred = await ctx.db.get(
      "moderationTasks",
      state.moderationTaskId,
    );
    if (
      preferred &&
      preferred.organizationId === args.organizationId &&
      // A corrupt pointer must never revive a task owned by another target.
      preferred.targetType === args.targetType &&
      preferred.targetId === args.targetId &&
      (preferred.status === "failed" || preferred.status === "pending")
    ) {
      task = preferred;
    }
  }
  if (!task) {
    const pending = await queryTargetTasks(
      ctx,
      args.targetType,
      args.targetId,
      "pending",
      1,
    );
    const failed = await queryTargetTasks(
      ctx,
      args.targetType,
      args.targetId,
      "failed",
      MAX_SUPERSEDE_FAILED,
    );
    const candidates = [...pending, ...failed]
      .filter((candidate) => candidate.organizationId === args.organizationId)
      .sort((a, b) => b._creationTime - a._creationTime);
    task = candidates[0] ?? null;
  }
  if (!task) {
    // Retention purge may have deleted the failed task; enqueue a fresh one.
    const freshTaskId = await enqueueTargetModeration(ctx, {
      organizationId: args.organizationId,
      targetType: args.targetType,
      targetId: args.targetId,
      texts,
    });
    if (!freshTaskId)
      throw new ConvexError("Unable to enqueue moderation task");
    await writeModerationAudit(ctx, args, "moderation.retried");
    return { taskId: freshTaskId };
  }
  await supersedePendingAndFailedTasks(
    ctx,
    args.targetType,
    args.targetId,
    task._id,
  );
  await ctx.db.patch("moderationTasks", task._id, {
    status: "pending" as const,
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
  await writeModerationAudit(ctx, args, "moderation.retried");
  return { taskId: task._id };
}
