// Content moderation queue: owns `moderationTasks`, enqueue/supersede,
// retention purge, Workpool-driven provider calls, and transactional outcome
// application through the direct target switch.
import { isNonRetryableError, NonRetryableError } from "@convex-dev/workpool";
import { ConvexError, type Infer, v } from "convex/values";
import { isRecord } from "../../../shared/primitives";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "../../_generated/server";
import { evaluateFileModerationTask } from "../../filesGateway/service";
import { writeAudit } from "../../lib/audit";
import {
  type ModerationInput,
  ModerationRequestError,
  moderateInputs,
} from "../../lib/providers/openai";
import { MODERATION_LIMITS } from "./limits";
import {
  sanitizeModerationErrorMessage,
  textModerationBypassEnabled,
} from "./moderation";
import { purgeModerationTasks } from "./moderationPurge";
import {
  applyModerationTargetState,
  clearModerationTargetTaskReference,
  gatherTargetTexts,
  loadModerationTargetState,
  type ModerationTargetType,
} from "./moderationTargets";
import { moderationWorkpool } from "./moderationWorkpool";

export {
  bookingModerationTexts,
  catalogMaterialModerationTexts,
  catalogResourceModerationTexts,
  commsMessageModerationTexts,
  eventTypeModerationTexts,
  gatherTargetTexts,
  MODERATION_TARGET_TYPES,
  type ModerationTargetType,
} from "./moderationTargets";
export { purgeModerationTasks };

const MAX_AUDIT_ERROR_LENGTH = 300;
const MAX_SUPERSEDE_FAILED = 50;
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

export type ModerationTaskStatus = Doc<"moderationTasks">["status"];
export type RetryTargetModerationResult = {
  taskId: Id<"moderationTasks"> | null;
  bypassed?: true;
};
export type ModerationRunResult =
  | {
      kind: "verdict";
      flagged: boolean;
      categories: string;
      bypassed?: boolean;
      mimeType?: string;
    }
  | { kind: "skipped" }
  | { kind: "stale" };

export const moderationTaskContextValidator = v.object({
  taskId: v.id("moderationTasks"),
});
export type ModerationTaskContext = Infer<
  typeof moderationTaskContextValidator
>;

type ModerationCompleteResult =
  | { kind: "success"; returnValue?: unknown }
  | { kind: "failed"; error: string }
  | { kind: "canceled" };

const MAX_TEXT_LENGTH = MODERATION_LIMITS.maxTextLength;
const MAX_TEXTS = MODERATION_LIMITS.maxTexts;
const MAX_TOTAL_TEXT_LENGTH = MODERATION_LIMITS.maxTotalTextLength;

/** Validate count/per-item/total bounds, then trim and drop blank entries. */
export function normalizeModerationTexts(texts: string[]): string[] {
  if (texts.length > MAX_TEXTS) {
    throw new ConvexError(`texts must contain at most ${MAX_TEXTS} values`);
  }
  let totalLength = 0;
  const out: string[] = [];
  for (const raw of texts) {
    if (typeof raw !== "string") {
      throw new ConvexError("texts must be strings");
    }
    if (raw.length > MAX_TEXT_LENGTH) {
      throw new ConvexError(
        `each text must be at most ${MAX_TEXT_LENGTH} characters`,
      );
    }
    totalLength += raw.length;
    if (totalLength > MAX_TOTAL_TEXT_LENGTH) {
      throw new ConvexError(
        `texts must contain at most ${MAX_TOTAL_TEXT_LENGTH} characters in total`,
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

async function writeModerationAudit(
  ctx: MutationCtx,
  target: {
    organizationId?: Id<"organizations">;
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
    action,
    targetType: target.targetType,
    targetId: target.targetId,
    ...(details !== undefined ? { details } : {}),
  });
}

async function queryTargetTasks(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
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

async function supersedePendingAndFailedTasks(
  ctx: MutationCtx,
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
    if (task._id === exceptTaskId) continue;
    await ctx.db.patch("moderationTasks", task._id, {
      status: "superseded",
      texts: [],
      lastError: undefined,
    });
  }
}

async function enqueueModerationWork(
  ctx: MutationCtx,
  taskId: Id<"moderationTasks">,
): Promise<void> {
  await moderationWorkpool.enqueueAction(
    ctx,
    internal.content.moderationQueue.runModerationAction,
    { taskId },
    {
      onComplete: internal.content.moderationQueue.onModerationComplete,
      context: { taskId },
    },
  );
}

async function provisionPendingTask(
  ctx: MutationCtx,
  args: {
    organizationId?: Id<"organizations">;
    targetType: ModerationTargetType;
    targetId: string;
    texts: string[];
  },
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
  });
  const applied = await applyModerationTargetState(
    ctx,
    args.targetType,
    args.targetId,
    {
      moderationStatus: "pending",
      moderationCategory: undefined,
      moderationTaskId: taskId,
    },
    args.organizationId,
  );
  if (!applied) {
    throw new ConvexError(TARGET_NOT_FOUND_MESSAGE);
  }
  await enqueueModerationWork(ctx, taskId);
  return taskId;
}

async function applyModerationBypassClean(
  ctx: MutationCtx,
  targetType: ModerationTargetType,
  targetId: string,
  currentStatus: string | undefined,
  organizationId: Id<"organizations">,
): Promise<void> {
  if (currentStatus === "flagged" || currentStatus === "failed") {
    await applyModerationTargetState(
      ctx,
      targetType,
      targetId,
      { moderationStatus: "pending", moderationCategory: undefined },
      organizationId,
    );
  }
  await applyModerationTargetState(
    ctx,
    targetType,
    targetId,
    {
      moderationStatus: "clean",
      moderationCategory: undefined,
      moderationTaskId: undefined,
    },
    organizationId,
  );
  if (targetType === "booking") {
    const bookingId = ctx.db.normalizeId("bookings", targetId);
    if (bookingId) {
      await ctx.scheduler.runAfter(
        0,
        internal.bookings.effects.onBookingCreated,
        { bookingId },
      );
    }
  }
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
  if (args.targetType === "fileRecord") {
    throw new ConvexError(
      "fileRecord targets use the files gateway moderation pipeline and do not support generic text moderation enqueue; use the files gateway moderation pipeline instead",
    );
  }
  if (!isValidOrganizationId(args.organizationId)) {
    throw new ConvexError(
      "organizationId is required for text moderation targets",
    );
  }
  const normalizedTexts = normalizeModerationTexts(args.texts);
  const state = await loadModerationTargetState(
    ctx,
    args.targetType,
    args.targetId,
    args.organizationId,
  );
  if (!state.exists || state.organizationId !== args.organizationId) {
    throw new ConvexError(TARGET_NOT_FOUND_MESSAGE);
  }
  await supersedePendingAndFailedTasks(ctx, args.targetType, args.targetId);
  if (textModerationBypassEnabled()) {
    await applyModerationBypassClean(
      ctx,
      args.targetType,
      args.targetId,
      state.moderationStatus,
      args.organizationId,
    );
    return undefined;
  }
  return await provisionPendingTask(ctx, {
    ...args,
    texts: normalizedTexts,
  });
}

export async function enqueueFileModerationTask(
  ctx: MutationCtx,
  args: {
    organizationId?: Id<"organizations">;
    fileId: Id<"fileRecords">;
  },
): Promise<Id<"moderationTasks">> {
  const state = await loadModerationTargetState(
    ctx,
    "fileRecord",
    args.fileId,
    args.organizationId,
  );
  if (!state.exists || state.organizationId !== args.organizationId) {
    throw new ConvexError(TARGET_NOT_FOUND_MESSAGE);
  }
  await supersedePendingAndFailedTasks(ctx, "fileRecord", args.fileId);
  return await provisionPendingTask(ctx, {
    organizationId: args.organizationId,
    targetType: "fileRecord",
    targetId: args.fileId,
    texts: [],
  });
}

export async function getModerationTask(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  args: { taskId: Id<"moderationTasks"> },
): Promise<Doc<"moderationTasks"> | null> {
  return await ctx.db.get("moderationTasks", args.taskId);
}

export async function getModerationTaskForRun(
  ctx: Pick<QueryCtx, "db">,
  args: { taskId: Id<"moderationTasks"> },
): Promise<{
  task: Doc<"moderationTasks"> | null;
  malformed: string | null;
}> {
  const task = await ctx.db.get("moderationTasks", args.taskId);
  if (!task) return { task: null, malformed: null };
  if (
    task.targetType !== "fileRecord" &&
    !isValidOrganizationId(task.organizationId)
  ) {
    return { task, malformed: MALFORMED_MISSING_ORG_MESSAGE };
  }
  const table = TARGET_ID_TABLES[task.targetType];
  if (ctx.db.normalizeId(table, task.targetId) === null) {
    return { task, malformed: MALFORMED_INVALID_TARGET_MESSAGE };
  }
  return { task, malformed: null };
}

async function recordAttemptFailure(
  ctx: MutationCtx,
  args: {
    taskId: Id<"moderationTasks">;
    error: string;
    failureCategory?: string;
  },
): Promise<{ attempts: number; recorded: boolean }> {
  const task = await ctx.db.get("moderationTasks", args.taskId);
  if (task?.status !== "pending") {
    return { attempts: task?.attempts ?? 0, recorded: false };
  }
  const attempts = task.attempts + 1;
  const lastError = sanitizeModerationErrorMessage(args.error);
  await ctx.db.patch("moderationTasks", task._id, {
    attempts,
    lastError,
    ...(args.failureCategory !== undefined
      ? { categories: args.failureCategory }
      : {}),
  });
  return { attempts, recorded: true };
}

export async function recordModerationAttemptFailure(
  ctx: MutationCtx,
  args: {
    taskId: Id<"moderationTasks">;
    error: string;
    failureCategory?: string;
  },
): Promise<{ attempts: number; recorded: boolean }> {
  return await recordAttemptFailure(ctx, args);
}

function textInputs(texts: string[]): ModerationInput[] {
  return texts
    .filter((text) => text.trim().length > 0)
    .map((text) => ({ type: "text" as const, text }));
}

export async function runModerationAction(
  ctx: ActionCtx,
  args: { taskId: Id<"moderationTasks"> },
): Promise<ModerationRunResult> {
  const loaded = await ctx.runQuery(
    internal.content.moderationQueue.getModerationTaskForRun,
    { taskId: args.taskId },
  );
  const task = loaded.task;
  if (task?.status !== "pending") return { kind: "stale" };
  const attempt = async (
    error: string,
    permanent: boolean,
    failureCategory?: string,
  ): Promise<never> => {
    const message = sanitizeModerationErrorMessage(error);
    await ctx.runMutation(
      internal.content.moderationQueue.recordModerationAttemptFailure,
      {
        taskId: args.taskId,
        error: message,
        ...(failureCategory !== undefined ? { failureCategory } : {}),
      },
    );
    if (permanent) throw new NonRetryableError(message);
    throw new Error(message);
  };
  if (loaded.malformed !== null) {
    return await attempt(loaded.malformed, true);
  }
  try {
    if (task.targetType === "fileRecord") {
      const evaluation = await evaluateFileModerationTask(ctx, {
        targetId: task.targetId,
        taskId: task._id,
      });
      if (evaluation.kind === "result") {
        return {
          kind: "verdict",
          flagged: evaluation.flagged,
          categories: evaluation.categories,
          mimeType: evaluation.mimeType,
        };
      }
      if (evaluation.kind === "skipped") return { kind: "skipped" };
      if (evaluation.kind === "superseded") return { kind: "stale" };
      return await attempt(evaluation.error, true, evaluation.category);
    }
    if (textModerationBypassEnabled()) {
      return {
        kind: "verdict",
        flagged: false,
        categories: "",
        bypassed: true,
      };
    }
    const inputs = textInputs(task.texts);
    if (inputs.length === 0) {
      return { kind: "verdict", flagged: false, categories: "" };
    }
    const result = await moderateInputs(inputs);
    return {
      kind: "verdict",
      flagged: result.flagged,
      categories: result.categories.join(", "),
    };
  } catch (error) {
    if (isNonRetryableError(error)) throw error;
    const permanent =
      error instanceof ModerationRequestError && !error.retryable;
    const failureCategory =
      task.targetType === "fileRecord" ? "moderation-unavailable" : undefined;
    return await attempt(
      error instanceof Error ? error.message : String(error),
      permanent,
      failureCategory,
    );
  }
}

function parseVerdict(value: unknown): ModerationRunResult | null {
  if (!isRecord(value) || typeof value.kind !== "string") return null;
  if (value.kind === "skipped" || value.kind === "stale") {
    return { kind: value.kind };
  }
  if (value.kind !== "verdict") return null;
  if (typeof value.flagged !== "boolean") return null;
  if (typeof value.categories !== "string") return null;
  if (value.bypassed !== undefined && typeof value.bypassed !== "boolean") {
    return null;
  }
  if (value.mimeType !== undefined && typeof value.mimeType !== "string") {
    return null;
  }
  return {
    kind: "verdict",
    flagged: value.flagged,
    categories: value.categories,
    ...(value.bypassed === true ? { bypassed: true } : {}),
    ...(typeof value.mimeType === "string" ? { mimeType: value.mimeType } : {}),
  };
}

export async function onModerationComplete(
  ctx: MutationCtx,
  args: {
    workId: string;
    context: ModerationTaskContext;
    result: ModerationCompleteResult;
  },
): Promise<void> {
  const task = await ctx.db.get("moderationTasks", args.context.taskId);
  if (task?.status !== "pending") return;
  const targetState = await loadModerationTargetState(
    ctx,
    task.targetType,
    task.targetId,
    task.organizationId,
  );
  const canApply =
    targetState.exists &&
    targetState.moderationTaskId === task._id &&
    targetState.moderationStatus === "pending";
  const failTask = async (
    rawError: string,
    options: { attempts?: number; failureCategory?: string } = {},
  ): Promise<void> => {
    const error = sanitizeModerationErrorMessage(rawError);
    await ctx.db.patch("moderationTasks", task._id, {
      status: "failed",
      attempts: options.attempts ?? Math.max(1, task.attempts),
      texts: [],
      lastError: error,
      ...(options.failureCategory !== undefined
        ? { categories: options.failureCategory }
        : {}),
    });
    if (canApply) {
      await applyModerationTargetState(
        ctx,
        task.targetType,
        task.targetId,
        {
          moderationStatus: "failed",
          moderationCategory: options.failureCategory,
        },
        task.organizationId,
      );
    }
    await writeModerationAudit(
      ctx,
      task,
      "moderation.failed",
      `error=${sanitizeModerationErrorMessage(error, MAX_AUDIT_ERROR_LENGTH)}`,
    );
  };
  if (args.result.kind === "canceled") {
    await failTask("Moderation job canceled", {
      attempts: Math.max(1, task.attempts),
    });
    return;
  }
  if (args.result.kind === "failed") {
    const failureCategory =
      task.targetType === "fileRecord"
        ? (task.categories ?? "moderation-unavailable")
        : undefined;
    await failTask(args.result.error, {
      attempts: Math.max(1, task.attempts),
      ...(failureCategory !== undefined ? { failureCategory } : {}),
    });
    return;
  }
  const parsed = parseVerdict(args.result.returnValue);
  if (!parsed) {
    await failTask("Moderation task returned malformed result");
    return;
  }
  if (parsed.kind === "stale") {
    await ctx.db.patch("moderationTasks", task._id, {
      status: "superseded",
      texts: [],
      lastError: undefined,
    });
    if (targetState.exists && targetState.moderationTaskId === task._id) {
      await clearModerationTargetTaskReference(
        ctx,
        task.targetType,
        task.targetId,
        task._id,
      );
    }
    return;
  }
  if (parsed.kind === "skipped") {
    if (task.targetType !== "fileRecord") {
      await failTask("Moderation task returned malformed result");
      return;
    }
    await ctx.db.patch("moderationTasks", task._id, {
      status: "skipped",
      texts: [],
      lastError: undefined,
      categories: undefined,
    });
    if (canApply) {
      await applyModerationTargetState(
        ctx,
        task.targetType,
        task.targetId,
        { moderationStatus: "skipped", moderationCategory: undefined },
        task.organizationId,
      );
    }
    return;
  }
  if (!canApply) {
    await ctx.db.patch("moderationTasks", task._id, {
      status: "superseded",
      texts: [],
      leaseUntil: undefined,
      lastError: undefined,
    });
    return;
  }
  const status = parsed.flagged ? "flagged" : "clean";
  const categories = parsed.categories || undefined;
  await ctx.db.patch("moderationTasks", task._id, {
    status,
    texts: [],
    lastError: undefined,
    categories,
  });
  const applied = await applyModerationTargetState(
    ctx,
    task.targetType,
    task.targetId,
    {
      moderationStatus: status,
      moderationCategory:
        task.targetType === "fileRecord" || parsed.flagged
          ? categories
          : undefined,
      ...(task.targetType === "fileRecord" && parsed.mimeType !== undefined
        ? { mimeType: parsed.mimeType }
        : {}),
    },
    task.organizationId,
  );
  if (!applied) return;
  if (parsed.flagged) {
    await writeModerationAudit(
      ctx,
      task,
      "moderation.flagged",
      `categories=${parsed.categories}`,
    );
  } else if (parsed.bypassed) {
    await writeModerationAudit(
      ctx,
      task,
      "moderation.bypassed",
      "ALLOW_UNMODERATED_TEXT=true",
    );
  }
  if (task.targetType === "booking" && status === "clean") {
    const bookingId = ctx.db.normalizeId("bookings", task.targetId);
    if (bookingId) {
      await ctx.scheduler.runAfter(
        0,
        internal.bookings.effects.onBookingCreated,
        { bookingId },
      );
    }
  }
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
  if (args.targetType === "fileRecord") {
    throw new ConvexError(
      "fileRecord targets use the files gateway moderation pipeline and do not support generic text moderation retry; use retryFileModeration instead",
    );
  }
  if (!isValidOrganizationId(args.organizationId)) {
    throw new ConvexError(
      "organizationId is required for text moderation targets",
    );
  }
  const state = await loadModerationTargetState(
    ctx,
    args.targetType,
    args.targetId,
    args.organizationId,
  );
  if (!state.exists || state.organizationId !== args.organizationId) {
    throw new ConvexError(TARGET_NOT_FOUND_MESSAGE);
  }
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
      args.targetType,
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
      preferred.targetType === args.targetType &&
      preferred.targetId === args.targetId &&
      preferred.status === "failed"
    ) {
      task = preferred;
    }
  }
  if (!task) {
    const failed = await queryTargetTasks(
      ctx,
      args.targetType,
      args.targetId,
      "failed",
      MAX_SUPERSEDE_FAILED,
    );
    const candidates = failed
      .filter((candidate) => candidate.organizationId === args.organizationId)
      .sort((a, b) => b._creationTime - a._creationTime);
    task = candidates[0] ?? null;
  }
  if (!task) {
    const freshTaskId = await enqueueTargetModeration(ctx, {
      organizationId: args.organizationId,
      targetType: args.targetType,
      targetId: args.targetId,
      texts,
    });
    if (!freshTaskId) {
      throw new ConvexError("Unable to enqueue moderation task");
    }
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
    status: "pending",
    attempts: 0,
    lastError: undefined,
    categories: undefined,
    texts: normalizedTexts,
  });
  const applied = await applyModerationTargetState(
    ctx,
    args.targetType,
    args.targetId,
    {
      moderationStatus: "pending",
      moderationCategory: undefined,
      moderationTaskId: task._id,
    },
    args.organizationId,
  );
  if (!applied) {
    throw new ConvexError(TARGET_NOT_FOUND_MESSAGE);
  }
  await enqueueModerationWork(ctx, task._id);
  await writeModerationAudit(ctx, args, "moderation.retried");
  return { taskId: task._id };
}
