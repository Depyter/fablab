// Unified moderation target registry: one adapter contract per target type over
// its owning domain service API. Content owns only `moderationTasks`; target
// reads/writes route through owner barrels. Supplied orgs reject/limit cross-org
// reads and fail closed on cross-org or omitted-org writes to tagged rows;
// omitted reads keep legacy unscoped/probe behavior.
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
export type ModerationTargetState<TDoc = ModerationTargetDoc> = {
  exists: boolean;
  organizationId?: Id<"organizations">;
  moderationTaskId?: Id<"moderationTasks">;
  moderationStatus?: ModerationTargetStatus;
  doc?: TDoc;
};
export type ModerationTargetStatePatch = {
  moderationStatus: ModerationTargetStatus;
  moderationCategory: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  mimeType?: string;
};
export type ModerationTargetAdapter<
  TDoc extends ModerationTargetDoc = ModerationTargetDoc,
> = {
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
};
export type ModerationTargetStateMachine<
  TDoc extends ModerationTargetDoc = ModerationTargetDoc,
> = ModerationTargetAdapter<TDoc>;
const MAX_QUEUE_TEXT_LENGTH = 10_000;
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
function stateFromDoc<
  TDoc extends {
    organizationId?: Id<"organizations">;
    moderationTaskId?: Id<"moderationTasks">;
    moderationStatus?: ModerationTargetStatus;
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
// Both substrings queue callers match on: enqueue/retry see `not found in this
// organization`; worker paths see `organization mismatch`.
const TARGET_ORGANIZATION_MISMATCH_MESSAGE =
  "Moderation target not found in this organization (organization mismatch)";
function readOrganizationMatches(
  expected: Id<"organizations"> | undefined,
  actual: Id<"organizations"> | undefined,
): boolean {
  return expected === undefined || actual === undefined || expected === actual;
}
// Tagged targets fail closed on omitted/mismatched writes; untagged pre-claim
// fileRecords accept either.
function writeOrganizationMatches(
  expected: Id<"organizations"> | undefined,
  actual: Id<"organizations"> | undefined,
): boolean {
  return (
    actual === undefined || (expected !== undefined && expected === actual)
  );
}
async function loadOrgScoped<T>(
  ctx: ModerationReadCtx,
  organizationId: Id<"organizations"> | undefined,
  fetchForOrganization: (
    ctx: ModerationReadCtx,
    organizationId: Id<"organizations">,
  ) => Promise<T | null>,
  requireFound = false,
): Promise<T | null> {
  if (organizationId !== undefined) {
    const scoped = await fetchForOrganization(ctx, organizationId);
    if (!scoped && requireFound) {
      throw new ConvexError(TARGET_ORGANIZATION_MISMATCH_MESSAGE);
    }
    return scoped;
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
type StatePatchArgs = {
  moderationStatus: ModerationStatus;
  moderationCategory: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
};
function buildStatePatchArgs(
  patch: ModerationTargetStatePatch,
): StatePatchArgs {
  if (!isModerationStatus(patch.moderationStatus)) {
    throw new ConvexError(
      `Unsupported content moderation status: ${patch.moderationStatus}`,
    );
  }
  const next: StatePatchArgs = {
    moderationStatus: patch.moderationStatus,
    moderationCategory: patch.moderationCategory,
  };
  if (Object.hasOwn(patch, "moderationTaskId")) {
    next.moderationTaskId = patch.moderationTaskId;
  }
  return next;
}
// pending -> outomes, terminal -> pending only; same status and undefined rows
// allowed. Only fileRecord accepts skipped.
function assertTargetTransition(
  targetType: ModerationTargetType,
  from: ModerationTargetStatus | undefined,
  to: ModerationTargetStatus,
): void {
  if (from === undefined || from === to) return;
  if (targetType === "fileRecord") {
    if (!isFileModerationStatus(from) || !isFileModerationStatus(to)) {
      throw new ConvexError(
        `Unsupported file moderation status transition: ${from} -> ${to}`,
      );
    }
    assertFileModerationAdapterTransition(from, to);
    return;
  }
  if (!isModerationStatus(from) || !isModerationStatus(to)) {
    throw new ConvexError(
      `Unsupported content moderation status transition: ${from} -> ${to}`,
    );
  }
  assertModerationAdapterTransition(from, to);
}
type OrgScopedTextDoc = ModerationTargetDoc & {
  organizationId: Id<"organizations">;
  moderationTaskId?: Id<"moderationTasks">;
  moderationStatus?: ModerationStatus;
};
type TextModerationTableName =
  | "eventTypes"
  | "catalogResources"
  | "catalogMaterials"
  | "bookings"
  | "commsMessages";
type TextModerationTextLoader<
  TTable extends TextModerationTableName,
  TDoc extends OrgScopedTextDoc,
> =
  | {
      loadTextsScoped: (
        ctx: ModerationReadCtx,
        id: Id<TTable>,
        organizationId: Id<"organizations">,
      ) => Promise<string[] | null>;
      extractTexts?: never;
    }
  | { loadTextsScoped?: never; extractTexts: (doc: TDoc) => string[] };
type TextModerationAdapterDescriptor<
  TTable extends TextModerationTableName,
  TDoc extends OrgScopedTextDoc,
> = {
  targetType: Exclude<ModerationTargetType, "fileRecord">;
  table: TTable;
  loadScoped: (
    ctx: ModerationReadCtx,
    id: Id<TTable>,
    organizationId: Id<"organizations">,
  ) => Promise<TDoc | null>;
  loadUnscoped?: (
    ctx: ModerationReadCtx,
    id: Id<TTable>,
  ) => Promise<TDoc | null>;
  apply: (
    ctx: ModerationWriteCtx,
    id: Id<TTable>,
    statePatch: StatePatchArgs,
    organizationId: Id<"organizations">,
  ) => Promise<boolean>;
  clearTaskReference: (
    ctx: ModerationWriteCtx,
    id: Id<TTable>,
    taskId: Id<"moderationTasks">,
  ) => Promise<boolean>;
} & TextModerationTextLoader<TTable, TDoc>;
// applyState is O(1): omitted org fails closed with zero DB reads; supplied org
// does one scoped lookup (false on miss/mismatch, throws illegal transitions).
function createTextModerationAdapter<
  TTable extends TextModerationTableName,
  TDoc extends OrgScopedTextDoc,
>(
  descriptor: TextModerationAdapterDescriptor<TTable, TDoc>,
): ModerationTargetAdapter<TDoc> {
  return {
    moderationTargetType: descriptor.targetType,
    supportsGenericTextQueue: true,
    visibilityGate: (status) => isModerationVisible(status),
    async loadState(ctx, targetId, organizationId) {
      const id = ctx.db.normalizeId(descriptor.table, targetId);
      if (!id) return { exists: false };
      if (descriptor.loadUnscoped) {
        const doc = await descriptor.loadUnscoped(ctx, id);
        if (!doc) return { exists: false };
        if (!readOrganizationMatches(organizationId, doc.organizationId)) {
          throw new ConvexError(TARGET_ORGANIZATION_MISMATCH_MESSAGE);
        }
        return stateFromDoc(doc);
      }
      const doc = await loadOrgScoped(
        ctx,
        organizationId,
        (readCtx, orgId) => descriptor.loadScoped(readCtx, id, orgId),
        true,
      );
      return doc ? stateFromDoc(doc) : { exists: false };
    },
    async gatherTexts(ctx, targetId, organizationId) {
      const id = ctx.db.normalizeId(descriptor.table, targetId);
      if (!id) return null;
      const loadTextsScoped = descriptor.loadTextsScoped;
      if (loadTextsScoped) {
        return await loadOrgScoped(ctx, organizationId, (readCtx, orgId) =>
          loadTextsScoped(readCtx, id, orgId),
        );
      }
      if (descriptor.loadUnscoped) {
        const doc = await descriptor.loadUnscoped(ctx, id);
        if (
          !doc ||
          !readOrganizationMatches(organizationId, doc.organizationId)
        ) {
          return null;
        }
        return descriptor.extractTexts(doc);
      }
      const doc = await loadOrgScoped(ctx, organizationId, (readCtx, orgId) =>
        descriptor.loadScoped(readCtx, id, orgId),
      );
      return doc ? descriptor.extractTexts(doc) : null;
    },
    async applyState(ctx, targetId, patch, organizationId) {
      const id = ctx.db.normalizeId(descriptor.table, targetId);
      if (!id) return false;
      const statePatch = buildStatePatchArgs(patch);
      if (organizationId === undefined) return false;
      const doc = await descriptor.loadScoped(ctx, id, organizationId);
      if (
        !doc ||
        !writeOrganizationMatches(organizationId, doc.organizationId)
      ) {
        return false;
      }
      assertTargetTransition(
        descriptor.targetType,
        doc.moderationStatus,
        statePatch.moderationStatus,
      );
      return await descriptor.apply(ctx, id, statePatch, organizationId);
    },
    async clearTaskReference(ctx, targetId, taskId) {
      const id = ctx.db.normalizeId(descriptor.table, targetId);
      if (!id) return false;
      return await descriptor.clearTaskReference(ctx, id, taskId);
    },
  };
}
const eventTypeTargetAdapter = createTextModerationAdapter<
  "eventTypes",
  Doc<"eventTypes">
>({
  targetType: "eventType",
  table: "eventTypes",
  loadScoped: (ctx, id, organizationId) =>
    getEventTypeById(ctx, { organizationId, eventTypeId: id }),
  loadTextsScoped: (ctx, id, organizationId) =>
    getEventTypeModerationTextsById(ctx, { organizationId, eventTypeId: id }),
  apply: (ctx, id, statePatch, organizationId) =>
    applyEventTypeModerationState(ctx, {
      eventTypeId: id,
      ...statePatch,
      organizationId,
    }),
  clearTaskReference: (ctx, id, taskId) =>
    clearEventTypeModerationTaskReference(ctx, {
      eventTypeId: id,
      moderationTaskId: taskId,
    }),
});
const catalogResourceTargetAdapter = createTextModerationAdapter<
  "catalogResources",
  Doc<"catalogResources">
>({
  targetType: "catalogResource",
  table: "catalogResources",
  loadScoped: (ctx, id, organizationId) =>
    getResourceById(ctx, { organizationId, resourceId: id }),
  extractTexts: catalogResourceModerationTexts,
  apply: (ctx, id, statePatch, organizationId) =>
    applyResourceModerationState(ctx, {
      resourceId: id,
      ...statePatch,
      organizationId,
    }),
  clearTaskReference: (ctx, id, taskId) =>
    clearResourceModerationTaskReference(ctx, {
      resourceId: id,
      moderationTaskId: taskId,
    }),
});
const catalogMaterialTargetAdapter = createTextModerationAdapter<
  "catalogMaterials",
  Doc<"catalogMaterials">
>({
  targetType: "catalogMaterial",
  table: "catalogMaterials",
  loadScoped: (ctx, id, organizationId) =>
    getMaterialById(ctx, { organizationId, materialId: id }),
  extractTexts: catalogMaterialModerationTexts,
  apply: (ctx, id, statePatch, organizationId) =>
    applyMaterialModerationState(ctx, {
      materialId: id,
      ...statePatch,
      organizationId,
    }),
  clearTaskReference: (ctx, id, taskId) =>
    clearMaterialModerationTaskReference(ctx, {
      materialId: id,
      moderationTaskId: taskId,
    }),
});
const bookingTargetAdapter = createTextModerationAdapter<
  "bookings",
  Doc<"bookings">
>({
  targetType: "booking",
  table: "bookings",
  loadScoped: (ctx, id, organizationId) =>
    getBookingById(ctx, { bookingId: id, organizationId }),
  loadUnscoped: (ctx, id) => getBookingById(ctx, { bookingId: id }),
  extractTexts: bookingModerationTexts,
  apply: (ctx, id, statePatch, organizationId) =>
    applyBookingModerationState(ctx, {
      bookingId: id,
      ...statePatch,
      organizationId,
    }),
  clearTaskReference: (ctx, id, taskId) =>
    clearBookingModerationTaskReference(ctx, {
      bookingId: id,
      moderationTaskId: taskId,
    }),
});
const commsMessageTargetAdapter = createTextModerationAdapter<
  "commsMessages",
  Doc<"commsMessages">
>({
  targetType: "commsMessage",
  table: "commsMessages",
  loadScoped: (ctx, id) => getMessageInternal(ctx, { messageId: id }),
  loadUnscoped: (ctx, id) => getMessageInternal(ctx, { messageId: id }),
  extractTexts: commsMessageModerationTexts,
  apply: (ctx, id, statePatch, organizationId) =>
    applyMessageModerationState(ctx, {
      messageId: id,
      ...statePatch,
      organizationId,
    }),
  clearTaskReference: (ctx, id, taskId) =>
    clearMessageModerationTaskReference(ctx, {
      messageId: id,
      moderationTaskId: taskId,
    }),
});
// Files use the dedicated magic-byte/blob/image pipeline in filesGateway;
// filename-only text moderation is forbidden (fail closed). State/pointer hooks
// remain for shared bookkeeping and retention cleanup.
const fileRecordTargetAdapter: ModerationTargetAdapter<Doc<"fileRecords">> = {
  moderationTargetType: "fileRecord",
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
    if (!readOrganizationMatches(organizationId, doc.organizationId)) {
      throw new ConvexError(TARGET_ORGANIZATION_MISMATCH_MESSAGE);
    }
    return stateFromDoc(doc);
  },
  async gatherTexts(ctx, targetId, organizationId) {
    const id = ctx.db.normalizeId("fileRecords", targetId);
    if (!id) return null;
    const doc = await getFileRecordById(ctx, id);
    if (!doc || !readOrganizationMatches(organizationId, doc.organizationId)) {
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
    if (
      !record ||
      !writeOrganizationMatches(organizationId, record.organizationId)
    ) {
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
export function isModerationTargetVisible(
  targetType: ModerationTargetType,
  status: unknown,
): boolean {
  return getModerationTargetAdapter(targetType).visibilityGate(status);
}
