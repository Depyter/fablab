import { ConvexError } from "convex/values";
import { type FieldDef, validateForm } from "../../../shared/forms";
import { slugifyGeneric } from "../../../shared/platformConfig";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import {
  getMaterialById,
  getPriceBookById,
  getResourceById,
  listPriceBookRows,
} from "../../catalog/service";
import {
  assertMaxLength,
  enqueueTargetModeration,
  eventTypeModerationTexts,
  MODERATION_LIMITS,
  normalizeBoundedText,
  sameTextList,
  stripModerationMetadata,
} from "../../content/service";
import {
  claimGatewayFileIds,
  resolveFileRefsForStorageIds,
} from "../../filesGateway/service";
import { getOrganizationById } from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import {
  compareByCreationAsc,
  compareStrings,
  MAX_DATE_MS,
  resolveScanLimit,
} from "../../lib/invariants";
import {
  isModerationVisible,
  type ModerationStatus,
} from "../../lib/moderationState";
import {
  createScopedTimeIdCursorCodec,
  timeIdTieBreakFilter,
  toLookaheadRowsPage,
} from "../../lib/pagination";
import { cancelOccurrenceRecord } from "./occurrences";
import { countSeatHolding, recountAndPromote } from "./registrations";

function fail(message: string): never {
  throw new ConvexError(message);
}
type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type ReadStorageCtx = Pick<QueryCtx, "db" | "storage">;
type WriteCtx = MutationCtx;
const MAX_FORM_FIELDS = 20;
const MAX_FORM_FIELD_KEY_LENGTH = 64;
const MAX_FORM_FIELD_LABEL_LENGTH = 200;
const MAX_FORM_FIELD_OPTIONS = 20;
const MAX_FORM_FIELD_OPTION_LENGTH = 100;
const MAX_EVENT_FILE_TYPES = 20;
const MAX_EVENT_FILE_TYPE_LENGTH = 100;
const FORM_FIELD_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const RESERVED_FORM_FIELD_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const MAX_EVENT_DURATION_MINUTES = 31 * 24 * 60;
export const MAX_EVENT_TYPE_SCAN = 500;
export const MAX_EVENT_TYPE_LINK_SCAN = 1000;
export const MAX_EVENT_TYPE_PRICE_BOOK_REF_SCAN = 500;
const MAX_ARCHIVE_SCAN = 2000;
const eventTypeCursor = createScopedTimeIdCursorCodec<"eventTypes">(
  "event type page cursor",
);
type RecurrenceFreq = "daily" | "weekly" | "monthly" | "yearly";
type RegistrationMode = "open" | "approval";
type Availability = "available" | "unavailable";
type ActorScope = {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
};
type AdminActorScope = ActorScope & { actorIsPlatformAdmin: boolean };

type ViewerScope = {
  organizationId: Id<"organizations">;
  viewerIsStaff: boolean;
};

type PriceBookHead = { _id: Id<"priceBooks">; name: string; currency: string };
type PriceBookMeta = { version: number; status: "active" | "archived" };
export type EventTypePriceBookDto = PriceBookHead &
  PriceBookMeta & { items: Doc<"priceItems">[] };

export type ListEventTypesForViewerArgs = ViewerScope & { limit?: number };
export type ListEventTypesForViewerPageArgs = ListEventTypesForViewerArgs & {
  cursor?: string;
};

export type GetEventTypeForViewerArgs = ViewerScope & {
  eventTypeId: Id<"eventTypes">;
};
export type GetEventTypeBySlugArgs = {
  organizationId: Id<"organizations">;
  slug: string;
};
type EventTypeEditableArgs = {
  name?: string;
  description?: string;
  timeZone?: string;
  durationMinutes?: number;
  capacity?: number;
  visibility?: Doc<"eventTypes">["visibility"];
  category?: string;
  tags?: string[];
  registrationMode?: RegistrationMode;
  formFields?: FieldDef[];
  requirements?: string[];
  fileTypes?: string[];
  availableDays?: number[];
  availability?: Availability;
  imageFileIds?: Id<"fileRecords">[];
  sampleFileIds?: Id<"fileRecords">[];
  priceBookId?: Id<"priceBooks">;
};
type CreateEventTypeRequiredArgs = {
  name: string;
  slug?: string;
  description: string;
  durationMinutes: number;
  capacity: number;
  recurrenceFreq?: RecurrenceFreq;
  recurrenceInterval?: number;
  byWeekday?: number[];
  byMonthDay?: number[];
  recurrenceCount?: number;
  recurrenceUntil?: number;
};
export type CreateEventTypeArgs = AdminActorScope &
  CreateEventTypeRequiredArgs &
  EventTypeEditableArgs;
export type UpdateEventTypeArgs = AdminActorScope & {
  eventTypeId: Id<"eventTypes">;
} & EventTypeEditableArgs;
export type ArchiveEventTypeArgs = ActorScope & {
  eventTypeId: Id<"eventTypes">;
};
export type SetEventTypeResourcesArgs = ActorScope & {
  eventTypeId: Id<"eventTypes">;
  resourceIds: Id<"catalogResources">[];
};
export type SetEventTypeMaterialsArgs = ActorScope & {
  eventTypeId: Id<"eventTypes">;
  materialIds: Id<"catalogMaterials">[];
};
export type ApplyEventTypeModerationStateArgs = {
  eventTypeId: Id<"eventTypes">;
  moderationStatus: ModerationStatus;
  moderationCategory: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  organizationId?: Id<"organizations">;
};
function assertValidTimeZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    fail(`Invalid IANA time zone: ${timeZone}`);
  }
}
function assertFiniteBound(
  key: string,
  name: "min" | "max",
  value: number | undefined,
) {
  if (
    value !== undefined &&
    (typeof value !== "number" || !Number.isFinite(value))
  )
    fail(`formFields ${name} for '${key}' must be a finite number`);
}
function assertLengthBound(
  key: string,
  name: "minLength" | "maxLength",
  value: number | undefined,
) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
    fail(`formFields ${name} for '${key}' must be a non-negative integer`);
}
function assertFormFieldKeyAndBounds(field: FieldDef, fieldKeys: Set<string>) {
  const { key, min, max, minLength, maxLength } = field;
  if (
    typeof key !== "string" ||
    key.length === 0 ||
    key.length > MAX_FORM_FIELD_KEY_LENGTH ||
    !FORM_FIELD_KEY_RE.test(key) ||
    RESERVED_FORM_FIELD_KEYS.has(key)
  )
    fail(
      `formFields key must match ${FORM_FIELD_KEY_RE.source} and be at most ${MAX_FORM_FIELD_KEY_LENGTH} characters`,
    );
  fieldKeys.add(key);
  assertFiniteBound(key, "min", min);
  assertFiniteBound(key, "max", max);
  if (min !== undefined && max !== undefined && min > max)
    fail(`formFields min must be <= max for '${key}'`);
  assertLengthBound(key, "minLength", minLength);
  assertLengthBound(key, "maxLength", maxLength);
  if (
    minLength !== undefined &&
    maxLength !== undefined &&
    minLength > maxLength
  )
    fail(`formFields minLength must be <= maxLength for '${key}'`);
}
function assertFormFieldLabelAndOptions(field: FieldDef) {
  if (
    typeof field.label !== "string" ||
    field.label.trim().length === 0 ||
    field.label.length > MAX_FORM_FIELD_LABEL_LENGTH
  )
    fail(
      `formFields label must be non-empty and at most ${MAX_FORM_FIELD_LABEL_LENGTH} characters`,
    );
  if (field.options === undefined) return;
  if (!Array.isArray(field.options))
    fail("formFields options must be an array");
  if (field.options.length > MAX_FORM_FIELD_OPTIONS)
    fail(
      `formFields options must contain at most ${MAX_FORM_FIELD_OPTIONS} values`,
    );
  for (const option of field.options)
    if (
      typeof option !== "string" ||
      option.trim().length === 0 ||
      option.length > MAX_FORM_FIELD_OPTION_LENGTH
    )
      fail(
        `formFields options must be non-empty strings of at most ${MAX_FORM_FIELD_OPTION_LENGTH} characters`,
      );
}
function assertFormFieldWhen(field: FieldDef, fieldKeys: Set<string>) {
  if (field.when === undefined) return;
  const when: unknown = field.when;
  if (typeof when !== "object" || when === null || Array.isArray(when))
    fail(
      `formFields when for '${field.key}' must be an object with field and equals`,
    );
  const { field: whenField, equals } = when as {
    field?: unknown;
    equals?: unknown;
  };
  if (typeof whenField !== "string" || whenField.length === 0)
    fail(
      `formFields when.field for '${field.key}' must reference a known field`,
    );
  if (!fieldKeys.has(whenField))
    fail(
      `formFields when.field '${whenField}' for '${field.key}' must reference a known field`,
    );
  if (
    typeof equals !== "string" &&
    typeof equals !== "boolean" &&
    !(typeof equals === "number" && Number.isFinite(equals))
  )
    fail(
      `formFields when.equals for '${field.key}' must be a string, number, or boolean`,
    );
}
function assertFormDefinition(fields: FieldDef[] | undefined) {
  if (!fields || fields.length === 0) return;
  if (fields.length > MAX_FORM_FIELDS)
    fail(`formFields must contain at most ${MAX_FORM_FIELDS} fields`);
  const fieldKeys = new Set<string>();
  for (const field of fields) {
    assertFormFieldKeyAndBounds(field, fieldKeys);
    assertFormFieldLabelAndOptions(field);
  }
  for (const field of fields) assertFormFieldWhen(field, fieldKeys);
  validateForm(fields, {});
}
function normalizeDistinctStrings(
  values: string[],
  plural: string,
  singular: string,
  maxItems: number,
  maxLength: number,
) {
  if (values.length > maxItems)
    fail(`${plural} must contain at most ${maxItems} values`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") fail(`${plural} must be strings`);
    const value = raw.trim();
    if (!value) fail(`${plural} must not contain empty values`);
    if (value.length > maxLength)
      fail(`each ${singular} must be at most ${maxLength} characters`);
    if (seen.has(value)) fail(`Duplicate ${singular}: ${value}`);
    seen.add(value);
    out.push(value);
  }
  return out;
}
function normalizeFileTypes(fileTypes: string[]) {
  return normalizeDistinctStrings(
    fileTypes,
    "fileTypes",
    "fileType",
    MAX_EVENT_FILE_TYPES,
    MAX_EVENT_FILE_TYPE_LENGTH,
  );
}
function normalizeAvailableDays(days: number[]) {
  const seen = new Set<number>();
  for (const day of days) {
    if (!Number.isInteger(day) || day < 0 || day > 6)
      fail(`availableDays values must be 0..6, got ${day}`);
    if (seen.has(day)) fail("availableDays has duplicates");
    seen.add(day);
  }
  return days;
}
function resolvedFileDtos(
  refs: Awaited<ReturnType<typeof resolveFileRefsForStorageIds>>,
) {
  return refs.flatMap(({ fileId, url, originalName, mimeType }) =>
    url === null ? [] : [{ fileId, url, originalName, mimeType }],
  );
}
function stripEventTypeStorageIds(eventType: Doc<"eventTypes">) {
  const {
    imagesStorageIds: _imagesStorageIds,
    sampleStorageIds: _sampleStorageIds,
    ...rest
  } = eventType;
  return rest;
}
function normalizeCategory(category: string) {
  const trimmed = category.trim();
  if (!trimmed) return undefined;
  const max = MODERATION_LIMITS.maxCategoryLength;
  if (trimmed.length > max) fail(`category must be at most ${max} characters`);
  return trimmed;
}
function normalizeTags(tags: string[]) {
  return normalizeDistinctStrings(
    tags,
    "tags",
    "tag",
    MODERATION_LIMITS.maxTags,
    MODERATION_LIMITS.maxTagLength,
  );
}
function normalizeRequirements(requirements: string[]) {
  const maxItems = MODERATION_LIMITS.maxRequirements;
  if (requirements.length > maxItems)
    fail(`requirements must contain at most ${maxItems} values`);
  const maxLength = MODERATION_LIMITS.maxRequirementLength;
  for (const requirement of requirements) {
    if (typeof requirement !== "string") fail("requirements must be strings");
    if (requirement.length > maxLength)
      fail(`each requirement must be at most ${maxLength} characters`);
  }
  return requirements;
}
function assertDistinctInts(
  values: number[] | undefined,
  isValid: (day: number) => boolean,
  invalidMessage: (day: number) => string,
  duplicateMessage: string,
) {
  for (const day of values ?? [])
    if (!Number.isInteger(day) || !isValid(day)) fail(invalidMessage(day));
  if (values !== undefined && new Set(values).size !== values.length)
    fail(duplicateMessage);
}
function assertRecurrenceFields(args: {
  recurrenceFreq?: string;
  recurrenceInterval?: number;
  byWeekday?: number[];
  byMonthDay?: number[];
  recurrenceCount?: number;
  recurrenceUntil?: number;
}) {
  const until = args.recurrenceUntil;
  if (
    until !== undefined &&
    (!Number.isSafeInteger(until) || Math.abs(until) > MAX_DATE_MS)
  )
    fail(
      "recurrenceUntil must be a finite timestamp (safe-integer within Date range)",
    );
  if (!args.recurrenceFreq) return;
  const interval = args.recurrenceInterval;
  if (interval !== undefined && (!Number.isInteger(interval) || interval < 1))
    fail("recurrenceInterval must be a positive integer");
  const count = args.recurrenceCount;
  if (count !== undefined && (!Number.isInteger(count) || count < 1))
    fail("recurrenceCount must be a positive integer");
  if (args.recurrenceFreq === "weekly") {
    if (!args.byWeekday?.length) fail("weekly recurrence requires byWeekday");
    assertDistinctInts(
      args.byWeekday,
      (d) => d >= 0 && d <= 6,
      (d) => `byWeekday values must be 0..6, got ${d}`,
      "byWeekday has duplicates",
    );
  }
  if (args.recurrenceFreq === "monthly" || args.recurrenceFreq === "yearly") {
    if (!args.byMonthDay?.length)
      fail(`${args.recurrenceFreq} recurrence requires byMonthDay`);
    assertDistinctInts(
      args.byMonthDay,
      (d) => d !== 0 && d >= -31 && d <= 31,
      (d) => `byMonthDay values must be in [-31..-1] or [1..31], got ${d}`,
      "byMonthDay has duplicates",
    );
  }
}
function validateDistinctIds<T extends string>(
  ids: ReadonlyArray<T>,
  field: string,
) {
  const distinct = [...new Set(ids)];
  if (distinct.length > MAX_EVENT_TYPE_LINK_SCAN)
    fail(
      `${field} must contain at most ${MAX_EVENT_TYPE_LINK_SCAN} distinct ids`,
    );
  return distinct;
}
async function claimEventTypeMedia(
  ctx: WriteCtx,
  base: {
    eventTypeId: Id<"eventTypes">;
    actorProfileId: Id<"userProfile">;
    actorIsPlatformAdmin: boolean;
    organizationId: Id<"organizations">;
  },
  fileIds: Id<"fileRecords">[],
) {
  if (fileIds.length === 0) return [];
  const claimed = await claimGatewayFileIds(ctx, {
    fileIds,
    claimedByType: "eventType",
    claimedById: base.eventTypeId,
    actorProfileId: base.actorProfileId,
    actorIsPlatformAdmin: base.actorIsPlatformAdmin,
    organizationId: base.organizationId,
  });
  return claimed.map((file) => file.storageId);
}
async function assertActivePriceBookInOrg(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  priceBookId: Id<"priceBooks">,
) {
  const book = await getPriceBookById(ctx, { organizationId, priceBookId });
  if (!book) fail("Price book not found in this organization");
  if (book.status !== "active") fail("Price book is archived");
}
async function assertEventTypeTimeZoneChangeable(
  ctx: DbCtx,
  eventType: Doc<"eventTypes">,
  timeZone: string,
) {
  assertValidTimeZone(timeZone);
  if (timeZone === eventType.timeZone) return;
  const existingSeries = await ctx.db
    .query("eventSeries")
    .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
    .first();
  if (existingSeries)
    fail("timeZone cannot be changed after series have been created");
}
async function loadEventTypeCapacityTargets(
  ctx: DbCtx,
  eventTypeId: Id<"eventTypes">,
  capacity: number,
) {
  if (!Number.isSafeInteger(capacity) || capacity < 1)
    fail("capacity must be a positive integer");
  const future = await ctx.db
    .query("occurrences")
    .withIndex("by_type_status_start", (q) =>
      q
        .eq("eventTypeId", eventTypeId)
        .eq("status", "scheduled")
        .gte("startsAt", Date.now()),
    )
    .take(1001);
  if (future.length > 1000)
    fail("Too many future occurrences to update capacity safely");
  let maxSeated = 0;
  for (const occ of future) {
    const seated = await countSeatHolding(ctx, occ._id);
    if (seated > maxSeated) maxSeated = seated;
  }
  if (capacity < maxSeated)
    fail(
      `capacity cannot be below current registrations (${maxSeated} seated)`,
    );
  return future;
}
async function syncEventTypeCapacityTargets(
  ctx: WriteCtx,
  occurrences: ReadonlyArray<Doc<"occurrences">>,
  capacity: number,
) {
  for (const occ of occurrences)
    await ctx.db.patch("occurrences", occ._id, { capacity });
  for (const occ of occurrences) {
    const fresh = await ctx.db.get("occurrences", occ._id);
    if (fresh) await recountAndPromote(ctx, fresh);
  }
}
export async function getEventTypeById(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
  },
) {
  const eventType = await ctx.db.get("eventTypes", args.eventTypeId);
  if (!eventType || eventType.organizationId !== args.organizationId)
    return null;
  return eventType;
}
export async function loadEventType(
  ctx: DbCtx,
  eventTypeId: Id<"eventTypes">,
  organizationId: Id<"organizations">,
) {
  const eventType = await getEventTypeById(ctx, {
    organizationId,
    eventTypeId,
  });
  if (!eventType) fail("Event type not found in this organization");
  return eventType;
}
async function listLookaheadDocs<T>(
  limitInput: number | undefined,
  max: number,
  fetch: (take: number) => Promise<T[]>,
) {
  const limit = resolveScanLimit(limitInput, max);
  return toLookaheadRowsPage(await fetch(limit + 1), limit);
}
export interface ListEventTypeDocsForOrgByStatusArgs {
  organizationId: Id<"organizations">;
  status: Doc<"eventTypes">["status"];
  limit?: number;
}
export async function listEventTypeDocsForOrgByStatus(
  ctx: DbCtx,
  args: ListEventTypeDocsForOrgByStatusArgs,
) {
  return await listLookaheadDocs(args.limit, MAX_EVENT_TYPE_SCAN, (take) =>
    ctx.db
      .query("eventTypes")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", args.organizationId).eq("status", args.status),
      )
      .take(take),
  );
}
export interface ListEventTypeDocsByOrgStatusVisibilityArgs {
  organizationId: Id<"organizations">;
  status: Doc<"eventTypes">["status"];
  visibility: Doc<"eventTypes">["visibility"];
  limit?: number;
}
async function scanEventTypeDocsByOrgStatusVisibility(
  ctx: DbCtx,
  args: ListEventTypeDocsByOrgStatusVisibilityArgs,
) {
  const limit = resolveScanLimit(args.limit, MAX_EVENT_TYPE_SCAN);
  const raw = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_status_visibility", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("status", args.status)
        .eq("visibility", args.visibility),
    )
    .take(limit + 1);
  return { raw, limit };
}
export async function listEventTypeDocsByOrgStatusVisibility(
  ctx: DbCtx,
  args: ListEventTypeDocsByOrgStatusVisibilityArgs,
) {
  const { raw, limit } = await scanEventTypeDocsByOrgStatusVisibility(
    ctx,
    args,
  );
  return toLookaheadRowsPage(raw, limit);
}
export async function listEventTypeDocsByOrgStatusVisibilityPage(
  ctx: DbCtx,
  args: ListEventTypeDocsByOrgStatusVisibilityArgs,
) {
  const { raw, limit } = await scanEventTypeDocsByOrgStatusVisibility(
    ctx,
    args,
  );
  return { rows: raw, truncated: raw.length > limit };
}
export async function getEventTypeBySlugRaw(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations">; slug: string },
) {
  const slug = args.slug.trim();
  if (!slug) return null;
  return await ctx.db
    .query("eventTypes")
    .withIndex("by_org_slug", (q) =>
      q.eq("organizationId", args.organizationId).eq("slug", slug),
    )
    .first();
}
export interface ListEventTypeResourceDocsArgs {
  eventTypeId: Id<"eventTypes">;
  limit?: number;
}
export async function listEventTypeResourceDocs(
  ctx: DbCtx,
  args: ListEventTypeResourceDocsArgs,
) {
  return await listLookaheadDocs(args.limit, MAX_EVENT_TYPE_LINK_SCAN, (take) =>
    ctx.db
      .query("eventTypeResources")
      .withIndex("by_type", (q) => q.eq("eventTypeId", args.eventTypeId))
      .take(take),
  );
}
export interface ListEventTypeResourceDocsByResourceArgs {
  resourceId: Id<"catalogResources">;
  limit?: number;
}
export async function listEventTypeResourceDocsByResource(
  ctx: DbCtx,
  args: ListEventTypeResourceDocsByResourceArgs,
) {
  return await listLookaheadDocs(args.limit, MAX_EVENT_TYPE_LINK_SCAN, (take) =>
    ctx.db
      .query("eventTypeResources")
      .withIndex("by_resource", (q) => q.eq("resourceId", args.resourceId))
      .take(take),
  );
}
export interface ListEventTypeMaterialDocsArgs {
  eventTypeId: Id<"eventTypes">;
  limit?: number;
}
export async function listEventTypeMaterialDocs(
  ctx: DbCtx,
  args: ListEventTypeMaterialDocsArgs,
) {
  return await listLookaheadDocs(args.limit, MAX_EVENT_TYPE_LINK_SCAN, (take) =>
    ctx.db
      .query("eventTypeMaterials")
      .withIndex("by_type", (q) => q.eq("eventTypeId", args.eventTypeId))
      .take(take),
  );
}
export interface ListEventTypeMaterialDocsByMaterialArgs {
  materialId: Id<"catalogMaterials">;
  limit?: number;
}
export async function listEventTypeMaterialDocsByMaterial(
  ctx: DbCtx,
  args: ListEventTypeMaterialDocsByMaterialArgs,
) {
  return await listLookaheadDocs(args.limit, MAX_EVENT_TYPE_LINK_SCAN, (take) =>
    ctx.db
      .query("eventTypeMaterials")
      .withIndex("by_material", (q) => q.eq("materialId", args.materialId))
      .take(take),
  );
}
export async function hasEventTypesReferencingPriceBook(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    priceBookId: Id<"priceBooks">;
  },
) {
  for (const status of ["active", "archived"] as const) {
    const scan = await listEventTypeDocsForOrgByStatus(ctx, {
      organizationId: args.organizationId,
      status,
      limit: MAX_EVENT_TYPE_PRICE_BOOK_REF_SCAN,
    });
    if (scan.truncated)
      fail(
        `Too many event types to verify price book references (max ${MAX_EVENT_TYPE_PRICE_BOOK_REF_SCAN})`,
      );
    if (scan.rows.some((row) => row.priceBookId === args.priceBookId))
      return true;
  }
  return false;
}
export type EventTypeModerationTextSource = Parameters<
  typeof eventTypeModerationTexts
>[0];

export function getEventTypeModerationTexts(
  eventType: EventTypeModerationTextSource,
): string[] {
  return eventTypeModerationTexts(eventType);
}

export async function getEventTypeModerationTextsById(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
  },
) {
  const eventType = await getEventTypeById(ctx, args);
  return eventType ? getEventTypeModerationTexts(eventType) : null;
}
export async function applyEventTypeModerationState(
  ctx: WriteCtx,
  args: ApplyEventTypeModerationStateArgs,
) {
  const eventType = await ctx.db.get("eventTypes", args.eventTypeId);
  if (
    !eventType ||
    (args.organizationId !== undefined &&
      eventType.organizationId !== args.organizationId)
  )
    return false;
  const patch: {
    moderationStatus: ModerationStatus;
    moderationCategory: string | undefined;
    moderationTaskId?: Id<"moderationTasks"> | undefined;
  } = {
    moderationStatus: args.moderationStatus,
    moderationCategory: args.moderationCategory,
  };
  if (Object.hasOwn(args, "moderationTaskId"))
    patch.moderationTaskId = args.moderationTaskId;
  await ctx.db.patch("eventTypes", eventType._id, patch);
  return true;
}
export async function clearEventTypeModerationTaskReference(
  ctx: WriteCtx,
  args: {
    eventTypeId: Id<"eventTypes">;
    moderationTaskId: Id<"moderationTasks">;
  },
) {
  const eventType = await ctx.db.get("eventTypes", args.eventTypeId);
  if (!eventType || eventType.moderationTaskId !== args.moderationTaskId)
    return false;
  await ctx.db.patch("eventTypes", eventType._id, {
    moderationTaskId: undefined,
  });
  return true;
}
async function listCleanEventTypeVisibilityPage(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    visibility: "public" | "unlisted";
    cursor: ReturnType<typeof eventTypeCursor.decode> | null;
    limit: number;
  },
) {
  const limit = resolveScanLimit(args.limit, MAX_EVENT_TYPE_SCAN);
  const cursor = args.cursor;
  const base = ctx.db
    .query("eventTypes")
    .withIndex("by_org_status_visibility_moderation", (q) => {
      const indexed = q
        .eq("organizationId", args.organizationId)
        .eq("status", "active")
        .eq("visibility", args.visibility)
        .eq("moderationStatus", "clean");
      return cursor !== null
        ? indexed.gte("_creationTime", cursor.creationTime)
        : indexed;
    });
  return await base
    .order("asc")
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) =>
      cursor === null ? true : timeIdTieBreakFilter(q, cursor, "asc"),
    )
    .take(limit + 1);
}
export async function listCleanActivePublicEventTypeDocs(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations">; limit?: number },
) {
  const limit = resolveScanLimit(args.limit, MAX_EVENT_TYPE_SCAN);
  const raw = await listCleanEventTypeVisibilityPage(ctx, {
    organizationId: args.organizationId,
    visibility: "public",
    cursor: null,
    limit,
  });
  return { rows: raw, truncated: raw.length > limit };
}
export type EventTypeBaseDto = Omit<
  Doc<"eventTypes">,
  "imagesStorageIds" | "sampleStorageIds"
>;
function stripViewerEventType(
  eventType: Doc<"eventTypes">,
  viewerIsStaff: boolean,
): EventTypeBaseDto {
  const stripped = stripEventTypeStorageIds(eventType);
  return viewerIsStaff ? stripped : stripModerationMetadata(stripped);
}
export async function listEventTypesForViewerPage(
  ctx: DbCtx,
  args: ListEventTypesForViewerPageArgs,
) {
  const limit = resolveScanLimit(args.limit, MAX_EVENT_TYPE_SCAN);
  const cursor =
    args.cursor !== undefined ? eventTypeCursor.decode(args.cursor) : null;
  if (args.viewerIsStaff) {
    const query = ctx.db.query("eventTypes").withIndex("by_org_status", (q) => {
      const base = q
        .eq("organizationId", args.organizationId)
        .eq("status", "active");
      return cursor !== null
        ? base.gte("_creationTime", cursor.creationTime)
        : base;
    });
    const raw = await query
      .order("asc")
      // eslint-disable-next-line @convex-dev/no-filter-in-query
      .filter((q) =>
        cursor === null ? true : timeIdTieBreakFilter(q, cursor, "asc"),
      )
      .take(limit + 1);
    const page = toLookaheadRowsPage(raw, limit, (row) =>
      eventTypeCursor.encode(row),
    );
    return {
      items: page.rows.map((row) => stripEventTypeStorageIds(row)),
      truncated: page.truncated,
      hasMore: page.truncated,
      ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
    };
  }
  const [publicRows, unlistedRows] = await Promise.all([
    listCleanEventTypeVisibilityPage(ctx, {
      organizationId: args.organizationId,
      visibility: "public",
      cursor,
      limit,
    }),
    listCleanEventTypeVisibilityPage(ctx, {
      organizationId: args.organizationId,
      visibility: "unlisted",
      cursor,
      limit,
    }),
  ]);
  const merged: Array<Doc<"eventTypes">> = [];
  let publicIdx = 0;
  let unlistedIdx = 0;
  while (
    merged.length <= limit &&
    (publicIdx < publicRows.length || unlistedIdx < unlistedRows.length)
  ) {
    const publicRow = publicRows[publicIdx];
    const unlistedRow = unlistedRows[unlistedIdx];
    let chosen: Doc<"eventTypes"> | undefined;
    if (
      publicRow === undefined ||
      (unlistedRow !== undefined &&
        compareByCreationAsc(unlistedRow, publicRow) < 0)
    ) {
      chosen = unlistedRow;
      unlistedIdx += 1;
    } else {
      chosen = publicRow;
      publicIdx += 1;
    }
    if (chosen !== undefined && isModerationVisible(chosen.moderationStatus))
      merged.push(chosen);
  }
  const page = toLookaheadRowsPage(merged, limit, (row) =>
    eventTypeCursor.encode(row),
  );
  return {
    items: page.rows.map((row) => stripViewerEventType(row, false)),
    truncated: page.truncated,
    hasMore: page.truncated,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}
export async function listEventTypesForViewer(
  ctx: DbCtx,
  args: ListEventTypesForViewerArgs,
) {
  const page = await listEventTypesForViewerPage(ctx, args);
  return page.items;
}
export async function getEventTypeForViewer(
  ctx: DbCtx,
  args: GetEventTypeForViewerArgs,
) {
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  if (!args.viewerIsStaff) {
    if (eventType.status !== "active") fail("Event type is not available");
    if (eventType.visibility === "private")
      fail("Forbidden: this event type is private");
    if (!isModerationVisible(eventType.moderationStatus))
      fail("Event type is not available");
  }
  return stripViewerEventType(eventType, args.viewerIsStaff);
}
export async function getEventTypeBySlug(
  ctx: ReadStorageCtx,
  args: GetEventTypeBySlugArgs,
) {
  const eventType = await getEventTypeBySlugRaw(ctx, args);
  if (!eventType) fail("Event type not found in this organization");
  let priceBook: EventTypePriceBookDto | null = null;
  if (eventType.priceBookId) {
    const book = await getPriceBookById(ctx, {
      organizationId: args.organizationId,
      priceBookId: eventType.priceBookId,
    });
    if (book) {
      const items = await listPriceBookRows(ctx, book._id);
      items.sort(
        (a, b) =>
          compareStrings(a.itemId, b.itemId) ||
          compareStrings(a.variantName ?? "", b.variantName ?? "") ||
          compareStrings(a._id, b._id),
      );
      priceBook = {
        _id: book._id,
        name: book.name,
        currency: book.currency,
        version: book.version,
        status: book.status,
        items,
      };
    }
  }
  const resourceScan = await listEventTypeResourceDocs(ctx, {
    eventTypeId: eventType._id,
  });
  if (resourceScan.truncated)
    fail(
      `Too many event type resource links (max ${MAX_EVENT_TYPE_LINK_SCAN})`,
    );
  const resourceIds = [
    ...new Set(resourceScan.rows.map((row) => row.resourceId)),
  ];
  const materialScan = await listEventTypeMaterialDocs(ctx, {
    eventTypeId: eventType._id,
  });
  if (materialScan.truncated)
    fail(
      `Too many event type material links (max ${MAX_EVENT_TYPE_LINK_SCAN})`,
    );
  const materialIds = [
    ...new Set(materialScan.rows.map((row) => row.materialId)),
  ];
  const fileResolveOptions = {
    expectedOrganizationId: eventType.organizationId,
  };
  const images = resolvedFileDtos(
    await resolveFileRefsForStorageIds(
      ctx,
      eventType.imagesStorageIds ?? [],
      fileResolveOptions,
    ),
  );
  const samples = resolvedFileDtos(
    await resolveFileRefsForStorageIds(
      ctx,
      eventType.sampleStorageIds ?? [],
      fileResolveOptions,
    ),
  );
  return {
    ...stripEventTypeStorageIds(eventType),
    priceBook,
    resourceIds,
    materialIds,
    images,
    samples,
  };
}
export async function createEventType(
  ctx: WriteCtx,
  args: CreateEventTypeArgs,
) {
  const organizationId = args.organizationId;
  const suppliedTimeZone = args.timeZone?.trim();
  let timeZone = suppliedTimeZone;
  if (!timeZone) {
    const org = await getOrganizationById(ctx, organizationId);
    if (!org) fail("Organization not found");
    timeZone = org.timeZone.trim();
  }
  assertValidTimeZone(timeZone);
  const category =
    args.category !== undefined ? normalizeCategory(args.category) : undefined;
  const tags = args.tags !== undefined ? normalizeTags(args.tags) : undefined;
  const requirements =
    args.requirements !== undefined
      ? normalizeRequirements(args.requirements)
      : undefined;
  const availableDays =
    args.availableDays !== undefined
      ? normalizeAvailableDays(args.availableDays)
      : undefined;
  if (!Number.isSafeInteger(args.durationMinutes) || args.durationMinutes < 1)
    fail("durationMinutes must be a positive integer");
  if (!Number.isSafeInteger(args.capacity) || args.capacity < 1)
    fail("capacity must be a positive integer");
  if (args.durationMinutes > MAX_EVENT_DURATION_MINUTES)
    fail("durationMinutes must not exceed 31 days");
  assertRecurrenceFields(args);
  if (args.priceBookId)
    await assertActivePriceBookInOrg(ctx, organizationId, args.priceBookId);
  assertFormDefinition(args.formFields);
  const fileTypes =
    args.fileTypes !== undefined
      ? normalizeFileTypes(args.fileTypes)
      : undefined;
  const name = normalizeBoundedText(
    args.name,
    "name",
    MODERATION_LIMITS.maxTitleLength,
  );
  if (!name) fail("Event type name must not be empty");
  assertMaxLength(
    args.description,
    "description",
    MODERATION_LIMITS.maxDescriptionLength,
  );
  const slug =
    slugifyGeneric(args.slug ?? name) || `event-${Date.now().toString(36)}`;
  const existing = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_slug", (q) =>
      q.eq("organizationId", organizationId).eq("slug", slug),
    )
    .first();
  if (existing) fail(`Event type slug already taken: ${slug}`);
  const eventTypeId = await ctx.db.insert("eventTypes", {
    organizationId,
    name,
    slug,
    description: args.description,
    timeZone,
    durationMinutes: args.durationMinutes,
    capacity: args.capacity,
    recurrenceFreq: args.recurrenceFreq,
    recurrenceInterval: args.recurrenceInterval,
    byWeekday: args.byWeekday,
    byMonthDay: args.byMonthDay,
    recurrenceCount: args.recurrenceCount,
    recurrenceUntil: args.recurrenceUntil,
    priceBookId: args.priceBookId,
    visibility: args.visibility ?? "public",
    category,
    tags,
    registrationMode: args.registrationMode,
    status: "active",
    formFields: args.formFields,
    requirements,
    fileTypes,
    availableDays,
    availability: args.availability ?? "available",
  });
  const claimBase = {
    eventTypeId,
    actorProfileId: args.actorProfileId,
    actorIsPlatformAdmin: args.actorIsPlatformAdmin,
    organizationId,
  };
  if (args.imageFileIds !== undefined)
    await ctx.db.patch("eventTypes", eventTypeId, {
      imagesStorageIds: await claimEventTypeMedia(
        ctx,
        claimBase,
        args.imageFileIds,
      ),
    });
  if (args.sampleFileIds !== undefined)
    await ctx.db.patch("eventTypes", eventTypeId, {
      sampleStorageIds: await claimEventTypeMedia(
        ctx,
        claimBase,
        args.sampleFileIds,
      ),
    });
  await enqueueTargetModeration(ctx, {
    organizationId,
    targetType: "eventType",
    targetId: eventTypeId,
    texts: eventTypeModerationTexts({
      name,
      description: args.description,
      requirements,
      tags,
      category,
      formFields: args.formFields,
      fileTypes,
    }),
  });
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.created",
    targetType: "eventType",
    targetId: eventTypeId,
    details: name,
  });
  return { eventTypeId };
}
export async function updateEventType(
  ctx: WriteCtx,
  args: UpdateEventTypeArgs,
) {
  const organizationId = args.organizationId;
  const eventType = await loadEventType(ctx, args.eventTypeId, organizationId);
  const patch: Partial<Doc<"eventTypes">> = {};
  if (args.name !== undefined) {
    const name = normalizeBoundedText(
      args.name,
      "name",
      MODERATION_LIMITS.maxTitleLength,
    );
    if (!name) fail("Event type name must not be empty");
    patch.name = name;
  }
  if (args.description !== undefined) {
    assertMaxLength(
      args.description,
      "description",
      MODERATION_LIMITS.maxDescriptionLength,
    );
    patch.description = args.description;
  }
  if (args.timeZone !== undefined) {
    await assertEventTypeTimeZoneChangeable(ctx, eventType, args.timeZone);
    patch.timeZone = args.timeZone;
  }
  if (args.durationMinutes !== undefined) {
    if (
      !Number.isSafeInteger(args.durationMinutes) ||
      args.durationMinutes < 1 ||
      args.durationMinutes > MAX_EVENT_DURATION_MINUTES
    )
      fail("durationMinutes must be a positive integer up to 31 days");
    patch.durationMinutes = args.durationMinutes;
  }
  let capacityTargetOccurrences: Array<Doc<"occurrences">> = [];
  if (args.capacity !== undefined) {
    patch.capacity = args.capacity;
    capacityTargetOccurrences = await loadEventTypeCapacityTargets(
      ctx,
      eventType._id,
      args.capacity,
    );
  }
  if (args.visibility !== undefined) patch.visibility = args.visibility;
  if (args.category !== undefined)
    patch.category = normalizeCategory(args.category);
  if (args.tags !== undefined) patch.tags = normalizeTags(args.tags);
  if (args.registrationMode !== undefined)
    patch.registrationMode = args.registrationMode;
  if (args.formFields !== undefined) {
    assertFormDefinition(args.formFields);
    patch.formFields = args.formFields;
  }
  if (args.requirements !== undefined)
    patch.requirements = normalizeRequirements(args.requirements);
  if (args.fileTypes !== undefined)
    patch.fileTypes = normalizeFileTypes(args.fileTypes);
  if (args.availableDays !== undefined)
    patch.availableDays = normalizeAvailableDays(args.availableDays);
  if (args.availability !== undefined) patch.availability = args.availability;
  if (args.priceBookId !== undefined) {
    await assertActivePriceBookInOrg(ctx, organizationId, args.priceBookId);
    patch.priceBookId = args.priceBookId;
  }
  const claimBase = {
    eventTypeId: eventType._id,
    actorProfileId: args.actorProfileId,
    actorIsPlatformAdmin: args.actorIsPlatformAdmin,
    organizationId,
  };
  if (args.imageFileIds !== undefined)
    patch.imagesStorageIds = await claimEventTypeMedia(
      ctx,
      claimBase,
      args.imageFileIds,
    );
  if (args.sampleFileIds !== undefined)
    patch.sampleStorageIds = await claimEventTypeMedia(
      ctx,
      claimBase,
      args.sampleFileIds,
    );
  if (Object.keys(patch).length === 0) return;
  await ctx.db.patch("eventTypes", eventType._id, patch);
  const finalEventType = { ...eventType, ...patch };
  const oldTexts = eventTypeModerationTexts(eventType);
  const newTexts = eventTypeModerationTexts(finalEventType);
  if (!sameTextList(oldTexts, newTexts))
    await enqueueTargetModeration(ctx, {
      organizationId,
      targetType: "eventType",
      targetId: eventType._id,
      texts: newTexts,
    });
  if (args.capacity !== undefined)
    await syncEventTypeCapacityTargets(
      ctx,
      capacityTargetOccurrences,
      args.capacity,
    );
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.updated",
    targetType: "eventType",
    targetId: eventType._id,
    details: Object.keys(patch).join(","),
  });
}
export async function archiveEventType(
  ctx: WriteCtx,
  args: ArchiveEventTypeArgs,
) {
  const organizationId = args.organizationId;
  const eventType = await loadEventType(ctx, args.eventTypeId, organizationId);
  const futureOccurrences = assertBoundedRows(
    await ctx.db
      .query("occurrences")
      .withIndex("by_type_start", (q) =>
        q.eq("eventTypeId", eventType._id).gte("startsAt", Date.now()),
      )
      .take(MAX_ARCHIVE_SCAN + 1),
    MAX_ARCHIVE_SCAN,
    "Future occurrences for event type archive",
  );
  for (const occ of futureOccurrences) {
    if (occ.status !== "scheduled") continue;
    await cancelOccurrenceRecord(ctx, {
      organizationId,
      occurrence: occ,
      actorProfileId: args.actorProfileId,
    });
  }
  await ctx.db.patch("eventTypes", eventType._id, { status: "archived" });
  const seriesRows = assertBoundedRows(
    await ctx.db
      .query("eventSeries")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .take(MAX_ARCHIVE_SCAN + 1),
    MAX_ARCHIVE_SCAN,
    "Event series for event type archive",
  );
  for (const series of seriesRows)
    if (series.status === "active")
      await ctx.db.patch("eventSeries", series._id, { status: "cancelled" });
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.archived",
    targetType: "eventType",
    targetId: eventType._id,
  });
}
export async function setEventTypeResources(
  ctx: WriteCtx,
  args: SetEventTypeResourcesArgs,
) {
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  const distinctResourceIds = validateDistinctIds(
    args.resourceIds,
    "resourceIds",
  );
  for (const resourceId of distinctResourceIds) {
    const resource = await getResourceById(ctx, {
      organizationId: args.organizationId,
      resourceId,
    });
    if (!resource) fail("Resource not found in this organization");
  }
  const existing = assertBoundedRows(
    await ctx.db
      .query("eventTypeResources")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .take(MAX_EVENT_TYPE_LINK_SCAN + 1),
    MAX_EVENT_TYPE_LINK_SCAN,
    "Event type resource links",
  );
  for (const row of existing)
    await ctx.db.delete("eventTypeResources", row._id);
  for (const resourceId of distinctResourceIds)
    await ctx.db.insert("eventTypeResources", {
      eventTypeId: eventType._id,
      resourceId,
    });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.resourcesUpdated",
    targetType: "eventType",
    targetId: eventType._id,
    details: `resources=${distinctResourceIds.length}`,
  });
}
export async function setEventTypeMaterials(
  ctx: WriteCtx,
  args: SetEventTypeMaterialsArgs,
) {
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  const distinctMaterialIds = validateDistinctIds(
    args.materialIds,
    "materialIds",
  );
  for (const materialId of distinctMaterialIds) {
    const material = await getMaterialById(ctx, {
      organizationId: args.organizationId,
      materialId,
    });
    if (!material) fail("Material not found in this organization");
  }
  const existing = assertBoundedRows(
    await ctx.db
      .query("eventTypeMaterials")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .take(MAX_EVENT_TYPE_LINK_SCAN + 1),
    MAX_EVENT_TYPE_LINK_SCAN,
    "Event type material links",
  );
  for (const row of existing)
    await ctx.db.delete("eventTypeMaterials", row._id);
  for (const materialId of distinctMaterialIds)
    await ctx.db.insert("eventTypeMaterials", {
      eventTypeId: eventType._id,
      materialId,
    });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.materialsUpdated",
    targetType: "eventType",
    targetId: eventType._id,
    details: `materials=${distinctMaterialIds.length}`,
  });
}
