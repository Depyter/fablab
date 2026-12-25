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
import { isModerationVisible } from "../../lib/moderationState";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";

const MAX_OCCURRENCE_SCAN = 500;
/** Lookback before todayStart scanned in upcoming-only mode for occurrences
 * that started yesterday but are still running today (span-over-midnight). */
const SPAN_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const MAX_BOOKINGS_PER_OCCURRENCE = 500;
const MAX_REGISTRATIONS_PER_OCCURRENCE = 500;
const MAX_RETURNED = 50;
const MAX_DATE_MS = 8_640_000_000_000_000;
const TERMINAL_BOOKING_STATUSES = new Set(["cancelled", "rejected"]);
const TERMINAL_REGISTRATION_STATUSES = new Set(["cancelled", "noShow"]);

type ReadCtx = Pick<QueryCtx, "db" | "storage">;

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
  status?: "upcoming" | "past" | "all";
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
  if (
    args.startTime !== undefined &&
    (!Number.isSafeInteger(args.startTime) ||
      Math.abs(args.startTime) > MAX_DATE_MS)
  ) {
    throw new ConvexError(
      "startTime must be a finite safe-integer epoch-ms timestamp within Date range",
    );
  }
  const organizationId = args.organizationId;
  const organizationTimeZone = args.organizationTimeZone;
  const viewerProfileId = args.viewerProfileId;
  const status = args.status ?? "upcoming";
  const isStaffTier = args.viewerIsStaff;
  const now = Date.now();
  const todayStart = zonedDayBounds(organizationTimeZone, now).startMs;

  const occurrenceRows: Array<Doc<"occurrences">> = [];
  if (status === "upcoming" || status === "all") {
    occurrenceRows.push(
      ...(await ctx.db
        .query("occurrences")
        .withIndex("by_org_start", (q) =>
          q.eq("organizationId", organizationId).gte("startsAt", todayStart),
        )
        .order("asc")
        .take(MAX_OCCURRENCE_SCAN)),
    );
  }
  if (status === "upcoming") {
    // Span-over-midnight lookback (upcoming-only mode has no past scan to
    // surface still-running rows): occurrences starting in the 24h before
    // todayStart whose endsAt > todayStart are current/upcoming. Bounded
    // separately so yesterday's rows cannot crowd out future rows; the
    // classification below drops lookback rows that already ended.
    // In "all"/"past" modes the past scan below already covers this window.
    occurrenceRows.push(
      ...(await ctx.db
        .query("occurrences")
        .withIndex("by_org_start", (q) =>
          q
            .eq("organizationId", organizationId)
            .gte("startsAt", todayStart - SPAN_LOOKBACK_MS)
            .lt("startsAt", todayStart),
        )
        .order("asc")
        .take(MAX_OCCURRENCE_SCAN)),
    );
  }
  if (status === "past" || status === "all") {
    occurrenceRows.push(
      ...(await ctx.db
        .query("occurrences")
        .withIndex("by_org_start", (q) =>
          q.eq("organizationId", organizationId).lt("startsAt", todayStart),
        )
        .order("desc")
        .take(MAX_OCCURRENCE_SCAN)),
    );
  }

  const eventTypeCache = new Map<Id<"eventTypes">, Doc<"eventTypes"> | null>();
  const loadEventType = async (eventTypeId: Id<"eventTypes">) => {
    if (eventTypeCache.has(eventTypeId)) {
      return eventTypeCache.get(eventTypeId) ?? null;
    }
    const doc = await ctx.db.get("eventTypes", eventTypeId);
    eventTypeCache.set(eventTypeId, doc);
    return doc;
  };
  const resourceCache = new Map<
    Id<"catalogResources">,
    { _id: Id<"catalogResources">; name: string } | null
  >();
  const resolveResource = async (resourceId: Id<"catalogResources">) => {
    if (resourceCache.has(resourceId)) {
      return resourceCache.get(resourceId) ?? null;
    }
    const doc = await getResourceById(ctx, {
      organizationId,
      resourceId,
    });
    const value =
      doc && (isStaffTier || isModerationVisible(doc.moderationStatus))
        ? { _id: doc._id, name: doc.name }
        : null;
    resourceCache.set(resourceId, value);
    return value;
  };
  const materialCache = new Map<
    Id<"catalogMaterials">,
    { _id: Id<"catalogMaterials">; name: string } | null
  >();
  const resolveMaterial = async (materialId: Id<"catalogMaterials">) => {
    if (materialCache.has(materialId)) {
      return materialCache.get(materialId) ?? null;
    }
    const doc = await getMaterialById(ctx, {
      organizationId,
      materialId,
    });
    const value =
      doc && (isStaffTier || isModerationVisible(doc.moderationStatus))
        ? { _id: doc._id, name: doc.name }
        : null;
    materialCache.set(materialId, value);
    return value;
  };
  const profilePfpCache = new Map<Id<"userProfile">, string | null>();
  const profilePfp = async (profile: Doc<"userProfile">) => {
    if (profilePfpCache.has(profile._id)) {
      return profilePfpCache.get(profile._id) ?? null;
    }
    const url = await getSafeProfilePicUrl(ctx, profile.profilePic);
    profilePfpCache.set(profile._id, url);
    return url;
  };
  const conversationCache = new Map<
    Id<"bookings">,
    {
      conversationId: Id<"commsConversations"> | null;
      threadId: Id<"commsThreads"> | null;
    }
  >();
  const conversationForBooking = async (bookingId: Id<"bookings">) => {
    const cached = conversationCache.get(bookingId);
    if (cached) return cached;
    const locator = await getConversationLocatorForEntity(ctx, {
      organizationId,
      linkedType: "booking",
      linkedId: String(bookingId),
    });
    const value = {
      conversationId: locator?.conversationId ?? null,
      threadId: locator?.threadId ?? null,
    };
    conversationCache.set(bookingId, value);
    return value;
  };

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
    if (!isStaffTier) {
      if (
        eventType.status !== "active" ||
        eventType.visibility === "private" ||
        !isModerationVisible(eventType.moderationStatus)
      ) {
        continue;
      }
    }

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
            booking.participantProfileId ===
              registration.participantProfileId &&
            (!TERMINAL_BOOKING_STATUSES.has(booking.status) ||
              registration.status === "cancelled"),
        ),
    );
    const activeDirectRegistrations = directRegistrations.filter(
      (registration) =>
        !TERMINAL_REGISTRATION_STATUSES.has(registration.status),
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
    for (const key of [...breakdownMap.keys()].sort()) {
      statusBreakdown[key] = breakdownMap.get(key) as number;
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
      const conversation = await conversationForBooking(booking._id);
      const linkedRegistration =
        visibleRegistrations.find(
          (registration) =>
            registration.participantProfileId ===
              booking.participantProfileId &&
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
        pfpUrl: await profilePfp(profile),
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
        pfpUrl: await profilePfp(profile),
        createdAt: registration._creationTime,
        roomId: null,
        threadId: null,
        conversationId: null,
      });
    }
    attendees.sort(
      (a, b) =>
        a.createdAt - b.createdAt ||
        (a.bookingId ?? a.registrationId ?? "").localeCompare(
          b.bookingId ?? b.registrationId ?? "",
        ),
    );

    const resources: Array<{
      _id: Id<"catalogResources">;
      name: string;
    }> = [];
    for (const resourceId of new Set(occurrence.resourceIds)) {
      const resolved = await resolveResource(resourceId);
      if (resolved) resources.push(resolved);
    }
    const availableMaterials: Array<{
      _id: Id<"catalogMaterials">;
      name: string;
    }> = [];
    for (const materialId of new Set(occurrence.materialIds)) {
      const resolved = await resolveMaterial(materialId);
      if (resolved) availableMaterials.push(resolved);
    }

    let dayStart: number;
    try {
      dayStart = zonedDayBounds(
        organizationTimeZone,
        occurrence.startsAt,
      ).startMs;
    } catch {
      continue;
    }
    const view: WorkshopEventView = {
      sessionId: occurrence._id,
      serviceId: eventType._id,
      serviceName: eventType.name,
      serviceSlug: eventType.slug,
      date: dayStart,
      startTime: occurrence.startsAt,
      endTime: occurrence.endsAt,
      maxSlots: occurrence.capacity,
      usedSlots: occurrence.registeredCount,
      registrationCount:
        activeBookings.length + activeDirectRegistrations.length,
      cancelledCount,
      statusBreakdown,
      resources,
      availableMaterials,
      attendees,
    };
    // Span-over-midnight: a still-running occurrence (endsAt > todayStart,
    // even when it started before today) is upcoming/current, never past.
    // The requested status filter is honored: past-only queries exclude
    // still-running rows entirely, upcoming-only queries exclude rows that
    // already ended in the lookback window.
    const isCurrentOrUpcoming = occurrence.endsAt > todayStart;
    if (isCurrentOrUpcoming) {
      if (status !== "past") upcoming.push(view);
    } else if (status === "all" || status === "past") {
      past.push(view);
    }
  }

  upcoming.sort(
    (a, b) =>
      a.startTime - b.startTime || a.sessionId.localeCompare(b.sessionId),
  );
  past.sort(
    (a, b) =>
      b.startTime - a.startTime || a.sessionId.localeCompare(b.sessionId),
  );
  return {
    upcoming: upcoming.slice(0, MAX_RETURNED),
    past: past.slice(0, MAX_RETURNED),
  };
}
