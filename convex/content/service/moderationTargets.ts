// Direct moderation target switch: text extraction, scoped state loading, and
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

export async function loadModerationTargetState(
  ctx: ReadCtx,
  targetType: ModerationTargetType,
  targetId: string,
  organizationId: Id<"organizations"> | undefined,
): Promise<ModerationTargetState> {
  switch (targetType) {
    case "eventType": {
      if (organizationId === undefined) return { exists: false };
      const id = ctx.db.normalizeId("eventTypes", targetId);
      if (!id) return { exists: false };
      const doc = await getEventTypeById(ctx, {
        organizationId,
        eventTypeId: id,
      });
      return doc
        ? {
            exists: true,
            organizationId: doc.organizationId,
            moderationTaskId: doc.moderationTaskId,
            moderationStatus: doc.moderationStatus,
          }
        : { exists: false };
    }
    case "catalogResource": {
      if (organizationId === undefined) return { exists: false };
      const id = ctx.db.normalizeId("catalogResources", targetId);
      if (!id) return { exists: false };
      const doc = await getResourceById(ctx, {
        organizationId,
        resourceId: id,
      });
      return doc
        ? {
            exists: true,
            organizationId: doc.organizationId,
            moderationTaskId: doc.moderationTaskId,
            moderationStatus: doc.moderationStatus,
          }
        : { exists: false };
    }
    case "catalogMaterial": {
      if (organizationId === undefined) return { exists: false };
      const id = ctx.db.normalizeId("catalogMaterials", targetId);
      if (!id) return { exists: false };
      const doc = await getMaterialById(ctx, {
        organizationId,
        materialId: id,
      });
      return doc
        ? {
            exists: true,
            organizationId: doc.organizationId,
            moderationTaskId: doc.moderationTaskId,
            moderationStatus: doc.moderationStatus,
          }
        : { exists: false };
    }
    case "booking": {
      if (organizationId === undefined) return { exists: false };
      const id = ctx.db.normalizeId("bookings", targetId);
      if (!id) return { exists: false };
      const doc = await getBookingById(ctx, { bookingId: id, organizationId });
      if (!doc || doc.organizationId !== organizationId) {
        return { exists: false };
      }
      return {
        exists: true,
        organizationId: doc.organizationId,
        moderationTaskId: doc.moderationTaskId,
        moderationStatus: doc.moderationStatus,
      };
    }
    case "commsMessage": {
      if (organizationId === undefined) return { exists: false };
      const id = ctx.db.normalizeId("commsMessages", targetId);
      if (!id) return { exists: false };
      const doc = await getMessageInternal(ctx, { messageId: id });
      if (!doc) return { exists: false };
      if (doc.organizationId !== organizationId) {
        return { exists: false };
      }
      return {
        exists: true,
        organizationId: doc.organizationId,
        moderationTaskId: doc.moderationTaskId,
        moderationStatus: doc.moderationStatus,
      };
    }
    case "fileRecord": {
      const id = ctx.db.normalizeId("fileRecords", targetId);
      if (!id) return { exists: false };
      const doc = await getFileRecordById(ctx, id);
      if (!doc) return { exists: false };
      if (!fileOrganizationMatches(organizationId, doc.organizationId)) {
        return { exists: false };
      }
      return {
        exists: true,
        organizationId: doc.organizationId,
        moderationTaskId: doc.moderationTaskId,
        moderationStatus: doc.moderationStatus,
      };
    }
  }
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
  switch (targetType as ModerationTargetType) {
    case "eventType": {
      const id = ctx.db.normalizeId("eventTypes", targetId);
      if (!id) return null;
      const doc = await getEventTypeById(ctx, {
        organizationId,
        eventTypeId: id,
      });
      return doc ? eventTypeModerationTexts(doc) : null;
    }
    case "catalogResource": {
      const id = ctx.db.normalizeId("catalogResources", targetId);
      if (!id) return null;
      const doc = await getResourceById(ctx, {
        organizationId,
        resourceId: id,
      });
      return doc ? catalogResourceModerationTexts(doc) : null;
    }
    case "catalogMaterial": {
      const id = ctx.db.normalizeId("catalogMaterials", targetId);
      if (!id) return null;
      const doc = await getMaterialById(ctx, {
        organizationId,
        materialId: id,
      });
      return doc ? catalogMaterialModerationTexts(doc) : null;
    }
    case "booking": {
      const id = ctx.db.normalizeId("bookings", targetId);
      if (!id) return null;
      const doc = await getBookingById(ctx, { bookingId: id, organizationId });
      return doc ? bookingModerationTexts(doc) : null;
    }
    case "commsMessage": {
      const id = ctx.db.normalizeId("commsMessages", targetId);
      if (!id) return null;
      const doc = await getMessageInternal(ctx, { messageId: id });
      if (!doc || doc.organizationId !== organizationId) return null;
      return commsMessageModerationTexts(doc);
    }
    case "fileRecord":
      return null;
  }
}

function assertTextTargetPatch(
  patch: ModerationTargetStatePatch,
): ModerationStatus {
  assertModerationStatus(patch.moderationStatus);
  return patch.moderationStatus;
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
    if (!record) return false;
    if (!fileOrganizationMatches(organizationId, record.organizationId)) {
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
  const status = assertTextTargetPatch(patch);
  const state = await loadModerationTargetState(
    ctx,
    targetType,
    targetId,
    organizationId,
  );
  if (!state.exists) return false;
  const fromStatus =
    state.moderationStatus === "skipped"
      ? (() => {
          throw new ConvexError(
            "Unsupported content moderation status: skipped",
          );
        })()
      : state.moderationStatus;
  assertModerationTransition(fromStatus, status);
  const id = ctx.db.normalizeId(
    targetType === "eventType"
      ? "eventTypes"
      : targetType === "catalogResource"
        ? "catalogResources"
        : targetType === "catalogMaterial"
          ? "catalogMaterials"
          : targetType === "booking"
            ? "bookings"
            : "commsMessages",
    targetId,
  );
  if (!id) return false;
  switch (targetType as ModerationTargetType) {
    case "eventType":
      return await applyEventTypeModerationState(ctx, {
        eventTypeId: id as Id<"eventTypes">,
        moderationStatus: status,
        moderationCategory: patch.moderationCategory,
        ...(Object.hasOwn(patch, "moderationTaskId")
          ? { moderationTaskId: patch.moderationTaskId }
          : {}),
        organizationId,
      });
    case "catalogResource":
      return await applyResourceModerationState(ctx, {
        resourceId: id as Id<"catalogResources">,
        moderationStatus: status,
        moderationCategory: patch.moderationCategory,
        ...(Object.hasOwn(patch, "moderationTaskId")
          ? { moderationTaskId: patch.moderationTaskId }
          : {}),
        organizationId,
      });
    case "catalogMaterial":
      return await applyMaterialModerationState(ctx, {
        materialId: id as Id<"catalogMaterials">,
        moderationStatus: status,
        moderationCategory: patch.moderationCategory,
        ...(Object.hasOwn(patch, "moderationTaskId")
          ? { moderationTaskId: patch.moderationTaskId }
          : {}),
        organizationId,
      });
    case "booking":
      return await applyBookingModerationState(ctx, {
        bookingId: id as Id<"bookings">,
        moderationStatus: status,
        moderationCategory: patch.moderationCategory,
        ...(Object.hasOwn(patch, "moderationTaskId")
          ? { moderationTaskId: patch.moderationTaskId }
          : {}),
        organizationId,
      });
    case "commsMessage":
      return await applyMessageModerationState(ctx, {
        messageId: id as Id<"commsMessages">,
        moderationStatus: status,
        moderationCategory: patch.moderationCategory,
        ...(Object.hasOwn(patch, "moderationTaskId")
          ? { moderationTaskId: patch.moderationTaskId }
          : {}),
        organizationId,
      });
    case "fileRecord":
      return false;
  }
}

export async function clearModerationTargetTaskReference(
  ctx: WriteCtx,
  targetType: ModerationTargetType,
  targetId: string,
  taskId: Id<"moderationTasks">,
): Promise<boolean> {
  switch (targetType) {
    case "eventType": {
      const id = ctx.db.normalizeId("eventTypes", targetId);
      return id
        ? await clearEventTypeModerationTaskReference(ctx, {
            eventTypeId: id,
            moderationTaskId: taskId,
          })
        : false;
    }
    case "catalogResource": {
      const id = ctx.db.normalizeId("catalogResources", targetId);
      return id
        ? await clearResourceModerationTaskReference(ctx, {
            resourceId: id,
            moderationTaskId: taskId,
          })
        : false;
    }
    case "catalogMaterial": {
      const id = ctx.db.normalizeId("catalogMaterials", targetId);
      return id
        ? await clearMaterialModerationTaskReference(ctx, {
            materialId: id,
            moderationTaskId: taskId,
          })
        : false;
    }
    case "booking": {
      const id = ctx.db.normalizeId("bookings", targetId);
      return id
        ? await clearBookingModerationTaskReference(ctx, {
            bookingId: id,
            moderationTaskId: taskId,
          })
        : false;
    }
    case "commsMessage": {
      const id = ctx.db.normalizeId("commsMessages", targetId);
      return id
        ? await clearMessageModerationTaskReference(ctx, {
            messageId: id,
            moderationTaskId: taskId,
          })
        : false;
    }
    case "fileRecord": {
      const id = ctx.db.normalizeId("fileRecords", targetId);
      return id
        ? await clearFileModerationTaskReference(ctx, {
            fileId: id,
            moderationTaskId: taskId,
          })
        : false;
    }
  }
}

export { TARGET_NOT_FOUND_MESSAGE };
