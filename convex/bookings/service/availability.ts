// Phase 3/7 bookings availability domain service: resolves an organization's
// public booked/occupied time windows for an event type on a calendar day.
// Only opaque usage ids and windows are returned — never customer names,
// booking ids, or event details. Compatibility entrypoint ../availability.ts
// stays a thin publicQuery/validator wrapper over this service.
//
// Cross-domain reads route through the identity (organization) and events
// (event type, occurrences) service barrels; only bookings/bookingLines tables
// are read directly here.
import { ConvexError } from "convex/values";
import { zonedDayBounds } from "../../../shared/zonedTime";
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import {
  getEventTypeById,
  listOccurrenceDocsByOrgWindow,
} from "../../events/service";
import {
  getActiveOrganizationBySlug,
  getOldestActiveOrganization,
} from "../../identity/service";
import { isModerationVisible } from "../../lib/moderationState";

const DAY_MS = 86_400_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const LOOKBACK_MS = 31 * DAY_MS;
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

function assertValidEpochMs(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_DATE_MS) {
    throw new ConvexError(
      `${field} must be a safe integer epoch-ms timestamp within Date range`,
    );
  }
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
  assertValidEpochMs(args.date, "date");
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

  const bounds = zonedDayBounds(eventType.timeZone, args.date);
  assertValidEpochMs(bounds.startMs, "day window start");
  assertValidEpochMs(bounds.endMs, "day window end");
  const slots: BookedSlot[] = [];
  const seenWindows = new Set<string>();
  const addSlot = (slot: BookedSlot) => {
    const key = `${slot.startTime}:${slot.endTime}`;
    if (seenWindows.has(key)) return;
    seenWindows.add(key);
    slots.push(slot);
  };

  // Booking lines overlapping the day: window-scoped by_org_start scan
  // covering the 31-day max line duration, then validate owning bookings.
  const lineRows = await ctx.db
    .query("bookingLines")
    .withIndex("by_org_start", (q) =>
      q
        .eq("organizationId", org._id)
        .gte("startsAt", bounds.startMs - LOOKBACK_MS)
        .lt("startsAt", bounds.endMs),
    )
    .take(MAX_CANDIDATE_LINES + 1);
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

  const occurrenceScan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: org._id,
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
      a.source.localeCompare(b.source) ||
      a.usageId.localeCompare(b.usageId),
  );
  return slots;
}
