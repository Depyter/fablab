// Staff/member workshop schedule view over generic occurrences + bookings.
// Staff tier sees every occurrence in the org (including private event types)
// and all attendees; members see only active non-private event types and
// only their own booking attendee rows (emails only for staff or self).
import { ConvexError, v } from "convex/values";
import { zonedDayBounds } from "../../shared/zonedTime";
import type { Doc, Id } from "../_generated/dataModel";
import { isModerationStaff } from "../content/moderation";
import { isPubliclyVisibleModeration } from "../content/moderationQueue";
import { authzQuery, requireOrganization, requirePolicy } from "../lib/authz";
import { getSafeProfilePicUrl } from "../lib/profileHelpers";

const MAX_OCCURRENCE_SCAN = 500;
const MAX_BOOKINGS_PER_OCCURRENCE = 500;
const MAX_REGISTRATIONS_PER_OCCURRENCE = 500;
const MAX_RETURNED = 50;
const MAX_DATE_MS = 8_640_000_000_000_000;
const TERMINAL_BOOKING_STATUSES = new Set(["cancelled", "rejected"]);
const TERMINAL_REGISTRATION_STATUSES = new Set(["cancelled", "noShow"]);

type WorkshopAttendee = {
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
};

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

type WorkshopEventView = {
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
};

export const listWorkshopEvents = authzQuery({
  args: {
    serviceId: v.optional(v.id("eventTypes")),
    startTime: v.optional(v.number()),
    status: v.optional(
      v.union(v.literal("upcoming"), v.literal("past"), v.literal("all")),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    if (
      args.startTime !== undefined &&
      (!Number.isSafeInteger(args.startTime) ||
        Math.abs(args.startTime) > MAX_DATE_MS)
    ) {
      throw new ConvexError(
        "startTime must be a finite safe-integer epoch-ms timestamp within Date range",
      );
    }
    const status = args.status ?? "upcoming";
    const isStaffTier = isModerationStaff(ctx.actor);
    const now = Date.now();
    const todayStart = zonedDayBounds(org.timeZone, now).startMs;

    const occurrenceRows: Array<Doc<"occurrences">> = [];
    if (status === "upcoming" || status === "all") {
      occurrenceRows.push(
        ...(await ctx.db
          .query("occurrences")
          .withIndex("by_org_start", (q) =>
            q.eq("organizationId", org._id).gte("startsAt", todayStart),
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
            q.eq("organizationId", org._id).lt("startsAt", todayStart),
          )
          .order("desc")
          .take(MAX_OCCURRENCE_SCAN)),
      );
    }

    const eventTypeCache = new Map<
      Id<"eventTypes">,
      Doc<"eventTypes"> | null
    >();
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
      const doc = await ctx.db.get("catalogResources", resourceId);
      const value =
        doc &&
        doc.organizationId === org._id &&
        (isStaffTier || isPubliclyVisibleModeration(doc.moderationStatus))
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
      const doc = await ctx.db.get("catalogMaterials", materialId);
      const value =
        doc &&
        doc.organizationId === org._id &&
        (isStaffTier || isPubliclyVisibleModeration(doc.moderationStatus))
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
      const conversation = await ctx.db
        .query("commsConversations")
        .withIndex("by_org_linked", (q) =>
          q
            .eq("organizationId", org._id)
            .eq("linkedType", "booking")
            .eq("linkedId", String(bookingId)),
        )
        .first();
      let thread: Doc<"commsThreads"> | null = null;
      if (conversation) {
        thread = await ctx.db
          .query("commsThreads")
          .withIndex("by_conversation", (q) =>
            q.eq("conversationId", conversation._id),
          )
          .first();
      }
      const value = {
        conversationId: conversation?._id ?? null,
        threadId: thread?._id ?? null,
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
      if (!eventType || eventType.organizationId !== org._id) continue;
      if (!isStaffTier) {
        if (
          eventType.status !== "active" ||
          eventType.visibility === "private" ||
          !isPubliclyVisibleModeration(eventType.moderationStatus)
        ) {
          continue;
        }
      }

      const allBookings = (
        await ctx.db
          .query("bookings")
          .withIndex("by_occurrence", (q) =>
            q.eq("occurrenceId", occurrence._id),
          )
          .take(MAX_BOOKINGS_PER_OCCURRENCE)
      ).filter((booking) => booking.organizationId === org._id);
      const visibleBookings = isStaffTier
        ? allBookings
        : allBookings.filter(
            (booking) => booking.participantProfileId === ctx.actor.profile._id,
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
          registration.organizationId === org._id &&
          (isStaffTier ||
            registration.participantProfileId === ctx.actor.profile._id),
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
        const profile = await ctx.db.get(
          "userProfile",
          booking.participantProfileId,
        );
        if (!profile) continue;
        const showEmail =
          isStaffTier || booking.participantProfileId === ctx.actor.profile._id;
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
              registration.participantProfileId ===
              booking.participantProfileId,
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
        const profile = await ctx.db.get(
          "userProfile",
          registration.participantProfileId,
        );
        if (!profile) continue;
        const showEmail =
          isStaffTier ||
          registration.participantProfileId === ctx.actor.profile._id;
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
        dayStart = zonedDayBounds(org.timeZone, occurrence.startsAt).startMs;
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
      if (occurrence.startsAt >= todayStart) {
        upcoming.push(view);
      } else {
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
  },
});
