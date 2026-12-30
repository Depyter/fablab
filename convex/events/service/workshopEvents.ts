// Events domain service: staff/member workshop schedule view over generic
// occurrences + bookings + direct registrations. Staff tier sees every
// occurrence in the org (including private event types) and all attendees;
// members see only active non-private event types and only their own booking
// attendee rows (emails only for staff or self).
//
// The Convex endpoint in ../workshopEvents.ts is a thin authz/validator
// wrapper over `listWorkshopEventsForViewer`; other domains should call that
// exported service instead. Cross-domain reads route through provider service
// APIs (catalog, bookings, comms locators, identity profiles); direct `ctx.db`
// access in this module is limited to events-domain tables.
import { ConvexError } from "convex/values";
import { zonedDayBounds } from "../../../shared/zonedTime";
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { listBookingDocsByOccurrence } from "../../bookings/service";
import { getMaterialById, getResourceById } from "../../catalog/service";
import { getConversationLocatorForEntity } from "../../comms/service";
import { getProfileById } from "../../identity/service";
import {
  assertEpochMs,
  compareStrings,
  MAX_DATE_MS,
} from "../../lib/invariants";
import { isModerationVisible } from "../../lib/moderationState";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";

const MAX_OCCURRENCE_SCAN = 500;
/** Lookback before todayStart scanned in upcoming-only mode for occurrences
 * that started yesterday but are still running today (span-over-midnight). */
const SPAN_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const MAX_BOOKINGS_PER_OCCURRENCE = 500;
const MAX_REGISTRATIONS_PER_OCCURRENCE = 500;
const MAX_RETURNED = 50;
const TERMINAL_BOOKING_STATUSES = new Set(["cancelled", "rejected"]);
const TERMINAL_REGISTRATION_STATUSES = new Set(["cancelled", "noShow"]);

type ReadCtx = Pick<QueryCtx, "db" | "storage">;
type WorkshopStatus = "upcoming" | "past" | "all";
type NamedCatalogRef<TId extends string> = { _id: TId; name: string };
type ResourceResolver = (
  resourceId: Id<"catalogResources">,
) => Promise<NamedCatalogRef<Id<"catalogResources">> | null>;
type MaterialResolver = (
  materialId: Id<"catalogMaterials">,
) => Promise<NamedCatalogRef<Id<"catalogMaterials">> | null>;
type ProfilePfpResolver = (
  profile: Doc<"userProfile">,
) => Promise<string | null>;
type BookingConversationResolver = (bookingId: Id<"bookings">) => Promise<{
  conversationId: Id<"commsConversations"> | null;
  threadId: Id<"commsThreads"> | null;
}>;

/** Attendee row in a workshop schedule view (booking or direct registration). */
export interface WorkshopAttendee {
  projectId: Id<"bookings"> | null;
  bookingId: Id<"bookings"> | null;
  registrationId: Id<"registrations"> | null;
  userId: Id<"userProfile">;
  name: string;
  email: string | null;
  status: Doc<"bookings">["status"] | Doc<"registrations">["status"];
  pfpUrl: string | null;
  createdAt: number;
  roomId: Id<"commsConversations"> | null;
  threadId: Id<"commsThreads"> | null;
  conversationId: Id<"commsConversations"> | null;
}

function isValidStoredOccurrenceWindow(
  occurrence: Doc<"occurrences">,
): boolean {
  return (
    Number.isSafeInteger(occurrence.startsAt) &&
    Number.isSafeInteger(occurrence.endsAt) &&
    Math.abs(occurrence.startsAt) <= MAX_DATE_MS &&
    Math.abs(occurrence.endsAt) <= MAX_DATE_MS &&
    occurrence.endsAt > occurrence.startsAt
  );
}

/** Workshop schedule session row with attendees and resource/material names. */
export interface WorkshopEventView {
  sessionId: Id<"occurrences">;
  serviceId: Id<"eventTypes">;
  serviceName: string;
  serviceSlug: string;
  date: number;
  startTime: number;
  endTime: number;
  maxSlots: number;
  usedSlots: number;
  registrationCount: number;
  cancelledCount: number;
  statusBreakdown: Record<string, number>;
  resources: Array<{ _id: Id<"catalogResources">; name: string }>;
  availableMaterials: Array<{ _id: Id<"catalogMaterials">; name: string }>;
  attendees: Array<WorkshopAttendee>;
}

/** Arguments for `listWorkshopEventsForViewer`. */
export interface ListWorkshopEventsArgs {
  organizationId: Id<"organizations">;
  /** Organization IANA timezone used for day-bucket boundaries. */
  organizationTimeZone: string;
  /** Viewer profile id used to scope non-staff rows to self. */
  viewerProfileId: Id<"userProfile">;
  /** Staff tier (owner/admin/staff or platform.admin org member). */
  viewerIsStaff: boolean;
  serviceId?: Id<"eventTypes">;
  startTime?: number;
  status?: WorkshopStatus;
}

type WorkshopViewerArgs = {
  organizationId: Id<"organizations">;
  viewerProfileId: Id<"userProfile">;
  viewerIsStaff: boolean;
};

interface OccurrenceAttendeeData {
  attendees: Array<WorkshopAttendee>;
  statusBreakdown: Record<string, number>;
  cancelledCount: number;
  registrationCount: number;
}

function assertWorkshopStartTime(startTime: number | undefined): void {
  if (startTime === undefined) return;
  try {
    assertEpochMs(startTime, "startTime");
  } catch {
    throw new ConvexError(
      "startTime must be a finite safe-integer epoch-ms timestamp within Date range",
    );
  }
}

function loadCached<TKey, TInput, TValue>(
  cache: Map<TKey, TValue>,
  keyOf: (input: TInput) => TKey,
  loader: (input: TInput) => Promise<TValue>,
): (input: TInput) => Promise<TValue> {
  return async (input) => {
    const key = keyOf(input);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const value = await loader(input);
    cache.set(key, value);
    return value;
  };
}

async function collectOccurrenceRows(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    todayStart: number;
    status: WorkshopStatus;
  },
): Promise<Array<Doc<"occurrences">>> {
  const occurrenceRows: Array<Doc<"occurrences">> = [];
  if (args.status === "upcoming" || args.status === "all") {
    occurrenceRows.push(
      ...(await ctx.db
        .query("occurrences")
        .withIndex("by_org_start", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .gte("startsAt", args.todayStart),
        )
        .order("asc")
        .take(MAX_OCCURRENCE_SCAN)),
    );
  }
  if (args.status === "upcoming") {
    // Span-over-midnight lookback (upcoming-only mode has no past scan to
    // surface still-running rows): occurrences starting in the 24h before
    // todayStart whose endsAt > todayStart are current/upcoming. Bounded
    // separately so yesterday's rows cannot crowd out future rows; the
    // classifier below drops lookback rows that already ended.
    // In "all"/"past" modes the past scan below already covers this window.
    occurrenceRows.push(
      ...(await ctx.db
        .query("occurrences")
        .withIndex("by_org_start", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .gte("startsAt", args.todayStart - SPAN_LOOKBACK_MS)
            .lt("startsAt", args.todayStart),
        )
        .order("asc")
        .take(MAX_OCCURRENCE_SCAN)),
    );
  }
  if (args.status === "past" || args.status === "all") {
    occurrenceRows.push(
      ...(await ctx.db
        .query("occurrences")
        .withIndex("by_org_start", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .lt("startsAt", args.todayStart),
        )
        .order("desc")
        .take(MAX_OCCURRENCE_SCAN)),
    );
  }
  return occurrenceRows;
}

function classifyUpcomingPast(
  occurrence: Doc<"occurrences">,
  todayStart: number,
  status: WorkshopStatus,
): "upcoming" | "past" | null {
  // Span-over-midnight: a still-running occurrence (endsAt > todayStart,
  // even when it started before today) is upcoming/current, never past.
  // The requested status filter is honored: past-only queries exclude
  // still-running rows entirely, upcoming-only queries exclude rows that
  // already ended in the lookback window.
  if (occurrence.endsAt > todayStart) {
    return status === "past" ? null : "upcoming";
  }
  return status === "all" || status === "past" ? "past" : null;
}

async function buildAttendeesForOccurrence(
  ctx: ReadCtx,
  args: WorkshopViewerArgs & {
    occurrence: Doc<"occurrences">;
    conversationForBooking: BookingConversationResolver;
    profilePfp: ProfilePfpResolver;
  },
): Promise<OccurrenceAttendeeData> {
  const { occurrence, organizationId, viewerProfileId, viewerIsStaff } = args;
  const isStaffTier = viewerIsStaff;
  const allBookings = (
    await listBookingDocsByOccurrence(ctx, {
      occurrenceId: occurrence._id,
      organizationId,
      limit: MAX_BOOKINGS_PER_OCCURRENCE,
    })
  ).rows;
  const visibleBookings = isStaffTier
    ? allBookings
    : allBookings.filter(
        (booking) => booking.participantProfileId === viewerProfileId,
      );
  const activeBookings = visibleBookings.filter(
    (booking) => !TERMINAL_BOOKING_STATUSES.has(booking.status),
  );
  const allRegistrations = await ctx.db
    .query("registrations")
    .withIndex("by_occurrence_status", (q) =>
      q.eq("occurrenceId", occurrence._id),
    )
    .take(MAX_REGISTRATIONS_PER_OCCURRENCE);
  const visibleRegistrations = allRegistrations.filter(
    (registration) =>
      registration.organizationId === organizationId &&
      (isStaffTier || registration.participantProfileId === viewerProfileId),
  );
  // A registration linked to an active booking is represented by that
  // booking attendee row; only direct registrations add their own rows.
  const directRegistrations = visibleRegistrations.filter(
    (registration) =>
      !visibleBookings.some(
        (booking) =>
          booking.participantProfileId === registration.participantProfileId &&
          (!TERMINAL_BOOKING_STATUSES.has(booking.status) ||
            registration.status === "cancelled"),
      ),
  );
  const activeDirectRegistrations = directRegistrations.filter(
    (registration) => !TERMINAL_REGISTRATION_STATUSES.has(registration.status),
  );
  const breakdownMap = new Map<string, number>();
  for (const booking of visibleBookings) {
    breakdownMap.set(
      booking.status,
      (breakdownMap.get(booking.status) ?? 0) + 1,
    );
  }
  for (const registration of directRegistrations) {
    breakdownMap.set(
      registration.status,
      (breakdownMap.get(registration.status) ?? 0) + 1,
    );
  }
  const statusBreakdown: Record<string, number> = {};
  const sortedBreakdown = [...breakdownMap.entries()].sort(([a], [b]) =>
    compareStrings(a, b),
  );
  for (const [statusKey, count] of sortedBreakdown) {
    statusBreakdown[statusKey] = count;
  }
  const cancelledCount =
    visibleBookings.filter((booking) =>
      TERMINAL_BOOKING_STATUSES.has(booking.status),
    ).length +
    directRegistrations.filter(
      (registration) => registration.status === "cancelled",
    ).length;

  const attendees: Array<WorkshopAttendee> = [];
  for (const booking of activeBookings) {
    const profile = await getProfileById(ctx, booking.participantProfileId);
    if (!profile) continue;
    const showEmail =
      isStaffTier || booking.participantProfileId === viewerProfileId;
    const conversation = await args.conversationForBooking(booking._id);
    const linkedRegistration =
      visibleRegistrations.find(
        (registration) =>
          registration.participantProfileId === booking.participantProfileId &&
          registration.status !== "cancelled",
      ) ??
      visibleRegistrations.find(
        (registration) =>
          registration.participantProfileId === booking.participantProfileId,
      );
    attendees.push({
      projectId: booking._id,
      bookingId: booking._id,
      registrationId: linkedRegistration?._id ?? null,
      userId: booking.participantProfileId,
      name: profile.name,
      email: showEmail ? profile.email : null,
      status: booking.status,
      pfpUrl: await args.profilePfp(profile),
      createdAt: booking.createdAt ?? booking._creationTime,
      roomId: conversation.conversationId,
      threadId: conversation.threadId,
      conversationId: conversation.conversationId,
    });
  }
  for (const registration of activeDirectRegistrations) {
    const profile = await getProfileById(
      ctx,
      registration.participantProfileId,
    );
    if (!profile) continue;
    const showEmail =
      isStaffTier || registration.participantProfileId === viewerProfileId;
    attendees.push({
      projectId: null,
      bookingId: null,
      registrationId: registration._id,
      userId: registration.participantProfileId,
      name: profile.name,
      email: showEmail ? profile.email : null,
      status: registration.status,
      pfpUrl: await args.profilePfp(profile),
      createdAt: registration._creationTime,
      roomId: null,
      threadId: null,
      conversationId: null,
    });
  }
  attendees.sort(
    (a, b) =>
      a.createdAt - b.createdAt ||
      compareStrings(
        a.bookingId ?? a.registrationId ?? "",
        b.bookingId ?? b.registrationId ?? "",
      ),
  );
  return {
    attendees,
    statusBreakdown,
    cancelledCount,
    registrationCount: activeBookings.length + activeDirectRegistrations.length,
  };
}

async function buildWorkshopEventView(args: {
  occurrence: Doc<"occurrences">;
  eventType: Doc<"eventTypes">;
  organizationTimeZone: string;
  attendeeData: OccurrenceAttendeeData;
  resolveResource: ResourceResolver;
  resolveMaterial: MaterialResolver;
}): Promise<WorkshopEventView | null> {
  const { occurrence, eventType, attendeeData } = args;
  const resources: Array<NamedCatalogRef<Id<"catalogResources">>> = [];
  for (const resourceId of new Set(occurrence.resourceIds)) {
    const resolved = await args.resolveResource(resourceId);
    if (resolved) resources.push(resolved);
  }
  const availableMaterials: Array<NamedCatalogRef<Id<"catalogMaterials">>> = [];
  for (const materialId of new Set(occurrence.materialIds)) {
    const resolved = await args.resolveMaterial(materialId);
    if (resolved) availableMaterials.push(resolved);
  }
  let dayStart: number;
  try {
    dayStart = zonedDayBounds(
      args.organizationTimeZone,
      occurrence.startsAt,
    ).startMs;
  } catch {
    return null;
  }
  return {
    sessionId: occurrence._id,
    serviceId: eventType._id,
    serviceName: eventType.name,
    serviceSlug: eventType.slug,
    date: dayStart,
    startTime: occurrence.startsAt,
    endTime: occurrence.endsAt,
    maxSlots: occurrence.capacity,
    usedSlots: occurrence.registeredCount,
    registrationCount: attendeeData.registrationCount,
    cancelledCount: attendeeData.cancelledCount,
    statusBreakdown: attendeeData.statusBreakdown,
    resources,
    availableMaterials,
    attendees: attendeeData.attendees,
  };
}

/**
 * List the workshop schedule view for an organization viewer.
 *
 * Runs bounded upcoming/past occurrence scans (up to 500 each, at most 50
 * returned per bucket), gates non-staff visibility to active non-private
 * moderation-clean event types, merges bookings and direct registrations
 * without double counting, gates attendee emails to staff or self, resolves
 * moderation-visible resource/material names, and sorts upcoming ascending /
 * past descending with deterministic sessionId tie-breakers.
 *
 * Throws `ConvexError` when `startTime` is not a finite safe-integer epoch-ms
 * timestamp within Date range. Day buckets use `organizationTimeZone`.
 */
export async function listWorkshopEventsForViewer(
  ctx: ReadCtx,
  args: ListWorkshopEventsArgs,
): Promise<{
  upcoming: Array<WorkshopEventView>;
  past: Array<WorkshopEventView>;
}> {
  assertWorkshopStartTime(args.startTime);
  const organizationId = args.organizationId;
  const organizationTimeZone = args.organizationTimeZone;
  const viewerProfileId = args.viewerProfileId;
  const status: WorkshopStatus = args.status ?? "upcoming";
  const isStaffTier = args.viewerIsStaff;
  const now = Date.now();
  const todayStart = zonedDayBounds(organizationTimeZone, now).startMs;

  const occurrenceRows = await collectOccurrenceRows(ctx, {
    organizationId,
    todayStart,
    status,
  });

  const eventTypeCache = new Map<Id<"eventTypes">, Doc<"eventTypes"> | null>();
  const loadEventType = loadCached(
    eventTypeCache,
    (eventTypeId: Id<"eventTypes">) => eventTypeId,
    (eventTypeId) => ctx.db.get("eventTypes", eventTypeId),
  );
  const resourceCache = new Map<
    Id<"catalogResources">,
    NamedCatalogRef<Id<"catalogResources">> | null
  >();
  const resolveResource = loadCached(
    resourceCache,
    (resourceId: Id<"catalogResources">) => resourceId,
    async (resourceId) => {
      const doc = await getResourceById(ctx, {
        organizationId,
        resourceId,
      });
      return doc && (isStaffTier || isModerationVisible(doc.moderationStatus))
        ? { _id: doc._id, name: doc.name }
        : null;
    },
  );
  const materialCache = new Map<
    Id<"catalogMaterials">,
    NamedCatalogRef<Id<"catalogMaterials">> | null
  >();
  const resolveMaterial = loadCached(
    materialCache,
    (materialId: Id<"catalogMaterials">) => materialId,
    async (materialId) => {
      const doc = await getMaterialById(ctx, {
        organizationId,
        materialId,
      });
      return doc && (isStaffTier || isModerationVisible(doc.moderationStatus))
        ? { _id: doc._id, name: doc.name }
        : null;
    },
  );
  const profilePfpCache = new Map<Id<"userProfile">, string | null>();
  const profilePfp = loadCached(
    profilePfpCache,
    (profile: Doc<"userProfile">) => profile._id,
    async (profile) => await getSafeProfilePicUrl(ctx, profile.profilePic),
  );
  const conversationCache = new Map<
    Id<"bookings">,
    {
      conversationId: Id<"commsConversations"> | null;
      threadId: Id<"commsThreads"> | null;
    }
  >();
  const conversationForBooking = loadCached(
    conversationCache,
    (bookingId: Id<"bookings">) => bookingId,
    async (bookingId) => {
      const locator = await getConversationLocatorForEntity(ctx, {
        organizationId,
        linkedType: "booking",
        linkedId: String(bookingId),
      });
      return {
        conversationId: locator?.conversationId ?? null,
        threadId: locator?.threadId ?? null,
      };
    },
  );

  const upcoming: Array<WorkshopEventView> = [];
  const past: Array<WorkshopEventView> = [];
  for (const occurrence of occurrenceRows) {
    if (occurrence.status === "cancelled") continue;
    if (!isValidStoredOccurrenceWindow(occurrence)) continue;
    if (args.serviceId && occurrence.eventTypeId !== args.serviceId) {
      continue;
    }
    if (
      args.startTime !== undefined &&
      occurrence.startsAt !== args.startTime
    ) {
      continue;
    }
    const eventType = await loadEventType(occurrence.eventTypeId);
    if (!eventType || eventType.organizationId !== organizationId) continue;
    if (
      !isStaffTier &&
      (eventType.status !== "active" ||
        eventType.visibility === "private" ||
        !isModerationVisible(eventType.moderationStatus))
    ) {
      continue;
    }
    const bucket = classifyUpcomingPast(occurrence, todayStart, status);
    if (bucket === null) continue;
    const attendeeData = await buildAttendeesForOccurrence(ctx, {
      occurrence,
      organizationId,
      viewerProfileId,
      viewerIsStaff: isStaffTier,
      conversationForBooking,
      profilePfp,
    });
    const view = await buildWorkshopEventView({
      occurrence,
      eventType,
      organizationTimeZone,
      attendeeData,
      resolveResource,
      resolveMaterial,
    });
    if (!view) continue;
    if (bucket === "upcoming") upcoming.push(view);
    else past.push(view);
  }

  upcoming.sort(
    (a, b) =>
      a.startTime - b.startTime || compareStrings(a.sessionId, b.sessionId),
  );
  past.sort(
    (a, b) =>
      b.startTime - a.startTime || compareStrings(a.sessionId, b.sessionId),
  );
  return {
    upcoming: upcoming.slice(0, MAX_RETURNED),
    past: past.slice(0, MAX_RETURNED),
  };
}
