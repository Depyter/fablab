// Moderation target descriptors: text extraction, scoped state loading, and
// owner-service reads/writes for the six moderatable target types.
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import {
  applyBookingModerationState,
  clearBookingModerationTaskReference,
  getBookingById,
} from "../../bookings/service";
import {
  applyMaterialModerationState,
  applyResourceModerationState,
  clearMaterialModerationTaskReference,
  clearResourceModerationTaskReference,
  getMaterialById,
  getResourceById,
} from "../../catalog/service";
import {
  applyMessageModerationState,
  clearMessageModerationTaskReference,
  getMessageInternal,
} from "../../comms/service";
import {
  applyEventTypeModerationState,
  clearEventTypeModerationTaskReference,
  getEventTypeById,
} from "../../events/service";
import {
  applyFileModeration,
  clearFileModerationTaskReference,
  getFileRecordById,
} from "../../filesGateway/service";
import {
  assertFileModerationStatus,
  assertFileModerationTransition,
  assertModerationStatus,
  assertModerationTransition,
  type FileModerationStatus,
  type ModerationStatus,
} from "../../lib/moderationState";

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
    assertFileModerationStatus(patch.moderationStatus);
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
