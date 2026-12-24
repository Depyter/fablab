// Unified moderation target registry. Each supported moderation target type
// (event type, catalog resource, catalog material, booking, comms message,
// file record) is described by a single adapter/state-machine interface that
// routes all target-table reads and writes through the owning domain service
// APIs and pools the moderation visibility gate. Text queueing is supported by
// the content targets + commsMessage; fileRecord uses the dedicated
// magic-byte/blob/image files gateway pipeline and fail-closes generic text
// queue enqueue/retry while still exposing loadState/applyState pointer/clear
// hooks for the shared state machine.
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
  getEventTypeModerationTextsById,
} from "../../events/service";
import {
  applyFileModeration,
  clearFileModerationTaskReference,
  getFileRecordById,
  moderationBypassEnabled,
} from "../../filesGateway/service";
import {
  listActiveOrganizations,
  MAX_ACTIVE_ORGANIZATIONS_LIST,
} from "../../identity/service";
import {
  assertFileModerationAdapterTransition,
  assertModerationAdapterTransition,
  type FileModerationStatus,
  isFileModerationStatus,
  isFileModerationVisible,
  isModerationStatus,
  isModerationVisible,
  type ModerationStatus,
} from "../../lib/moderationState";

/** Supported moderation target types in the unified registry. */
export const MODERATION_TARGET_TYPES = [
  "eventType",
  "catalogResource",
  "catalogMaterial",
  "booking",
  "commsMessage",
  "fileRecord",
] as const;

export type ModerationTargetType = (typeof MODERATION_TARGET_TYPES)[number];

export type ModerationTargetDoc =
  | Doc<"eventTypes">
  | Doc<"catalogResources">
  | Doc<"catalogMaterials">
  | Doc<"bookings">
  | Doc<"commsMessages">
  | Doc<"fileRecords">;

export type ModerationReadCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
export type ModerationWriteCtx = MutationCtx;

export type ModerationTargetStatus = ModerationStatus | FileModerationStatus;

export interface ModerationTargetState<TDoc = ModerationTargetDoc> {
  exists: boolean;
  organizationId?: Id<"organizations">;
  moderationTaskId?: Id<"moderationTasks">;
  moderationStatus?: ModerationTargetStatus;
  doc?: TDoc;
}

export interface ModerationTargetStatePatch {
  moderationStatus: ModerationTargetStatus;
  moderationCategory: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  /**
   * Effective sniffed/declared MIME for fileRecord outcomes. Passed through to
   * the files gateway fail-closed clean guard; ignored by text targets.
   */
  mimeType?: string;
}

/**
 * Single target adapter/state-machine contract shared by every moderation
 * target type. `loadState`/`gatherTexts` are read paths; `applyState`/
 * `clearTaskReference` are write paths; `visibilityGate` pools the shared
 * fail-closed moderation visibility check (only `clean` is visible, plus the
 * explicit file-gateway `skipped` bypass when enabled). `supportsGenericTextQueue`
 * marks whether the generic text moderation queue may enqueue/retry targets
 * of this type; fileRecord is intentionally false (fail closed).
 */
export interface ModerationTargetAdapter<
  TDoc extends ModerationTargetDoc = ModerationTargetDoc,
> {
  readonly moderationTargetType: ModerationTargetType;
  readonly supportsGenericTextQueue: boolean;
  loadState(
    ctx: ModerationReadCtx,
    targetId: string,
    organizationId?: Id<"organizations">,
  ): Promise<ModerationTargetState<TDoc>>;
  gatherTexts(
    ctx: ModerationReadCtx,
    targetId: string,
    organizationId?: Id<"organizations">,
  ): Promise<string[] | null>;
  applyState(
    ctx: ModerationWriteCtx,
    targetId: string,
    patch: ModerationTargetStatePatch,
    organizationId?: Id<"organizations">,
  ): Promise<boolean>;
  clearTaskReference(
    ctx: ModerationWriteCtx,
    targetId: string,
    taskId: Id<"moderationTasks">,
  ): Promise<boolean>;
  visibilityGate(status: unknown): boolean;
}

export type ModerationTargetStateMachine<
  TDoc extends ModerationTargetDoc = ModerationTargetDoc,
> = ModerationTargetAdapter<TDoc>;

const MAX_QUEUE_TEXT_LENGTH = 10_000;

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

/**
 * Extract moderation text items for an event type into bounded chunks
 * (name, description, requirements, tags, category, form fields, file types).
 */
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

/** Extract moderation text items for a catalog resource. */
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

/** Extract moderation text items for a catalog material. */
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

/** Extract moderation text items for a booking. */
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

/**
 * Extract moderation text items for a comms message. Only the message content
 * is text-moderated by the generic queue; attachment files are governed by the
 * files gateway eligibility gate.
 */
export function commsMessageModerationTexts(message: {
  content: string;
}): string[] {
  return [message.content];
}

function stateFromDoc<
  TDoc extends {
    organizationId: Id<"organizations">;
    moderationTaskId?: Id<"moderationTasks">;
    moderationStatus?: ModerationStatus;
  },
>(doc: TDoc): ModerationTargetState<TDoc> {
  return {
    exists: true,
    organizationId: doc.organizationId,
    moderationTaskId: doc.moderationTaskId,
    moderationStatus: doc.moderationStatus,
    doc,
  };
}

async function loadOrgScopedDocument<TDoc>(
  ctx: ModerationReadCtx,
  organizationId: Id<"organizations"> | undefined,
  fetchForOrganization: (
    ctx: ModerationReadCtx,
    organizationId: Id<"organizations">,
  ) => Promise<TDoc | null>,
): Promise<TDoc | null> {
  if (organizationId !== undefined) {
    const scoped = await fetchForOrganization(ctx, organizationId);
    if (scoped) return scoped;
  }
  // Provider lookup helpers are org-scoped, while legacy moderation paths
  // accept a raw target id and need to distinguish missing rows from rows
  // owned by another org. Probe active orgs through the identity service API
  // instead of reading target tables directly.
  const { organizations } = await listActiveOrganizations(ctx, {
    limit: MAX_ACTIVE_ORGANIZATIONS_LIST,
  });
  for (const organization of organizations) {
    if (organization._id === organizationId) continue;
    const found = await fetchForOrganization(ctx, organization._id);
    if (found) return found;
  }
  return null;
}

async function loadOrgScopedTexts(
  ctx: ModerationReadCtx,
  organizationId: Id<"organizations"> | undefined,
  fetchForOrganization: (
    ctx: ModerationReadCtx,
    organizationId: Id<"organizations">,
  ) => Promise<string[] | null>,
): Promise<string[] | null> {
  if (organizationId !== undefined) {
    const scoped = await fetchForOrganization(ctx, organizationId);
    if (scoped !== null) return scoped;
  }
  const { organizations } = await listActiveOrganizations(ctx, {
    limit: MAX_ACTIVE_ORGANIZATIONS_LIST,
  });
  for (const organization of organizations) {
    if (organization._id === organizationId) continue;
    const found = await fetchForOrganization(ctx, organization._id);
    if (found !== null) return found;
  }
  return null;
}

function buildStatePatchArgs(patch: ModerationTargetStatePatch): {
  moderationStatus: ModerationStatus;
  moderationCategory: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
} {
  if (!isModerationStatus(patch.moderationStatus)) {
    throw new ConvexError(
      `Unsupported content moderation status: ${String(patch.moderationStatus)}`,
    );
  }
  const next: {
    moderationStatus: ModerationStatus;
    moderationCategory: string | undefined;
    moderationTaskId?: Id<"moderationTasks"> | undefined;
  } = {
    moderationStatus: patch.moderationStatus,
    moderationCategory: patch.moderationCategory,
  };
  if (Object.hasOwn(patch, "moderationTaskId")) {
    next.moderationTaskId = patch.moderationTaskId;
  }
  return next;
}

/**
 * Shared target-adapter transition guard: every adapter rejects illegal
 * status changes with the strict adapter matrix (`pending -> outcomes`,
 * terminal -> `pending` only), while allowing same-status patches
 * (pointer/category updates) and initial/legacy undefined rows. File records
 * use the file adapter matrix so `skipped` is only valid there.
 */
function assertTargetTransition(
  targetType: ModerationTargetType,
  from: ModerationTargetStatus | undefined,
  to: ModerationTargetStatus,
): void {
  if (from === undefined || from === to) return;
  if (targetType === "fileRecord") {
    assertFileModerationAdapterTransition(
      from as FileModerationStatus,
      to as FileModerationStatus,
    );
    return;
  }
  assertModerationAdapterTransition(
    from as ModerationStatus,
    to as ModerationStatus,
  );
}

async function assertAdapterApplyTransition(
  ctx: ModerationWriteCtx,
  targetType: ModerationTargetType,
  targetId: string,
  nextStatus: ModerationTargetStatus,
  organizationId?: Id<"organizations">,
): Promise<void> {
  const state = await getModerationTargetAdapter(targetType).loadState(
    ctx,
    targetId,
    organizationId,
  );
  if (!state.exists) return;
  assertTargetTransition(targetType, state.moderationStatus, nextStatus);
}

const eventTypeTargetAdapter: ModerationTargetAdapter<Doc<"eventTypes">> = {
  moderationTargetType: "eventType",
  supportsGenericTextQueue: true,
  visibilityGate: (status) => isModerationVisible(status),
  async loadState(ctx, targetId, organizationId) {
    const id = ctx.db.normalizeId("eventTypes", targetId);
    if (!id) return { exists: false };
    const doc = await loadOrgScopedDocument(
      ctx,
      organizationId,
      async (readCtx, scopedOrganizationId) =>
        await getEventTypeById(readCtx, {
          organizationId: scopedOrganizationId,
          eventTypeId: id,
        }),
    );
    return doc ? stateFromDoc(doc) : { exists: false };
  },
  async gatherTexts(ctx, targetId, organizationId) {
    const id = ctx.db.normalizeId("eventTypes", targetId);
    if (!id) return null;
    return await loadOrgScopedTexts(
      ctx,
      organizationId,
      async (readCtx, scopedOrganizationId) =>
        await getEventTypeModerationTextsById(readCtx, {
          organizationId: scopedOrganizationId,
          eventTypeId: id,
        }),
    );
  },
  async applyState(ctx, targetId, patch, organizationId) {
    const id = ctx.db.normalizeId("eventTypes", targetId);
    if (!id) return false;
    const statePatch = buildStatePatchArgs(patch);
    await assertAdapterApplyTransition(
      ctx,
      "eventType",
      targetId,
      statePatch.moderationStatus,
      organizationId,
    );
    return await applyEventTypeModerationState(ctx, {
      eventTypeId: id,
      ...statePatch,
    });
  },
  async clearTaskReference(ctx, targetId, taskId) {
    const id = ctx.db.normalizeId("eventTypes", targetId);
    if (!id) return false;
    return await clearEventTypeModerationTaskReference(ctx, {
      eventTypeId: id,
      moderationTaskId: taskId,
    });
  },
};

const catalogResourceTargetAdapter: ModerationTargetAdapter<
  Doc<"catalogResources">
> = {
  moderationTargetType: "catalogResource",
  supportsGenericTextQueue: true,
  visibilityGate: (status) => isModerationVisible(status),
  async loadState(ctx, targetId, organizationId) {
    const id = ctx.db.normalizeId("catalogResources", targetId);
    if (!id) return { exists: false };
    const doc = await loadOrgScopedDocument(
      ctx,
      organizationId,
      async (readCtx, scopedOrganizationId) =>
        await getResourceById(readCtx, {
          organizationId: scopedOrganizationId,
          resourceId: id,
        }),
    );
    return doc ? stateFromDoc(doc) : { exists: false };
  },
  async gatherTexts(ctx, targetId, organizationId) {
    const id = ctx.db.normalizeId("catalogResources", targetId);
    if (!id) return null;
    const doc = await loadOrgScopedDocument(
      ctx,
      organizationId,
      async (readCtx, scopedOrganizationId) =>
        await getResourceById(readCtx, {
          organizationId: scopedOrganizationId,
          resourceId: id,
        }),
    );
    return doc ? catalogResourceModerationTexts(doc) : null;
  },
  async applyState(ctx, targetId, patch, organizationId) {
    const id = ctx.db.normalizeId("catalogResources", targetId);
    if (!id) return false;
    const statePatch = buildStatePatchArgs(patch);
    await assertAdapterApplyTransition(
      ctx,
      "catalogResource",
      targetId,
      statePatch.moderationStatus,
      organizationId,
    );
    return await applyResourceModerationState(ctx, {
      resourceId: id,
      ...statePatch,
    });
  },
  async clearTaskReference(ctx, targetId, taskId) {
    const id = ctx.db.normalizeId("catalogResources", targetId);
    if (!id) return false;
    return await clearResourceModerationTaskReference(ctx, {
      resourceId: id,
      moderationTaskId: taskId,
    });
  },
};

const catalogMaterialTargetAdapter: ModerationTargetAdapter<
  Doc<"catalogMaterials">
> = {
  moderationTargetType: "catalogMaterial",
  supportsGenericTextQueue: true,
  visibilityGate: (status) => isModerationVisible(status),
  async loadState(ctx, targetId, organizationId) {
    const id = ctx.db.normalizeId("catalogMaterials", targetId);
    if (!id) return { exists: false };
    const doc = await loadOrgScopedDocument(
      ctx,
      organizationId,
      async (readCtx, scopedOrganizationId) =>
        await getMaterialById(readCtx, {
          organizationId: scopedOrganizationId,
          materialId: id,
        }),
    );
    return doc ? stateFromDoc(doc) : { exists: false };
  },
  async gatherTexts(ctx, targetId, organizationId) {
    const id = ctx.db.normalizeId("catalogMaterials", targetId);
    if (!id) return null;
    const doc = await loadOrgScopedDocument(
      ctx,
      organizationId,
      async (readCtx, scopedOrganizationId) =>
        await getMaterialById(readCtx, {
          organizationId: scopedOrganizationId,
          materialId: id,
        }),
    );
    return doc ? catalogMaterialModerationTexts(doc) : null;
  },
  async applyState(ctx, targetId, patch, organizationId) {
    const id = ctx.db.normalizeId("catalogMaterials", targetId);
    if (!id) return false;
    const statePatch = buildStatePatchArgs(patch);
    await assertAdapterApplyTransition(
      ctx,
      "catalogMaterial",
      targetId,
      statePatch.moderationStatus,
      organizationId,
    );
    return await applyMaterialModerationState(ctx, {
      materialId: id,
      ...statePatch,
    });
  },
  async clearTaskReference(ctx, targetId, taskId) {
    const id = ctx.db.normalizeId("catalogMaterials", targetId);
    if (!id) return false;
    return await clearMaterialModerationTaskReference(ctx, {
      materialId: id,
      moderationTaskId: taskId,
    });
  },
};

const bookingTargetAdapter: ModerationTargetAdapter<Doc<"bookings">> = {
  moderationTargetType: "booking",
  supportsGenericTextQueue: true,
  visibilityGate: (status) => isModerationVisible(status),
  async loadState(ctx, targetId) {
    const id = ctx.db.normalizeId("bookings", targetId);
    if (!id) return { exists: false };
    const doc = await getBookingById(ctx, { bookingId: id });
    return doc ? stateFromDoc(doc) : { exists: false };
  },
  async gatherTexts(ctx, targetId) {
    const id = ctx.db.normalizeId("bookings", targetId);
    if (!id) return null;
    const doc = await getBookingById(ctx, { bookingId: id });
    return doc ? bookingModerationTexts(doc) : null;
  },
  async applyState(ctx, targetId, patch) {
    const id = ctx.db.normalizeId("bookings", targetId);
    if (!id) return false;
    const statePatch = buildStatePatchArgs(patch);
    await assertAdapterApplyTransition(
      ctx,
      "booking",
      targetId,
      statePatch.moderationStatus,
    );
    return await applyBookingModerationState(ctx, {
      bookingId: id,
      ...statePatch,
    });
  },
  async clearTaskReference(ctx, targetId, taskId) {
    const id = ctx.db.normalizeId("bookings", targetId);
    if (!id) return false;
    return await clearBookingModerationTaskReference(ctx, {
      bookingId: id,
      moderationTaskId: taskId,
    });
  },
};

const commsMessageTargetAdapter: ModerationTargetAdapter<Doc<"commsMessages">> =
  {
    moderationTargetType: "commsMessage",
    supportsGenericTextQueue: true,
    visibilityGate: (status) => isModerationVisible(status),
    async loadState(ctx, targetId) {
      const id = ctx.db.normalizeId("commsMessages", targetId);
      if (!id) return { exists: false };
      const doc = await getMessageInternal(ctx, { messageId: id });
      return doc ? stateFromDoc(doc) : { exists: false };
    },
    async gatherTexts(ctx, targetId) {
      const id = ctx.db.normalizeId("commsMessages", targetId);
      if (!id) return null;
      const doc = await getMessageInternal(ctx, { messageId: id });
      return doc ? commsMessageModerationTexts(doc) : null;
    },
    async applyState(ctx, targetId, patch) {
      const id = ctx.db.normalizeId("commsMessages", targetId);
      if (!id) return false;
      const statePatch = buildStatePatchArgs(patch);
      await assertAdapterApplyTransition(
        ctx,
        "commsMessage",
        targetId,
        statePatch.moderationStatus,
      );
      return await applyMessageModerationState(ctx, {
        messageId: id,
        moderationStatus: statePatch.moderationStatus,
        moderationCategory: statePatch.moderationCategory,
        ...(Object.hasOwn(statePatch, "moderationTaskId")
          ? { moderationTaskId: statePatch.moderationTaskId }
          : {}),
      });
    },
    async clearTaskReference(ctx, targetId, taskId) {
      const id = ctx.db.normalizeId("commsMessages", targetId);
      if (!id) return false;
      return await clearMessageModerationTaskReference(ctx, {
        messageId: id,
        moderationTaskId: taskId,
      });
    },
  };

const fileRecordTargetAdapter: ModerationTargetAdapter<Doc<"fileRecords">> = {
  moderationTargetType: "fileRecord",
  // Files are moderated by the dedicated magic-byte/blob/image pipeline in
  // filesGateway/service/files.ts; filename-only generic text moderation is
  // forbidden (fail closed). The state/pointer hooks stay available for shared
  // target bookkeeping and retention cleanup.
  supportsGenericTextQueue: false,
  visibilityGate: (status) =>
    isFileModerationVisible(status, {
      allowSkipped: moderationBypassEnabled(),
    }),
  async loadState(ctx, targetId) {
    const id = ctx.db.normalizeId("fileRecords", targetId);
    if (!id) return { exists: false };
    const doc = await getFileRecordById(ctx, id);
    if (!doc) return { exists: false };
    return {
      exists: true,
      organizationId: doc.organizationId,
      moderationTaskId: doc.moderationTaskId,
      moderationStatus: doc.moderationStatus,
      doc,
    };
  },
  async gatherTexts(ctx, targetId) {
    const id = ctx.db.normalizeId("fileRecords", targetId);
    if (!id) return null;
    const doc = await getFileRecordById(ctx, id);
    if (!doc) return null;
    throw new ConvexError(
      "fileRecord targets use the files gateway moderation pipeline and do not support generic text moderation",
    );
  },
  async applyState(ctx, targetId, patch) {
    const id = ctx.db.normalizeId("fileRecords", targetId);
    if (!id) return false;
    if (!isFileModerationStatus(patch.moderationStatus)) {
      throw new ConvexError(
        `Unsupported file moderation status: ${String(patch.moderationStatus)}`,
      );
    }
    const record = await getFileRecordById(ctx, id);
    if (!record) return false;
    assertTargetTransition(
      "fileRecord",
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
  },
  async clearTaskReference(ctx, targetId, taskId) {
    const id = ctx.db.normalizeId("fileRecords", targetId);
    if (!id) return false;
    return await clearFileModerationTaskReference(ctx, {
      fileId: id,
      moderationTaskId: taskId,
    });
  },
};

export const MODERATION_TARGET_ADAPTERS = {
  eventType: eventTypeTargetAdapter,
  catalogResource: catalogResourceTargetAdapter,
  catalogMaterial: catalogMaterialTargetAdapter,
  booking: bookingTargetAdapter,
  commsMessage: commsMessageTargetAdapter,
  fileRecord: fileRecordTargetAdapter,
} as const satisfies Record<ModerationTargetType, ModerationTargetAdapter>;

export function getModerationTargetAdapter(
  targetType: ModerationTargetType,
): ModerationTargetAdapter {
  return MODERATION_TARGET_ADAPTERS[targetType];
}

export function getModerationTargetStateMachine(
  targetType: ModerationTargetType,
): ModerationTargetStateMachine {
  return getModerationTargetAdapter(targetType);
}

/**
 * Shared visibility gate used by moderation target adapters and unified
 * readers: only `clean` moderation is visible (fail-closed).
 */
export function isModerationTargetVisible(
  targetType: ModerationTargetType,
  status: unknown,
): boolean {
  return getModerationTargetAdapter(targetType).visibilityGate(status);
}
