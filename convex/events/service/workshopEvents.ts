import { ConvexError } from "convex/values";
import { zonedDayBounds } from "../../../shared/zonedTime";
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { listBookingDocsByOccurrence } from "../../bookings/service";
import { getMaterialById, getResourceById } from "../../catalog/helpers";
import { getConversationLocatorForEntity } from "../../comms/helpers";
import { getProfileById } from "../../identity/helpers";
import {
  assertEpochMs,
  compareStrings,
  MAX_DATE_MS,
} from "../../lib/invariants";
import { isModerationVisible } from "../../lib/moderationState";
import { getSafeProfilePicUrl } from "../../lib/profileHelpers";

function fail(message: string): never {
  throw new ConvexError(message);
}
const MAX_OCCURRENCE_SCAN = 500;
const SPAN_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const MAX_BOOKINGS_PER_OCCURRENCE = 500;
const MAX_REGISTRATIONS_PER_OCCURRENCE = 500;
const MAX_RETURNED = 50;
const TERMINAL_BOOKING_STATUSES = new Set(["cancelled", "rejected"]);
const TERMINAL_REGISTRATION_STATUSES = new Set(["cancelled", "noShow"]);
type ReadCtx = Pick<QueryCtx, "db" | "storage">;
type WorkshopStatus = "upcoming" | "past" | "all";
type NamedCatalogRef<TId extends string> = { _id: TId; name: string };
type Resolver<TId extends string> = (
  id: TId,
) => Promise<NamedCatalogRef<TId> | null>;
type BookingConversation = {
  conversationId: Id<"commsConversations"> | null;
  threadId: Id<"commsThreads"> | null;
};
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
export interface ListWorkshopEventsArgs {
  organizationId: Id<"organizations">;
  organizationTimeZone: string;
  viewerProfileId: Id<"userProfile">;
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
function assertWorkshopStartTime(startTime: number | undefined) {
  if (startTime === undefined) return;
  try {
    assertEpochMs(startTime, "startTime");
  } catch {
    fail(
      "startTime must be a finite safe-integer epoch-ms timestamp within Date range",
    );
  }
}
function cached<TInput, TValue>(
  loader: (input: TInput) => Promise<TValue>,
  keyOf?: (input: TInput) => string,
): (input: TInput) => Promise<TValue> {
  const cache = new Map<string, TValue>();
  return async (input: TInput) => {
    const key = keyOf ? keyOf(input) : String(input);
    const value = cache.get(key);
    if (value !== undefined) return value;
    const loaded = await loader(input);
    cache.set(key, loaded);
    return loaded;
  };
}
async function scanOrgOccurrenceRange(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  min: number | undefined,
  max: number | undefined,
  order: "asc" | "desc",
) {
  return await ctx.db
    .query("occurrences")
    .withIndex("by_org_start", (q) => {
      const base = q.eq("organizationId", organizationId);
      if (min !== undefined && max !== undefined)
        return base.gte("startsAt", min).lt("startsAt", max);
      return min !== undefined
        ? base.gte("startsAt", min)
        : base.lt("startsAt", max ?? 0);
    })
    .order(order)
    .take(MAX_OCCURRENCE_SCAN);
}
async function collectOccurrenceRows(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    todayStart: number;
    status: WorkshopStatus;
  },
) {
  const { organizationId, todayStart, status } = args;
  const rows: Array<Doc<"occurrences">> = [];
  if (status !== "past")
    rows.push(
      ...(await scanOrgOccurrenceRange(
        ctx,
        organizationId,
        todayStart,
        undefined,
        "asc",
      )),
    );
  if (status === "upcoming")
    rows.push(
      ...(await scanOrgOccurrenceRange(
        ctx,
        organizationId,
        todayStart - SPAN_LOOKBACK_MS,
        todayStart,
        "asc",
      )),
    );
  if (status !== "upcoming")
    rows.push(
      ...(await scanOrgOccurrenceRange(
        ctx,
        organizationId,
        undefined,
        todayStart,
        "desc",
      )),
    );
  return rows;
}
function classifyUpcomingPast(
  occurrence: Doc<"occurrences">,
  todayStart: number,
  status: WorkshopStatus,
) {
  if (occurrence.endsAt > todayStart)
    return status === "past" ? null : "upcoming";
  return status === "all" || status === "past" ? "past" : null;
}
async function buildAttendeesForOccurrence(
  ctx: ReadCtx,
  args: WorkshopViewerArgs & {
    occurrence: Doc<"occurrences">;
    conversationForBooking: (
      bookingId: Id<"bookings">,
    ) => Promise<BookingConversation>;
    profilePfp: (profile: Doc<"userProfile">) => Promise<string | null>;
  },
) {
  const { occurrence, organizationId, viewerProfileId, viewerIsStaff } = args;
  const visibleBookings = (
    await listBookingDocsByOccurrence(ctx, {
      occurrenceId: occurrence._id,
      organizationId,
      limit: MAX_BOOKINGS_PER_OCCURRENCE,
    })
  ).rows.filter(
    (booking) =>
      viewerIsStaff || booking.participantProfileId === viewerProfileId,
  );
  const activeBookings = visibleBookings.filter(
    (booking) => !TERMINAL_BOOKING_STATUSES.has(booking.status),
  );
  const visibleRegistrations = (
    await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrence._id),
      )
      .take(MAX_REGISTRATIONS_PER_OCCURRENCE)
  ).filter(
    (registration) =>
      registration.organizationId === organizationId &&
      (viewerIsStaff || registration.participantProfileId === viewerProfileId),
  );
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
  const breakdown = new Map<string, number>();
  let cancelledCount = 0;
  for (const booking of visibleBookings) {
    breakdown.set(booking.status, (breakdown.get(booking.status) ?? 0) + 1);
    if (TERMINAL_BOOKING_STATUSES.has(booking.status)) cancelledCount++;
  }
  for (const registration of directRegistrations) {
    breakdown.set(
      registration.status,
      (breakdown.get(registration.status) ?? 0) + 1,
    );
    if (registration.status === "cancelled") cancelledCount++;
  }
  const statusBreakdown: Record<string, number> = {};
  for (const [key, count] of [...breakdown.entries()].sort(([a], [b]) =>
    compareStrings(a, b),
  ))
    statusBreakdown[key] = count;
  const attendees: Array<WorkshopAttendee> = [];
  for (const booking of activeBookings) {
    const profile = await getProfileById(ctx, booking.participantProfileId);
    if (!profile) continue;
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
      email:
        viewerIsStaff || booking.participantProfileId === viewerProfileId
          ? profile.email
          : null,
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
    attendees.push({
      projectId: null,
      bookingId: null,
      registrationId: registration._id,
      userId: registration.participantProfileId,
      name: profile.name,
      email:
        viewerIsStaff || registration.participantProfileId === viewerProfileId
          ? profile.email
          : null,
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
  resolveResource: Resolver<Id<"catalogResources">>;
  resolveMaterial: Resolver<Id<"catalogMaterials">>;
}) {
  const { occurrence, eventType, attendeeData } = args;
  const resources = (
    await Promise.all(
      [...new Set(occurrence.resourceIds)].map(args.resolveResource),
    )
  ).flatMap((ref) => (ref ? [ref] : []));
  const availableMaterials = (
    await Promise.all(
      [...new Set(occurrence.materialIds)].map(args.resolveMaterial),
    )
  ).flatMap((ref) => (ref ? [ref] : []));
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
export async function listWorkshopEventsForViewer(
  ctx: ReadCtx,
  args: ListWorkshopEventsArgs,
) {
  assertWorkshopStartTime(args.startTime);
  const { organizationId, organizationTimeZone, viewerProfileId } = args;
  const status: WorkshopStatus = args.status ?? "upcoming";
  const isStaffTier = args.viewerIsStaff;
  const todayStart = zonedDayBounds(organizationTimeZone, Date.now()).startMs;
  const occurrenceRows = await collectOccurrenceRows(ctx, {
    organizationId,
    todayStart,
    status,
  });
  const loadEventType = cached((eventTypeId: Id<"eventTypes">) =>
    ctx.db.get("eventTypes", eventTypeId),
  );
  const resolveResource: Resolver<Id<"catalogResources">> = cached(
    async (resourceId) => {
      const doc = await getResourceById(ctx, { organizationId, resourceId });
      return doc && (isStaffTier || isModerationVisible(doc.moderationStatus))
        ? { _id: doc._id, name: doc.name }
        : null;
    },
  );
  const resolveMaterial: Resolver<Id<"catalogMaterials">> = cached(
    async (materialId) => {
      const doc = await getMaterialById(ctx, { organizationId, materialId });
      return doc && (isStaffTier || isModerationVisible(doc.moderationStatus))
        ? { _id: doc._id, name: doc.name }
        : null;
    },
  );
  const profilePfp = cached(
    async (profile: Doc<"userProfile">) =>
      await getSafeProfilePicUrl(ctx, profile.profilePic),
    (profile) => profile._id,
  );
  const conversationForBooking = cached(
    async (bookingId: Id<"bookings">): Promise<BookingConversation> => {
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
    if (
      !Number.isSafeInteger(occurrence.startsAt) ||
      !Number.isSafeInteger(occurrence.endsAt) ||
      Math.abs(occurrence.startsAt) > MAX_DATE_MS ||
      Math.abs(occurrence.endsAt) > MAX_DATE_MS ||
      occurrence.endsAt <= occurrence.startsAt
    )
      continue;
    if (args.serviceId && occurrence.eventTypeId !== args.serviceId) continue;
    if (args.startTime !== undefined && occurrence.startsAt !== args.startTime)
      continue;
    const eventType = await loadEventType(occurrence.eventTypeId);
    if (!eventType || eventType.organizationId !== organizationId) continue;
    if (
      !isStaffTier &&
      (eventType.status !== "active" ||
        eventType.visibility === "private" ||
        !isModerationVisible(eventType.moderationStatus))
    )
      continue;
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
