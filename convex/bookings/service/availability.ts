// Bookings availability domain service: resolves an organization's public
// booked/occupied time windows for an event type on a calendar day. Only opaque
// usage ids and windows are returned — never customer names, booking ids, or
// event details. Compatibility entrypoint ../availability.ts stays a thin
// publicQuery/validator wrapper over this service.
//
// Cross-domain reads route through the identity (organization) and events
// (event type, occurrences) service barrels; only bookings/bookingLines tables
// are read directly here.
import { ConvexError } from "convex/values";
import { MAX_WINDOW_DURATION_MS } from "../../../shared/primitives";
import { zonedDayBounds } from "../../../shared/zonedTime";
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { getResourceById } from "../../catalog/service";
import {
  getEventTypeById,
  listOccurrenceDocsByTypeWindow,
} from "../../events/service";
import {
  getActiveOrganizationBySlug,
  getOldestActiveOrganization,
} from "../../identity/service";
import {
  assertEpochMs,
  compareStrings,
  MAX_DATE_MS,
} from "../../lib/invariants";
import { isModerationVisible } from "../../lib/moderationState";

const LOOKBACK_MS = MAX_WINDOW_DURATION_MS;
const MAX_CANDIDATE_LINES = 1000;
const MAX_CANDIDATE_OCCURRENCES = 1000;

type ReadCtx = Pick<QueryCtx, "db">;

/** Opaque public availability slot (no booking/customer/event details). */
export interface BookedSlot {
  usageId: string;
  startTime: number;
  endTime: number;
  source: "bookingLine" | "occurrence";
}

/** Arguments for `getBookedTimeSlots`. */
export interface GetBookedTimeSlotsArgs {
  orgSlug?: string;
  eventTypeId: Id<"eventTypes">;
  date: number;
  resourceId?: Id<"catalogResources">;
  excludeLineId?: Id<"bookingLines">;
}

async function resolveOrganization(
  ctx: ReadCtx,
  orgSlug: string | undefined,
): Promise<Doc<"organizations"> | null> {
  if (orgSlug !== undefined) {
    return await getActiveOrganizationBySlug(ctx, orgSlug);
  }
  return await getOldestActiveOrganization(ctx);
}

/**
 * Booked/occupied slots for an event type on the calendar day containing
 * `date` (zoned to the event type's time zone). Public visibility is
 * fail-closed: event types and bookings are shown only when moderation
 * completed `clean` (private event types always return empty; unlisted types
 * stay accessible by explicit id).
 */
export async function getBookedTimeSlots(
  ctx: ReadCtx,
  args: GetBookedTimeSlotsArgs,
): Promise<Array<BookedSlot>> {
  assertEpochMs(args.date, "date");
  const org = await resolveOrganization(ctx, args.orgSlug);
  if (!org) return [];
  const eventType = await getEventTypeById(ctx, {
    organizationId: org._id,
    eventTypeId: args.eventTypeId,
  });
  if (!eventType) return [];
  if (eventType.status !== "active") return [];
  // Public availability must not expose private event types. Unlisted types
  // stay allowed for explicit-id access (matching getPublicEventType once a
  // booking page already knows the id); private ones are rejected as empty.
  if (eventType.visibility === "private") return [];
  if (!isModerationVisible(eventType.moderationStatus)) return [];

  const resourceId = args.resourceId;
  if (resourceId !== undefined) {
    const resource = await getResourceById(ctx, {
      organizationId: org._id,
      resourceId,
    });
    if (!resource || resource.organizationId !== org._id) return [];
  }

  const bounds = zonedDayBounds(eventType.timeZone, args.date);
  assertEpochMs(bounds.startMs, "day window start");
  assertEpochMs(bounds.endMs, "day window end");
  const slots: BookedSlot[] = [];
  const seenWindows = new Set<string>();
  const addSlot = (slot: BookedSlot) => {
    const key = `${slot.startTime}:${slot.endTime}`;
    if (seenWindows.has(key)) return;
    seenWindows.add(key);
    slots.push(slot);
  };

  // Booking lines overlapping the day: when resourceId is supplied, scope to
  // that resource via by_resource_start instead of scanning the whole org.
  const lineRows = await (resourceId !== undefined
    ? ctx.db.query("bookingLines").withIndex("by_resource_start", (q) =>
        q
          .eq("resourceId", resourceId)
          .gte("startsAt", bounds.startMs - LOOKBACK_MS)
          .lt("startsAt", bounds.endMs),
      )
    : ctx.db.query("bookingLines").withIndex("by_org_start", (q) =>
        q
          .eq("organizationId", org._id)
          .gte("startsAt", bounds.startMs - LOOKBACK_MS)
          .lt("startsAt", bounds.endMs),
      )
  ).take(MAX_CANDIDATE_LINES + 1);
  if (lineRows.length > MAX_CANDIDATE_LINES) {
    throw new ConvexError("Too many booked lines for the requested day");
  }
  const bookingCache = new Map<Id<"bookings">, Doc<"bookings"> | null>();
  for (const line of lineRows) {
    if (line.organizationId !== org._id) continue;
    if (line.startsAt >= bounds.endMs || line.endsAt <= bounds.startMs) {
      continue;
    }
    if (args.excludeLineId && line._id === args.excludeLineId) continue;
    if (args.resourceId && line.resourceId !== args.resourceId) continue;
    let booking = bookingCache.get(line.bookingId);
    if (booking === undefined) {
      booking = await ctx.db.get("bookings", line.bookingId);
      bookingCache.set(line.bookingId, booking);
    }
    if (!booking || booking.organizationId !== org._id) continue;
    if (booking.eventTypeId !== args.eventTypeId) continue;
    if (booking.status === "cancelled" || booking.status === "rejected") {
      continue;
    }
    if (!isModerationVisible(booking.moderationStatus)) {
      continue;
    }
    addSlot({
      usageId: line._id,
      startTime: line.startsAt,
      endTime: line.endsAt,
      source: "bookingLine",
    });
  }

  const occurrenceScan = await listOccurrenceDocsByTypeWindow(ctx, {
    eventTypeId: args.eventTypeId,
    status: "scheduled",
    rangeStart: Math.max(bounds.startMs - LOOKBACK_MS, -MAX_DATE_MS),
    rangeEndExclusive: bounds.endMs,
    limit: MAX_CANDIDATE_OCCURRENCES,
  });
  if (occurrenceScan.truncated) {
    throw new ConvexError("Too many occurrences for the requested day");
  }
  for (const occurrence of occurrenceScan.rows) {
    if (occurrence.organizationId !== org._id) continue;
    if (occurrence.eventTypeId !== args.eventTypeId) continue;
    if (occurrence.status !== "scheduled") continue;
    if (
      occurrence.startsAt >= bounds.endMs ||
      occurrence.endsAt <= bounds.startMs
    ) {
      continue;
    }
    if (args.resourceId && !occurrence.resourceIds.includes(args.resourceId)) {
      continue;
    }
    addSlot({
      usageId: occurrence._id,
      startTime: occurrence.startsAt,
      endTime: occurrence.endsAt,
      source: "occurrence",
    });
  }

  slots.sort(
    (a, b) =>
      a.startTime - b.startTime ||
      a.endTime - b.endTime ||
      compareStrings(a.source, b.source) ||
      compareStrings(a.usageId, b.usageId),
  );
  return slots;
}
