// Phase 7.2 calendar read model over rebuilt bookings/events/catalog tables.
// Two org-scoped, bounded queries: frame metadata (services/resources) and
// calendar items (services tab bookings + available workshop slots, resources
// tab booking lines + workshop resource placeholders). Privacy follows the
// legacy role model mapped onto org roles: staff tier (owner/admin/staff)
// sees all bookings on both tabs; members see their own booking details
// and other resource slots redacted.
import { ConvexError, v } from "convex/values";
import { hasPlatformPrivilege, isStaffTierRole } from "../../shared/policy";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isPubliclyVisibleModeration } from "../content/moderationQueue";
import {
  type Actor,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";

const DAY_MS = 86_400_000;
const MAX_RANGE_MS = 366 * DAY_MS;
const LOOKBACK_MS = 31 * DAY_MS;
const MAX_CANDIDATE_ROWS = 1000;
const MAX_BOOKING_LINES = 500;
const MAX_FRAME_SERVICES = 500;
const MAX_FRAME_RESOURCES = 500;

type ReadCtx = { db: QueryCtx["db"] };

type CalendarBookingItemDto = {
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

type FrameRole = "admin" | "maker" | "client";
type ServiceCategoryType = "WORKSHOP" | "FABRICATION";

// Display-only compatibility mapping returned to the UI. Never use this for
// authorization decisions (org.create in particular must not widen access).
function legacyRoleFor(
  role: string | null,
  privileges: Doc<"userProfile">["privileges"] | undefined,
): FrameRole {
  if (hasPlatformPrivilege(privileges, "platform.admin")) return "admin";
  if (role === "owner" || role === "admin") return "admin";
  if (role === "staff") return "maker";
  if (privileges?.includes("org.create")) return "maker";
  return "client";
}

function isCalendarStaffTier(
  orgRole: Actor["orgRole"],
  privileges: Doc<"userProfile">["privileges"] | undefined,
): boolean {
  if (hasPlatformPrivilege(privileges, "platform.admin")) return true;
  return orgRole !== null && isStaffTierRole(orgRole);
}

/** Member-visible event types: active, non-private, moderation-visible. */
function isMemberVisibleEventType(
  eventType: Doc<"eventTypes"> | null,
): boolean {
  if (!eventType) return false;
  return (
    eventType.status === "active" &&
    eventType.visibility !== "private" &&
    isPubliclyVisibleModeration(eventType.moderationStatus)
  );
}

function compareNameThenCreation(
  a: { name: string; _creationTime: number; _id: string },
  b: { name: string; _creationTime: number; _id: string },
): number {
  const aName = a.name.toLowerCase();
  const bName = b.name.toLowerCase();
  if (aName < bName) return -1;
  if (aName > bName) return 1;
  if (a._creationTime !== b._creationTime) {
    return a._creationTime - b._creationTime;
  }
  return a._id < b._id ? -1 : a._id > b._id ? 1 : 0;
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
): "Available" | "Unavailable" | "Under Maintenance" {
  if (status === "available") return "Available";
  if (status === "unavailable") return "Unavailable";
  return "Under Maintenance";
}

function availableSlotLabel(remaining: number): string {
  if (remaining <= 0) return "Full";
  return `${remaining} slot${remaining === 1 ? "" : "s"} available`;
}

async function serviceCategoryTypeFor(
  ctx: ReadCtx,
  cache: Map<Id<"priceBooks">, "flat" | "time" | null>,
  eventType: Doc<"eventTypes">,
): Promise<ServiceCategoryType> {
  const priceBookId = eventType.priceBookId;
  if (!priceBookId) return "WORKSHOP";
  let kind = cache.get(priceBookId);
  if (kind === undefined) {
    const item = await ctx.db
      .query("priceItems")
      .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
      .first();
    kind = item?.kind ?? null;
    cache.set(priceBookId, kind);
  }
  if (kind === "flat") return "WORKSHOP";
  if (kind === "time") return "FABRICATION";
  return "WORKSHOP";
}

export const getCalendarFrame = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const role = legacyRoleFor(ctx.actor.orgRole, ctx.actor.profile.privileges);
    const staffTier = isCalendarStaffTier(
      ctx.actor.orgRole,
      ctx.actor.profile.privileges,
    );

    const eventTypes = await ctx.db
      .query("eventTypes")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", org._id).eq("status", "active"),
      )
      .take(MAX_FRAME_SERVICES);
    const sortedEventTypes = [...eventTypes].sort(compareNameThenCreation);
    const categoryCache = new Map<Id<"priceBooks">, "flat" | "time" | null>();
    const services = [];
    for (const eventType of sortedEventTypes) {
      if (eventType.organizationId !== org._id) continue;
      if (!staffTier && !isMemberVisibleEventType(eventType)) {
        continue;
      }
      services.push({
        _id: eventType._id,
        name: eventType.name,
        slug: eventType.slug,
        status:
          eventType.availability === "unavailable"
            ? ("Unavailable" as const)
            : ("Available" as const),
        serviceCategoryType: await serviceCategoryTypeFor(
          ctx,
          categoryCache,
          eventType,
        ),
      });
    }

    let resources: Array<{
      _id: Id<"catalogResources">;
      name: string;
      category: string;
      description: string;
      status: "Available" | "Unavailable" | "Under Maintenance";
    }> = [];
    if (staffTier) {
      const resourceRows = await ctx.db
        .query("catalogResources")
        .withIndex("by_org_status", (q) => q.eq("organizationId", org._id))
        .take(MAX_FRAME_RESOURCES);
      resources = [...resourceRows]
        .filter((resource) => resource.organizationId === org._id)
        .sort(compareNameThenCreation)
        .map((resource) => ({
          _id: resource._id,
          name: resource.name,
          category: resource.category,
          description: resource.description,
          status: resourceStatusLabel(resource.status),
        }));
    }

    return { role, services, resources };
  },
});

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

async function getBookingCached(
  ctx: ReadCtx,
  cache: CalendarCaches,
  bookingId: Id<"bookings">,
  organizationId: Id<"organizations">,
): Promise<Doc<"bookings"> | null> {
  if (cache.bookings.has(bookingId)) {
    return cache.bookings.get(bookingId) ?? null;
  }
  const booking = await ctx.db.get("bookings", bookingId);
  const orgBooking =
    booking && booking.organizationId === organizationId ? booking : null;
  cache.bookings.set(bookingId, orgBooking);
  return orgBooking;
}

async function getOccurrenceCached(
  ctx: ReadCtx,
  cache: CalendarCaches,
  occurrenceId: Id<"occurrences">,
  organizationId: Id<"organizations">,
): Promise<Doc<"occurrences"> | null> {
  if (cache.occurrences.has(occurrenceId)) {
    return cache.occurrences.get(occurrenceId) ?? null;
  }
  const occurrence = await ctx.db.get("occurrences", occurrenceId);
  const orgOccurrence =
    occurrence && occurrence.organizationId === organizationId
      ? occurrence
      : null;
  cache.occurrences.set(occurrenceId, orgOccurrence);
  return orgOccurrence;
}

async function getEventTypeCached(
  ctx: ReadCtx,
  cache: CalendarCaches,
  eventTypeId: Id<"eventTypes">,
  organizationId: Id<"organizations">,
): Promise<Doc<"eventTypes"> | null> {
  if (cache.eventTypes.has(eventTypeId)) {
    return cache.eventTypes.get(eventTypeId) ?? null;
  }
  const eventType = await ctx.db.get("eventTypes", eventTypeId);
  const orgEventType =
    eventType && eventType.organizationId === organizationId ? eventType : null;
  cache.eventTypes.set(eventTypeId, orgEventType);
  return orgEventType;
}

async function getBookingLinesCached(
  ctx: ReadCtx,
  cache: CalendarCaches,
  bookingId: Id<"bookings">,
  organizationId: Id<"organizations">,
): Promise<Array<Doc<"bookingLines">>> {
  const cached = cache.linesByBooking.get(bookingId);
  if (cached) return cached;
  const lines = await ctx.db
    .query("bookingLines")
    .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
    .take(MAX_BOOKING_LINES + 1);
  if (lines.length > MAX_BOOKING_LINES) {
    throw new ConvexError("Calendar range has too many items");
  }
  const orgLines = lines.filter(
    (line) => line.organizationId === organizationId,
  );
  cache.linesByBooking.set(bookingId, orgLines);
  return orgLines;
}

async function getClientNameCached(
  ctx: ReadCtx,
  cache: CalendarCaches,
  profileId: Id<"userProfile">,
): Promise<string> {
  const cached = cache.profiles.get(profileId);
  if (cached !== undefined) return cached;
  const profile = await ctx.db.get("userProfile", profileId);
  const name = profile?.name ?? "Unknown Client";
  cache.profiles.set(profileId, name);
  return name;
}

async function loadServiceCalendarBookings(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile">,
  staffTier: boolean,
  rangeStart: number,
  rangeEnd: number,
): Promise<Array<CalendarBookingItemDto>> {
  const scanStart = rangeStart - LOOKBACK_MS;
  const now = Date.now();
  const caches = createCalendarCaches();

  const occurrenceRows = await ctx.db
    .query("occurrences")
    .withIndex("by_org_start", (q) =>
      q
        .eq("organizationId", organizationId)
        .gte("startsAt", scanStart)
        .lt("startsAt", rangeEnd),
    )
    .take(MAX_CANDIDATE_ROWS + 1);
  if (occurrenceRows.length > MAX_CANDIDATE_ROWS) {
    throw new ConvexError("Calendar range has too many items");
  }
  for (const occurrence of occurrenceRows) {
    caches.occurrences.set(occurrence._id, occurrence);
  }
  const overlappingOccurrences = occurrenceRows.filter(
    (occurrence) =>
      occurrence.organizationId === organizationId &&
      occurrence.startsAt < rangeEnd &&
      occurrence.endsAt > rangeStart,
  );

  const candidates = new Map<
    Id<"bookings">,
    { booking: Doc<"bookings">; occurrence: Doc<"occurrences"> | null }
  >();
  for (const occurrence of overlappingOccurrences) {
    const occurrenceBookings = await ctx.db
      .query("bookings")
      .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrence._id))
      .take(MAX_CANDIDATE_ROWS + 1);
    if (occurrenceBookings.length > MAX_CANDIDATE_ROWS) {
      throw new ConvexError("Calendar range has too many items");
    }
    for (const booking of occurrenceBookings) {
      if (booking.organizationId !== organizationId) continue;
      caches.bookings.set(booking._id, booking);
      candidates.set(booking._id, { booking, occurrence });
      if (candidates.size > MAX_CANDIDATE_ROWS) {
        throw new ConvexError("Calendar range has too many items");
      }
    }
  }

  const lineRows = await ctx.db
    .query("bookingLines")
    .withIndex("by_org_start", (q) =>
      q
        .eq("organizationId", organizationId)
        .gte("startsAt", scanStart)
        .lt("startsAt", rangeEnd),
    )
    .take(MAX_CANDIDATE_ROWS + 1);
  if (lineRows.length > MAX_CANDIDATE_ROWS) {
    throw new ConvexError("Calendar range has too many items");
  }
  for (const line of lineRows) {
    if (line.organizationId !== organizationId) continue;
    if (!(line.startsAt < rangeEnd && line.endsAt > rangeStart)) continue;
    const booking = await getBookingCached(
      ctx,
      caches,
      line.bookingId,
      organizationId,
    );
    if (!booking) continue;
    if (!candidates.has(booking._id)) {
      candidates.set(booking._id, { booking, occurrence: null });
      if (candidates.size > MAX_CANDIDATE_ROWS) {
        throw new ConvexError("Calendar range has too many items");
      }
    }
  }

  const items: Array<CalendarBookingItemDto> = [];
  for (const candidate of candidates.values()) {
    const booking = candidate.booking;
    if (booking.status === "cancelled" || booking.status === "rejected") {
      continue;
    }
    const visible =
      staffTier || booking.participantProfileId === actorProfileId;
    if (!visible) continue;
    if (!staffTier && !isPubliclyVisibleModeration(booking.moderationStatus)) {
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
        const bySlug = await ctx.db
          .query("eventTypes")
          .withIndex("by_org_slug", (q) =>
            q.eq("organizationId", organizationId).eq("slug", first.itemId),
          )
          .first();
        serviceId = bySlug?._id ?? null;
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
    items.push({
      _id: booking._id,
      startTime,
      endTime,
      projectId: booking._id,
      projectAlias: booking.title,
      projectStatus: booking.status,
      clientName,
      serviceId,
      resourceId: null,
    });
  }

  if (staffTier) {
    for (const occurrence of overlappingOccurrences) {
      if (occurrence.status !== "scheduled") continue;
      if (occurrence.startsAt < rangeStart || occurrence.startsAt >= rangeEnd) {
        continue;
      }
      if (occurrence.startsAt < now) continue;
      const eventType = await getEventTypeCached(
        ctx,
        caches,
        occurrence.eventTypeId,
        organizationId,
      );
      if (!eventType) continue;
      const remaining = Math.max(
        0,
        occurrence.capacity - occurrence.registeredCount,
      );
      items.push({
        _id: `available-ws-${occurrence._id}`,
        startTime: occurrence.startsAt,
        endTime: occurrence.endsAt,
        projectId: null,
        projectAlias: eventType.name,
        projectStatus: "approved",
        clientName: availableSlotLabel(remaining),
        serviceId: occurrence.eventTypeId,
        resourceId: null,
      });
    }
  }

  items.sort(compareCalendarItems);
  return items;
}

async function loadResourceCalendarBookings(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile">,
  staffTier: boolean,
  rangeStart: number,
  rangeEnd: number,
): Promise<Array<CalendarBookingItemDto>> {
  const scanStart = rangeStart - LOOKBACK_MS;
  const now = Date.now();
  const caches = createCalendarCaches();
  const items: Array<CalendarBookingItemDto> = [];
  let redactedIndex = 0;

  const lineRows = await ctx.db
    .query("bookingLines")
    .withIndex("by_org_start", (q) =>
      q
        .eq("organizationId", organizationId)
        .gte("startsAt", scanStart)
        .lt("startsAt", rangeEnd),
    )
    .take(MAX_CANDIDATE_ROWS + 1);
  if (lineRows.length > MAX_CANDIDATE_ROWS) {
    throw new ConvexError("Calendar range has too many items");
  }
  for (const line of lineRows) {
    if (line.organizationId !== organizationId) continue;
    if (!line.resourceId) continue;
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
    if (!staffTier && !isPubliclyVisibleModeration(booking.moderationStatus)) {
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
      const bySlug = await ctx.db
        .query("eventTypes")
        .withIndex("by_org_slug", (q) =>
          q.eq("organizationId", organizationId).eq("slug", line.itemId),
        )
        .first();
      serviceId = bySlug?._id ?? null;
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
    const canSeeDetails =
      staffTier || booking.participantProfileId === actorProfileId;
    if (canSeeDetails) {
      items.push({
        _id: line._id,
        startTime: line.startsAt,
        endTime: line.endsAt,
        projectId: booking._id,
        projectAlias: booking.title,
        projectStatus: booking.status,
        clientName: await getClientNameCached(
          ctx,
          caches,
          booking.participantProfileId,
        ),
        serviceId,
        resourceId: line.resourceId,
      });
    } else {
      // Redacted slot: expose only an opaque synthetic id, the booked time
      // window, and the resource occupied — never service, client, booking,
      // status, or raw line ids.
      items.push({
        _id: `reserved-slot-${redactedIndex++}`,
        startTime: line.startsAt,
        endTime: line.endsAt,
        projectId: null,
        projectAlias: "Reserved Slot",
        projectStatus: "pending",
        clientName: "Reserved Slot",
        serviceId: null,
        resourceId: line.resourceId,
      });
    }
  }

  if (staffTier) {
    const occurrenceRows = await ctx.db
      .query("occurrences")
      .withIndex("by_org_start", (q) =>
        q
          .eq("organizationId", organizationId)
          .gte("startsAt", scanStart)
          .lt("startsAt", rangeEnd),
      )
      .take(MAX_CANDIDATE_ROWS + 1);
    if (occurrenceRows.length > MAX_CANDIDATE_ROWS) {
      throw new ConvexError("Calendar range has too many items");
    }
    for (const occurrence of occurrenceRows) {
      if (occurrence.organizationId !== organizationId) continue;
      if (occurrence.status !== "scheduled") continue;
      if (occurrence.startsAt < rangeStart || occurrence.startsAt >= rangeEnd) {
        continue;
      }
      if (occurrence.startsAt < now) continue;
      const eventType = await getEventTypeCached(
        ctx,
        caches,
        occurrence.eventTypeId,
        organizationId,
      );
      if (!eventType) continue;
      const remaining = Math.max(
        0,
        occurrence.capacity - occurrence.registeredCount,
      );
      const label = availableSlotLabel(remaining);
      for (const resourceId of [...new Set(occurrence.resourceIds)]) {
        items.push({
          _id: `available-ws-${occurrence._id}-${resourceId}`,
          startTime: occurrence.startsAt,
          endTime: occurrence.endsAt,
          projectId: null,
          projectAlias: eventType.name,
          projectStatus: "approved",
          clientName: label,
          serviceId: occurrence.eventTypeId,
          resourceId,
        });
      }
    }
  }

  items.sort(compareCalendarItems);
  return items;
}

export const getCalendarBookings = authzQuery({
  args: {
    startTime: v.number(),
    endTime: v.number(),
    tab: v.union(v.literal("services"), v.literal("resources")),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    assertCalendarRange(args.startTime, args.endTime);
    const staffTier = isCalendarStaffTier(
      ctx.actor.orgRole,
      ctx.actor.profile.privileges,
    );
    if (args.tab === "services") {
      return await loadServiceCalendarBookings(
        ctx,
        org._id,
        ctx.actor.profile._id,
        staffTier,
        args.startTime,
        args.endTime,
      );
    }
    return await loadResourceCalendarBookings(
      ctx,
      org._id,
      ctx.actor.profile._id,
      staffTier,
      args.startTime,
      args.endTime,
    );
  },
});
