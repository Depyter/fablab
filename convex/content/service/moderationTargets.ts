// Unified moderation target registry. Each supported moderation target type
// (event type, catalog resource, catalog material, booking, comms message,
// file record) is described by a single adapter/state-machine interface that
// routes all target-table reads and writes through the owning domain service
// APIs and pools the moderation visibility gate. Text queueing is supported by
// the content targets + commsMessage; fileRecord uses the dedicated
// magic-byte/blob/image files gateway pipeline and fail-closes generic text
// queue enqueue/retry while still exposing loadState/applyState pointer/clear
// hooks for the shared state machine.
//
// Organization enforcement: when a caller supplies an organizationId, every
// adapter rejects (loadState) or no-ops without touching the target row
// (gatherTexts -> null, applyState -> false) when the loaded target belongs
// to a different organization. Reads with an omitted organizationId keep the
// legacy unscoped/probe behavior (queue worker paths always pass the task
// organization and equality-check it above the adapter), but writes to
// org-tagged targets require an explicit matching organizationId.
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

/**
 * Single error contract for a supplied-organization mismatch on loadState.
 * The message intentionally contains both substrings queue callers already
 * match on: enqueue/retry surface `not found in this organization`, while
 * worker apply/failure paths surface `organization mismatch`. The foreign
 * document is never returned or attached to the error.
 */
const TARGET_ORGANIZATION_MISMATCH_MESSAGE =
  "Moderation target not found in this organization (organization mismatch)";

function targetOrganizationMismatchError(): ConvexError<string> {
  return new ConvexError(TARGET_ORGANIZATION_MISMATCH_MESSAGE);
}

/**
 * Read-side organization match. An omitted organizationId is a legacy
 * unscoped read and matches any tagged row. A supplied organizationId only
 * mismatches a row that is itself tagged with a different organization:
 * untagged rows (pre-claim fileRecords) are not a mismatch at the adapter
 * level, although queue callers additionally equality-check the loaded
 * organization against the enqueue/task organization above the adapter.
 */
function readOrganizationMatches(
  expected: Id<"organizations"> | undefined,
  actual: Id<"organizations"> | undefined,
): boolean {
  if (expected === undefined || actual === undefined) return true;
  return expected === actual;
}

/**
 * Write-side organization guard for applyState. Org-tagged targets require
 * an explicit matching organizationId: a supplied mismatch and an omitted
 * organization both fail closed as a no-op (the target row is left
 * byte-identical). Untagged rows — only pre-claim fileRecords — may be
 * written with either no organization context (untagged queue tasks) or a
 * supplied one (the record adopts the organization when claimed later);
 * a mismatch is only possible when both sides are defined.
 */
function writeOrganizationMatches(
  expected: Id<"organizations"> | undefined,
  actual: Id<"organizations"> | undefined,
): boolean {
  if (actual === undefined) return true;
  return expected !== undefined && expected === actual;
}

async function probeOrgScopedDocument<TDoc>(
  ctx: ModerationReadCtx,
  skipOrganizationId: Id<"organizations"> | undefined,
  fetchForOrganization: (
    ctx: ModerationReadCtx,
    organizationId: Id<"organizations">,
  ) => Promise<TDoc | null>,
): Promise<TDoc | null> {
  // Provider lookup helpers are org-scoped, while legacy moderation paths
  // accept a raw target id and need to distinguish missing rows from rows
  // owned by another org. Probe active orgs through the identity service API
  // instead of reading target tables directly.
  const { organizations } = await listActiveOrganizations(ctx, {
    limit: MAX_ACTIVE_ORGANIZATIONS_LIST,
  });
  for (const organization of organizations) {
    if (organization._id === skipOrganizationId) continue;
    const found = await fetchForOrganization(ctx, organization._id);
    if (found) return found;
  }
  return null;
}

/**
 * Org-scoped document load for text gathering: a supplied organizationId
 * only ever returns that organization's row (never a foreign row), while an
 * omitted organizationId keeps the legacy probe across active orgs.
 */
async function loadOrgScopedDocument<TDoc>(
  ctx: ModerationReadCtx,
  organizationId: Id<"organizations"> | undefined,
  fetchForOrganization: (
    ctx: ModerationReadCtx,
    organizationId: Id<"organizations">,
  ) => Promise<TDoc | null>,
): Promise<TDoc | null> {
  if (organizationId !== undefined) {
    return await fetchForOrganization(ctx, organizationId);
  }
  return await probeOrgScopedDocument(ctx, undefined, fetchForOrganization);
}

/**
 * Org-scoped document load for loadState: like loadOrgScopedDocument, but a
 * row that exists only under a different organization rejects with the
 * shared mismatch error instead of leaking the foreign document/state, so
 * queue callers keep distinguishing missing targets from cross-org ones.
 */
async function loadOrgScopedDocumentForState<TDoc>(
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
    const foreign = await probeOrgScopedDocument(
      ctx,
      organizationId,
      fetchForOrganization,
    );
    if (foreign) throw targetOrganizationMismatchError();
    return null;
  }
  return await probeOrgScopedDocument(ctx, undefined, fetchForOrganization);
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
    return await fetchForOrganization(ctx, organizationId);
  }
  const { organizations } = await listActiveOrganizations(ctx, {
    limit: MAX_ACTIVE_ORGANIZATIONS_LIST,
  });
  for (const organization of organizations) {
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

/**
 * Pre-write guard shared by the text adapters: loads the target through the
 * unscoped legacy read (so the real owning organization is visible to the
 * guard), then fails closed as a no-op when the row is missing or the write
 * organization does not match the tagged row (supplied mismatch or omitted
 * organization). Legal-transition violations still throw via the strict
 * adapter matrix. Returns true only when the caller may forward the write
 * to the owning domain helper (which re-checks the organization itself).
 */
async function checkAdapterApplyAllowed(
  ctx: ModerationWriteCtx,
  targetType: ModerationTargetType,
  targetId: string,
  nextStatus: ModerationTargetStatus,
  organizationId?: Id<"organizations">,
): Promise<boolean> {
  const state = await getModerationTargetAdapter(targetType).loadState(
    ctx,
    targetId,
  );
  if (!state.exists) return false;
  if (!writeOrganizationMatches(organizationId, state.organizationId)) {
    return false;
  }
  assertTargetTransition(targetType, state.moderationStatus, nextStatus);
  return true;
}

const eventTypeTargetAdapter: ModerationTargetAdapter<Doc<"eventTypes">> = {
  moderationTargetType: "eventType",
  supportsGenericTextQueue: true,
  visibilityGate: (status) => isModerationVisible(status),
  async loadState(ctx, targetId, organizationId) {
    const id = ctx.db.normalizeId("eventTypes", targetId);
    if (!id) return { exists: false };
    const doc = await loadOrgScopedDocumentForState(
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
    if (
      !(await checkAdapterApplyAllowed(
        ctx,
        "eventType",
        targetId,
        statePatch.moderationStatus,
        organizationId,
      ))
    ) {
      return false;
    }
    return await applyEventTypeModerationState(ctx, {
      eventTypeId: id,
      ...statePatch,
      ...(organizationId !== undefined ? { organizationId } : {}),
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
    const doc = await loadOrgScopedDocumentForState(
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
    if (
      !(await checkAdapterApplyAllowed(
        ctx,
        "catalogResource",
        targetId,
        statePatch.moderationStatus,
        organizationId,
      ))
    ) {
      return false;
    }
    return await applyResourceModerationState(ctx, {
      resourceId: id,
      ...statePatch,
      ...(organizationId !== undefined ? { organizationId } : {}),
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
    const doc = await loadOrgScopedDocumentForState(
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
    if (
      !(await checkAdapterApplyAllowed(
        ctx,
        "catalogMaterial",
        targetId,
        statePatch.moderationStatus,
        organizationId,
      ))
    ) {
      return false;
    }
    return await applyMaterialModerationState(ctx, {
      materialId: id,
      ...statePatch,
      ...(organizationId !== undefined ? { organizationId } : {}),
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
  async loadState(ctx, targetId, organizationId) {
    const id = ctx.db.normalizeId("bookings", targetId);
    if (!id) return { exists: false };
    const doc = await getBookingById(ctx, { bookingId: id });
    if (!doc) return { exists: false };
    if (!readOrganizationMatches(organizationId, doc.organizationId)) {
      throw targetOrganizationMismatchError();
    }
    return stateFromDoc(doc);
  },
  async gatherTexts(ctx, targetId, organizationId) {
    const id = ctx.db.normalizeId("bookings", targetId);
    if (!id) return null;
    const doc = await getBookingById(ctx, {
      bookingId: id,
      ...(organizationId !== undefined ? { organizationId } : {}),
    });
    return doc ? bookingModerationTexts(doc) : null;
  },
  async applyState(ctx, targetId, patch, organizationId) {
    const id = ctx.db.normalizeId("bookings", targetId);
    if (!id) return false;
    const statePatch = buildStatePatchArgs(patch);
    if (
      !(await checkAdapterApplyAllowed(
        ctx,
        "booking",
        targetId,
        statePatch.moderationStatus,
        organizationId,
      ))
    ) {
      return false;
    }
    return await applyBookingModerationState(ctx, {
      bookingId: id,
      ...statePatch,
      ...(organizationId !== undefined ? { organizationId } : {}),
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
    async loadState(ctx, targetId, organizationId) {
      const id = ctx.db.normalizeId("commsMessages", targetId);
      if (!id) return { exists: false };
      const doc = await getMessageInternal(ctx, { messageId: id });
      if (!doc) return { exists: false };
      if (!readOrganizationMatches(organizationId, doc.organizationId)) {
        throw targetOrganizationMismatchError();
      }
      return stateFromDoc(doc);
    },
    async gatherTexts(ctx, targetId, organizationId) {
      const id = ctx.db.normalizeId("commsMessages", targetId);
      if (!id) return null;
      const doc = await getMessageInternal(ctx, { messageId: id });
      if (
        !doc ||
        !readOrganizationMatches(organizationId, doc.organizationId)
      ) {
        return null;
      }
      return commsMessageModerationTexts(doc);
    },
    async applyState(ctx, targetId, patch, organizationId) {
      const id = ctx.db.normalizeId("commsMessages", targetId);
      if (!id) return false;
      const statePatch = buildStatePatchArgs(patch);
      if (
        !(await checkAdapterApplyAllowed(
          ctx,
          "commsMessage",
          targetId,
          statePatch.moderationStatus,
          organizationId,
        ))
      ) {
        return false;
      }
      return await applyMessageModerationState(ctx, {
        messageId: id,
        moderationStatus: statePatch.moderationStatus,
        moderationCategory: statePatch.moderationCategory,
        ...(Object.hasOwn(statePatch, "moderationTaskId")
          ? { moderationTaskId: statePatch.moderationTaskId }
          : {}),
        ...(organizationId !== undefined ? { organizationId } : {}),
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
  async loadState(ctx, targetId, organizationId) {
    const id = ctx.db.normalizeId("fileRecords", targetId);
    if (!id) return { exists: false };
    const doc = await getFileRecordById(ctx, id);
    if (!doc) return { exists: false };
    // Mismatch only when both sides are defined: an untagged pre-claim
    // record loaded with a supplied organization still loads here, while
    // queue enqueue/task application equality-checks the loaded
    // organization above the adapter before any write is forwarded.
    if (!readOrganizationMatches(organizationId, doc.organizationId)) {
      throw targetOrganizationMismatchError();
    }
    return {
      exists: true,
      organizationId: doc.organizationId,
      moderationTaskId: doc.moderationTaskId,
      moderationStatus: doc.moderationStatus,
      doc,
    };
  },
  async gatherTexts(ctx, targetId, organizationId) {
    const id = ctx.db.normalizeId("fileRecords", targetId);
    if (!id) return null;
    const doc = await getFileRecordById(ctx, id);
    if (!doc) return null;
    if (!readOrganizationMatches(organizationId, doc.organizationId)) {
      return null;
    }
    throw new ConvexError(
      "fileRecord targets use the files gateway moderation pipeline and do not support generic text moderation",
    );
  },
  async applyState(ctx, targetId, patch, organizationId) {
    const id = ctx.db.normalizeId("fileRecords", targetId);
    if (!id) return false;
    if (!isFileModerationStatus(patch.moderationStatus)) {
      throw new ConvexError(
        `Unsupported file moderation status: ${String(patch.moderationStatus)}`,
      );
    }
    const record = await getFileRecordById(ctx, id);
    if (!record) return false;
    // applyFileModeration has no organization parameter, so the adapter is
    // the org guard here: both-defined mismatches and omitted-organization
    // writes to tagged records no-op; untagged records accept either the
    // untagged queue context or a supplied organization (see loadState).
    if (!writeOrganizationMatches(organizationId, record.organizationId)) {
      return false;
    }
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
