// Calendar read-model domain service: owns DTO projection for the calendar
// frame (visible services + staff-only resource metadata) and calendar items
// (services tab bookings and available workshop placeholders; resources tab
// booking lines and workshop resource placeholders with redacted non-owner
// slots). Convex endpoints in ../booking.ts stay thin authz/validator wrappers
// over these functions; other domains should call the exported read helpers
// instead of duplicating calendar queries.
//
// Privacy follows the legacy role model mapped onto org roles: staff tier
// (owner/admin/staff or platform.admin inside an active membership) sees all
// bookings on both tabs and the resource frame; members see their own booking
// details and other members' resource slots redacted to an opaque synthetic id
// and occupied window. Moderation gates use the shared fail-closed
// `isModerationVisible` predicate (only `clean` is visible to non-staff).
//
// Bounded scans surface explicit top-level truncation flags without crashing:
// frame queries scan at most 500 services/resources (and a 500-row price-book
// page per service, whose overflow also surfaces in `truncated`); calendar
// booking queries return `{ items, truncated }` where every item stays an
// exact 9-key allowlisted DTO, candidate scans are bounded to 1000 rows (500
// lines per booking), ineligible (cancelled/rejected/invisible) bookings are
// skipped before filling the in-memory candidate map, and any raw index scan
// overrun or 1000-item output cap (including staff workshop placeholders) sets
// `truncated: true` — even when `items` is empty `[]`.
// Read-model caches are per-call only and keep org-scoped negative entries.
//
// Boundary routing: cross-domain reads go through the owning domain service
// APIs (events service for event types/occurrences, bookings service for
// bookings/booking lines, catalog service for resources/price items, identity
// service for profile display names); this read model performs no direct table
// access.
import { ConvexError } from "convex/values";
import type { OrgRole } from "../../../shared/policy";
import { MAX_WINDOW_DURATION_MS, MS_PER_DAY } from "../../../shared/primitives";
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import {
  getBookingById,
  listBookingDocsByOccurrence,
  listBookingLineDocsByBooking,
  listBookingLineDocsByOrgWindow,
} from "../../bookings/service";
import {
  listPriceBookRowsPage,
  listResourceDocsPage,
} from "../../catalog/service";
import {
  getEventTypeById,
  getEventTypeBySlugRaw,
  getOccurrenceById,
  listEventTypeDocsForOrgByStatus,
  listOccurrenceDocsByOrgWindow,
} from "../../events/service";
import { getProfileDisplayName } from "../../identity/service";
import {
  type DisplayLegacyRole,
  displayLegacyRoleFor,
} from "../../lib/displayRole";
import { compareByCreationAsc, compareStrings } from "../../lib/invariants";
import { isModerationVisible } from "../../lib/moderationState";

const MAX_RANGE_MS = 366 * MS_PER_DAY;
const LOOKBACK_MS = MAX_WINDOW_DURATION_MS;
const MAX_CANDIDATE_ROWS = 1_000;
const MAX_BOOKING_LINES = 500;
const MAX_FRAME_SERVICES = 500;
/**
 * Mirrors the catalog provider `listResourceDocsPage` 500-row page cap with
 * exact `+1` look-ahead so 500 resources returns `truncated: false` and 501
 * resources returns `truncated: true`.
 */
const MAX_FRAME_RESOURCES = 500;
/**
 * Mirrors the catalog provider `listPriceBookRowsPage` 500-row page cap used
 * to derive a service's category from its first price-book row. Overflow is
 * reported through the frame `truncated` flag instead of throwing.
 */
const MAX_FRAME_PRICE_BOOK_ROWS = 500;

type ReadCtx = Pick<QueryCtx, "db">;

/** Calendar tab selector accepted by `getCalendarBookingsForViewer`. */
export type CalendarTab = "services" | "resources";

/** Display-only legacy role compatibility value for the calendar frame. */
export type CalendarFrameRole = DisplayLegacyRole;

export type CalendarServiceCategoryType = "WORKSHOP" | "FABRICATION";
export type CalendarFrameServiceStatus = "Available" | "Unavailable";
export type CalendarFrameResourceStatus =
  "Available" | "Unavailable" | "Under Maintenance";

/** Allowlisted service row in the calendar frame. */
export interface CalendarFrameServiceDto {
  _id: Id<"eventTypes">;
  name: string;
  slug: string;
  status: CalendarFrameServiceStatus;
  serviceCategoryType: CalendarServiceCategoryType;
}

/** Allowlisted staff-only resource row in the calendar frame. */
export interface CalendarFrameResourceDto {
  _id: Id<"catalogResources">;
  name: string;
  category: string;
  description: string;
  status: CalendarFrameResourceStatus;
}

/**
 * Calendar frame payload: display role, services, staff-only resources, and
 * the organization's IANA `timeZone` so clients compute day/week bounds in
 * the org zone instead of the browser's. `truncated` is true when the
 * bounded 500-row service or resource scan cap was reached so the frame
 * never silently drops rows.
 */
export interface CalendarFrameDto {
  role: CalendarFrameRole;
  timeZone: string;
  services: Array<CalendarFrameServiceDto>;
  resources: Array<CalendarFrameResourceDto>;
  truncated: boolean;
}

/** Allowlisted 9-key calendar item (booking row, redacted slot, or placeholder). */
export interface CalendarBookingItemDto {
  _id: string;
  startTime: number;
  endTime: number;
  projectId: Id<"bookings"> | null;
  projectAlias: string;
  projectStatus: string;
  clientName: string;
  serviceId: Id<"eventTypes"> | null;
  resourceId: Id<"catalogResources"> | null;
}

/**
 * Response envelope returned by `getCalendarBookingsForViewer`: sorted 9-key
 * items plus a response-level `truncated` flag that stays honest even when
 * every scanned candidate was filtered out (`{ items: [], truncated: true }`).
 */
export interface CalendarBookingsResult {
  items: Array<CalendarBookingItemDto>;
  truncated: boolean;
}

/** Arguments for `getCalendarFrameForViewer`. */
export interface GetCalendarFrameArgs {
  organizationId: Id<"organizations">;
  /** IANA zone of the organization document (already loaded by the wrapper). */
  organizationTimeZone: string;
  /** Actor org role used only for the display compatibility mapping. */
  viewerOrgRole: OrgRole | null;
  /** Actor profile privileges used only for display role derivation. */
  viewerPrivileges?: ReadonlyArray<string>;
  /** Staff tier decision from authz/policy (`actorIsStaffTier`). */
  viewerIsStaff: boolean;
}

/** Arguments for `getCalendarBookingsForViewer`. */
export interface GetCalendarBookingsArgs {
  organizationId: Id<"organizations">;
  viewerProfileId: Id<"userProfile">;
  /** Staff tier decision from authz/policy (`actorIsStaffTier`). */
  viewerIsStaff: boolean;
  startTime: number;
  endTime: number;
  tab: CalendarTab;
}

/** Member-visible event types: active, non-private, moderation-visible. */
function isMemberVisibleEventType(
  eventType: Doc<"eventTypes"> | null,
): boolean {
  if (!eventType) return false;
  return (
    eventType.status === "active" &&
    eventType.visibility !== "private" &&
    isModerationVisible(eventType.moderationStatus)
  );
}

/** Member-visible bookings must have completed moderation cleanly. */
function isMemberVisibleBooking(booking: Doc<"bookings">): boolean {
  return isModerationVisible(booking.moderationStatus);
}

/**
 * Pre-filter ineligible bookings (cancelled/rejected, or hidden/foreign for
 * non-staff viewers) before inserting into the bounded in-memory candidate
 * map so already-scanned invisible rows cannot crowd out or trip the cap.
 */
function isServiceTabCandidateEligible(
  booking: Doc<"bookings">,
  actorProfileId: Id<"userProfile">,
  staffTier: boolean,
): boolean {
  if (booking.status === "cancelled" || booking.status === "rejected") {
    return false;
  }
  if (!staffTier) {
    if (booking.participantProfileId !== actorProfileId) return false;
    if (!isMemberVisibleBooking(booking)) return false;
  }
  return true;
}

function compareNameThenCreation(
  a: { name: string; _creationTime: number; _id: string },
  b: { name: string; _creationTime: number; _id: string },
): number {
  return (
    compareStrings(a.name.toLowerCase(), b.name.toLowerCase()) ||
    compareByCreationAsc(a, b)
  );
}

function compareCalendarItems(
  a: CalendarBookingItemDto,
  b: CalendarBookingItemDto,
): number {
  if (a.startTime !== b.startTime) return a.startTime - b.startTime;
  if (a._id < b._id) return -1;
  if (a._id > b._id) return 1;
  return 0;
}

function assertCalendarRange(startTime: number, endTime: number): void {
  if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime)) {
    throw new ConvexError(
      "startTime and endTime must be finite safe integer timestamps",
    );
  }
  if (endTime <= startTime) {
    throw new ConvexError("endTime must be after startTime");
  }
  if (endTime - startTime > MAX_RANGE_MS) {
    throw new ConvexError("Calendar range must not exceed 366 days");
  }
}

function resourceStatusLabel(
  status: Doc<"catalogResources">["status"],
): CalendarFrameResourceStatus {
  if (status === "available") return "Available";
  if (status === "unavailable") return "Unavailable";
  return "Under Maintenance";
}

function serviceAvailabilityLabel(
  availability: Doc<"eventTypes">["availability"],
): CalendarFrameServiceStatus {
  return availability === "unavailable" ? "Unavailable" : "Available";
}

function availableSlotLabel(remaining: number): string {
  if (remaining <= 0) return "Full";
  return `${remaining} slot${remaining === 1 ? "" : "s"} available`;
}

// Allowlist DTO builders: every response row is projected field-by-field;
// raw table documents are never spread into returned objects.
function buildCalendarFrameServiceDto(
  eventType: Doc<"eventTypes">,
  serviceCategoryType: CalendarServiceCategoryType,
): CalendarFrameServiceDto {
  return {
    _id: eventType._id,
    name: eventType.name,
    slug: eventType.slug,
    status: serviceAvailabilityLabel(eventType.availability),
    serviceCategoryType,
  };
}

function buildCalendarFrameResourceDto(
  resource: Doc<"catalogResources">,
): CalendarFrameResourceDto {
  return {
    _id: resource._id,
    name: resource.name,
    category: resource.category,
    description: resource.description,
    status: resourceStatusLabel(resource.status),
  };
}

type PriceBookCategoryCacheEntry = {
  kind: CalendarServiceCategoryType | null;
  truncated: boolean;
};

/**
 * Append one output item under the shared item cap. When output would exceed
 * `MAX_CANDIDATE_ROWS`, marks `truncationState.truncated = true` and preserves
 * the partial items instead of crashing the calendar view.
 */
function pushCalendarItem(
  items: Array<CalendarBookingItemDto>,
  item: CalendarBookingItemDto,
  truncationState: { truncated: boolean },
): boolean {
  if (items.length >= MAX_CANDIDATE_ROWS) {
    truncationState.truncated = true;
    return false;
  }
  items.push(item);
  return true;
}

async function serviceCategoryTypeFor(
  ctx: ReadCtx,
  cache: Map<Id<"priceBooks">, PriceBookCategoryCacheEntry>,
  eventType: Doc<"eventTypes">,
  priceBookTruncation: { truncated: boolean },
): Promise<CalendarServiceCategoryType> {
  const priceBookId = eventType.priceBookId;
  if (!priceBookId) return "WORKSHOP";
  let entry = cache.get(priceBookId);
  if (entry === undefined) {
    const scan = await listPriceBookRowsPage(
      ctx,
      priceBookId,
      MAX_FRAME_PRICE_BOOK_ROWS,
    );
    const rawKind = scan.rows[0]?.kind ?? null;
    const kind =
      rawKind === "time"
        ? "FABRICATION"
        : rawKind === "flat"
          ? "WORKSHOP"
          : null;
    entry = { kind, truncated: scan.truncated };
    cache.set(priceBookId, entry);
  }
  if (entry.truncated) {
    priceBookTruncation.truncated = true;
  }
  if (entry.kind === "FABRICATION") return "FABRICATION";
  return "WORKSHOP";
}

type CalendarCaches = {
  bookings: Map<Id<"bookings">, Doc<"bookings"> | null>;
  occurrences: Map<Id<"occurrences">, Doc<"occurrences"> | null>;
  eventTypes: Map<Id<"eventTypes">, Doc<"eventTypes"> | null>;
  profiles: Map<Id<"userProfile">, string>;
  linesByBooking: Map<Id<"bookings">, Array<Doc<"bookingLines">>>;
};

function createCalendarCaches(): CalendarCaches {
  return {
    bookings: new Map(),
    occurrences: new Map(),
    eventTypes: new Map(),
    profiles: new Map(),
    linesByBooking: new Map(),
  };
}

async function cachedLookup<TKey, TValue>(
  cache: Map<TKey, TValue>,
  key: TKey,
  loader: () => Promise<TValue>,
): Promise<TValue> {
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const value = await loader();
  cache.set(key, value);
  return value;
}

async function getBookingCached(
  ctx: ReadCtx,
  cache: CalendarCaches,
  bookingId: Id<"bookings">,
  organizationId: Id<"organizations">,
): Promise<Doc<"bookings"> | null> {
  return await cachedLookup(cache.bookings, bookingId, () =>
    getBookingById(ctx, {
      bookingId,
      organizationId,
    }),
  );
}

async function getOccurrenceCached(
  ctx: ReadCtx,
  cache: CalendarCaches,
  occurrenceId: Id<"occurrences">,
  organizationId: Id<"organizations">,
): Promise<Doc<"occurrences"> | null> {
  return await cachedLookup(cache.occurrences, occurrenceId, () =>
    getOccurrenceById(ctx, {
      occurrenceId,
      organizationId,
    }),
  );
}

async function getEventTypeCached(
  ctx: ReadCtx,
  cache: CalendarCaches,
  eventTypeId: Id<"eventTypes">,
  organizationId: Id<"organizations">,
): Promise<Doc<"eventTypes"> | null> {
  return await cachedLookup(cache.eventTypes, eventTypeId, () =>
    getEventTypeById(ctx, {
      eventTypeId,
      organizationId,
    }),
  );
}

async function getBookingLinesCached(
  ctx: ReadCtx,
  cache: CalendarCaches,
  bookingId: Id<"bookings">,
  organizationId: Id<"organizations">,
  truncationState: { truncated: boolean },
): Promise<Array<Doc<"bookingLines">>> {
  const cached = cache.linesByBooking.get(bookingId);
  if (cached) return cached;
  const scan = await listBookingLineDocsByBooking(ctx, {
    bookingId,
    organizationId,
    limit: MAX_BOOKING_LINES,
  });
  if (scan.truncated) {
    truncationState.truncated = true;
  }
  cache.linesByBooking.set(bookingId, scan.rows);
  return scan.rows;
}

async function getClientNameCached(
  ctx: ReadCtx,
  cache: CalendarCaches,
  profileId: Id<"userProfile">,
): Promise<string> {
  const cached = cache.profiles.get(profileId);
  if (cached !== undefined) return cached;
  const name = await getProfileDisplayName(ctx, profileId, "Unknown Client");
  cache.profiles.set(profileId, name);
  return name;
}

/**
 * Resolve a service id from the first line's `itemId` slug for legacy
 * bookings created before eventTypeId was stored on the booking row.
 */
async function resolveLegacyServiceIdBySlug(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  slug: string,
): Promise<Id<"eventTypes"> | null> {
  const bySlug = await getEventTypeBySlugRaw(ctx, { organizationId, slug });
  return bySlug?._id ?? null;
}

interface ServiceCalendarCandidate {
  booking: Doc<"bookings">;
  occurrence: Doc<"occurrences"> | null;
}

interface ServiceCalendarCollection {
  caches: CalendarCaches;
  truncationState: { truncated: boolean };
  overlappingOccurrences: Array<Doc<"occurrences">>;
  candidates: Array<ServiceCalendarCandidate>;
}

async function pushAvailableWorkshopPlaceholders(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    rangeStart: number;
    rangeEnd: number;
    now: number;
    occurrences: ReadonlyArray<Doc<"occurrences">>;
    caches: CalendarCaches;
    items: Array<CalendarBookingItemDto>;
    truncationState: { truncated: boolean };
    includeResources: boolean;
  },
): Promise<void> {
  for (const occurrence of args.occurrences) {
    if (occurrence.organizationId !== args.organizationId) continue;
    if (occurrence.status !== "scheduled") continue;
    if (
      occurrence.startsAt < args.rangeStart ||
      occurrence.startsAt >= args.rangeEnd
    ) {
      continue;
    }
    if (occurrence.startsAt < args.now) continue;
    const eventType = await getEventTypeCached(
      ctx,
      args.caches,
      occurrence.eventTypeId,
      args.organizationId,
    );
    if (!eventType) continue;
    const remaining = Math.max(
      0,
      occurrence.capacity - occurrence.registeredCount,
    );
    const label = availableSlotLabel(remaining);
    const resourceIds: ReadonlyArray<Id<"catalogResources"> | null> =
      args.includeResources ? [...new Set(occurrence.resourceIds)] : [null];
    for (const resourceId of resourceIds) {
      const itemId =
        resourceId === null
          ? `available-ws-${occurrence._id}`
          : `available-ws-${occurrence._id}-${resourceId}`;
      if (
        !pushCalendarItem(
          args.items,
          {
            _id: itemId,
            startTime: occurrence.startsAt,
            endTime: occurrence.endsAt,
            projectId: null,
            projectAlias: eventType.name,
            projectStatus: "approved",
            clientName: label,
            serviceId: occurrence.eventTypeId,
            resourceId,
          },
          args.truncationState,
        )
      ) {
        return;
      }
    }
  }
}

async function collectServiceCalendarCandidates(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile">,
  staffTier: boolean,
  rangeStart: number,
  rangeEnd: number,
): Promise<ServiceCalendarCollection> {
  const scanStart = rangeStart - LOOKBACK_MS;
  const caches = createCalendarCaches();
  const truncationState = { truncated: false };

  const occurrenceScan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId,
    rangeStart: scanStart,
    rangeEndExclusive: rangeEnd,
    limit: MAX_CANDIDATE_ROWS,
  });
  if (occurrenceScan.truncated) {
    truncationState.truncated = true;
  }
  const occurrenceRows = occurrenceScan.rows;
  for (const occurrence of occurrenceRows) {
    caches.occurrences.set(occurrence._id, occurrence);
  }
  const overlappingOccurrences = occurrenceRows.filter(
    (occurrence) =>
      occurrence.organizationId === organizationId &&
      occurrence.startsAt < rangeEnd &&
      occurrence.endsAt > rangeStart,
  );

  const candidates = new Map<Id<"bookings">, ServiceCalendarCandidate>();
  let candidateCapHit = false;
  for (const occurrence of overlappingOccurrences) {
    if (candidateCapHit) break;
    const bookingScan = await listBookingDocsByOccurrence(ctx, {
      occurrenceId: occurrence._id,
      organizationId,
      limit: MAX_CANDIDATE_ROWS,
    });
    if (bookingScan.truncated) {
      truncationState.truncated = true;
    }
    for (const booking of bookingScan.rows) {
      if (booking.organizationId !== organizationId) continue;
      caches.bookings.set(booking._id, booking);
      if (!isServiceTabCandidateEligible(booking, actorProfileId, staffTier)) {
        continue;
      }
      if (!candidates.has(booking._id)) {
        if (candidates.size >= MAX_CANDIDATE_ROWS) {
          truncationState.truncated = true;
          candidateCapHit = true;
          break;
        }
        candidates.set(booking._id, { booking, occurrence });
      }
    }
  }

  const lineScan = await listBookingLineDocsByOrgWindow(ctx, {
    organizationId,
    rangeStart: scanStart,
    rangeEndExclusive: rangeEnd,
    limit: MAX_CANDIDATE_ROWS,
  });
  if (lineScan.truncated) {
    truncationState.truncated = true;
  }
  if (!candidateCapHit) {
    for (const line of lineScan.rows) {
      if (line.organizationId !== organizationId) continue;
      if (!(line.startsAt < rangeEnd && line.endsAt > rangeStart)) continue;
      const booking = await getBookingCached(
        ctx,
        caches,
        line.bookingId,
        organizationId,
      );
      if (!booking) continue;
      if (!isServiceTabCandidateEligible(booking, actorProfileId, staffTier)) {
        continue;
      }
      if (!candidates.has(booking._id)) {
        if (candidates.size >= MAX_CANDIDATE_ROWS) {
          truncationState.truncated = true;
          break;
        }
        candidates.set(booking._id, { booking, occurrence: null });
      }
    }
  }
  return {
    caches,
    truncationState,
    overlappingOccurrences,
    candidates: [...candidates.values()],
  };
}

async function loadServiceCalendarBookings(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile">,
  staffTier: boolean,
  rangeStart: number,
  rangeEnd: number,
): Promise<CalendarBookingsResult> {
  const now = Date.now();
  const collection = await collectServiceCalendarCandidates(
    ctx,
    organizationId,
    actorProfileId,
    staffTier,
    rangeStart,
    rangeEnd,
  );
  const { caches, truncationState, overlappingOccurrences, candidates } =
    collection;
  const items: Array<CalendarBookingItemDto> = [];
  for (const candidate of candidates) {
    const booking = candidate.booking;
    if (!isServiceTabCandidateEligible(booking, actorProfileId, staffTier)) {
      continue;
    }

    let occurrence = candidate.occurrence;
    if (booking.occurrenceId) {
      const resolved = await getOccurrenceCached(
        ctx,
        caches,
        booking.occurrenceId,
        organizationId,
      );
      if (resolved) occurrence = resolved;
    }
    let startTime: number;
    let endTime: number;
    let serviceId: Id<"eventTypes"> | null =
      booking.eventTypeId ?? occurrence?.eventTypeId ?? null;
    if (occurrence) {
      startTime = occurrence.startsAt;
      endTime = occurrence.endsAt;
    } else {
      const lines = await getBookingLinesCached(
        ctx,
        caches,
        booking._id,
        organizationId,
        truncationState,
      );
      const first = lines[0];
      if (!first) continue;
      startTime = first.startsAt;
      endTime = first.endsAt;
      for (const line of lines) {
        if (line.startsAt < startTime) startTime = line.startsAt;
        if (line.endsAt > endTime) endTime = line.endsAt;
      }
      if (endTime <= startTime) continue;
      if (!serviceId) {
        // Legacy bookings may carry no eventTypeId; the first line's
        // itemId is the service slug used at creation time.
        serviceId = await resolveLegacyServiceIdBySlug(
          ctx,
          organizationId,
          first.itemId,
        );
      }
    }
    if (!(startTime < rangeEnd && endTime > rangeStart)) continue;
    if (!serviceId) continue;
    if (!staffTier) {
      const eventType = await getEventTypeCached(
        ctx,
        caches,
        serviceId,
        organizationId,
      );
      if (!isMemberVisibleEventType(eventType)) {
        continue;
      }
    }
    const clientName = await getClientNameCached(
      ctx,
      caches,
      booking.participantProfileId,
    );
    if (
      !pushCalendarItem(
        items,
        {
          _id: booking._id,
          startTime,
          endTime,
          projectId: booking._id,
          projectAlias: booking.title,
          projectStatus: booking.status,
          clientName,
          serviceId,
          resourceId: null,
        },
        truncationState,
      )
    ) {
      break;
    }
  }

  if (staffTier) {
    await pushAvailableWorkshopPlaceholders(ctx, {
      organizationId,
      rangeStart,
      rangeEnd,
      now,
      occurrences: overlappingOccurrences,
      caches,
      items,
      truncationState,
      includeResources: false,
    });
  }

  items.sort(compareCalendarItems);
  return {
    items,
    truncated: truncationState.truncated,
  };
}

interface ResourceCalendarCandidate {
  line: Doc<"bookingLines">;
  booking: Doc<"bookings">;
  serviceId: Id<"eventTypes">;
  resourceId: Id<"catalogResources">;
}

interface ResourceCalendarCollection {
  caches: CalendarCaches;
  truncationState: { truncated: boolean };
  candidates: Array<ResourceCalendarCandidate>;
  occurrenceRows: Array<Doc<"occurrences">> | null;
}

async function collectResourceCalendarCandidates(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  staffTier: boolean,
  rangeStart: number,
  rangeEnd: number,
): Promise<ResourceCalendarCollection> {
  const scanStart = rangeStart - LOOKBACK_MS;
  const caches = createCalendarCaches();
  const truncationState = { truncated: false };
  const candidates: Array<ResourceCalendarCandidate> = [];

  const lineScan = await listBookingLineDocsByOrgWindow(ctx, {
    organizationId,
    rangeStart: scanStart,
    rangeEndExclusive: rangeEnd,
    limit: MAX_CANDIDATE_ROWS,
  });
  if (lineScan.truncated) {
    truncationState.truncated = true;
  }
  for (const line of lineScan.rows) {
    if (line.organizationId !== organizationId) continue;
    const resourceId = line.resourceId;
    if (!resourceId) continue;
    if (!(line.startsAt < rangeEnd && line.endsAt > rangeStart)) continue;
    const booking = await getBookingCached(
      ctx,
      caches,
      line.bookingId,
      organizationId,
    );
    if (!booking) continue;
    if (booking.status === "cancelled" || booking.status === "rejected") {
      continue;
    }
    if (!staffTier && !isMemberVisibleBooking(booking)) {
      continue;
    }
    let occurrence: Doc<"occurrences"> | null = null;
    if (booking.occurrenceId) {
      occurrence = await getOccurrenceCached(
        ctx,
        caches,
        booking.occurrenceId,
        organizationId,
      );
    }
    let serviceId: Id<"eventTypes"> | null =
      booking.eventTypeId ?? occurrence?.eventTypeId ?? null;
    if (!serviceId) {
      serviceId = await resolveLegacyServiceIdBySlug(
        ctx,
        organizationId,
        line.itemId,
      );
    }
    if (!serviceId) continue;
    if (!staffTier) {
      const eventType = await getEventTypeCached(
        ctx,
        caches,
        serviceId,
        organizationId,
      );
      if (!isMemberVisibleEventType(eventType)) {
        continue;
      }
    }
    candidates.push({ line, booking, serviceId, resourceId });
  }

  let occurrenceRows: Array<Doc<"occurrences">> | null = null;
  if (staffTier) {
    const occurrenceScan = await listOccurrenceDocsByOrgWindow(ctx, {
      organizationId,
      rangeStart: scanStart,
      rangeEndExclusive: rangeEnd,
      limit: MAX_CANDIDATE_ROWS,
    });
    if (occurrenceScan.truncated) {
      truncationState.truncated = true;
    }
    occurrenceRows = occurrenceScan.rows;
  }
  return { caches, truncationState, candidates, occurrenceRows };
}

async function loadResourceCalendarBookings(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile">,
  staffTier: boolean,
  rangeStart: number,
  rangeEnd: number,
): Promise<CalendarBookingsResult> {
  const now = Date.now();
  const collection = await collectResourceCalendarCandidates(
    ctx,
    organizationId,
    staffTier,
    rangeStart,
    rangeEnd,
  );
  const { caches, truncationState, candidates, occurrenceRows } = collection;
  const items: Array<CalendarBookingItemDto> = [];
  let redactedIndex = 0;

  for (const candidate of candidates) {
    const { line, booking, serviceId, resourceId } = candidate;
    const canSeeDetails =
      staffTier || booking.participantProfileId === actorProfileId;
    if (canSeeDetails) {
      const clientName = await getClientNameCached(
        ctx,
        caches,
        booking.participantProfileId,
      );
      if (
        !pushCalendarItem(
          items,
          {
            _id: line._id,
            startTime: line.startsAt,
            endTime: line.endsAt,
            projectId: booking._id,
            projectAlias: booking.title,
            projectStatus: booking.status,
            clientName,
            serviceId,
            resourceId,
          },
          truncationState,
        )
      ) {
        break;
      }
    } else {
      // Redacted slot: expose only an opaque synthetic id, the booked time
      // window, and the resource occupied — never service, client, booking,
      // status, or raw line ids.
      if (
        !pushCalendarItem(
          items,
          {
            _id: `reserved-slot-${redactedIndex++}`,
            startTime: line.startsAt,
            endTime: line.endsAt,
            projectId: null,
            projectAlias: "Reserved Slot",
            projectStatus: "pending",
            clientName: "Reserved Slot",
            serviceId: null,
            resourceId,
          },
          truncationState,
        )
      ) {
        break;
      }
    }
  }

  if (staffTier && occurrenceRows !== null) {
    await pushAvailableWorkshopPlaceholders(ctx, {
      organizationId,
      rangeStart,
      rangeEnd,
      now,
      occurrences: occurrenceRows,
      caches,
      items,
      truncationState,
      includeResources: true,
    });
  }

  items.sort(compareCalendarItems);
  return {
    items,
    truncated: truncationState.truncated,
  };
}

/**
 * Project the org-scoped calendar frame for an authorized viewer: active
 * services sorted by lowercased name/creation/id (non-staff only public or
 * unlisted moderation-clean rows; staff see every active row), service
 * category derived from the first price-book item kind, and staff-only
 * resource rows sorted the same way with legacy availability labels. Sets
 * `truncated: true` when the bounded 500-row service, resource, or
 * price-book scan cap is reached (price-book overflow is reported via this
 * flag rather than throwing). The organization's IANA zone
 * (`organizationTimeZone`, supplied by the wrapper from the already-loaded
 * organization document) is returned as `timeZone` for client-side bounds.
 * Display role comes from
 * `displayLegacyRoleFor` only and is never used for authz.
 */
export async function getCalendarFrameForViewer(
  ctx: ReadCtx,
  args: GetCalendarFrameArgs,
): Promise<CalendarFrameDto> {
  const organizationId = args.organizationId;
  const role = displayLegacyRoleFor(args.viewerOrgRole, args.viewerPrivileges);
  const staffTier = args.viewerIsStaff;

  const eventTypeScan = await listEventTypeDocsForOrgByStatus(ctx, {
    organizationId,
    status: "active",
    limit: MAX_FRAME_SERVICES,
  });
  let truncated = eventTypeScan.truncated;
  const eventTypes = eventTypeScan.rows;
  const sortedEventTypes = [...eventTypes].sort(compareNameThenCreation);
  const categoryCache = new Map<
    Id<"priceBooks">,
    PriceBookCategoryCacheEntry
  >();
  const priceBookTruncation = { truncated: false };
  const services: Array<CalendarFrameServiceDto> = [];
  for (const eventType of sortedEventTypes) {
    if (eventType.organizationId !== organizationId) continue;
    if (!staffTier && !isMemberVisibleEventType(eventType)) {
      continue;
    }
    services.push(
      buildCalendarFrameServiceDto(
        eventType,
        await serviceCategoryTypeFor(
          ctx,
          categoryCache,
          eventType,
          priceBookTruncation,
        ),
      ),
    );
  }
  if (priceBookTruncation.truncated) {
    truncated = true;
  }

  let resources: Array<CalendarFrameResourceDto> = [];
  if (staffTier) {
    const resourceScan = await listResourceDocsPage(ctx, {
      organizationId,
      limit: MAX_FRAME_RESOURCES,
    });
    if (resourceScan.truncated) {
      truncated = true;
    }
    resources = [...resourceScan.rows]
      .filter((resource) => resource.organizationId === organizationId)
      .sort(compareNameThenCreation)
      .map(buildCalendarFrameResourceDto);
  }

  return {
    role,
    timeZone: args.organizationTimeZone,
    services,
    resources,
    truncated,
  };
}

/**
 * Project bounded calendar items for an authorized viewer inside an explicit
 * `{ items, truncated }` envelope. Validates the requested range (finite safe
 * integers, end after start, at most 366 days) before scanning. The services
 * tab scans occurrences + bookings + booking lines within the 31-day lookback
 * window (pre-filtering cancelled/rejected/invisible bookings before filling
 * the in-memory candidate map) and includes staff-only available workshop
 * placeholders; the resources tab scans resource-bearing booking lines and
 * staff-only workshop resource placeholders, redacting non-owner member slots
 * to opaque synthetic ids. Both tabs enforce bounded candidate, line, and
 * output caps (`MAX_CANDIDATE_ROWS`/`MAX_BOOKING_LINES`) with honest
 * scan-cap semantics: any underlying `+1` index scan cap or 1000-item output
 * cap sets `truncated: true` on the response envelope — even when `items` is
 * empty `[]` after filtering — while every entry in `items` remains a strict
 * 9-key allowlisted DTO sorted by `startTime` then `_id`.
 */
export async function getCalendarBookingsForViewer(
  ctx: ReadCtx,
  args: GetCalendarBookingsArgs,
): Promise<CalendarBookingsResult> {
  assertCalendarRange(args.startTime, args.endTime);
  if (args.tab === "services") {
    return await loadServiceCalendarBookings(
      ctx,
      args.organizationId,
      args.viewerProfileId,
      args.viewerIsStaff,
      args.startTime,
      args.endTime,
    );
  }
  return await loadResourceCalendarBookings(
    ctx,
    args.organizationId,
    args.viewerProfileId,
    args.viewerIsStaff,
    args.startTime,
    args.endTime,
  );
}
