// Server-side queued text moderation for catalog/booking free text.
// Targets are marked pending transactionally alongside content mutations and
// public views fail closed until a worker marks them clean. Missing provider
// keys fail closed (task retries then terminal failed); only the explicit
// ALLOW_UNMODERATED_TEXT=true flag bypasses text moderation. ALLOW_UNMODERATED_FILES
// is a separate file-gateway flag and never bypasses text moderation.
import { ConvexError, v } from "convex/values";
import { hasPlatformPrivilege } from "../../shared/policy";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "../_generated/server";
import { textModerationBypassEnabled } from "../filesGateway/moderationPolicy";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { MODERATION_LIMITS, moderateTextItems } from "./moderation";

const MAX_QUEUE_TEXTS = MODERATION_LIMITS.maxTexts;
const MAX_QUEUE_TEXT_LENGTH = MODERATION_LIMITS.maxTextLength;
const MAX_QUEUE_TOTAL_TEXT_LENGTH = MODERATION_LIMITS.maxTotalTextLength;
const MAX_ERROR_LENGTH = 500;
const MAX_AUDIT_ERROR_LENGTH = 300;
const MAX_FAILURE_ATTEMPTS = 3;
const FAILURE_BACKOFF_MS = [30_000, 120_000] as const;
const DEFAULT_DUE_LIMIT = 25;
const MAX_DUE_LIMIT = 200;
const MODERATION_LEASE_MS = 60_000;
const MAX_SUPERSEDE_FAILED = 50;
const DEFAULT_PURGE_LIMIT = 200;
const MAX_PURGE_LIMIT = 1_000;
const TERMINAL_TASK_STATUSES = [
  "clean",
  "flagged",
  "failed",
  "superseded",
] as const;

export type ModerationTargetType =
  "eventType" | "catalogResource" | "catalogMaterial" | "booking";

type ModerationStatus = "pending" | "clean" | "flagged" | "failed";

type ModerationTaskStatus = Doc<"moderationTasks">["status"];

type ModerationTargetDoc =
  | Doc<"eventTypes">
  | Doc<"catalogResources">
  | Doc<"catalogMaterials">
  | Doc<"bookings">;

interface ModerationTaskProcessResult {
  processed: boolean;
  status: ModerationTaskStatus | "missing" | "skipped";
  flagged?: boolean;
  applied?: boolean;
  error?: string;
}

export function normalizeModerationTexts(texts: string[]): string[] {
  if (texts.length > MAX_QUEUE_TEXTS) {
    throw new ConvexError(
      `texts must contain at most ${MAX_QUEUE_TEXTS} values`,
    );
  }
  let totalLength = 0;
  for (const raw of texts) {
    if (typeof raw !== "string") {
      throw new ConvexError("texts must be strings");
    }
    if (raw.length > MAX_QUEUE_TEXT_LENGTH) {
      throw new ConvexError(
        `each text must be at most ${MAX_QUEUE_TEXT_LENGTH} characters`,
      );
    }
    totalLength += raw.length;
    if (totalLength > MAX_QUEUE_TOTAL_TEXT_LENGTH) {
      throw new ConvexError(
        `texts must contain at most ${MAX_QUEUE_TOTAL_TEXT_LENGTH} characters in total`,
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

function truncateError(error: string, maxLength = MAX_ERROR_LENGTH): string {
  return error.slice(0, maxLength);
}

function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const apiKey = process.env.OPENAI_API_KEY;
  const redacted = apiKey ? raw.split(apiKey).join("[redacted]") : raw;
  return truncateError(redacted);
}

function chunkJoinedLines(items: string[]): string[] {
  const joined = items.join("\n");
  if (joined.length <= MAX_QUEUE_TEXT_LENGTH) return [joined];
  const chunks: string[] = [];
  let current: string[] = [];
  let currentLength = 0;
  for (const item of items) {
    const addition = current.length === 0 ? item.length : item.length + 1;
    if (
      current.length > 0 &&
      currentLength + addition > MAX_QUEUE_TEXT_LENGTH
    ) {
      chunks.push(current.join("\n"));
      current = [item];
      currentLength = item.length;
    } else {
      current.push(item);
      currentLength += addition;
    }
  }
  if (current.length > 0) chunks.push(current.join("\n"));
  return chunks.length > 0 ? chunks : [""];
}

export function eventTypeModerationTexts(eventType: {
  name: string;
  description: string;
  requirements?: string[];
  tags?: string[];
  category?: string;
  formFields?: Array<{
    key?: string;
    label: string;
    type?: string;
    required?: boolean;
    options?: string[];
  }>;
  fileTypes?: string[];
}): string[] {
  const formFieldTexts = (eventType.formFields ?? []).flatMap((field) => [
    field.label,
    ...(field.options ?? []),
  ]);
  return [
    eventType.name,
    eventType.description,
    ...chunkJoinedLines(eventType.requirements ?? []),
    (eventType.tags ?? []).join(" "),
    eventType.category ?? "",
    ...(formFieldTexts.length > 0 ? chunkJoinedLines(formFieldTexts) : []),
    ...(eventType.fileTypes?.length
      ? chunkJoinedLines(eventType.fileTypes)
      : []),
  ];
}

export function catalogResourceModerationTexts(resource: {
  name: string;
  description: string;
  category: string;
  type: string;
}): string[] {
  return [
    resource.name,
    resource.description,
    resource.category,
    resource.type,
  ];
}

export function catalogMaterialModerationTexts(material: {
  name: string;
  category: string;
  unit: string;
  color?: string;
}): string[] {
  return [
    material.name,
    material.category,
    material.unit,
    material.color ?? "",
  ];
}

export function bookingModerationTexts(booking: {
  title: string;
  description: string;
  notes: string;
  formResponses?: string;
}): string[] {
  return [
    booking.title,
    booking.description,
    booking.notes,
    booking.formResponses ?? "",
  ];
}

interface TargetModerationState {
  exists: boolean;
  organizationId?: Id<"organizations">;
  moderationTaskId?: Id<"moderationTasks">;
  moderationStatus?: ModerationStatus;
  doc?: ModerationTargetDoc;
}

async function loadTargetModerationState(
  ctx: Pick<MutationCtx, "db">,
  targetType: ModerationTargetType,
  targetId: string,
): Promise<TargetModerationState> {
  switch (targetType) {
    case "eventType": {
      const id = ctx.db.normalizeId("eventTypes", targetId);
      if (!id) return { exists: false };
      const doc = await ctx.db.get("eventTypes", id);
      return doc
        ? {
            exists: true,
            organizationId: doc.organizationId,
            moderationTaskId: doc.moderationTaskId,
            moderationStatus: doc.moderationStatus,
            doc,
          }
        : { exists: false };
    }
    case "catalogResource": {
      const id = ctx.db.normalizeId("catalogResources", targetId);
      if (!id) return { exists: false };
      const doc = await ctx.db.get("catalogResources", id);
      return doc
        ? {
            exists: true,
            organizationId: doc.organizationId,
            moderationTaskId: doc.moderationTaskId,
            moderationStatus: doc.moderationStatus,
            doc,
          }
        : { exists: false };
    }
    case "catalogMaterial": {
      const id = ctx.db.normalizeId("catalogMaterials", targetId);
      if (!id) return { exists: false };
      const doc = await ctx.db.get("catalogMaterials", id);
      return doc
        ? {
            exists: true,
            organizationId: doc.organizationId,
            moderationTaskId: doc.moderationTaskId,
            moderationStatus: doc.moderationStatus,
            doc,
          }
        : { exists: false };
    }
    case "booking": {
      const id = ctx.db.normalizeId("bookings", targetId);
      if (!id) return { exists: false };
      const doc = await ctx.db.get("bookings", id);
      return doc
        ? {
            exists: true,
            organizationId: doc.organizationId,
            moderationTaskId: doc.moderationTaskId,
            moderationStatus: doc.moderationStatus,
            doc,
          }
        : { exists: false };
    }
  }
}

export async function gatherTargetTexts(
  ctx: Pick<MutationCtx, "db">,
  targetType: ModerationTargetType,
  targetId: string,
): Promise<string[] | null> {
  const state = await loadTargetModerationState(ctx, targetType, targetId);
  if (!state.exists || !state.doc) return null;
  switch (targetType) {
    case "eventType":
      return eventTypeModerationTexts(state.doc as Doc<"eventTypes">);
    case "catalogResource":
      return catalogResourceModerationTexts(
        state.doc as Doc<"catalogResources">,
      );
    case "catalogMaterial":
      return catalogMaterialModerationTexts(
        state.doc as Doc<"catalogMaterials">,
      );
    case "booking":
      return bookingModerationTexts(state.doc as Doc<"bookings">);
  }
}

async function patchTargetModeration(
  ctx: Pick<MutationCtx, "db">,
  targetType: ModerationTargetType,
  targetId: string,
  patch: {
    moderationStatus: ModerationStatus;
    moderationCategory: string | undefined;
    moderationTaskId?: Id<"moderationTasks"> | undefined;
  },
): Promise<boolean> {
  switch (targetType) {
    case "eventType": {
      const id = ctx.db.normalizeId("eventTypes", targetId);
      if (!id) return false;
      const doc = await ctx.db.get("eventTypes", id);
      if (!doc) return false;
      await ctx.db.patch("eventTypes", id, patch);
      return true;
    }
    case "catalogResource": {
      const id = ctx.db.normalizeId("catalogResources", targetId);
      if (!id) return false;
      const doc = await ctx.db.get("catalogResources", id);
      if (!doc) return false;
      await ctx.db.patch("catalogResources", id, patch);
      return true;
    }
    case "catalogMaterial": {
      const id = ctx.db.normalizeId("catalogMaterials", targetId);
      if (!id) return false;
      const doc = await ctx.db.get("catalogMaterials", id);
      if (!doc) return false;
      await ctx.db.patch("catalogMaterials", id, patch);
      return true;
    }
    case "booking": {
      const id = ctx.db.normalizeId("bookings", targetId);
      if (!id) return false;
      const doc = await ctx.db.get("bookings", id);
      if (!doc) return false;
      await ctx.db.patch("bookings", id, patch);
      return true;
    }
  }
}

async function supersedePendingAndFailedTasks(
  ctx: Pick<MutationCtx, "db">,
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

export async function enqueueTargetModeration(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    targetType: ModerationTargetType;
    targetId: string;
    texts: string[];
  },
): Promise<Id<"moderationTasks"> | undefined> {
  const normalizedTexts = normalizeModerationTexts(args.texts);
  const state = await loadTargetModerationState(
    ctx,
    args.targetType,
    args.targetId,
  );
  if (!state.exists || state.organizationId !== args.organizationId) {
    throw new ConvexError("Moderation target not found in this organization");
  }
  if (textModerationBypassEnabled()) {
    await supersedePendingAndFailedTasks(ctx, args.targetType, args.targetId);
    await patchTargetModeration(ctx, args.targetType, args.targetId, {
      moderationStatus: "clean",
      moderationCategory: undefined,
      moderationTaskId: undefined,
    });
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
  await patchTargetModeration(ctx, args.targetType, args.targetId, {
    moderationStatus: "pending",
    moderationCategory: undefined,
    moderationTaskId: taskId,
  });
  await ctx.scheduler.runAfter(
    0,
    internal.content.moderationQueue.processModerationTask,
    { taskId },
  );
  return taskId;
}

export const getModerationTask = internalQuery({
  args: { taskId: v.id("moderationTasks") },
  handler: async (ctx, args) => {
    return await ctx.db.get("moderationTasks", args.taskId);
  },
});

export const getDueModerationTasks = internalQuery({
  args: { now: v.number(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = args.limit ?? DEFAULT_DUE_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DUE_LIMIT) {
      throw new ConvexError(
        `limit must be an integer in [1, ${MAX_DUE_LIMIT}]`,
      );
    }
    return await ctx.db
      .query("moderationTasks")
      .withIndex("by_status_next", (q) =>
        q.eq("status", "pending").lte("nextAttemptAt", args.now),
      )
      .order("asc")
      .take(limit);
  },
});

export const claimModerationTask = internalMutation({
  args: {
    taskId: v.id("moderationTasks"),
    now: v.number(),
    leaseMs: v.number(),
  },
  handler: async (ctx, args) => {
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
    if (task.nextAttemptAt > args.now) {
      return { claimed: false as const };
    }
    if (task.leaseUntil !== undefined && task.leaseUntil > args.now) {
      return { claimed: false as const };
    }
    const leaseUntil = args.now + args.leaseMs;
    await ctx.db.patch("moderationTasks", task._id, { leaseUntil });
    return {
      claimed: true as const,
      leaseUntil,
      task: { ...task, leaseUntil },
    };
  },
});

export const applyModerationTaskResult = internalMutation({
  args: {
    taskId: v.id("moderationTasks"),
    flagged: v.boolean(),
    categories: v.string(),
    leaseUntil: v.number(),
    bypassed: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ applied: boolean }> => {
    const task = await ctx.db.get("moderationTasks", args.taskId);
    if (task?.status !== "pending") {
      return { applied: false };
    }
    if (task.leaseUntil !== args.leaseUntil) {
      throw new ConvexError("Moderation task lease is stale");
    }
    const state = await loadTargetModerationState(
      ctx,
      task.targetType,
      task.targetId,
    );
    if (state.exists && state.organizationId !== task.organizationId) {
      throw new ConvexError("Moderation target organization mismatch");
    }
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
    if (state.exists && state.moderationTaskId === args.taskId) {
      applied = await patchTargetModeration(
        ctx,
        task.targetType,
        task.targetId,
        {
          moderationStatus: status,
          moderationCategory: args.flagged
            ? categories || undefined
            : undefined,
        },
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
  },
});

export const recordModerationFailure = internalMutation({
  args: {
    taskId: v.id("moderationTasks"),
    error: v.string(),
    leaseUntil: v.number(),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ attempts: number; status: ModerationTaskStatus }> => {
    const task = await ctx.db.get("moderationTasks", args.taskId);
    if (task?.status !== "pending") {
      return {
        attempts: task?.attempts ?? 0,
        status: task?.status ?? "failed",
      };
    }
    if (task.leaseUntil !== args.leaseUntil) {
      throw new ConvexError("Moderation task lease is stale");
    }
    const state = await loadTargetModerationState(
      ctx,
      task.targetType,
      task.targetId,
    );
    if (state.exists && state.organizationId !== task.organizationId) {
      throw new ConvexError("Moderation target organization mismatch");
    }
    const attempts = task.attempts + 1;
    const lastError = truncateError(args.error);
    if (attempts >= MAX_FAILURE_ATTEMPTS) {
      await ctx.db.patch("moderationTasks", task._id, {
        status: "failed",
        attempts,
        lastError,
        texts: [],
        leaseUntil: undefined,
      });
      if (state.exists && state.moderationTaskId === args.taskId) {
        await patchTargetModeration(ctx, task.targetType, task.targetId, {
          moderationStatus: "failed",
          moderationCategory: undefined,
        });
      }
      await writeAudit(ctx, {
        organizationId: task.organizationId,
        action: "moderation.failed",
        targetType: task.targetType,
        targetId: task.targetId,
        details: `error=${truncateError(
          safeErrorMessage(args.error),
          MAX_AUDIT_ERROR_LENGTH,
        )}`,
      });
      return { attempts, status: "failed" };
    }
    const delay =
      attempts === 1 ? FAILURE_BACKOFF_MS[0] : FAILURE_BACKOFF_MS[1];
    await ctx.db.patch("moderationTasks", task._id, {
      attempts,
      lastError,
      nextAttemptAt: Date.now() + delay,
      leaseUntil: undefined,
    });
    await ctx.scheduler.runAfter(
      delay,
      internal.content.moderationQueue.processModerationTask,
      { taskId: task._id },
    );
    return { attempts, status: "pending" };
  },
});

export const processModerationTask = internalAction({
  args: { taskId: v.id("moderationTasks") },
  handler: async (ctx, args): Promise<ModerationTaskProcessResult> => {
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
          },
        );
        return {
          processed: true,
          status: "clean",
          flagged: false,
          applied: applied.applied,
        };
      }
      const result = await moderateTextItems(task.texts);
      const applied = await ctx.runMutation(
        internal.content.moderationQueue.applyModerationTaskResult,
        {
          taskId: args.taskId,
          flagged: result.flagged,
          categories: result.categories,
          leaseUntil: claim.leaseUntil,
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
  },
});

export const processDueModerationTasks = internalAction({
  args: { limit: v.optional(v.number()), now: v.optional(v.number()) },
  handler: async (
    ctx,
    args,
  ): Promise<{ processed: number; skipped: number; errors: number }> => {
    const due = await ctx.runQuery(
      internal.content.moderationQueue.getDueModerationTasks,
      {
        now: args.now ?? Date.now(),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      },
    );
    let processed = 0;
    let skipped = 0;
    let errors = 0;
    for (const task of due) {
      try {
        const result = await ctx.runAction(
          internal.content.moderationQueue.processModerationTask,
          { taskId: task._id },
        );
        if (result.processed) {
          processed++;
        } else if (result.error) {
          errors++;
        } else {
          skipped++;
        }
      } catch (error) {
        errors++;
        console.error("Moderation task processing failed", task._id, error);
      }
    }
    return { processed, skipped, errors };
  },
});

async function findLatestRetryableTask(
  ctx: Pick<MutationCtx, "db">,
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
  ctx: Pick<MutationCtx, "db">,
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
    if (task.leaseUntil !== undefined && task.leaseUntil > now) {
      return task._id;
    }
  }
  return null;
}

async function clearTargetTaskReference(
  ctx: Pick<MutationCtx, "db">,
  targetType: ModerationTargetType,
  targetId: string,
  taskId: Id<"moderationTasks">,
): Promise<void> {
  switch (targetType) {
    case "eventType": {
      const id = ctx.db.normalizeId("eventTypes", targetId);
      if (!id) return;
      const doc = await ctx.db.get("eventTypes", id);
      if (doc?.moderationTaskId === taskId) {
        await ctx.db.patch("eventTypes", id, { moderationTaskId: undefined });
      }
      return;
    }
    case "catalogResource": {
      const id = ctx.db.normalizeId("catalogResources", targetId);
      if (!id) return;
      const doc = await ctx.db.get("catalogResources", id);
      if (doc?.moderationTaskId === taskId) {
        await ctx.db.patch("catalogResources", id, {
          moderationTaskId: undefined,
        });
      }
      return;
    }
    case "catalogMaterial": {
      const id = ctx.db.normalizeId("catalogMaterials", targetId);
      if (!id) return;
      const doc = await ctx.db.get("catalogMaterials", id);
      if (doc?.moderationTaskId === taskId) {
        await ctx.db.patch("catalogMaterials", id, {
          moderationTaskId: undefined,
        });
      }
      return;
    }
    case "booking": {
      const id = ctx.db.normalizeId("bookings", targetId);
      if (!id) return;
      const doc = await ctx.db.get("bookings", id);
      if (doc?.moderationTaskId === taskId) {
        await ctx.db.patch("bookings", id, { moderationTaskId: undefined });
      }
      return;
    }
  }
}

export const retryTargetModeration = authzMutation({
  rateLimit: "retryTargetModeration",
  args: {
    targetType: v.union(
      v.literal("eventType"),
      v.literal("catalogResource"),
      v.literal("catalogMaterial"),
      v.literal("booking"),
    ),
    targetId: v.string(),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    taskId: Id<"moderationTasks"> | null;
    bypassed?: true;
  }> => {
    const org = requireOrganization(ctx.actor);
    if (!hasPlatformPrivilege(ctx.actor.profile.privileges, "platform.admin")) {
      requirePolicy(ctx.actor, "session.manage");
    }
    const state = await loadTargetModerationState(
      ctx,
      args.targetType,
      args.targetId,
    );
    if (!state.exists || state.organizationId !== org._id) {
      throw new ConvexError("Moderation target not found in this organization");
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
      await patchTargetModeration(ctx, args.targetType, args.targetId, {
        moderationStatus: "clean",
        moderationCategory: undefined,
        moderationTaskId: undefined,
      });
      await writeAudit(ctx, {
        organizationId: org._id,
        actorProfileId: ctx.actor.profile._id,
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
    const texts = await gatherTargetTexts(ctx, args.targetType, args.targetId);
    if (!texts) {
      throw new ConvexError("Moderation target not found in this organization");
    }
    const normalizedTexts = normalizeModerationTexts(texts);
    const task = await findLatestRetryableTask(ctx, {
      organizationId: org._id,
      targetType: args.targetType,
      targetId: args.targetId,
      preferredTaskId: state.moderationTaskId,
    });
    if (!task) {
      // Retention purge may have deleted the failed task while the target
      // stayed failed. Enqueue a fresh task from current texts (superseding is
      // handled inside enqueueTargetModeration).
      const freshTaskId = await enqueueTargetModeration(ctx, {
        organizationId: org._id,
        targetType: args.targetType,
        targetId: args.targetId,
        texts,
      });
      if (!freshTaskId) {
        throw new ConvexError("Unable to enqueue moderation task");
      }
      await writeAudit(ctx, {
        organizationId: org._id,
        actorProfileId: ctx.actor.profile._id,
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
    await patchTargetModeration(ctx, args.targetType, args.targetId, {
      moderationStatus: "pending",
      moderationCategory: undefined,
      moderationTaskId: task._id,
    });
    await ctx.scheduler.runAfter(
      0,
      internal.content.moderationQueue.processModerationTask,
      { taskId: task._id },
    );
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "moderation.retried",
      targetType: args.targetType,
      targetId: args.targetId,
    });
    return { taskId: task._id };
  },
});

export const purgeModerationTasks = internalMutation({
  args: { maxAgeMs: v.number(), limit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ deleted: number }> => {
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
        await clearTargetTaskReference(
          ctx,
          row.targetType,
          row.targetId,
          row._id,
        );
        await ctx.db.delete("moderationTasks", row._id);
        deleted++;
      }
    }
    return { deleted };
  },
});

export function isPubliclyVisibleModeration(
  status: "pending" | "clean" | "flagged" | "failed" | undefined,
): boolean {
  return status === undefined || status === "clean";
}
