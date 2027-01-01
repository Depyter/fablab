// Calendar read model: projects the calendar frame (visible services + staff
// resource metadata) and calendar items (services tab bookings/available
// placeholders, resources tab lines/placeholders with redacted non-owner slots).
// All reads route through owning service barrels (no direct table access);
// bounded scans surface honest `truncated` envelopes and every item is a strict
// 9-key allowlisted DTO.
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
  listResourceDocsWindow,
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
const MAX_FRAME_RESOURCES = 500;
const MAX_FRAME_PRICE_BOOK_ROWS = 500;
type ReadCtx = Pick<QueryCtx, "db">;
type TruncationState = { truncated: boolean };
export type CalendarTab = "services" | "resources";
export type CalendarFrameRole = DisplayLegacyRole;
export type CalendarServiceCategoryType = "WORKSHOP" | "FABRICATION";
export type CalendarFrameServiceStatus = "Available" | "Unavailable";
export type CalendarFrameResourceStatus =
  "Available" | "Unavailable" | "Under Maintenance";
export type CalendarFrameServiceDto = {
  _id: Id<"eventTypes">;
  name: string;
  slug: string;
  status: CalendarFrameServiceStatus;
  serviceCategoryType: CalendarServiceCategoryType;
};
export type CalendarFrameResourceDto = {
  _id: Id<"catalogResources">;
  name: string;
  category: string;
  description: string;
  status: CalendarFrameResourceStatus;
};
export type CalendarFrameDto = {
  role: CalendarFrameRole;
  timeZone: string;
  services: CalendarFrameServiceDto[];
  resources: CalendarFrameResourceDto[];
  truncated: boolean;
};
export type CalendarBookingItemDto = {
  _id: string;
  startTime: number;
  endTime: number;
  projectId: Id<"bookings"> | null;
  projectAlias: string;
  projectStatus: string;
  clientName: string;
  serviceId: Id<"eventTypes"> | null;
  resourceId: Id<"catalogResources"> | null;
};
export type CalendarBookingsResult = {
  items: CalendarBookingItemDto[];
  truncated: boolean;
};
export type GetCalendarFrameArgs = {
  organizationId: Id<"organizations">;
  organizationTimeZone: string;
  viewerOrgRole: OrgRole | null;
  viewerPrivileges?: ReadonlyArray<string>;
  viewerIsStaff: boolean;
};
export type GetCalendarBookingsArgs = {
  organizationId: Id<"organizations">;
  viewerProfileId: Id<"userProfile">;
  viewerIsStaff: boolean;
  startTime: number;
  endTime: number;
  tab: CalendarTab;
};
function isMemberVisibleEventType(
  eventType: Doc<"eventTypes"> | null,
): boolean {
  return (
    eventType !== null &&
    eventType.status === "active" &&
    eventType.visibility !== "private" &&
    isModerationVisible(eventType.moderationStatus)
  );
}
function isMemberVisibleBooking(booking: Doc<"bookings">): boolean {
  return isModerationVisible(booking.moderationStatus);
}
// Pre-filter ineligible bookings before inserting into the bounded candidate
// map so scanned invisible rows cannot trip the cap.
function isServiceTabCandidateEligible(
  booking: Doc<"bookings">,
  actorProfileId: Id<"userProfile">,
  staffTier: boolean,
): boolean {
  if (booking.status === "cancelled" || booking.status === "rejected") {
    return false;
  }
  if (staffTier) return true;
  return (
    booking.participantProfileId === actorProfileId &&
    isMemberVisibleBooking(booking)
  );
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
  return a.startTime - b.startTime || compareStrings(a._id, b._id);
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
type PriceBookCategoryCacheEntry = {
  kind: CalendarServiceCategoryType | null;
  truncated: boolean;
};
function pushCalendarItem(
  items: CalendarBookingItemDto[],
  item: CalendarBookingItemDto,
  truncationState: TruncationState,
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
  priceBookTruncation: TruncationState,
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
  if (entry.truncated) priceBookTruncation.truncated = true;
  return entry.kind === "FABRICATION" ? "FABRICATION" : "WORKSHOP";
}
type CalendarCaches = {
  bookings: Map<Id<"bookings">, Doc<"bookings"> | null>;
  occurrences: Map<Id<"occurrences">, Doc<"occurrences"> | null>;
  eventTypes: Map<Id<"eventTypes">, Doc<"eventTypes"> | null>;
  profiles: Map<Id<"userProfile">, string>;
  linesByBooking: Map<Id<"bookings">, Doc<"bookingLines">[]>;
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
type ServiceCalendarCandidate = {
  booking: Doc<"bookings">;
  occurrence: Doc<"occurrences"> | null;
};
async function pushAvailableWorkshopPlaceholders(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    rangeStart: number;
    rangeEnd: number;
    now: number;
    occurrences: ReadonlyArray<Doc<"occurrences">>;
    caches: CalendarCaches;
    items: CalendarBookingItemDto[];
    truncationState: TruncationState;
    includeResources: boolean;
  },
): Promise<void> {
  for (const occurrence of args.occurrences) {
    if (occurrence.organizationId !== args.organizationId) continue;
    if (occurrence.status !== "scheduled") continue;
    if (
      occurrence.startsAt < args.rangeStart ||
      occurrence.startsAt >= args.rangeEnd ||
      occurrence.startsAt < args.now
    ) {
      continue;
    }
    const eventType = await cachedLookup(
      args.caches.eventTypes,
      occurrence.eventTypeId,
      () =>
        getEventTypeById(ctx, {
          eventTypeId: occurrence.eventTypeId,
          organizationId: args.organizationId,
        }),
    );
    if (!eventType) continue;
    const label = availableSlotLabel(
      Math.max(0, occurrence.capacity - occurrence.registeredCount),
    );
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
async function loadServiceCalendarBookings(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile">,
  staffTier: boolean,
  rangeStart: number,
  rangeEnd: number,
): Promise<CalendarBookingsResult> {
  const now = Date.now();
  const scanStart = rangeStart - LOOKBACK_MS;
  const caches = createCalendarCaches();
  const truncationState: TruncationState = { truncated: false };
  const occurrenceScan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId,
    rangeStart: scanStart,
    rangeEndExclusive: rangeEnd,
    limit: MAX_CANDIDATE_ROWS,
  });
  if (occurrenceScan.truncated) truncationState.truncated = true;
  for (const occurrence of occurrenceScan.rows) {
    caches.occurrences.set(occurrence._id, occurrence);
  }
  const overlappingOccurrences = occurrenceScan.rows.filter(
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
    if (bookingScan.truncated) truncationState.truncated = true;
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
  if (lineScan.truncated) truncationState.truncated = true;
  if (!candidateCapHit) {
    for (const line of lineScan.rows) {
      if (line.organizationId !== organizationId) continue;
      if (!(line.startsAt < rangeEnd && line.endsAt > rangeStart)) continue;
      const booking = await cachedLookup(caches.bookings, line.bookingId, () =>
        getBookingById(ctx, { bookingId: line.bookingId, organizationId }),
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
  const items: CalendarBookingItemDto[] = [];
  for (const candidate of candidates.values()) {
    const booking = candidate.booking;
    if (!isServiceTabCandidateEligible(booking, actorProfileId, staffTier)) {
      continue;
    }
    let occurrence = candidate.occurrence;
    if (booking.occurrenceId) {
      const occurrenceId = booking.occurrenceId;
      const resolved = await cachedLookup(
        caches.occurrences,
        occurrenceId,
        () => getOccurrenceById(ctx, { occurrenceId, organizationId }),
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
      let lines = caches.linesByBooking.get(booking._id);
      if (!lines) {
        const scan = await listBookingLineDocsByBooking(ctx, {
          bookingId: booking._id,
          organizationId,
          limit: MAX_BOOKING_LINES,
        });
        if (scan.truncated) truncationState.truncated = true;
        lines = scan.rows;
        caches.linesByBooking.set(booking._id, lines);
      }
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
        const bySlug = await getEventTypeBySlugRaw(ctx, {
          organizationId,
          slug: first.itemId,
        });
        serviceId = bySlug?._id ?? null;
      }
    }
    if (!(startTime < rangeEnd && endTime > rangeStart)) continue;
    if (!serviceId) continue;
    if (!staffTier) {
      const eventType = await cachedLookup(caches.eventTypes, serviceId, () =>
        getEventTypeById(ctx, { eventTypeId: serviceId, organizationId }),
      );
      if (!isMemberVisibleEventType(eventType)) continue;
    }
    const clientName = await cachedLookup(
      caches.profiles,
      booking.participantProfileId,
      () =>
        getProfileDisplayName(
          ctx,
          booking.participantProfileId,
          "Unknown Client",
        ),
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
  return { items, truncated: truncationState.truncated };
}
type ResourceCalendarCandidate = {
  line: Doc<"bookingLines">;
  booking: Doc<"bookings">;
  serviceId: Id<"eventTypes">;
  resourceId: Id<"catalogResources">;
};
async function loadResourceCalendarBookings(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile">,
  staffTier: boolean,
  rangeStart: number,
  rangeEnd: number,
): Promise<CalendarBookingsResult> {
  const now = Date.now();
  const scanStart = rangeStart - LOOKBACK_MS;
  const caches = createCalendarCaches();
  const truncationState: TruncationState = { truncated: false };
  const candidates: ResourceCalendarCandidate[] = [];
  const lineScan = await listBookingLineDocsByOrgWindow(ctx, {
    organizationId,
    rangeStart: scanStart,
    rangeEndExclusive: rangeEnd,
    limit: MAX_CANDIDATE_ROWS,
  });
  if (lineScan.truncated) truncationState.truncated = true;
  for (const line of lineScan.rows) {
    if (line.organizationId !== organizationId) continue;
    const resourceId = line.resourceId;
    if (!resourceId) continue;
    if (!(line.startsAt < rangeEnd && line.endsAt > rangeStart)) continue;
    const booking = await cachedLookup(caches.bookings, line.bookingId, () =>
      getBookingById(ctx, { bookingId: line.bookingId, organizationId }),
    );
    if (!booking) continue;
    if (booking.status === "cancelled" || booking.status === "rejected") {
      continue;
    }
    if (!staffTier && !isMemberVisibleBooking(booking)) continue;
    let occurrence: Doc<"occurrences"> | null = null;
    if (booking.occurrenceId) {
      const occurrenceId = booking.occurrenceId;
      occurrence = await cachedLookup(caches.occurrences, occurrenceId, () =>
        getOccurrenceById(ctx, { occurrenceId, organizationId }),
      );
    }
    let serviceId: Id<"eventTypes"> | null =
      booking.eventTypeId ?? occurrence?.eventTypeId ?? null;
    if (!serviceId) {
      const bySlug = await getEventTypeBySlugRaw(ctx, {
        organizationId,
        slug: line.itemId,
      });
      serviceId = bySlug?._id ?? null;
    }
    if (!serviceId) continue;
    if (!staffTier) {
      const eventType = await cachedLookup(caches.eventTypes, serviceId, () =>
        getEventTypeById(ctx, { eventTypeId: serviceId, organizationId }),
      );
      if (!isMemberVisibleEventType(eventType)) continue;
    }
    candidates.push({ line, booking, serviceId, resourceId });
  }
  let occurrenceRows: Doc<"occurrences">[] | null = null;
  if (staffTier) {
    const occurrenceScan = await listOccurrenceDocsByOrgWindow(ctx, {
      organizationId,
      rangeStart: scanStart,
      rangeEndExclusive: rangeEnd,
      limit: MAX_CANDIDATE_ROWS,
    });
    if (occurrenceScan.truncated) truncationState.truncated = true;
    occurrenceRows = occurrenceScan.rows;
  }
  const items: CalendarBookingItemDto[] = [];
  let redactedIndex = 0;
  for (const candidate of candidates) {
    const { line, booking, serviceId, resourceId } = candidate;
    if (staffTier || booking.participantProfileId === actorProfileId) {
      const clientName = await cachedLookup(
        caches.profiles,
        booking.participantProfileId,
        () =>
          getProfileDisplayName(
            ctx,
            booking.participantProfileId,
            "Unknown Client",
          ),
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
    } else if (
      // Redacted slot: opaque synthetic id + occupied window + resource only.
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
  return { items, truncated: truncationState.truncated };
}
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
  const sortedEventTypes = [...eventTypeScan.rows].sort(
    compareNameThenCreation,
  );
  const categoryCache = new Map<
    Id<"priceBooks">,
    PriceBookCategoryCacheEntry
  >();
  const priceBookTruncation: TruncationState = { truncated: false };
  const services: CalendarFrameServiceDto[] = [];
  for (const eventType of sortedEventTypes) {
    if (eventType.organizationId !== organizationId) continue;
    if (!staffTier && !isMemberVisibleEventType(eventType)) continue;
    services.push({
      _id: eventType._id,
      name: eventType.name,
      slug: eventType.slug,
      status: serviceAvailabilityLabel(eventType.availability),
      serviceCategoryType: await serviceCategoryTypeFor(
        ctx,
        categoryCache,
        eventType,
        priceBookTruncation,
      ),
    });
  }
  if (priceBookTruncation.truncated) truncated = true;
  let resources: CalendarFrameResourceDto[] = [];
  if (staffTier) {
    const resourceScan = await listResourceDocsWindow(ctx, {
      organizationId,
      limit: MAX_FRAME_RESOURCES,
    });
    if (resourceScan.truncated) truncated = true;
    resources = [...resourceScan.rows]
      .filter((resource) => resource.organizationId === organizationId)
      .sort(compareNameThenCreation)
      .map((resource) => ({
        _id: resource._id,
        name: resource.name,
        category: resource.category,
        description: resource.description,
        status: resourceStatusLabel(resource.status),
      }));
  }
  return {
    role,
    timeZone: args.organizationTimeZone,
    services,
    resources,
    truncated,
  };
}
export async function getCalendarBookingsForViewer(
  ctx: ReadCtx,
  args: GetCalendarBookingsArgs,
): Promise<CalendarBookingsResult> {
  assertCalendarRange(args.startTime, args.endTime);
  return args.tab === "services"
    ? await loadServiceCalendarBookings(
        ctx,
        args.organizationId,
        args.viewerProfileId,
        args.viewerIsStaff,
        args.startTime,
        args.endTime,
      )
    : await loadResourceCalendarBookings(
        ctx,
        args.organizationId,
        args.viewerProfileId,
        args.viewerIsStaff,
        args.startTime,
        args.endTime,
      );
}
