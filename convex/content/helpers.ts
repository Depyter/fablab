import {
  isNonRetryableError,
  NonRetryableError,
  Workpool,
} from "@convex-dev/workpool";
import type { Infer } from "convex/values";
import { ConvexError, v } from "convex/values";
import type { OrgRole } from "../../shared/policy";
import { evaluatePolicy, hasPlatformPrivilege } from "../../shared/policy";
import { isRecord } from "../../shared/primitives";
import { components, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "../_generated/server";
import { env } from "../_generated/server";
import {
  applyBookingModerationState,
  clearBookingModerationTaskReference,
  getBookingById,
} from "../bookings/bookingsManage";
import {
  applyMaterialModerationState,
  applyResourceModerationState,
  clearMaterialModerationTaskReference,
  clearResourceModerationTaskReference,
  getMaterialById,
  getResourceById,
} from "../catalog/helpers";
import {
  applyMessageModerationState,
  clearMessageModerationTaskReference,
  getMessageInternal,
} from "../comms/helpers";
import {
  applyEventTypeModerationState,
  clearEventTypeModerationTaskReference,
  getEventTypeById,
} from "../events/helpers";
import {
  applyFileModeration,
  clearFileModerationTaskReference,
  evaluateFileModerationTask,
  getFileRecordById,
  textModerationBypassEnabled,
} from "../filesGateway/helpers";
import { writeAudit } from "../lib/audit";
import { resolveScanLimit } from "../lib/invariants";
import type {
  FileModerationStatus,
  ModerationStatus,
} from "../lib/moderationState";
import {
  assertFileModerationTransition,
  assertModerationStatus,
  assertModerationTransition,
} from "../lib/moderationState";
import { sanitizeProviderErrorMessage } from "../lib/providers/errors";
import type { ModerationInput } from "../lib/providers/openai";
import { moderateInputs } from "../lib/providers/openai";

// Shared content input bounds. Kept as a leaf module (no imports) so queue
// and moderation modules can read limits without circular barrel init.
// Content mutations must reject text beyond these limits so every stored text
// fits the moderation queue without truncation.
export const MODERATION_LIMITS = {
  maxTexts: 20,
  maxTextLength: 10_000,
  maxTotalTextLength: 50_000,
  maxTitleLength: 200,
  maxDescriptionLength: 5_000,
  maxCategoryLength: 100,
  maxTypeLength: 100,
  maxUnitLength: 50,
  maxColorLength: 100,
  maxTags: 20,
  maxTagLength: 50,
  maxRequirements: 20,
  maxRequirementLength: 500,
  maxNotesLength: 5_000,
  maxFormResponsesLength: 10_000,
} as const;

export const MODERATION_TARGET_TYPES = [
  "eventType",
  "catalogResource",
  "catalogMaterial",
  "booking",
  "commsMessage",
  "fileRecord",
] as const;

export type ModerationTargetType = (typeof MODERATION_TARGET_TYPES)[number];

type TextTargetType = Exclude<ModerationTargetType, "fileRecord">;

type ReadCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

type WriteCtx = MutationCtx;

export type ModerationTargetStatus = ModerationStatus | FileModerationStatus;

export type ModerationTargetState = {
  exists: boolean;
  organizationId?: Id<"organizations">;
  moderationTaskId?: Id<"moderationTasks">;
  moderationStatus?: ModerationTargetStatus;
};

export type ModerationTargetStatePatch = {
  moderationStatus: ModerationTargetStatus;
  moderationCategory: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  mimeType?: string;
};

const MAX_QUEUE_TEXT_LENGTH = 10_000;

const TARGET_NOT_FOUND_MESSAGE =
  "Moderation target not found in this organization";

function chunkJoinedLines(items: string[]): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let length = 0;
  for (const item of items) {
    const addition = current.length === 0 ? item.length : item.length + 1;
    if (current.length > 0 && length + addition > MAX_QUEUE_TEXT_LENGTH) {
      chunks.push(current.join("\n"));
      current = [item];
      length = item.length;
    } else {
      current.push(item);
      length += addition;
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

export function catalogResourceModerationTexts(
  resource: Pick<
    Doc<"catalogResources">,
    "name" | "description" | "category" | "type"
  >,
): string[] {
  return [
    resource.name,
    resource.description,
    resource.category,
    resource.type,
  ];
}

export function catalogMaterialModerationTexts(
  material: Pick<
    Doc<"catalogMaterials">,
    "name" | "category" | "unit" | "color"
  >,
): string[] {
  return [
    material.name,
    material.category,
    material.unit,
    material.color ?? "",
  ];
}

export function bookingModerationTexts(
  booking: Pick<
    Doc<"bookings">,
    "title" | "description" | "notes" | "formResponses"
  >,
): string[] {
  return [
    booking.title,
    booking.description,
    booking.notes,
    booking.formResponses ?? "",
  ];
}

export function commsMessageModerationTexts(
  message: Pick<Doc<"commsMessages">, "content">,
): string[] {
  return [message.content];
}

// Untagged file records may be moderated under any task org, but tagged
// records require an explicit matching organization on both reads and writes.
function fileOrganizationMatches(
  expected: Id<"organizations"> | undefined,
  actual: Id<"organizations"> | undefined,
): boolean {
  return (
    actual === undefined || (expected !== undefined && expected === actual)
  );
}

type TextTargetDoc = {
  organizationId: Id<"organizations">;
  moderationTaskId?: Id<"moderationTasks">;
  moderationStatus?: ModerationStatus;
};

type TextApplyArgs = {
  targetId: string;
  organizationId: Id<"organizations">;
  moderationStatus: ModerationStatus;
  moderationCategory: string | undefined;
  hasTaskId: boolean;
  moderationTaskId?: Id<"moderationTasks">;
};

type TextTargetDescriptor = {
  load: (
    ctx: ReadCtx,
    targetId: string,
    organizationId: Id<"organizations">,
  ) => Promise<TextTargetDoc | null>;
  texts: (doc: TextTargetDoc) => string[];
  apply: (ctx: WriteCtx, args: TextApplyArgs) => Promise<boolean>;
  clearTask: (
    ctx: WriteCtx,
    targetId: string,
    taskId: Id<"moderationTasks">,
  ) => Promise<boolean>;
};

const TEXT_TARGETS: Record<TextTargetType, TextTargetDescriptor> = {
  eventType: {
    load: async (ctx, targetId, organizationId) => {
      const id = ctx.db.normalizeId("eventTypes", targetId);
      return id
        ? await getEventTypeById(ctx, { organizationId, eventTypeId: id })
        : null;
    },
    texts: (doc) => eventTypeModerationTexts(doc as Doc<"eventTypes">),
    apply: async (ctx, a) => {
      const id = ctx.db.normalizeId("eventTypes", a.targetId);
      if (!id) return false;
      return await applyEventTypeModerationState(ctx, {
        eventTypeId: id,
        organizationId: a.organizationId,
        moderationStatus: a.moderationStatus,
        moderationCategory: a.moderationCategory,
        ...(a.hasTaskId ? { moderationTaskId: a.moderationTaskId } : {}),
      });
    },
    clearTask: async (ctx, targetId, taskId) => {
      const id = ctx.db.normalizeId("eventTypes", targetId);
      return id
        ? await clearEventTypeModerationTaskReference(ctx, {
            eventTypeId: id,
            moderationTaskId: taskId,
          })
        : false;
    },
  },
  catalogResource: {
    load: async (ctx, targetId, organizationId) => {
      const id = ctx.db.normalizeId("catalogResources", targetId);
      return id
        ? await getResourceById(ctx, { organizationId, resourceId: id })
        : null;
    },
    texts: (doc) =>
      catalogResourceModerationTexts(doc as Doc<"catalogResources">),
    apply: async (ctx, a) => {
      const id = ctx.db.normalizeId("catalogResources", a.targetId);
      if (!id) return false;
      return await applyResourceModerationState(ctx, {
        resourceId: id,
        organizationId: a.organizationId,
        moderationStatus: a.moderationStatus,
        moderationCategory: a.moderationCategory,
        ...(a.hasTaskId ? { moderationTaskId: a.moderationTaskId } : {}),
      });
    },
    clearTask: async (ctx, targetId, taskId) => {
      const id = ctx.db.normalizeId("catalogResources", targetId);
      return id
        ? await clearResourceModerationTaskReference(ctx, {
            resourceId: id,
            moderationTaskId: taskId,
          })
        : false;
    },
  },
  catalogMaterial: {
    load: async (ctx, targetId, organizationId) => {
      const id = ctx.db.normalizeId("catalogMaterials", targetId);
      return id
        ? await getMaterialById(ctx, { organizationId, materialId: id })
        : null;
    },
    texts: (doc) =>
      catalogMaterialModerationTexts(doc as Doc<"catalogMaterials">),
    apply: async (ctx, a) => {
      const id = ctx.db.normalizeId("catalogMaterials", a.targetId);
      if (!id) return false;
      return await applyMaterialModerationState(ctx, {
        materialId: id,
        organizationId: a.organizationId,
        moderationStatus: a.moderationStatus,
        moderationCategory: a.moderationCategory,
        ...(a.hasTaskId ? { moderationTaskId: a.moderationTaskId } : {}),
      });
    },
    clearTask: async (ctx, targetId, taskId) => {
      const id = ctx.db.normalizeId("catalogMaterials", targetId);
      return id
        ? await clearMaterialModerationTaskReference(ctx, {
            materialId: id,
            moderationTaskId: taskId,
          })
        : false;
    },
  },
  booking: {
    load: async (ctx, targetId, organizationId) => {
      const id = ctx.db.normalizeId("bookings", targetId);
      const doc = id
        ? await getBookingById(ctx, { bookingId: id, organizationId })
        : null;
      return doc && doc.organizationId === organizationId ? doc : null;
    },
    texts: (doc) => bookingModerationTexts(doc as Doc<"bookings">),
    apply: async (ctx, a) => {
      const id = ctx.db.normalizeId("bookings", a.targetId);
      if (!id) return false;
      return await applyBookingModerationState(ctx, {
        bookingId: id,
        organizationId: a.organizationId,
        moderationStatus: a.moderationStatus,
        moderationCategory: a.moderationCategory,
        ...(a.hasTaskId ? { moderationTaskId: a.moderationTaskId } : {}),
      });
    },
    clearTask: async (ctx, targetId, taskId) => {
      const id = ctx.db.normalizeId("bookings", targetId);
      return id
        ? await clearBookingModerationTaskReference(ctx, {
            bookingId: id,
            moderationTaskId: taskId,
          })
        : false;
    },
  },
  commsMessage: {
    load: async (ctx, targetId, organizationId) => {
      const id = ctx.db.normalizeId("commsMessages", targetId);
      const doc = id ? await getMessageInternal(ctx, { messageId: id }) : null;
      return doc && doc.organizationId === organizationId ? doc : null;
    },
    texts: (doc) => commsMessageModerationTexts(doc as Doc<"commsMessages">),
    apply: async (ctx, a) => {
      const id = ctx.db.normalizeId("commsMessages", a.targetId);
      if (!id) return false;
      return await applyMessageModerationState(ctx, {
        messageId: id,
        organizationId: a.organizationId,
        moderationStatus: a.moderationStatus,
        moderationCategory: a.moderationCategory,
        ...(a.hasTaskId ? { moderationTaskId: a.moderationTaskId } : {}),
      });
    },
    clearTask: async (ctx, targetId, taskId) => {
      const id = ctx.db.normalizeId("commsMessages", targetId);
      return id
        ? await clearMessageModerationTaskReference(ctx, {
            messageId: id,
            moderationTaskId: taskId,
          })
        : false;
    },
  },
};

export async function loadModerationTargetState(
  ctx: ReadCtx,
  targetType: ModerationTargetType,
  targetId: string,
  organizationId: Id<"organizations"> | undefined,
): Promise<ModerationTargetState> {
  if (targetType === "fileRecord") {
    const id = ctx.db.normalizeId("fileRecords", targetId);
    const doc = id ? await getFileRecordById(ctx, id) : null;
    if (!doc || !fileOrganizationMatches(organizationId, doc.organizationId)) {
      return { exists: false };
    }
    return {
      exists: true,
      organizationId: doc.organizationId,
      moderationTaskId: doc.moderationTaskId,
      moderationStatus: doc.moderationStatus,
    };
  }
  if (organizationId === undefined) return { exists: false };
  const doc = await TEXT_TARGETS[targetType].load(
    ctx,
    targetId,
    organizationId,
  );
  return doc
    ? {
        exists: true,
        organizationId: doc.organizationId,
        moderationTaskId: doc.moderationTaskId,
        moderationStatus: doc.moderationStatus,
      }
    : { exists: false };
}

export async function gatherTargetTexts(
  ctx: ReadCtx,
  targetType: ModerationTargetType,
  targetId: string,
  organizationId?: Id<"organizations">,
): Promise<string[] | null> {
  if (targetType === "fileRecord") {
    if (organizationId !== undefined) {
      const state = await loadModerationTargetState(
        ctx,
        targetType,
        targetId,
        organizationId,
      );
      if (!state.exists) return null;
    }
    throw new ConvexError(
      "fileRecord targets use the files gateway moderation pipeline and do not support generic text moderation",
    );
  }
  if (organizationId === undefined) return null;
  const descriptor = TEXT_TARGETS[targetType];
  const doc = await descriptor.load(ctx, targetId, organizationId);
  return doc ? descriptor.texts(doc) : null;
}

export async function applyModerationTargetState(
  ctx: WriteCtx,
  targetType: ModerationTargetType,
  targetId: string,
  patch: ModerationTargetStatePatch,
  organizationId?: Id<"organizations">,
): Promise<boolean> {
  if (targetType === "fileRecord") {
    const id = ctx.db.normalizeId("fileRecords", targetId);
    if (!id) return false;
    const record = await getFileRecordById(ctx, id);
    if (
      !record ||
      !fileOrganizationMatches(organizationId, record.organizationId)
    ) {
      return false;
    }
    assertFileModerationTransition(
      record.moderationStatus,
      patch.moderationStatus,
    );
    await applyFileModeration(ctx, {
      fileId: id,
      status: patch.moderationStatus,
      categories: patch.moderationCategory,
      ...(patch.mimeType !== undefined ? { mimeType: patch.mimeType } : {}),
      ...(Object.hasOwn(patch, "moderationTaskId")
        ? { moderationTaskId: patch.moderationTaskId }
        : {}),
    });
    return true;
  }
  if (organizationId === undefined) return false;
  assertModerationStatus(patch.moderationStatus);
  const descriptor = TEXT_TARGETS[targetType];
  const doc = await descriptor.load(ctx, targetId, organizationId);
  if (!doc) return false;
  assertModerationTransition(doc.moderationStatus, patch.moderationStatus);
  return await descriptor.apply(ctx, {
    targetId,
    organizationId,
    moderationStatus: patch.moderationStatus,
    moderationCategory: patch.moderationCategory,
    hasTaskId: Object.hasOwn(patch, "moderationTaskId"),
    moderationTaskId: patch.moderationTaskId,
  });
}

export async function clearModerationTargetTaskReference(
  ctx: WriteCtx,
  targetType: ModerationTargetType,
  targetId: string,
  taskId: Id<"moderationTasks">,
): Promise<boolean> {
  if (targetType === "fileRecord") {
    const id = ctx.db.normalizeId("fileRecords", targetId);
    return id
      ? await clearFileModerationTaskReference(ctx, {
          fileId: id,
          moderationTaskId: taskId,
        })
      : false;
  }
  return await TEXT_TARGETS[targetType].clearTask(ctx, targetId, taskId);
}

export { TARGET_NOT_FOUND_MESSAGE };

const DEFAULT_PURGE_LIMIT = 200;

const MAX_PURGE_LIMIT = 1_000;

const TERMINAL_TASK_STATUSES = [
  "clean",
  "flagged",
  "failed",
  "skipped",
  "superseded",
] as const;

export async function purgeModerationTasks(
  ctx: MutationCtx,
  args: { maxAgeMs: number; limit?: number },
): Promise<{ deleted: number }> {
  if (!Number.isSafeInteger(args.maxAgeMs) || args.maxAgeMs < 0) {
    throw new ConvexError("maxAgeMs must be a non-negative integer");
  }
  const limit = resolveScanLimit(args.limit, MAX_PURGE_LIMIT, {
    defaultLimit: DEFAULT_PURGE_LIMIT,
  });
  const cutoff = Date.now() - args.maxAgeMs;
  let deleted = 0;
  for (const status of TERMINAL_TASK_STATUSES) {
    const rows = await ctx.db
      .query("moderationTasks")
      .withIndex("by_status", (index) => index.eq("status", status))
      .order("asc")
      .take(limit);
    for (const row of rows) {
      if (row._creationTime >= cutoff) continue;
      await clearModerationTargetTaskReference(
        ctx,
        row.targetType,
        row.targetId,
        row._id,
      );
      await ctx.db.delete("moderationTasks", row._id);
      deleted += 1;
    }
  }
  return { deleted };
}

export { textModerationBypassEnabled };

const MAX_ERROR_MESSAGE_LENGTH = 500;

function requireString(value: string, field: string): string {
  if (typeof value !== "string") {
    throw new ConvexError(`${field} must be a string`);
  }
  return value;
}

export function assertMaxLength(
  value: string,
  field: string,
  maxLength: number,
): void {
  if (requireString(value, field).length > maxLength) {
    throw new ConvexError(`${field} must be at most ${maxLength} characters`);
  }
}

export function normalizeBoundedText(
  value: string,
  field: string,
  maxLength: number,
): string {
  const trimmed = requireString(value, field).trim();
  if (trimmed.length > maxLength) {
    throw new ConvexError(`${field} must be at most ${maxLength} characters`);
  }
  return trimmed;
}

export function sameTextList(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

type ModerationStaffActor = {
  orgRole: OrgRole | null;
  effectiveOrgRole?: OrgRole | null;
  platformAdmin?: boolean;
  profile: { privileges?: ReadonlyArray<string> };
};

export function isModerationStaff(actor: ModerationStaffActor): boolean {
  const orgRole =
    actor.effectiveOrgRole !== undefined
      ? actor.effectiveOrgRole
      : actor.orgRole;
  const platformAdmin =
    actor.platformAdmin ??
    hasPlatformPrivilege(actor.profile.privileges, "platform.admin");
  return evaluatePolicy(
    {
      actorStatus: "active",
      orgRole,
      relationship: "none",
      platformAdmin,
    },
    "session.manage",
  ).allowed;
}

export function stripModerationMetadata<
  T extends {
    moderationStatus?: unknown;
    moderationCategory?: unknown;
    moderationTaskId?: unknown;
  },
>(
  doc: T,
): Omit<T, "moderationStatus" | "moderationCategory" | "moderationTaskId"> {
  const {
    moderationStatus: _moderationStatus,
    moderationCategory: _moderationCategory,
    moderationTaskId: _moderationTaskId,
    ...rest
  } = doc;
  return rest;
}

// Reduces moderation errors to safe classification/status text; arbitrary
// errors have keys redacted, controls stripped, and are bounded.
export function sanitizeModerationErrorMessage(
  error: unknown,
  maxLength: number = MAX_ERROR_MESSAGE_LENGTH,
): string {
  const apiKey = env.OPENAI_API_KEY?.trim() || undefined;
  let raw: string;
  if (
    error instanceof ConvexError &&
    isRecord(error.data) &&
    typeof error.data.message === "string"
  ) {
    raw = error.data.message;
  } else if (error instanceof Error) {
    raw = error.message;
  } else if (typeof error === "string") {
    raw = error;
    if (error.includes("__convexWorkpoolNonRetryable")) {
      try {
        const parsed: unknown = JSON.parse(error);
        if (isRecord(parsed) && typeof parsed.message === "string") {
          raw = parsed.message;
        }
      } catch {
        // Keep raw string when not valid JSON.
      }
    }
  } else {
    raw = "Unknown moderation error";
  }
  return sanitizeProviderErrorMessage(raw, {
    extraSecrets: apiKey ? [apiKey] : [],
    fallback: "Unknown moderation error",
    maxLength,
  });
}

export const MODERATION_RETRY_BEHAVIOR = {
  maxAttempts: 3,
  initialBackoffMs: 30_000,
  base: 4,
} as const;

export const moderationWorkpool = new Workpool(components.moderationWorkpool, {
  maxParallelism: 5,
  retryActionsByDefault: true,
  defaultRetryBehavior: MODERATION_RETRY_BEHAVIOR,
});

const MAX_AUDIT_ERROR_LENGTH = 300;

const MAX_SUPERSEDE_FAILED = 50;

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
  | { kind: "failed"; error: string; category?: string }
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

async function supersedePendingAndFailedTasks(
  ctx: MutationCtx,
  targetType: ModerationTargetType,
  targetId: string,
): Promise<void> {
  for (const status of ["pending", "failed"] as const) {
    const tasks = await ctx.db
      .query("moderationTasks")
      .withIndex("by_target_status", (q) =>
        q
          .eq("targetType", targetType)
          .eq("targetId", targetId)
          .eq("status", status),
      )
      .take(MAX_SUPERSEDE_FAILED);
    for (const task of tasks) {
      await ctx.db.patch("moderationTasks", task._id, {
        status: "superseded",
        texts: [],
        lastError: undefined,
      });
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
  await moderationWorkpool.enqueueAction(
    ctx,
    internal.content.actions.runModerationAction,
    { taskId },
    {
      onComplete: internal.content.mutations.onModerationComplete,
      context: { taskId },
    },
  );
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
    internal.content.queries.getModerationTaskForRun,
    { taskId: args.taskId },
  );
  const task = loaded.task;
  if (task?.status !== "pending") return { kind: "stale" };
  if (loaded.malformed !== null) {
    throw new NonRetryableError(
      sanitizeModerationErrorMessage(loaded.malformed),
    );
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
      return {
        kind: "failed",
        error: sanitizeModerationErrorMessage(evaluation.error),
        category: evaluation.category,
      };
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
    const message = sanitizeModerationErrorMessage(error);
    if (isNonRetryableError(error)) throw new NonRetryableError(message);
    throw new Error(message);
  }
}

function parseVerdict(value: unknown): ModerationRunResult | null {
  if (!isRecord(value) || typeof value.kind !== "string") return null;
  if (value.kind === "skipped" || value.kind === "stale") {
    return { kind: value.kind };
  }
  if (value.kind === "failed") {
    if (typeof value.error !== "string") return null;
    if (value.category !== undefined && typeof value.category !== "string") {
      return null;
    }
    return {
      kind: "failed",
      error: value.error,
      ...(typeof value.category === "string"
        ? { category: value.category }
        : {}),
    };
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
    failureCategory?: string,
  ): Promise<void> => {
    const error = sanitizeModerationErrorMessage(rawError);
    await ctx.db.patch("moderationTasks", task._id, {
      status: "failed",
      attempts: Math.max(1, task.attempts),
      texts: [],
      lastError: error,
      ...(failureCategory !== undefined ? { categories: failureCategory } : {}),
    });
    if (canApply) {
      await applyModerationTargetState(
        ctx,
        task.targetType,
        task.targetId,
        {
          moderationStatus: "failed",
          moderationCategory: failureCategory,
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
    await failTask("Moderation job canceled");
    return;
  }
  if (args.result.kind === "failed") {
    const failureCategory =
      task.targetType === "fileRecord" ? "moderation-unavailable" : undefined;
    await failTask(args.result.error, failureCategory);
    return;
  }
  const parsed = parseVerdict(args.result.returnValue);
  if (!parsed) {
    await failTask("Moderation task returned malformed result");
    return;
  }
  if (parsed.kind === "failed") {
    await failTask(parsed.error, parsed.category);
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
