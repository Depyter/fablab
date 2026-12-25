// Phase 2 events domain service: eventTypes persistence, validation,
// moderation queue integration, archival cascades, and viewer-scoped DTOs.
// Endpoint handlers in ../eventTypes.ts stay thin authz/validator wrappers
// over these functions; other domains should call the exported source/query
// helpers instead of reading or writing the eventTypes table directly.
//
// Boundary routing: catalog reads route through the catalog service, media
// claims/resolution through the files-gateway service, moderation queue/text
// helpers through the content service, and sibling events helpers through the
// service modules (not endpoint handler shims). Direct `ctx.db` access in this
// module is limited to events-domain tables.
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
  isModerationVisible,
  type ModerationStatus,
} from "../../lib/moderationState";
import { cancelOccurrenceRecord } from "./occurrences";
import { countSeatHolding, recountAndPromote } from "./registrations";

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
const MAX_DATE_MS = 8_640_000_000_000_000;
// Lazy accessors keep the content-service moderation limits out of module
// initialization order: barrel cycles can load eventTypes before
// content/moderation has evaluated its exported MODERATION_LIMITS binding.
function maxEventNameLength(): number {
  return MODERATION_LIMITS.maxTitleLength;
}
function maxEventDescriptionLength(): number {
  return MODERATION_LIMITS.maxDescriptionLength;
}
function maxEventCategoryLength(): number {
  return MODERATION_LIMITS.maxCategoryLength;
}
function maxEventTagLength(): number {
  return MODERATION_LIMITS.maxTagLength;
}
function maxEventTags(): number {
  return MODERATION_LIMITS.maxTags;
}
function maxEventRequirements(): number {
  return MODERATION_LIMITS.maxRequirements;
}
function maxEventRequirementLength(): number {
  return MODERATION_LIMITS.maxRequirementLength;
}

/** Hard cap for bounded event-type document scans. */
export const MAX_EVENT_TYPE_SCAN = 500;
/**
 * Absolute scanned-row safety bound for the non-staff viewer list. The
 * viewer cap above limits returned rows; this bound limits how many raw
 * (mostly moderation-hidden) rows a single non-staff listing may scan
 * before it fails closed instead of scanning without limit.
 */
export const MAX_EVENT_TYPE_VIEWER_SCAN = 10000;
const EVENT_TYPE_VIEWER_BATCH = 100;
/** Hard cap for bounded event-type resource/material join scans. */
export const MAX_EVENT_TYPE_LINK_SCAN = 1000;
/** Per-status cap used by price-book reference guards (active/archived). */
export const MAX_EVENT_TYPE_PRICE_BOOK_REF_SCAN = 500;
/**
 * Fail-closed cascade caps for `archiveEventType`: future occurrences match the
 * bounded occurrence scan/materialization horizon (2000), and series match the
 * one-series-per-single-occurrence bound so an archive never leaves rows live.
 */
const MAX_ARCHIVE_OCCURRENCE_SCAN = 2000;
const MAX_ARCHIVE_SERIES_SCAN = 2000;

function resolveEventTypeScanLimit(limit: number | undefined): number {
  const resolved = limit ?? MAX_EVENT_TYPE_SCAN;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    resolved > MAX_EVENT_TYPE_SCAN
  ) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_EVENT_TYPE_SCAN}]`,
    );
  }
  return resolved;
}

function resolveEventTypeLinkLimit(limit: number | undefined): number {
  const resolved = limit ?? MAX_EVENT_TYPE_LINK_SCAN;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    resolved > MAX_EVENT_TYPE_LINK_SCAN
  ) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_EVENT_TYPE_LINK_SCAN}]`,
    );
  }
  return resolved;
}

/** Moderation text source shape accepted by `getEventTypeModerationTexts`. */
export type EventTypeModerationTextSource = Parameters<
  typeof eventTypeModerationTexts
>[0];

/** Image/sample file link resolved through the files gateway for staff DTOs. */
export interface EventTypeFileDto {
  fileId: Id<"fileRecords">;
  url: string;
  originalName: string;
  mimeType: string;
}

/** Staff detail DTO fields for an event type's linked price book. */
export interface EventTypePriceBookDto {
  _id: Id<"priceBooks">;
  name: string;
  currency: string;
  version: number;
  status: "active" | "archived";
  items: Doc<"priceItems">[];
}

/** Event type doc with internal storage ids removed (all viewer DTOs). */
export type EventTypeBaseDto = Omit<
  Doc<"eventTypes">,
  "imagesStorageIds" | "sampleStorageIds"
>;

/** Staff-only event type detail with price book, joins, and resolved media. */
export interface EventTypeStaffDetailDto extends EventTypeBaseDto {
  priceBook: EventTypePriceBookDto | null;
  resourceIds: Array<Id<"catalogResources">>;
  materialIds: Array<Id<"catalogMaterials">>;
  images: EventTypeFileDto[];
  samples: EventTypeFileDto[];
}

/** Arguments for `listEventTypesForViewer`. */
export interface ListEventTypesForViewerArgs {
  organizationId: Id<"organizations">;
  /** Staff tier (owner/admin/staff or platform.admin) sees all states + fields. */
  viewerIsStaff: boolean;
}

/** Arguments for `getEventTypeForViewer`. */
export interface GetEventTypeForViewerArgs extends ListEventTypesForViewerArgs {
  eventTypeId: Id<"eventTypes">;
}

/** Arguments for `getEventTypeBySlug` (staff-only lookup). */
export interface GetEventTypeBySlugArgs {
  organizationId: Id<"organizations">;
  slug: string;
}

/** Arguments for `createEventType`. */
export interface CreateEventTypeArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsPlatformAdmin: boolean;
  name: string;
  slug?: string;
  description: string;
  /**
   * Event-type IANA zone (owns recurrence/availability/weekday semantics —
   * see docs/contexts.md "Zone sources"). When undefined/empty/whitespace,
   * defaults to the organization's timeZone; an explicitly supplied zone is
   * preserved as-is (no equality with the org zone is forced).
   */
  timeZone?: string;
  durationMinutes: number;
  capacity: number;
  recurrenceFreq?: "daily" | "weekly" | "monthly" | "yearly";
  recurrenceInterval?: number;
  byWeekday?: number[];
  byMonthDay?: number[];
  recurrenceCount?: number;
  recurrenceUntil?: number;
  priceBookId?: Id<"priceBooks">;
  visibility?: "public" | "unlisted" | "private";
  category?: string;
  tags?: string[];
  registrationMode?: "open" | "approval";
  formFields?: FieldDef[];
  requirements?: string[];
  fileTypes?: string[];
  availableDays?: number[];
  availability?: "available" | "unavailable";
  imageFileIds?: Id<"fileRecords">[];
  sampleFileIds?: Id<"fileRecords">[];
}

/** Arguments for `updateEventType`. */
export interface UpdateEventTypeArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  actorIsPlatformAdmin: boolean;
  eventTypeId: Id<"eventTypes">;
  name?: string;
  description?: string;
  timeZone?: string;
  durationMinutes?: number;
  capacity?: number;
  visibility?: "public" | "unlisted" | "private";
  category?: string;
  tags?: string[];
  registrationMode?: "open" | "approval";
  formFields?: FieldDef[];
  requirements?: string[];
  fileTypes?: string[];
  availableDays?: number[];
  availability?: "available" | "unavailable";
  imageFileIds?: Id<"fileRecords">[];
  sampleFileIds?: Id<"fileRecords">[];
  priceBookId?: Id<"priceBooks">;
}

/** Arguments for `archiveEventType`. */
export interface ArchiveEventTypeArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  eventTypeId: Id<"eventTypes">;
}

/** Arguments for `setEventTypeResources`. */
export interface SetEventTypeResourcesArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  eventTypeId: Id<"eventTypes">;
  resourceIds: Id<"catalogResources">[];
}

/** Arguments for `setEventTypeMaterials`. */
export interface SetEventTypeMaterialsArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  eventTypeId: Id<"eventTypes">;
  materialIds: Id<"catalogMaterials">[];
}

/** Arguments for `applyEventTypeModerationState`. */
export interface ApplyEventTypeModerationStateArgs {
  eventTypeId: Id<"eventTypes">;
  moderationStatus: ModerationStatus;
  moderationCategory: string | undefined;
  /**
   * Pass `moderationTaskId: undefined` explicitly to clear the task pointer;
   * omit the property to leave it untouched (matching moderation queue
   * result/failure patches).
   */
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  /** When provided, the patch only applies to the org-owned event type. */
  organizationId?: Id<"organizations">;
}

function assertValidTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new ConvexError(`Invalid IANA time zone: ${timeZone}`);
  }
}

function assertFormDefinition(fields: FieldDef[] | undefined): void {
  if (!fields || fields.length === 0) return;
  if (fields.length > MAX_FORM_FIELDS) {
    throw new ConvexError(
      `formFields must contain at most ${MAX_FORM_FIELDS} fields`,
    );
  }
  const fieldKeys = new Set<string>();
  for (const field of fields) {
    if (
      typeof field.key !== "string" ||
      field.key.length === 0 ||
      field.key.length > MAX_FORM_FIELD_KEY_LENGTH ||
      !FORM_FIELD_KEY_RE.test(field.key) ||
      RESERVED_FORM_FIELD_KEYS.has(field.key)
    ) {
      throw new ConvexError(
        `formFields key must match ${FORM_FIELD_KEY_RE.source} and be at most ${MAX_FORM_FIELD_KEY_LENGTH} characters`,
      );
    }
    fieldKeys.add(field.key);
    // Constraint domains mirrored from shared/forms FieldDef: numeric
    // bounds must be finite and ordered; length bounds must be
    // non-negative integers and ordered. validateForm enforces these
    // against submitted values at registration time.
    if (
      field.min !== undefined &&
      (typeof field.min !== "number" || !Number.isFinite(field.min))
    ) {
      throw new ConvexError(
        `formFields min for '${field.key}' must be a finite number`,
      );
    }
    if (
      field.max !== undefined &&
      (typeof field.max !== "number" || !Number.isFinite(field.max))
    ) {
      throw new ConvexError(
        `formFields max for '${field.key}' must be a finite number`,
      );
    }
    if (
      field.min !== undefined &&
      field.max !== undefined &&
      field.min > field.max
    ) {
      throw new ConvexError(`formFields min must be <= max for '${field.key}'`);
    }
    if (
      field.minLength !== undefined &&
      (!Number.isSafeInteger(field.minLength) || field.minLength < 0)
    ) {
      throw new ConvexError(
        `formFields minLength for '${field.key}' must be a non-negative integer`,
      );
    }
    if (
      field.maxLength !== undefined &&
      (!Number.isSafeInteger(field.maxLength) || field.maxLength < 0)
    ) {
      throw new ConvexError(
        `formFields maxLength for '${field.key}' must be a non-negative integer`,
      );
    }
    if (
      field.minLength !== undefined &&
      field.maxLength !== undefined &&
      field.minLength > field.maxLength
    ) {
      throw new ConvexError(
        `formFields minLength must be <= maxLength for '${field.key}'`,
      );
    }
    if (
      typeof field.label !== "string" ||
      field.label.trim().length === 0 ||
      field.label.length > MAX_FORM_FIELD_LABEL_LENGTH
    ) {
      throw new ConvexError(
        `formFields label must be non-empty and at most ${MAX_FORM_FIELD_LABEL_LENGTH} characters`,
      );
    }
    if (field.options !== undefined) {
      if (!Array.isArray(field.options)) {
        throw new ConvexError("formFields options must be an array");
      }
      if (field.options.length > MAX_FORM_FIELD_OPTIONS) {
        throw new ConvexError(
          `formFields options must contain at most ${MAX_FORM_FIELD_OPTIONS} values`,
        );
      }
      for (const option of field.options) {
        if (
          typeof option !== "string" ||
          option.trim().length === 0 ||
          option.length > MAX_FORM_FIELD_OPTION_LENGTH
        ) {
          throw new ConvexError(
            `formFields options must be non-empty strings of at most ${MAX_FORM_FIELD_OPTION_LENGTH} characters`,
          );
        }
      }
    }
  }
  // `when` gates (shared/forms FieldDef.when): the condition must reference
  // a known field key (forward references allowed) and compare against a
  // string/number/boolean literal — the exact shape validateForm consumes.
  for (const field of fields) {
    if (field.when === undefined) continue;
    const when: unknown = field.when;
    if (typeof when !== "object" || when === null || Array.isArray(when)) {
      throw new ConvexError(
        `formFields when for '${field.key}' must be an object with field and equals`,
      );
    }
    const { field: whenField, equals } = when as {
      field?: unknown;
      equals?: unknown;
    };
    if (typeof whenField !== "string" || whenField.length === 0) {
      throw new ConvexError(
        `formFields when.field for '${field.key}' must reference a known field`,
      );
    }
    if (!fieldKeys.has(whenField)) {
      throw new ConvexError(
        `formFields when.field '${whenField}' for '${field.key}' must reference a known field`,
      );
    }
    if (
      typeof equals !== "string" &&
      typeof equals !== "boolean" &&
      !(typeof equals === "number" && Number.isFinite(equals))
    ) {
      throw new ConvexError(
        `formFields when.equals for '${field.key}' must be a string, number, or boolean`,
      );
    }
  }
  // validateForm throws on malformed definitions (duplicate keys, select
  // without options); field-level value errors are ignored here.
  validateForm(fields, {});
}

function normalizeFileTypes(fileTypes: string[]): string[] {
  if (fileTypes.length > MAX_EVENT_FILE_TYPES) {
    throw new ConvexError(
      `fileTypes must contain at most ${MAX_EVENT_FILE_TYPES} values`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of fileTypes) {
    if (typeof raw !== "string") {
      throw new ConvexError("fileTypes must be strings");
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new ConvexError("fileTypes must not contain empty values");
    }
    if (trimmed.length > MAX_EVENT_FILE_TYPE_LENGTH) {
      throw new ConvexError(
        `each fileType must be at most ${MAX_EVENT_FILE_TYPE_LENGTH} characters`,
      );
    }
    if (seen.has(trimmed)) {
      throw new ConvexError(`Duplicate fileType: ${trimmed}`);
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeAvailableDays(days: number[]): number[] {
  const seen = new Set<number>();
  for (const day of days) {
    if (!Number.isInteger(day) || day < 0 || day > 6) {
      throw new ConvexError(`availableDays values must be 0..6, got ${day}`);
    }
    if (seen.has(day)) {
      throw new ConvexError("availableDays has duplicates");
    }
    seen.add(day);
  }
  return days;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function resolvedFileDtos(
  refs: Array<{
    fileId: Id<"fileRecords">;
    url: string | null;
    originalName: string;
    mimeType: string;
  }>,
): EventTypeFileDto[] {
  const out: EventTypeFileDto[] = [];
  for (const ref of refs) {
    if (ref.url === null) continue;
    out.push({
      fileId: ref.fileId,
      url: ref.url,
      originalName: ref.originalName,
      mimeType: ref.mimeType,
    });
  }
  return out;
}

function stripEventTypeStorageIds(
  eventType: Doc<"eventTypes">,
): EventTypeBaseDto {
  const {
    imagesStorageIds: _imagesStorageIds,
    sampleStorageIds: _sampleStorageIds,
    ...rest
  } = eventType;
  return rest;
}

function normalizeCategory(category: string): string | undefined {
  const trimmed = category.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxEventCategoryLength()) {
    throw new ConvexError(
      `category must be at most ${maxEventCategoryLength()} characters`,
    );
  }
  return trimmed;
}

function normalizeTags(tags: string[]): string[] {
  if (tags.length > maxEventTags()) {
    throw new ConvexError(`tags must contain at most ${maxEventTags()} values`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim();
    if (!tag) {
      throw new ConvexError("tags must not contain empty values");
    }
    if (tag.length > maxEventTagLength()) {
      throw new ConvexError(
        `each tag must be at most ${maxEventTagLength()} characters`,
      );
    }
    if (seen.has(tag)) {
      throw new ConvexError(`Duplicate tag: ${tag}`);
    }
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function normalizeRequirements(requirements: string[]): string[] {
  if (requirements.length > maxEventRequirements()) {
    throw new ConvexError(
      `requirements must contain at most ${maxEventRequirements()} values`,
    );
  }
  for (const requirement of requirements) {
    if (typeof requirement !== "string") {
      throw new ConvexError("requirements must be strings");
    }
    if (requirement.length > maxEventRequirementLength()) {
      throw new ConvexError(
        `each requirement must be at most ${maxEventRequirementLength()} characters`,
      );
    }
  }
  return requirements;
}

function assertRecurrenceFields(args: {
  recurrenceFreq?: string;
  recurrenceInterval?: number;
  byWeekday?: number[];
  byMonthDay?: number[];
  recurrenceCount?: number;
  recurrenceUntil?: number;
}): void {
  // `recurrenceUntil` is validated even when no freq is set (matching
  // `validateRecurrenceRule` in the shared kernel): a stored invalid
  // timestamp must never slip through on a non-recurring event type.
  if (
    args.recurrenceUntil !== undefined &&
    (!Number.isSafeInteger(args.recurrenceUntil) ||
      Math.abs(args.recurrenceUntil) > MAX_DATE_MS)
  ) {
    throw new ConvexError(
      "recurrenceUntil must be a finite timestamp (safe-integer within Date range)",
    );
  }
  if (!args.recurrenceFreq) return;
  if (
    args.recurrenceInterval !== undefined &&
    (!Number.isInteger(args.recurrenceInterval) || args.recurrenceInterval < 1)
  ) {
    throw new ConvexError("recurrenceInterval must be a positive integer");
  }
  if (
    args.recurrenceCount !== undefined &&
    (!Number.isInteger(args.recurrenceCount) || args.recurrenceCount < 1)
  ) {
    throw new ConvexError("recurrenceCount must be a positive integer");
  }
  if (args.recurrenceFreq === "weekly") {
    if (!args.byWeekday?.length) {
      throw new ConvexError("weekly recurrence requires byWeekday");
    }
    for (const d of args.byWeekday) {
      if (!Number.isInteger(d) || d < 0 || d > 6) {
        throw new ConvexError(`byWeekday values must be 0..6, got ${d}`);
      }
    }
    if (new Set(args.byWeekday).size !== args.byWeekday.length) {
      throw new ConvexError("byWeekday has duplicates");
    }
  }
  if (args.recurrenceFreq === "monthly" || args.recurrenceFreq === "yearly") {
    if (!args.byMonthDay?.length) {
      throw new ConvexError(
        `${args.recurrenceFreq} recurrence requires byMonthDay`,
      );
    }
    for (const d of args.byMonthDay) {
      if (!Number.isInteger(d) || d === 0 || d < -31 || d > 31) {
        throw new ConvexError(
          `byMonthDay values must be in [-31..-1] or [1..31], got ${d}`,
        );
      }
    }
    if (new Set(args.byMonthDay).size !== args.byMonthDay.length) {
      throw new ConvexError("byMonthDay has duplicates");
    }
  }
}

/**
 * Load an event type by id scoped to an organization.
 *
 * Returns `null` when the event type does not exist or belongs to another
 * organization. Cross-domain callers should use this source helper instead of
 * reading the `eventTypes` table directly.
 */
export async function getEventTypeById(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
  },
): Promise<Doc<"eventTypes"> | null> {
  const eventType = await ctx.db.get("eventTypes", args.eventTypeId);
  if (!eventType || eventType.organizationId !== args.organizationId) {
    return null;
  }
  return eventType;
}

/**
 * Load an event type scoped to an organization, throwing the standard
 * not-found error when missing or owned by another organization. Preserves the
 * existing `loadEventType(ctx, eventTypeId, organizationId)` call contract used
 * by occurrences/registrations.
 */
export async function loadEventType(
  ctx: DbCtx,
  eventTypeId: Id<"eventTypes">,
  organizationId: Id<"organizations">,
): Promise<Doc<"eventTypes">> {
  const eventType = await getEventTypeById(ctx, {
    organizationId,
    eventTypeId,
  });
  if (!eventType) {
    throw new ConvexError("Event type not found in this organization");
  }
  return eventType;
}

/**
 * List every active event type doc for an organization (org-scoped raw rows
 * ordered by the `by_org_status` index). Cross-domain staff/org helpers should
 * use this instead of querying `eventTypes` directly; callers apply their own
 * viewer visibility gates. Bounded to `MAX_EVENT_TYPE_SCAN` rows and fails
 * closed with a `ConvexError` when an organization exceeds the cap.
 */
export async function listActiveEventTypeDocsForOrg(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations"> },
): Promise<Doc<"eventTypes">[]> {
  const rows = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_status", (q) =>
      q.eq("organizationId", args.organizationId).eq("status", "active"),
    )
    .take(MAX_EVENT_TYPE_SCAN + 1);
  if (rows.length > MAX_EVENT_TYPE_SCAN) {
    throw new ConvexError(
      `Too many active event types in this organization (max ${MAX_EVENT_TYPE_SCAN})`,
    );
  }
  return rows;
}

/** Arguments for `listEventTypeDocsForOrgByStatus`. */
export interface ListEventTypeDocsForOrgByStatusArgs {
  organizationId: Id<"organizations">;
  status: Doc<"eventTypes">["status"];
  /** Requested row cap in `[1, MAX_EVENT_TYPE_SCAN]`; defaults to the cap. */
  limit?: number;
}

/**
 * Bounded raw event-type doc scan for one organization and status using the
 * `by_org_status` index (creation-time index order). Returns at most `limit`
 * rows plus `truncated: true` when additional rows exist beyond the cap;
 * callers that must fail closed should throw on `truncated` (see
 * `hasEventTypesReferencingPriceBook`). Moderation/visibility gates remain the
 * caller's responsibility.
 */
export async function listEventTypeDocsForOrgByStatus(
  ctx: DbCtx,
  args: ListEventTypeDocsForOrgByStatusArgs,
): Promise<{ rows: Array<Doc<"eventTypes">>; truncated: boolean }> {
  const limit = resolveEventTypeScanLimit(args.limit);
  const raw = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_status", (q) =>
      q.eq("organizationId", args.organizationId).eq("status", args.status),
    )
    .take(limit + 1);
  const truncated = raw.length > limit;
  return { rows: truncated ? raw.slice(0, limit) : raw, truncated };
}

/** Arguments for `listEventTypeDocsByOrgStatusVisibility`. */
export interface ListEventTypeDocsByOrgStatusVisibilityArgs {
  organizationId: Id<"organizations">;
  status: Doc<"eventTypes">["status"];
  visibility: Doc<"eventTypes">["visibility"];
  /** Requested row cap in `[1, MAX_EVENT_TYPE_SCAN]`; defaults to the cap. */
  limit?: number;
}

/**
 * Bounded raw event-type doc scan for one organization, status, and exact
 * visibility using the `by_org_status_visibility` index (creation-time index
 * order). Moderation visibility is not indexed: callers still filter rows by
 * `moderationStatus` (e.g. public discovery keeps fail-closed visible rows) and
 * honor `truncated` for overflow semantics.
 */
export async function listEventTypeDocsByOrgStatusVisibility(
  ctx: DbCtx,
  args: ListEventTypeDocsByOrgStatusVisibilityArgs,
): Promise<{ rows: Array<Doc<"eventTypes">>; truncated: boolean }> {
  const limit = resolveEventTypeScanLimit(args.limit);
  const raw = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_status_visibility", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("status", args.status)
        .eq("visibility", args.visibility),
    )
    .take(limit + 1);
  const truncated = raw.length > limit;
  return { rows: truncated ? raw.slice(0, limit) : raw, truncated };
}

/**
 * Look-ahead variant of `listEventTypeDocsByOrgStatusVisibility` for callers
 * that post-filter an unindexed field (e.g. moderation status). Uses the same
 * `by_org_status_visibility` index order, validates `limit` identically, and
 * returns the requested page plus one overflow look-ahead row when present:
 * `rows.length` is at most `limit + 1`, and `truncated` is true when more than
 * `limit` rows exist. Callers keep `truncated` set and must not treat the
 * extra row as an unbounded scan.
 */
export async function listEventTypeDocsByOrgStatusVisibilityPage(
  ctx: DbCtx,
  args: ListEventTypeDocsByOrgStatusVisibilityArgs,
): Promise<{ rows: Array<Doc<"eventTypes">>; truncated: boolean }> {
  const limit = resolveEventTypeScanLimit(args.limit);
  const raw = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_status_visibility", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("status", args.status)
        .eq("visibility", args.visibility),
    )
    .take(limit + 1);
  return { rows: raw, truncated: raw.length > limit };
}

/**
 * Raw organization-scoped event-type lookup by trimmed slug using the
 * `by_org_slug` index. Returns `null` for an empty slug, missing event type, or
 * a slug belonging to another organization. Unlike `getEventTypeBySlug` this
 * performs no DTO joins, price-book hydration, or gateway media resolution;
 * publishing/discovery and other read models should use this helper for raw
 * documents and apply their own visibility/status gates.
 */
export async function getEventTypeBySlugRaw(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations">; slug: string },
): Promise<Doc<"eventTypes"> | null> {
  const slug = args.slug.trim();
  if (!slug) return null;
  return await ctx.db
    .query("eventTypes")
    .withIndex("by_org_slug", (q) =>
      q.eq("organizationId", args.organizationId).eq("slug", slug),
    )
    .first();
}

/** Arguments for `listEventTypeResourceDocs`. */
export interface ListEventTypeResourceDocsArgs {
  eventTypeId: Id<"eventTypes">;
  /** Requested row cap in `[1, MAX_EVENT_TYPE_LINK_SCAN]`; defaults to max. */
  limit?: number;
}

/**
 * Bounded raw `eventTypeResources` join rows for one event type via `by_type`
 * (join index order). Returns at most `limit` rows plus `truncated` when more
 * joins exist; callers that require exact join sets must fail closed on
 * overflow instead of silently dropping links.
 */
export async function listEventTypeResourceDocs(
  ctx: DbCtx,
  args: ListEventTypeResourceDocsArgs,
): Promise<{ rows: Array<Doc<"eventTypeResources">>; truncated: boolean }> {
  const limit = resolveEventTypeLinkLimit(args.limit);
  const raw = await ctx.db
    .query("eventTypeResources")
    .withIndex("by_type", (q) => q.eq("eventTypeId", args.eventTypeId))
    .take(limit + 1);
  const truncated = raw.length > limit;
  return { rows: truncated ? raw.slice(0, limit) : raw, truncated };
}

/** Arguments for `listEventTypeResourceDocsByResource`. */
export interface ListEventTypeResourceDocsByResourceArgs {
  resourceId: Id<"catalogResources">;
  /** Requested row cap in `[1, MAX_EVENT_TYPE_LINK_SCAN]`; defaults to max. */
  limit?: number;
}

/**
 * Bounded raw `eventTypeResources` join rows referencing one catalog resource
 * via `by_resource` (join index order). Used by catalog delete/reference guards;
 * callers that must fail closed throw when `truncated` is true.
 */
export async function listEventTypeResourceDocsByResource(
  ctx: DbCtx,
  args: ListEventTypeResourceDocsByResourceArgs,
): Promise<{ rows: Array<Doc<"eventTypeResources">>; truncated: boolean }> {
  const limit = resolveEventTypeLinkLimit(args.limit);
  const raw = await ctx.db
    .query("eventTypeResources")
    .withIndex("by_resource", (q) => q.eq("resourceId", args.resourceId))
    .take(limit + 1);
  const truncated = raw.length > limit;
  return { rows: truncated ? raw.slice(0, limit) : raw, truncated };
}

/** Arguments for `listEventTypeMaterialDocs`. */
export interface ListEventTypeMaterialDocsArgs {
  eventTypeId: Id<"eventTypes">;
  /** Requested row cap in `[1, MAX_EVENT_TYPE_LINK_SCAN]`; defaults to max. */
  limit?: number;
}

/**
 * Bounded raw `eventTypeMaterials` join rows for one event type via `by_type`
 * (join index order) with explicit `truncated` overflow reporting.
 */
export async function listEventTypeMaterialDocs(
  ctx: DbCtx,
  args: ListEventTypeMaterialDocsArgs,
): Promise<{ rows: Array<Doc<"eventTypeMaterials">>; truncated: boolean }> {
  const limit = resolveEventTypeLinkLimit(args.limit);
  const raw = await ctx.db
    .query("eventTypeMaterials")
    .withIndex("by_type", (q) => q.eq("eventTypeId", args.eventTypeId))
    .take(limit + 1);
  const truncated = raw.length > limit;
  return { rows: truncated ? raw.slice(0, limit) : raw, truncated };
}

/** Arguments for `listEventTypeMaterialDocsByMaterial`. */
export interface ListEventTypeMaterialDocsByMaterialArgs {
  materialId: Id<"catalogMaterials">;
  /** Requested row cap in `[1, MAX_EVENT_TYPE_LINK_SCAN]`; defaults to max. */
  limit?: number;
}

/**
 * Bounded raw `eventTypeMaterials` join rows referencing one catalog material
 * via `by_material` (join index order). Used by catalog delete/reference
 * guards; callers that must fail closed throw when `truncated` is true.
 */
export async function listEventTypeMaterialDocsByMaterial(
  ctx: DbCtx,
  args: ListEventTypeMaterialDocsByMaterialArgs,
): Promise<{ rows: Array<Doc<"eventTypeMaterials">>; truncated: boolean }> {
  const limit = resolveEventTypeLinkLimit(args.limit);
  const raw = await ctx.db
    .query("eventTypeMaterials")
    .withIndex("by_material", (q) => q.eq("materialId", args.materialId))
    .take(limit + 1);
  const truncated = raw.length > limit;
  return { rows: truncated ? raw.slice(0, limit) : raw, truncated };
}

/**
 * Deduplicated catalog resource ids linked to an event type in join index
 * order (first occurrence preserved), bounded by `MAX_EVENT_TYPE_LINK_SCAN`
 * with an explicit `truncated` flag.
 */
export async function getEventTypeResourceIds(
  ctx: DbCtx,
  args: ListEventTypeResourceDocsArgs,
): Promise<{ ids: Array<Id<"catalogResources">>; truncated: boolean }> {
  const scan = await listEventTypeResourceDocs(ctx, args);
  return {
    ids: [...new Set(scan.rows.map((row) => row.resourceId))],
    truncated: scan.truncated,
  };
}

/**
 * Deduplicated catalog material ids linked to an event type in join index
 * order (first occurrence preserved), bounded by `MAX_EVENT_TYPE_LINK_SCAN`
 * with an explicit `truncated` flag.
 */
export async function getEventTypeMaterialIds(
  ctx: DbCtx,
  args: ListEventTypeMaterialDocsArgs,
): Promise<{ ids: Array<Id<"catalogMaterials">>; truncated: boolean }> {
  const scan = await listEventTypeMaterialDocs(ctx, args);
  return {
    ids: [...new Set(scan.rows.map((row) => row.materialId))],
    truncated: scan.truncated,
  };
}

/**
 * Whether any active or archived event type in the organization references
 * the given price book. Scans each status bucket through `by_org_status`
 * bounded to `MAX_EVENT_TYPE_PRICE_BOOK_REF_SCAN` (500) rows and fails closed
 * with a `ConvexError` on overflow so an archive guard can never miss a
 * reference behind the cap.
 */
export async function hasEventTypesReferencingPriceBook(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    priceBookId: Id<"priceBooks">;
  },
): Promise<boolean> {
  for (const status of ["active", "archived"] as const) {
    const scan = await listEventTypeDocsForOrgByStatus(ctx, {
      organizationId: args.organizationId,
      status,
      limit: MAX_EVENT_TYPE_PRICE_BOOK_REF_SCAN,
    });
    if (scan.truncated) {
      throw new ConvexError(
        `Too many event types to verify price book references (max ${MAX_EVENT_TYPE_PRICE_BOOK_REF_SCAN})`,
      );
    }
    if (scan.rows.some((row) => row.priceBookId === args.priceBookId)) {
      return true;
    }
  }
  return false;
}

/**
 * Extract the queued-moderation text payload for an event type (name,
 * description, requirements, tags, category, form fields, file types).
 * Shared queue contract for moderation boundary callers.
 */
export function getEventTypeModerationTexts(
  eventType: EventTypeModerationTextSource,
): string[] {
  return eventTypeModerationTexts(eventType);
}

/**
 * Org-scoped lookup of an event type's moderation texts; returns `null` when
 * the event type is missing or belongs to another organization.
 */
export async function getEventTypeModerationTextsById(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
  },
): Promise<string[] | null> {
  const eventType = await getEventTypeById(ctx, args);
  return eventType ? getEventTypeModerationTexts(eventType) : null;
}

/**
 * Apply a moderation status/category (and optionally a task pointer) to an
 * existing event type. Returns `false` when the event type is missing or an
 * `organizationId` was supplied and does not match. Explicitly passing
 * `moderationTaskId: undefined` clears the task pointer; omitting the property
 * leaves it unchanged. Cross-domain boundary helper for the moderation queue.
 */
export async function applyEventTypeModerationState(
  ctx: WriteCtx,
  args: ApplyEventTypeModerationStateArgs,
): Promise<boolean> {
  const eventType = await ctx.db.get("eventTypes", args.eventTypeId);
  if (!eventType) return false;
  if (
    args.organizationId !== undefined &&
    eventType.organizationId !== args.organizationId
  ) {
    return false;
  }
  const patch: {
    moderationStatus: ModerationStatus;
    moderationCategory: string | undefined;
    moderationTaskId?: Id<"moderationTasks"> | undefined;
  } = {
    moderationStatus: args.moderationStatus,
    moderationCategory: args.moderationCategory,
  };
  if (Object.hasOwn(args, "moderationTaskId")) {
    patch.moderationTaskId = args.moderationTaskId;
  }
  await ctx.db.patch("eventTypes", eventType._id, patch);
  return true;
}

/**
 * Clear an event type's moderation task pointer when it still references the
 * given task. Returns `true` when the pointer was cleared. Cross-domain
 * boundary helper for moderation task deletion/retention.
 */
export async function clearEventTypeModerationTaskReference(
  ctx: WriteCtx,
  args: {
    eventTypeId: Id<"eventTypes">;
    moderationTaskId: Id<"moderationTasks">;
  },
): Promise<boolean> {
  const eventType = await ctx.db.get("eventTypes", args.eventTypeId);
  if (!eventType || eventType.moderationTaskId !== args.moderationTaskId) {
    return false;
  }
  await ctx.db.patch("eventTypes", eventType._id, {
    moderationTaskId: undefined,
  });
  return true;
}

interface EventTypeViewerCursor {
  creationTime: number;
  id: Id<"eventTypes">;
}

function compareEventTypeCreation(
  a: Pick<Doc<"eventTypes">, "_creationTime" | "_id">,
  b: Pick<Doc<"eventTypes">, "_creationTime" | "_id">,
): number {
  if (a._creationTime !== b._creationTime) {
    return a._creationTime - b._creationTime;
  }
  if (a._id < b._id) return -1;
  if (a._id > b._id) return 1;
  return 0;
}

async function listEventTypeVisibilityBatch(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    visibility: "public" | "unlisted";
    cursor: EventTypeViewerCursor | null;
    limit: number;
  },
): Promise<Array<Doc<"eventTypes">>> {
  if (args.cursor === null) {
    return await ctx.db
      .query("eventTypes")
      .withIndex("by_org_status_visibility", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("status", "active")
          .eq("visibility", args.visibility),
      )
      .order("asc")
      .take(args.limit);
  }
  const cursor = args.cursor;
  return await ctx.db
    .query("eventTypes")
    .withIndex("by_org_status_visibility", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("status", "active")
        .eq("visibility", args.visibility)
        .gte("_creationTime", cursor.creationTime),
    )
    .order("asc")
    // Keyset tie-break skips same-time rows at/before the cursor id; the
    // index range already seeks to the cursor creation time.
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) =>
      q.or(
        q.gt(q.field("_creationTime"), cursor.creationTime),
        q.and(
          q.eq(q.field("_creationTime"), cursor.creationTime),
          q.gt(q.field("_id"), cursor.id),
        ),
      ),
    )
    .take(args.limit);
}

/**
 * Collect up to `MAX_EVENT_TYPE_SCAN` moderation-visible active event types
 * for a non-staff viewer by merging the `public` and `unlisted` visibility
 * buckets (`by_org_status_visibility`) in creation order. Batches are
 * fetched on demand per bucket (keyset by `_creationTime`/`_id`), so hidden
 * pending/flagged rows never consume the returned-row cap. Scanning more
 * than `MAX_EVENT_TYPE_VIEWER_SCAN` raw rows fails closed.
 */
async function listVisibleActiveEventTypeDocsForViewer(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations"> },
): Promise<Array<Doc<"eventTypes">>> {
  interface Bucket {
    visibility: "public" | "unlisted";
    cursor: EventTypeViewerCursor | null;
    buffer: Array<Doc<"eventTypes">>;
    exhausted: boolean;
  }
  const buckets: Bucket[] = [
    { visibility: "public", cursor: null, buffer: [], exhausted: false },
    { visibility: "unlisted", cursor: null, buffer: [], exhausted: false },
  ];
  let scanned = 0;
  const fillBucket = async (bucket: Bucket): Promise<void> => {
    if (bucket.buffer.length > 0 || bucket.exhausted) return;
    const rows = await listEventTypeVisibilityBatch(ctx, {
      organizationId: args.organizationId,
      visibility: bucket.visibility,
      cursor: bucket.cursor,
      limit: EVENT_TYPE_VIEWER_BATCH,
    });
    scanned += rows.length;
    if (scanned > MAX_EVENT_TYPE_VIEWER_SCAN) {
      throw new ConvexError(
        `Too many active event types to list for viewer (max ${MAX_EVENT_TYPE_VIEWER_SCAN} scanned)`,
      );
    }
    if (rows.length < EVENT_TYPE_VIEWER_BATCH) {
      bucket.exhausted = true;
    }
    if (rows.length > 0) {
      bucket.buffer = rows;
      const last = rows[rows.length - 1];
      if (last !== undefined) {
        bucket.cursor = { creationTime: last._creationTime, id: last._id };
      }
    }
  };
  const visible: Array<Doc<"eventTypes">> = [];
  const [firstBucket, secondBucket] = buckets;
  if (firstBucket === undefined || secondBucket === undefined) {
    return visible;
  }
  while (visible.length < MAX_EVENT_TYPE_SCAN) {
    await fillBucket(firstBucket);
    await fillBucket(secondBucket);
    const firstHead = firstBucket.buffer[0];
    const secondHead = secondBucket.buffer[0];
    if (firstHead === undefined && secondHead === undefined) break;
    const chosen =
      firstHead === undefined ||
      (secondHead !== undefined &&
        compareEventTypeCreation(secondHead, firstHead) < 0)
        ? secondBucket
        : firstBucket;
    const row = chosen.buffer.shift();
    if (row === undefined) break;
    if (isModerationVisible(row.moderationStatus)) {
      visible.push(row);
    }
  }
  return visible;
}

/**
 * List active event types visible to a viewer DTO.
 *
 * Staff keep the existing behavior: the full bounded org list (including
 * private types and moderation metadata, fail-closed above
 * `MAX_EVENT_TYPE_SCAN` raw active rows). Non-staff collect only
 * moderation-visible (`clean`) public/unlisted active rows up to the same
 * returned-row cap via merged visibility-bucket keyset batches, so hidden
 * rows cannot displace visible ones; moderation metadata and storage ids
 * are stripped from the returned DTOs.
 */
export async function listEventTypesForViewer(
  ctx: DbCtx,
  args: ListEventTypesForViewerArgs,
): Promise<EventTypeBaseDto[]> {
  if (args.viewerIsStaff) {
    const rows = await listActiveEventTypeDocsForOrg(ctx, {
      organizationId: args.organizationId,
    });
    return rows.map((r) => stripEventTypeStorageIds(r));
  }
  const visible = await listVisibleActiveEventTypeDocsForViewer(ctx, {
    organizationId: args.organizationId,
  });
  return visible.map((r) =>
    stripModerationMetadata(stripEventTypeStorageIds(r)),
  );
}

/**
 * Get one event type DTO for a viewer, enforcing org scope, private
 * visibility, active status, and fail-closed moderation visibility (only
 * `clean`) for non-staff viewers. Throws `Forbidden: this event type is
 * private` for private types and `Event type is not available` for
 * archived/moderation-hidden types; non-staff moderation metadata is
 * stripped. Staff viewers are unaffected by the active-status gate.
 */
export async function getEventTypeForViewer(
  ctx: DbCtx,
  args: GetEventTypeForViewerArgs,
): Promise<EventTypeBaseDto> {
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  if (!args.viewerIsStaff) {
    if (eventType.status !== "active") {
      throw new ConvexError("Event type is not available");
    }
    if (eventType.visibility === "private") {
      throw new ConvexError("Forbidden: this event type is private");
    }
    if (!isModerationVisible(eventType.moderationStatus)) {
      throw new ConvexError("Event type is not available");
    }
  }
  const stripped = stripEventTypeStorageIds(eventType);
  return args.viewerIsStaff ? stripped : stripModerationMetadata(stripped);
}

/**
 * Staff-only org-scoped lookup by slug that enriches the stripped event type
 * with its price book + items (sorted by itemId/variantName/id), joined
 * resource/material ids (deduped in join order), and gateway-resolved
 * image/sample file DTOs (urls only, never storage ids).
 */
export async function getEventTypeBySlug(
  ctx: ReadStorageCtx,
  args: GetEventTypeBySlugArgs,
): Promise<EventTypeStaffDetailDto> {
  const slug = args.slug.trim();
  if (!slug) {
    throw new ConvexError("Event type not found in this organization");
  }
  const eventType = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_slug", (q) =>
      q.eq("organizationId", args.organizationId).eq("slug", slug),
    )
    .first();
  if (!eventType) {
    throw new ConvexError("Event type not found in this organization");
  }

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
  if (resourceScan.truncated) {
    throw new ConvexError(
      `Too many event type resource links (max ${MAX_EVENT_TYPE_LINK_SCAN})`,
    );
  }
  const resourceIds = [
    ...new Set(resourceScan.rows.map((row) => row.resourceId)),
  ];
  const materialScan = await listEventTypeMaterialDocs(ctx, {
    eventTypeId: eventType._id,
  });
  if (materialScan.truncated) {
    throw new ConvexError(
      `Too many event type material links (max ${MAX_EVENT_TYPE_LINK_SCAN})`,
    );
  }
  const materialIds = [
    ...new Set(materialScan.rows.map((row) => row.materialId)),
  ];
  const images = resolvedFileDtos(
    await resolveFileRefsForStorageIds(ctx, eventType.imagesStorageIds ?? []),
  );
  const samples = resolvedFileDtos(
    await resolveFileRefsForStorageIds(ctx, eventType.sampleStorageIds ?? []),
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

/**
 * Create an event type with full validation (timezone, text/category/tags/
 * requirements bounds, duration/capacity, recurrence, price book active check,
 * form fields, file types, available days), unique org slug, gateway media
 * claims, moderation enqueue, and `eventType.created` audit.
 */
export async function createEventType(
  ctx: WriteCtx,
  args: CreateEventTypeArgs,
): Promise<{ eventTypeId: Id<"eventTypes"> }> {
  const organizationId = args.organizationId;
  // Zone-source decision (docs/contexts.md): recurrence/availability/weekday
  // semantics follow the event-type zone. An omitted/empty zone defaults to
  // the organization's zone instead of relying on caller luck; an explicitly
  // supplied zone is preserved (never forced to equal the org zone).
  const suppliedTimeZone = args.timeZone?.trim();
  let timeZone = suppliedTimeZone;
  if (!timeZone) {
    const org = await getOrganizationById(ctx, organizationId);
    if (!org) throw new ConvexError("Organization not found");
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
  if (!Number.isSafeInteger(args.durationMinutes) || args.durationMinutes < 1) {
    throw new ConvexError("durationMinutes must be a positive integer");
  }
  if (!Number.isSafeInteger(args.capacity) || args.capacity < 1) {
    throw new ConvexError("capacity must be a positive integer");
  }
  if (args.durationMinutes > MAX_EVENT_DURATION_MINUTES) {
    throw new ConvexError("durationMinutes must not exceed 31 days");
  }
  assertRecurrenceFields(args);
  if (args.priceBookId) {
    const book = await getPriceBookById(ctx, {
      organizationId,
      priceBookId: args.priceBookId,
    });
    if (!book) {
      throw new ConvexError("Price book not found in this organization");
    }
    if (book.status !== "active") {
      throw new ConvexError("Price book is archived");
    }
  }
  assertFormDefinition(args.formFields);
  const fileTypes =
    args.fileTypes !== undefined
      ? normalizeFileTypes(args.fileTypes)
      : undefined;
  const name = normalizeBoundedText(args.name, "name", maxEventNameLength());
  if (!name) throw new ConvexError("Event type name must not be empty");
  assertMaxLength(args.description, "description", maxEventDescriptionLength());
  const slug =
    slugifyGeneric(args.slug ?? name) || `event-${Date.now().toString(36)}`;
  const existing = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_slug", (q) =>
      q.eq("organizationId", organizationId).eq("slug", slug),
    )
    .first();
  if (existing) throw new ConvexError(`Event type slug already taken: ${slug}`);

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
  if (args.imageFileIds !== undefined) {
    const claimed =
      args.imageFileIds.length > 0
        ? await claimGatewayFileIds(ctx, {
            fileIds: args.imageFileIds,
            claimedByType: "eventType",
            claimedById: eventTypeId,
            actorProfileId: args.actorProfileId,
            actorIsPlatformAdmin: args.actorIsPlatformAdmin,
            organizationId,
          })
        : [];
    await ctx.db.patch("eventTypes", eventTypeId, {
      imagesStorageIds: claimed.map((file) => file.storageId),
    });
  }
  if (args.sampleFileIds !== undefined) {
    const claimed =
      args.sampleFileIds.length > 0
        ? await claimGatewayFileIds(ctx, {
            fileIds: args.sampleFileIds,
            claimedByType: "eventType",
            claimedById: eventTypeId,
            actorProfileId: args.actorProfileId,
            actorIsPlatformAdmin: args.actorIsPlatformAdmin,
            organizationId,
          })
        : [];
    await ctx.db.patch("eventTypes", eventTypeId, {
      sampleStorageIds: claimed.map((file) => file.storageId),
    });
  }
  await enqueueTargetModeration(ctx, {
    organizationId,
    targetType: "eventType",
    targetId: eventTypeId,
    texts: getEventTypeModerationTexts({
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

/**
 * Update an event type in place with exact field validation order, capacity
 * floor check against live future-occurrence seat holdings (bounded 1000-row
 * scan), timezone immutability after series creation, price book active/org
 * checks, gateway media claims, changed-text-only moderation re-enqueue,
 * future occurrence capacity sync + FIFO waitlist promotion, and
 * `eventType.updated` audit. No-op patches return without writing/auditing.
 */
export async function updateEventType(
  ctx: WriteCtx,
  args: UpdateEventTypeArgs,
): Promise<void> {
  const organizationId = args.organizationId;
  const eventType = await loadEventType(ctx, args.eventTypeId, organizationId);
  const patch: Partial<Doc<"eventTypes">> = {};
  if (args.name !== undefined) {
    const name = normalizeBoundedText(args.name, "name", maxEventNameLength());
    if (!name) throw new ConvexError("Event type name must not be empty");
    patch.name = name;
  }
  if (args.description !== undefined) {
    assertMaxLength(
      args.description,
      "description",
      maxEventDescriptionLength(),
    );
    patch.description = args.description;
  }
  if (args.timeZone !== undefined) {
    assertValidTimeZone(args.timeZone);
    if (args.timeZone !== eventType.timeZone) {
      const existingSeries = await ctx.db
        .query("eventSeries")
        .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
        .first();
      if (existingSeries) {
        throw new ConvexError(
          "timeZone cannot be changed after series have been created",
        );
      }
    }
    patch.timeZone = args.timeZone;
  }
  if (args.durationMinutes !== undefined) {
    if (
      !Number.isSafeInteger(args.durationMinutes) ||
      args.durationMinutes < 1 ||
      args.durationMinutes > MAX_EVENT_DURATION_MINUTES
    ) {
      throw new ConvexError(
        "durationMinutes must be a positive integer up to 31 days",
      );
    }
    // Applies to future series only; existing series keep their anchor duration.
    patch.durationMinutes = args.durationMinutes;
  }
  let capacityTargetOccurrences: Array<Doc<"occurrences">> = [];
  if (args.capacity !== undefined) {
    if (!Number.isSafeInteger(args.capacity) || args.capacity < 1) {
      throw new ConvexError("capacity must be a positive integer");
    }
    patch.capacity = args.capacity;
    const future = await ctx.db
      .query("occurrences")
      .withIndex("by_type_status_start", (q) =>
        q
          .eq("eventTypeId", eventType._id)
          .eq("status", "scheduled")
          .gte("startsAt", Date.now()),
      )
      .take(1001);
    if (future.length > 1000) {
      throw new ConvexError(
        "Too many future occurrences to update capacity safely",
      );
    }
    capacityTargetOccurrences = future;
    let maxSeated = 0;
    for (const occ of capacityTargetOccurrences) {
      const seated = await countSeatHolding(ctx, occ._id);
      if (seated > maxSeated) maxSeated = seated;
    }
    if (args.capacity < maxSeated) {
      throw new ConvexError(
        `capacity cannot be below current registrations (${maxSeated} seated)`,
      );
    }
  }
  if (args.visibility !== undefined) patch.visibility = args.visibility;
  if (args.category !== undefined) {
    patch.category = normalizeCategory(args.category);
  }
  if (args.tags !== undefined) {
    patch.tags = normalizeTags(args.tags);
  }
  if (args.registrationMode !== undefined) {
    patch.registrationMode = args.registrationMode;
  }
  if (args.formFields !== undefined) {
    assertFormDefinition(args.formFields);
    patch.formFields = args.formFields;
  }
  if (args.requirements !== undefined) {
    patch.requirements = normalizeRequirements(args.requirements);
  }
  if (args.fileTypes !== undefined) {
    patch.fileTypes = normalizeFileTypes(args.fileTypes);
  }
  if (args.availableDays !== undefined) {
    patch.availableDays = normalizeAvailableDays(args.availableDays);
  }
  if (args.availability !== undefined) {
    patch.availability = args.availability;
  }
  if (args.priceBookId !== undefined) {
    const book = await getPriceBookById(ctx, {
      organizationId,
      priceBookId: args.priceBookId,
    });
    if (!book) {
      throw new ConvexError("Price book not found in this organization");
    }
    if (book.status !== "active") {
      throw new ConvexError("Price book is archived");
    }
    patch.priceBookId = args.priceBookId;
  }
  if (args.imageFileIds !== undefined) {
    const claimed =
      args.imageFileIds.length > 0
        ? await claimGatewayFileIds(ctx, {
            fileIds: args.imageFileIds,
            claimedByType: "eventType",
            claimedById: eventType._id,
            actorProfileId: args.actorProfileId,
            actorIsPlatformAdmin: args.actorIsPlatformAdmin,
            organizationId,
          })
        : [];
    patch.imagesStorageIds = claimed.map((file) => file.storageId);
  }
  if (args.sampleFileIds !== undefined) {
    const claimed =
      args.sampleFileIds.length > 0
        ? await claimGatewayFileIds(ctx, {
            fileIds: args.sampleFileIds,
            claimedByType: "eventType",
            claimedById: eventType._id,
            actorProfileId: args.actorProfileId,
            actorIsPlatformAdmin: args.actorIsPlatformAdmin,
            organizationId,
          })
        : [];
    patch.sampleStorageIds = claimed.map((file) => file.storageId);
  }
  if (Object.keys(patch).length === 0) return;
  await ctx.db.patch("eventTypes", eventType._id, patch);
  const finalEventType = { ...eventType, ...patch };
  const oldTexts = getEventTypeModerationTexts(eventType);
  const newTexts = getEventTypeModerationTexts(finalEventType);
  if (!sameTextList(oldTexts, newTexts)) {
    await enqueueTargetModeration(ctx, {
      organizationId,
      targetType: "eventType",
      targetId: eventType._id,
      texts: newTexts,
    });
  }
  if (args.capacity !== undefined) {
    for (const occ of capacityTargetOccurrences) {
      await ctx.db.patch("occurrences", occ._id, { capacity: args.capacity });
    }
    // Freed seats go to the FIFO waitlist immediately, not to later registrants.
    for (const occ of capacityTargetOccurrences) {
      const fresh = await ctx.db.get("occurrences", occ._id);
      if (fresh) await recountAndPromote(ctx, fresh);
    }
  }
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.updated",
    targetType: "eventType",
    targetId: eventType._id,
    details: Object.keys(patch).join(","),
  });
}

/**
 * Archive an event type atomically: cancels every future scheduled occurrence
 * through the shared cancellation cascade first (payment/paid guards,
 * registrations, notifications, domain events, audit — any failure aborts the
 * whole mutation), then marks the event type archived, cancels active series,
 * and writes the `eventType.archived` audit row.
 */
export async function archiveEventType(
  ctx: WriteCtx,
  args: ArchiveEventTypeArgs,
): Promise<void> {
  const organizationId = args.organizationId;
  const eventType = await loadEventType(ctx, args.eventTypeId, organizationId);
  const futureOccurrences = assertBoundedRows(
    await ctx.db
      .query("occurrences")
      .withIndex("by_type_start", (q) =>
        q.eq("eventTypeId", eventType._id).gte("startsAt", Date.now()),
      )
      .take(MAX_ARCHIVE_OCCURRENCE_SCAN + 1),
    MAX_ARCHIVE_OCCURRENCE_SCAN,
    "Future occurrences for event type archive",
  );
  // Reuse full cancellation semantics (payment/paid guard, registrations,
  // occurrence patch, notifications, domain event, audit) for every future
  // scheduled occurrence before archiving; any failure throws before the
  // event type/series are mutated (atomic mutation rollback).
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
      .take(MAX_ARCHIVE_SERIES_SCAN + 1),
    MAX_ARCHIVE_SERIES_SCAN,
    "Event series for event type archive",
  );
  for (const series of seriesRows) {
    if (series.status === "active") {
      await ctx.db.patch("eventSeries", series._id, { status: "cancelled" });
    }
  }
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.archived",
    targetType: "eventType",
    targetId: eventType._id,
  });
}

/**
 * Replace an event type's linked catalog resources after validating every
 * resource exists and belongs to the organization. Deduplicated join rows are
 * inserted in input order; writes `eventType.resourcesUpdated` audit with the
 * raw input count.
 */
export async function setEventTypeResources(
  ctx: WriteCtx,
  args: SetEventTypeResourcesArgs,
): Promise<void> {
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  const distinctResourceIds = [...new Set(args.resourceIds)];
  if (distinctResourceIds.length > MAX_EVENT_TYPE_LINK_SCAN) {
    throw new ConvexError(
      `resourceIds must contain at most ${MAX_EVENT_TYPE_LINK_SCAN} distinct ids`,
    );
  }
  for (const resourceId of args.resourceIds) {
    const resource = await getResourceById(ctx, {
      organizationId: args.organizationId,
      resourceId,
    });
    if (!resource) {
      throw new ConvexError("Resource not found in this organization");
    }
  }
  const existing = assertBoundedRows(
    await ctx.db
      .query("eventTypeResources")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .take(MAX_EVENT_TYPE_LINK_SCAN + 1),
    MAX_EVENT_TYPE_LINK_SCAN,
    "Event type resource links",
  );
  for (const row of existing) {
    await ctx.db.delete("eventTypeResources", row._id);
  }
  for (const resourceId of distinctResourceIds) {
    await ctx.db.insert("eventTypeResources", {
      eventTypeId: eventType._id,
      resourceId,
    });
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.resourcesUpdated",
    targetType: "eventType",
    targetId: eventType._id,
    details: `resources=${args.resourceIds.length}`,
  });
}

/**
 * Replace an event type's linked catalog materials after validating every
 * material exists and belongs to the organization. Deduplicated join rows are
 * inserted in input order; writes `eventType.materialsUpdated` audit with the
 * raw input count.
 */
export async function setEventTypeMaterials(
  ctx: WriteCtx,
  args: SetEventTypeMaterialsArgs,
): Promise<void> {
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  const distinctMaterialIds = [...new Set(args.materialIds)];
  if (distinctMaterialIds.length > MAX_EVENT_TYPE_LINK_SCAN) {
    throw new ConvexError(
      `materialIds must contain at most ${MAX_EVENT_TYPE_LINK_SCAN} distinct ids`,
    );
  }
  for (const materialId of args.materialIds) {
    const material = await getMaterialById(ctx, {
      organizationId: args.organizationId,
      materialId,
    });
    if (!material) {
      throw new ConvexError("Material not found in this organization");
    }
  }
  const existing = assertBoundedRows(
    await ctx.db
      .query("eventTypeMaterials")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .take(MAX_EVENT_TYPE_LINK_SCAN + 1),
    MAX_EVENT_TYPE_LINK_SCAN,
    "Event type material links",
  );
  for (const row of existing) {
    await ctx.db.delete("eventTypeMaterials", row._id);
  }
  for (const materialId of distinctMaterialIds) {
    await ctx.db.insert("eventTypeMaterials", {
      eventTypeId: eventType._id,
      materialId,
    });
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.materialsUpdated",
    targetType: "eventType",
    targetId: eventType._id,
    details: `materials=${args.materialIds.length}`,
  });
}
