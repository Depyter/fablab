// Shared resource-capacity and overlap guards for booking creation, line
import { ConvexError } from "convex/values";
import {
  canFitQuantity,
  type QuantifiedWindow,
} from "../../../shared/availability";
import { MAX_WINDOW_DURATION_MS, MS_PER_DAY } from "../../../shared/primitives";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { getResourceById } from "../../catalog/helpers";
import { listOccurrenceDocsByOrgWindow } from "../../events/service";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
export const MAX_CAPACITY_WINDOWS = 1000;
export const MAX_OVERLAP_LINES = 1000;
export const CAPACITY_LOOKBACK_MS = 32 * MS_PER_DAY;
interface BookingMeta {
  status: string;
  occurrenceId?: Id<"occurrences">;
}
export type BookingMetaCache = Map<Id<"bookings">, BookingMeta | null>;
export interface OccurrenceRef {
  _id: Id<"occurrences">;
  startsAt: number;
  endsAt: number;
}
export async function loadAvailableResource(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
  },
): Promise<Doc<"catalogResources">> {
  const resource = await getResourceById(ctx, args);
  if (!resource) {
    throw new ConvexError("Resource not found in this organization");
  }
  if (resource.status !== "available") {
    throw new ConvexError(`Resource ${resource.name} is ${resource.status}`);
  }
  return resource;
}
export interface ResourceOccupancy {
  lines: Array<QuantifiedWindow>;
  occurrences: Array<QuantifiedWindow>;
  creditedBookings: Set<Id<"bookings">>;
}
export async function loadResourceOccupancy(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
    windowStart: number;
    windowEnd: number;
    excludeLineId?: Id<"bookingLines">;
    excludeLineIds?: ReadonlySet<Id<"bookingLines">>;
    ownedOccurrence: OccurrenceRef | null;
    metaCache?: BookingMetaCache;
  },
): Promise<ResourceOccupancy> {
  const rawLines = await ctx.db
    .query("bookingLines")
    .withIndex("by_resource_start", (q) =>
      q
        .eq("resourceId", args.resourceId)
        .gte("startsAt", args.windowStart - CAPACITY_LOOKBACK_MS)
        .lt("startsAt", args.windowEnd),
    )
    .take(MAX_CAPACITY_WINDOWS + 1);
  if (rawLines.length > MAX_CAPACITY_WINDOWS) {
    throw new ConvexError(
      "Too many resource bookings to validate capacity for this window",
    );
  }
  const metaCache =
    args.metaCache ?? new Map<Id<"bookings">, BookingMeta | null>();
  const lines: Array<QuantifiedWindow> = [];
  // The occurrence owns one unit per resource; absorb it at most once per
  // (bookingId, resourceId), not once per linked booking line.
  const creditedBookings = new Set<Id<"bookings">>();
  for (const line of rawLines) {
    if (line.organizationId !== args.organizationId) continue;
    if (
      line._id === args.excludeLineId ||
      args.excludeLineIds?.has(line._id) === true
    ) {
      continue;
    }
    if (line.startsAt >= args.windowEnd || line.endsAt <= args.windowStart) {
      continue;
    }
    let meta = metaCache.get(line.bookingId);
    if (meta === undefined) {
      const owner = await ctx.db.get("bookings", line.bookingId);
      meta =
        owner && owner.organizationId === args.organizationId
          ? { status: owner.status, occurrenceId: owner.occurrenceId }
          : null;
      metaCache.set(line.bookingId, meta);
    }
    if (
      meta === null ||
      meta.status === "cancelled" ||
      meta.status === "rejected"
    ) {
      continue;
    }
    const owned = args.ownedOccurrence;
    if (
      owned !== null &&
      meta.occurrenceId === owned._id &&
      line.startsAt === owned.startsAt &&
      line.endsAt === owned.endsAt &&
      line.quantity > 0 &&
      !creditedBookings.has(line.bookingId)
    ) {
      creditedBookings.add(line.bookingId);
      const excess = line.quantity - 1;
      if (excess > 0) {
        lines.push({
          startTime: line.startsAt,
          endTime: line.endsAt,
          quantity: excess,
        });
      }
      continue;
    }
    lines.push({
      startTime: line.startsAt,
      endTime: line.endsAt,
      quantity: line.quantity,
    });
  }
  const occurrenceScan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
    rangeStart: args.windowStart - CAPACITY_LOOKBACK_MS,
    rangeEndExclusive: args.windowEnd,
    limit: MAX_CAPACITY_WINDOWS,
  });
  if (occurrenceScan.truncated) {
    throw new ConvexError(
      "Too many occurrence windows to validate resource capacity",
    );
  }
  const occurrences: Array<QuantifiedWindow> = [];
  for (const occurrence of occurrenceScan.rows) {
    if (
      occurrence.status === "scheduled" &&
      occurrence.resourceIds.includes(args.resourceId) &&
      occurrence.startsAt < args.windowEnd &&
      args.windowStart < occurrence.endsAt
    ) {
      occurrences.push({
        startTime: occurrence.startsAt,
        endTime: occurrence.endsAt,
        quantity: 1,
      });
    }
  }
  return { lines, occurrences, creditedBookings };
}
export function assertResourceCapacityFits(
  resource: Doc<"catalogResources">,
  existing: ReadonlyArray<QuantifiedWindow>,
  windowStart: number,
  windowEnd: number,
  unitsToValidate: number,
): void {
  if (
    !canFitQuantity(
      existing,
      { startTime: windowStart, endTime: windowEnd },
      unitsToValidate,
      resource.quantityTotal,
    )
  ) {
    throw new ConvexError(
      `Resource ${resource.name} is over capacity for the requested window`,
    );
  }
}
export async function assertNoOverlappingServiceJobLines(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
    startTime: number;
    endTime: number;
    excludeBookingId?: Id<"bookings">;
  },
): Promise<void> {
  // A line can start up to MAX_WINDOW_DURATION_MS before the requested start
  // and still overlap it; overflow is an explicit error, not a silent cap.
  const lines = await ctx.db
    .query("bookingLines")
    .withIndex("by_org_start", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .gte("startsAt", args.startTime - MAX_WINDOW_DURATION_MS)
        .lt("startsAt", args.endTime),
    )
    .take(MAX_OVERLAP_LINES + 1);
  if (lines.length > MAX_OVERLAP_LINES) {
    throw new ConvexError(
      "Too many booking lines in this window to verify availability",
    );
  }
  const bookingCache = new Map<Id<"bookings">, Doc<"bookings"> | null>();
  for (const line of lines) {
    if (line.organizationId !== args.organizationId) continue;
    if (line.bookingId === args.excludeBookingId) continue;
    if (line.startsAt >= args.endTime || line.endsAt <= args.startTime) {
      continue;
    }
    let booking = bookingCache.get(line.bookingId);
    if (booking === undefined) {
      booking = await ctx.db.get("bookings", line.bookingId);
      bookingCache.set(line.bookingId, booking);
    }
    if (
      !booking ||
      booking.organizationId !== args.organizationId ||
      booking.eventTypeId !== args.eventTypeId ||
      booking.status === "cancelled" ||
      booking.status === "rejected"
    ) {
      continue;
    }
    throw new ConvexError("This timeslot is already booked.");
  }
}
