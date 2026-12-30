// Events domain service: owns occurrences and eventSeries table access,
// recurring materialization, resource/material capacity validation,
// rescheduling with eager booking-line moves, cancellation/completion
// cascades, public visibility gating, and audit/outbox writes.
//
// The Convex endpoints in ../occurrences.ts stay thin authz/validator
// wrappers over these functions; other domains should call the exported
// helpers below instead of reading or writing the occurrences table directly.
// Boundary routing: booking/line/payment reads and line moves route through
// the bookings service, catalog reads through the catalog service, and notify
// helpers through the notify service. Direct `ctx.db` access in this module is
// limited to events-domain tables (events/occurrences/series/registrations).
import { ConvexError } from "convex/values";
import {
  canFitQuantity,
  type QuantifiedWindow,
} from "../../../shared/availability";
import { deriveStockStatus } from "../../../shared/ledger";
import { MAX_WINDOW_DURATION_MS, MS_PER_DAY } from "../../../shared/primitives";
import type { RecurrenceRule } from "../../../shared/schedule";
import { expandRecurrenceZoned } from "../../../shared/zonedTime";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import {
  listActiveBookingLinesForResourceWindow,
  listBookingDocsByOccurrence,
  listBookingLineDocsByBooking,
  moveBookingLinesForOccurrenceReschedule,
  sumRecordedPaymentsByBooking,
} from "../../bookings/service";
import { getMaterialById, getResourceById } from "../../catalog/service";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import {
  assertEpochMs,
  MAX_DATE_MS,
  resolveScanLimit,
  resolveSortOrder,
  sliceLookaheadPage,
} from "../../lib/invariants";
import { isModerationVisible } from "../../lib/moderationState";
import {
  decodeCursorTimeFields,
  decodeJsonCursorObject,
  encodeCursorTimeFields,
} from "../../lib/pagination";
import {
  cancelNotificationsForAggregate,
  cancelRemindersForAggregate,
} from "../../notify/service";
import { emitDomainEvent } from "../../outbox/service";
import { loadEventType } from "./eventTypes";
import {
  countSeatHolding,
  MAX_LIST_SCAN,
  MAX_OCCURRENCE_REGISTRATION_SCAN,
  recountAndPromote,
} from "./registrations";

const DEFAULT_HORIZON_MS = 366 * MS_PER_DAY;
const MAX_OCCURRENCE_DURATION_MS = MAX_WINDOW_DURATION_MS;
const MAX_CAPACITY_SCAN = 1000;
/** Bounded look-ahead scan cap for `listUpcomingOccurrences` (500+1). */
const MAX_UPCOMING_OCCURRENCE_SCAN = 500;
/**
 * Fail-closed cap for `eventTypeResources`/`eventTypeMaterials` join rows read
 * during occurrence creation/series expansion (matches MAX_EVENT_TYPE_LINK_SCAN).
 */
const MAX_EVENT_TYPE_JOIN_SCAN = 1000;
/**
 * Fail-closed cap for existing occurrences read during series materialization
 * dedupe (matches the recurrence expansion horizon / MAX_OCCURRENCE_SCAN).
 */
const MAX_SERIES_OCCURRENCE_SCAN = 2000;

/** Hard cap for bounded occurrence document scans. */
export const MAX_OCCURRENCE_SCAN = 2000;

function validateOccurrenceRange(
  rangeStart: number | undefined,
  rangeEndExclusive: number | undefined,
): void {
  if (rangeStart !== undefined) assertEpochMs(rangeStart, "rangeStart");
  if (rangeEndExclusive !== undefined) {
    assertEpochMs(rangeEndExclusive, "rangeEndExclusive");
  }
  if (
    rangeStart !== undefined &&
    rangeEndExclusive !== undefined &&
    rangeStart >= rangeEndExclusive
  ) {
    throw new ConvexError("rangeStart must be before rangeEndExclusive");
  }
}

type DbCtx = Pick<MutationCtx, "db">;
type SchedulerCtx = Pick<MutationCtx, "db" | "scheduler">;
type ReadCtx = Pick<QueryCtx, "db">;

function assertOccurrenceWindow(startsAt: number, endsAt: number): void {
  assertEpochMs(startsAt, "startsAt");
  assertEpochMs(endsAt, "endsAt");
  if (endsAt <= startsAt) {
    throw new ConvexError("endsAt must be after startsAt");
  }
  if (endsAt - startsAt > MAX_OCCURRENCE_DURATION_MS) {
    throw new ConvexError("Occurrence duration must not exceed 31 days");
  }
}

function assertPositiveCapacity(capacity: number): number {
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new ConvexError("capacity must be a positive integer");
  }
  return capacity;
}

function uniqueIds<T extends string>(ids: ReadonlyArray<T>): T[] {
  return [...new Set(ids)];
}

function sameIdSet(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, index) => value === sortedB[index]);
}

async function joinedResourceIds(
  ctx: Pick<MutationCtx, "db">,
  eventTypeId: Id<"eventTypes">,
): Promise<Array<Id<"catalogResources">>> {
  const joins = assertBoundedRows(
    await ctx.db
      .query("eventTypeResources")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
      .take(MAX_EVENT_TYPE_JOIN_SCAN + 1),
    MAX_EVENT_TYPE_JOIN_SCAN,
    "Event type resource links",
  );
  return joins.map((j) => j.resourceId);
}

async function joinedMaterialIds(
  ctx: Pick<MutationCtx, "db">,
  eventTypeId: Id<"eventTypes">,
): Promise<Array<Id<"catalogMaterials">>> {
  const joins = assertBoundedRows(
    await ctx.db
      .query("eventTypeMaterials")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
      .take(MAX_EVENT_TYPE_JOIN_SCAN + 1),
    MAX_EVENT_TYPE_JOIN_SCAN,
    "Event type material links",
  );
  return joins.map((j) => j.materialId);
}

interface OwnedByOccurrenceTracker {
  bookingIds: ReadonlySet<Id<"bookings">>;
  window: { startTime: number; endTime: number };
  resourceIds: ReadonlySet<Id<"catalogResources">>;
  /**
   * Bookings that already absorbed this occurrence's single unit for the
   * resource currently being validated (credit is per bookingId/resourceId,
   * matching creation semantics; excess quantities always count).
   */
  creditedBookingIds: Set<Id<"bookings">>;
}

async function tryBookingLineWindowsForResource(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
    window: { startTime: number; endTime: number };
    excludeLineIds?: ReadonlySet<Id<"bookingLines">>;
    ownedByOccurrence?: OwnedByOccurrenceTracker;
  },
): Promise<{ windows: QuantifiedWindow[]; truncated: boolean }> {
  const activeLines = await listActiveBookingLinesForResourceWindow(ctx, {
    organizationId: args.organizationId,
    resourceId: args.resourceId,
    rangeStart: args.window.startTime - 32 * MS_PER_DAY,
    rangeEndExclusive: args.window.endTime,
    excludeLineIds: args.excludeLineIds,
    limit: MAX_CAPACITY_SCAN,
  });
  if (activeLines.truncated) {
    return { windows: [], truncated: true };
  }
  const out: QuantifiedWindow[] = [];
  for (const line of activeLines.rows) {
    if (line.startsAt >= args.window.endTime) continue;
    if (line.endsAt <= args.window.startTime) continue;
    if (
      args.ownedByOccurrence?.resourceIds.has(args.resourceId) &&
      args.ownedByOccurrence.bookingIds.has(line.bookingId) &&
      line.startsAt === args.ownedByOccurrence.window.startTime &&
      line.endsAt === args.ownedByOccurrence.window.endTime &&
      line.quantity > 0 &&
      !args.ownedByOccurrence.creditedBookingIds.has(line.bookingId)
    ) {
      // Absorb at most the occurrence's single unit once per booking on this
      // resource; excess quantity on that line and any subsequent lines still
      // count toward pool capacity.
      args.ownedByOccurrence.creditedBookingIds.add(line.bookingId);
      const excess = line.quantity - 1;
      if (excess > 0) {
        out.push({
          startTime: line.startsAt,
          endTime: line.endsAt,
          quantity: excess,
        });
      }
      continue;
    }
    out.push({
      startTime: line.startsAt,
      endTime: line.endsAt,
      quantity: line.quantity,
    });
  }
  return { windows: out, truncated: false };
}

/**
 * Active bookingLine windows (excluding lines whose booking is cancelled/
 * rejected) occupying a resource, window-scoped via by_resource_start.
 */
async function bookingLineWindowsForResource(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
    window: { startTime: number; endTime: number };
    excludeLineIds?: ReadonlySet<Id<"bookingLines">>;
    ownedByOccurrence?: OwnedByOccurrenceTracker;
  },
): Promise<QuantifiedWindow[]> {
  const result = await tryBookingLineWindowsForResource(ctx, args);
  if (result.truncated) {
    throw new ConvexError(
      "Too many booking lines to validate resource capacity for this window",
    );
  }
  return result.windows;
}

async function queryOverlappingOccurrenceRows(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    rangeStart: number;
    rangeEnd: number;
  },
): Promise<{ rows: Array<Doc<"occurrences">>; truncated: boolean }> {
  const raw = await ctx.db
    .query("occurrences")
    .withIndex("by_org_start", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .gte("startsAt", args.rangeStart - 32 * MS_PER_DAY)
        .lt("startsAt", args.rangeEnd),
    )
    .take(MAX_CAPACITY_SCAN + 1);
  return sliceLookaheadPage(raw, MAX_CAPACITY_SCAN);
}

async function loadOverlappingScheduledOccurrences(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    rangeStart: number;
    rangeEnd: number;
    resourceId: Id<"catalogResources">;
    excludeOccurrenceId?: Id<"occurrences">;
  },
): Promise<QuantifiedWindow[]> {
  const scan = await queryOverlappingOccurrenceRows(ctx, args);
  if (scan.truncated) {
    throw new ConvexError(
      "Too many overlapping occurrences to validate resource capacity",
    );
  }
  return scan.rows
    .filter(
      (o) =>
        o.status === "scheduled" &&
        o._id !== args.excludeOccurrenceId &&
        o.resourceIds.includes(args.resourceId) &&
        o.startsAt < args.rangeEnd &&
        args.rangeStart < o.endsAt,
    )
    .map((o) => ({
      startTime: o.startsAt,
      endTime: o.endsAt,
      quantity: 1,
    }));
}

async function validateOccurrenceResources(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
    window: { startTime: number; endTime: number };
    excludeOccurrenceId?: Id<"occurrences">;
  },
): Promise<void> {
  for (const resourceId of args.resourceIds) {
    const resource = await getResourceById(ctx, {
      organizationId: args.organizationId,
      resourceId,
    });
    if (!resource) {
      throw new ConvexError("Resource not found in this organization");
    }
    if (resource.status !== "available") {
      throw new ConvexError(`Resource ${resource.name} is ${resource.status}`);
    }
    const quantified: QuantifiedWindow[] =
      await loadOverlappingScheduledOccurrences(ctx, {
        organizationId: args.organizationId,
        rangeStart: args.window.startTime,
        rangeEnd: args.window.endTime,
        resourceId,
        excludeOccurrenceId: args.excludeOccurrenceId,
      });
    quantified.push(
      ...(await bookingLineWindowsForResource(ctx, {
        organizationId: args.organizationId,
        resourceId,
        window: args.window,
      })),
    );
    if (!canFitQuantity(quantified, args.window, 1, resource.quantityTotal)) {
      throw new ConvexError(
        `Resource ${resource.name} is over capacity at ${new Date(args.window.startTime).toISOString()}`,
      );
    }
  }
}

async function validateOccurrenceMaterials(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    materialIds: ReadonlyArray<Id<"catalogMaterials">>;
  },
): Promise<void> {
  for (const materialId of args.materialIds) {
    const material = await getMaterialById(ctx, {
      organizationId: args.organizationId,
      materialId,
    });
    if (!material) {
      throw new ConvexError("Material not found in this organization");
    }
    if (
      deriveStockStatus(
        material.currentStockMilli,
        material.reorderThresholdMilli,
      ) === "OUT_OF_STOCK"
    ) {
      throw new ConvexError(`Material ${material.name} is out of stock`);
    }
  }
}

function recurrenceRuleFor(
  eventType: Doc<"eventTypes">,
): RecurrenceRule | null {
  if (!eventType.recurrenceFreq) return null;
  const base = {
    interval: eventType.recurrenceInterval ?? 1,
    count: eventType.recurrenceCount,
    until: eventType.recurrenceUntil,
  };
  switch (eventType.recurrenceFreq) {
    case "daily":
      return { freq: "daily", ...base };
    case "weekly":
      return { freq: "weekly", ...base, byWeekday: eventType.byWeekday ?? [] };
    case "monthly":
      return {
        freq: "monthly",
        ...base,
        byMonthDay: eventType.byMonthDay ?? [],
      };
    case "yearly":
      return {
        freq: "yearly",
        ...base,
        byMonth: undefined,
        byMonthDay: eventType.byMonthDay ?? [],
      };
  }
}

interface OccurrenceWindow {
  startTime: number;
  endTime: number;
}

function collectSeriesWindows(args: {
  eventType: Doc<"eventTypes">;
  firstStartTime: number;
  firstEndTime: number;
  rangeStart?: number;
  rangeEndExclusive?: number;
}): OccurrenceWindow[] {
  const { eventType } = args;
  const rule = recurrenceRuleFor(eventType);
  if (rule) {
    return expandRecurrenceZoned({
      rule,
      firstStartTime: args.firstStartTime,
      firstEndTime: args.firstEndTime,
      timeZone: eventType.timeZone,
      rangeStart: args.rangeStart,
      rangeEndExclusive:
        args.rangeEndExclusive ??
        (rule.count === undefined && rule.until === undefined
          ? args.firstStartTime + DEFAULT_HORIZON_MS
          : undefined),
      maxOccurrences: 2000,
    });
  }
  return [
    {
      startTime: args.firstStartTime,
      endTime: args.firstEndTime,
    },
  ].filter(
    (w) =>
      (args.rangeStart === undefined || w.endTime > args.rangeStart) &&
      (args.rangeEndExclusive === undefined ||
        w.startTime < args.rangeEndExclusive),
  );
}

async function preloadSeriesCatalogDocs(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
    materialIds: ReadonlyArray<Id<"catalogMaterials">>;
  },
): Promise<{
  resourceById: Map<Id<"catalogResources">, Doc<"catalogResources"> | null>;
  materialById: Map<Id<"catalogMaterials">, Doc<"catalogMaterials"> | null>;
}> {
  const [resources, materials] = await Promise.all([
    Promise.all(
      args.resourceIds.map((resourceId) =>
        getResourceById(ctx, {
          organizationId: args.organizationId,
          resourceId,
        }),
      ),
    ),
    Promise.all(
      args.materialIds.map((materialId) =>
        getMaterialById(ctx, {
          organizationId: args.organizationId,
          materialId,
        }),
      ),
    ),
  ]);
  const resourceById = new Map<
    Id<"catalogResources">,
    Doc<"catalogResources"> | null
  >();
  for (let i = 0; i < args.resourceIds.length; i++) {
    const id = args.resourceIds[i];
    if (id !== undefined) resourceById.set(id, resources[i] ?? null);
  }
  const materialById = new Map<
    Id<"catalogMaterials">,
    Doc<"catalogMaterials"> | null
  >();
  for (let i = 0; i < args.materialIds.length; i++) {
    const id = args.materialIds[i];
    if (id !== undefined) materialById.set(id, materials[i] ?? null);
  }
  return { resourceById, materialById };
}

// Hoist a single union capacity scan across all pending windows so
// materializing W occurrences with R resources is O(R) queries instead of
// O(W * R * O). Fall back to per-window queries only when the union span
// itself exceeds MAX_CAPACITY_SCAN.
async function buildSeriesCapacityCache(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
    pendingWindows: ReadonlyArray<OccurrenceWindow>;
    resourceById: ReadonlyMap<
      Id<"catalogResources">,
      Doc<"catalogResources"> | null
    >;
  },
): Promise<{
  occurrencesByResource: Map<Id<"catalogResources">, QuantifiedWindow[]> | null;
  unionBookingLinesByResource: Map<
    Id<"catalogResources">,
    QuantifiedWindow[] | null
  >;
}> {
  const unionBookingLinesByResource = new Map<
    Id<"catalogResources">,
    QuantifiedWindow[] | null
  >();
  const firstBadResourceIdx = args.resourceIds.findIndex((resourceId) => {
    const resource = args.resourceById.get(resourceId);
    return resource?.status !== "available";
  });
  const firstPending = args.pendingWindows[0];
  if (
    args.resourceIds.length === 0 ||
    firstPending === undefined ||
    firstBadResourceIdx === 0
  ) {
    return { occurrencesByResource: null, unionBookingLinesByResource };
  }
  let minStart = firstPending.startTime;
  let maxEnd = firstPending.endTime;
  for (const pw of args.pendingWindows) {
    if (pw.startTime < minStart) minStart = pw.startTime;
    if (pw.endTime > maxEnd) maxEnd = pw.endTime;
  }
  const unionScan = await queryOverlappingOccurrenceRows(ctx, {
    organizationId: args.organizationId,
    rangeStart: minStart,
    rangeEnd: maxEnd,
  });
  if (unionScan.truncated) {
    return { occurrencesByResource: null, unionBookingLinesByResource };
  }
  const occurrencesByResource = new Map<
    Id<"catalogResources">,
    QuantifiedWindow[]
  >();
  for (const resourceId of args.resourceIds) {
    occurrencesByResource.set(resourceId, []);
  }
  for (const o of unionScan.rows) {
    if (o.status !== "scheduled") continue;
    const entry: QuantifiedWindow = {
      startTime: o.startsAt,
      endTime: o.endsAt,
      quantity: 1,
    };
    for (const resourceId of args.resourceIds) {
      if (o.resourceIds.includes(resourceId)) {
        occurrencesByResource.get(resourceId)?.push(entry);
      }
    }
  }
  const unionWindow = { startTime: minStart, endTime: maxEnd };
  const checkCount =
    firstBadResourceIdx === -1 ? args.resourceIds.length : firstBadResourceIdx;
  for (let i = 0; i < checkCount; i++) {
    const resourceId = args.resourceIds[i];
    if (!resourceId) continue;
    const lineScan = await tryBookingLineWindowsForResource(ctx, {
      organizationId: args.organizationId,
      resourceId,
      window: unionWindow,
    });
    unionBookingLinesByResource.set(
      resourceId,
      lineScan.truncated ? null : lineScan.windows,
    );
  }
  return { occurrencesByResource, unionBookingLinesByResource };
}

async function seriesWindowConflict(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
    materialIds: ReadonlyArray<Id<"catalogMaterials">>;
    resourceById: ReadonlyMap<
      Id<"catalogResources">,
      Doc<"catalogResources"> | null
    >;
    materialById: ReadonlyMap<
      Id<"catalogMaterials">,
      Doc<"catalogMaterials"> | null
    >;
    occurrencesByResource: ReadonlyMap<
      Id<"catalogResources">,
      QuantifiedWindow[]
    > | null;
    unionBookingLinesByResource: ReadonlyMap<
      Id<"catalogResources">,
      QuantifiedWindow[] | null
    >;
    window: OccurrenceWindow;
  },
): Promise<string | null> {
  const w = args.window;
  // Resource capacity: each occurrence consumes 1 unit of each required
  // resource; overlapping occurrences must not exceed quantityTotal.
  for (const resourceId of args.resourceIds) {
    const resource = args.resourceById.get(resourceId) ?? null;
    if (!resource) {
      return `resource ${resourceId} not found (deleted)`;
    }
    if (resource.status !== "available") {
      return `resource ${resource.name} is ${resource.status}`;
    }
    let quantified: QuantifiedWindow[];
    const cachedOccurrences = args.occurrencesByResource?.get(resourceId);
    if (cachedOccurrences !== undefined) {
      quantified = cachedOccurrences.filter(
        (q) => q.startTime < w.endTime && w.startTime < q.endTime,
      );
    } else {
      quantified = await loadOverlappingScheduledOccurrences(ctx, {
        organizationId: args.organizationId,
        rangeStart: w.startTime,
        rangeEnd: w.endTime,
        resourceId,
      });
    }
    const cachedBookingLines = args.unionBookingLinesByResource.get(resourceId);
    if (cachedBookingLines !== undefined && cachedBookingLines !== null) {
      for (const lineWindow of cachedBookingLines) {
        if (
          lineWindow.startTime < w.endTime &&
          w.startTime < lineWindow.endTime
        ) {
          quantified.push(lineWindow);
        }
      }
    } else {
      quantified.push(
        ...(await bookingLineWindowsForResource(ctx, {
          organizationId: args.organizationId,
          resourceId,
          window: w,
        })),
      );
    }
    if (!canFitQuantity(quantified, w, 1, resource.quantityTotal)) {
      return `resource ${resource.name} over capacity at ${new Date(w.startTime).toISOString()}`;
    }
  }
  for (const materialId of args.materialIds) {
    const material = args.materialById.get(materialId) ?? null;
    if (!material) {
      return `material ${materialId} not found (deleted)`;
    }
    if (
      deriveStockStatus(
        material.currentStockMilli,
        material.reorderThresholdMilli,
      ) === "OUT_OF_STOCK"
    ) {
      return `material ${material.name} is out of stock`;
    }
  }
  return null;
}

async function expandAndInsert(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    series: Doc<"eventSeries">;
    eventType: Doc<"eventTypes">;
    firstStartTime: number;
    firstEndTime: number;
    rangeStart?: number;
    rangeEndExclusive?: number;
  },
): Promise<{ inserted: number; skipped: number; conflicts: string[] }> {
  const { eventType } = args;
  const windows = collectSeriesWindows({
    eventType,
    firstStartTime: args.firstStartTime,
    firstEndTime: args.firstEndTime,
    rangeStart: args.rangeStart,
    rangeEndExclusive: args.rangeEndExclusive,
  });
  const [resourceIds, materialIds] = await Promise.all([
    joinedResourceIds(ctx, eventType._id),
    joinedMaterialIds(ctx, eventType._id),
  ]);

  const existing = assertBoundedRows(
    await ctx.db
      .query("occurrences")
      .withIndex("by_series_start", (q) =>
        q.eq("eventSeriesId", args.series._id),
      )
      .take(MAX_SERIES_OCCURRENCE_SCAN + 1),
    MAX_SERIES_OCCURRENCE_SCAN,
    "Existing occurrences for series materialization",
  );
  const existingStarts = new Set<number>();
  for (const o of existing) {
    existingStarts.add(o.startsAt);
    existingStarts.add(o.originalStartsAt ?? o.startsAt);
  }

  for (const w of windows) {
    assertOccurrenceWindow(w.startTime, w.endTime);
  }
  const pendingWindows = windows.filter(
    (w) => !existingStarts.has(w.startTime),
  );
  const catalog =
    pendingWindows.length > 0
      ? await preloadSeriesCatalogDocs(ctx, {
          organizationId: args.organizationId,
          resourceIds,
          materialIds,
        })
      : {
          resourceById: new Map<
            Id<"catalogResources">,
            Doc<"catalogResources"> | null
          >(),
          materialById: new Map<
            Id<"catalogMaterials">,
            Doc<"catalogMaterials"> | null
          >(),
        };
  const { occurrencesByResource, unionBookingLinesByResource } =
    await buildSeriesCapacityCache(ctx, {
      organizationId: args.organizationId,
      resourceIds,
      pendingWindows,
      resourceById: catalog.resourceById,
    });

  let inserted = 0;
  let skipped = 0;
  const conflicts: string[] = [];

  for (const w of windows) {
    if (existingStarts.has(w.startTime)) {
      skipped++;
      continue;
    }
    const conflict = await seriesWindowConflict(ctx, {
      organizationId: args.organizationId,
      resourceIds,
      materialIds,
      resourceById: catalog.resourceById,
      materialById: catalog.materialById,
      occurrencesByResource,
      unionBookingLinesByResource,
      window: w,
    });
    if (conflict) {
      conflicts.push(conflict);
      skipped++;
      continue;
    }
    await ctx.db.insert("occurrences", {
      organizationId: args.organizationId,
      eventSeriesId: args.series._id,
      eventTypeId: eventType._id,
      startsAt: w.startTime,
      endsAt: w.endTime,
      originalStartsAt: w.startTime,
      capacity: eventType.capacity,
      registeredCount: 0,
      status: "scheduled",
      resourceIds,
      materialIds,
    });
    if (occurrencesByResource !== null) {
      const insertedWindow: QuantifiedWindow = {
        startTime: w.startTime,
        endTime: w.endTime,
        quantity: 1,
      };
      for (const resourceId of resourceIds) {
        occurrencesByResource.get(resourceId)?.push(insertedWindow);
      }
    }
    existingStarts.add(w.startTime);
    inserted++;
  }
  return { inserted, skipped, conflicts };
}

/**
 * Load an occurrence by id scoped to an organization.
 *
 * Returns `null` when the occurrence does not exist or belongs to another
 * organization. Cross-domain callers should use this source helper instead of
 * reading the `occurrences` table directly.
 */
export async function getOccurrenceById(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
  },
): Promise<Doc<"occurrences"> | null> {
  const occurrence = await ctx.db.get("occurrences", args.occurrenceId);
  if (!occurrence || occurrence.organizationId !== args.organizationId) {
    return null;
  }
  return occurrence;
}

/** Shared window arguments for bounded occurrence doc scans. */
export interface OccurrenceDocWindowArgs {
  /** Inclusive lower bound on `startsAt` (`startsAt >= rangeStart`). */
  rangeStart?: number;
  /** Exclusive upper bound on `startsAt` (`startsAt < rangeEndExclusive`). */
  rangeEndExclusive?: number;
  /** Sort direction over `startsAt`; defaults to ascending index order. */
  order?: "asc" | "desc";
  /** Requested row cap in `[1, MAX_OCCURRENCE_SCAN]`; defaults to max. */
  limit?: number;
}

/** Arguments for `listOccurrenceDocsByOrgWindow`. */
export interface ListOccurrenceDocsByOrgWindowArgs
  extends OccurrenceDocWindowArgs {
  organizationId: Id<"organizations">;
  /**
   * Optional exact status filter. Supplying it selects the
   * `by_org_status_start` index; omitting it scans all statuses through
   * `by_org_start`.
   */
  status?: Doc<"occurrences">["status"];
  /** Opaque pagination cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

/** Bounded result for occurrence document scans with optional continuation. */
export interface ListOccurrenceDocsResult {
  rows: Array<Doc<"occurrences">>;
  truncated: boolean;
  /** Continuation cursor when `truncated` is true. */
  nextCursor?: string;
}

const OCCURRENCE_CURSOR_KEYS: ReadonlySet<string> = new Set([
  "startsAt",
  "creationTime",
  "creationTimeFraction",
  "id",
]);

interface OccurrencePageCursor {
  startsAt: number;
  creationTime: number;
  id: string;
}

function decodeOccurrencePageCursor(
  ctx: ReadCtx,
  raw: string,
): OccurrencePageCursor {
  const message = "Invalid occurrence page cursor";
  const obj = decodeJsonCursorObject(raw, "occurrence page cursor");
  const keys = Object.keys(obj);
  const startsAt = obj.startsAt;
  if (
    keys.length < 3 ||
    keys.length > 4 ||
    keys.some((key) => !OCCURRENCE_CURSOR_KEYS.has(key)) ||
    typeof startsAt !== "number" ||
    !Number.isSafeInteger(startsAt) ||
    Math.abs(startsAt) > MAX_DATE_MS
  ) {
    throw new ConvexError(message);
  }
  const creationTime = decodeCursorTimeFields(obj, message);
  const rawId = obj.id;
  if (typeof rawId !== "string" || rawId.length === 0) {
    throw new ConvexError(message);
  }
  if (
    typeof ctx.db.normalizeId === "function" &&
    ctx.db.normalizeId("occurrences", rawId) === null
  ) {
    throw new ConvexError(message);
  }
  return { startsAt, creationTime, id: rawId };
}

function encodeOccurrencePageCursor(occurrence: Doc<"occurrences">): string {
  return JSON.stringify({
    startsAt: occurrence.startsAt,
    ...encodeCursorTimeFields(occurrence._creationTime),
    id: occurrence._id,
  });
}

function applyOccurrenceWindowRange<R>(
  base: {
    gte(
      field: "startsAt",
      value: number,
    ): {
      lt(field: "startsAt", value: number): R;
      lte(field: "startsAt", value: number): R;
    };
  },
  opts: {
    asc: boolean;
    cursor: OccurrencePageCursor | null;
    lowerBound: number;
    rangeEndExclusive: number | undefined;
  },
): R {
  if (opts.asc) {
    return base
      .gte("startsAt", opts.lowerBound)
      .lt("startsAt", opts.rangeEndExclusive ?? MAX_DATE_MS + 1);
  }
  if (opts.cursor !== null) {
    // Descending cursor: clamp the index upper bound to the exclusive
    // range end so a cursor past `rangeEndExclusive` cannot leak rows
    // at/after the bound through the keyset filter below.
    if (
      opts.rangeEndExclusive !== undefined &&
      opts.rangeEndExclusive <= opts.cursor.startsAt
    ) {
      return base
        .gte("startsAt", opts.lowerBound)
        .lt("startsAt", opts.rangeEndExclusive);
    }
    return base
      .gte("startsAt", opts.lowerBound)
      .lte("startsAt", opts.cursor.startsAt);
  }
  return base
    .gte("startsAt", opts.lowerBound)
    .lt("startsAt", opts.rangeEndExclusive ?? MAX_DATE_MS + 1);
}

/**
 * Bounded raw occurrence doc scan for an organization over a `startsAt`
 * window, ordered by the index (`by_org_status_start` when `status` is
 * supplied, otherwise `by_org_start`). Bounds are inclusive `rangeStart` and
 * exclusive `rangeEndExclusive`; invalid bounds/order/limit/cursor throw.
 * Returns at most `limit` rows plus `truncated: true` and `nextCursor`
 * (a startsAt/creationTime/id keyset) when additional matching rows exist
 * past the cap, so callers can fail closed, surface truncation explicitly, or
 * continue paginating.
 */
export async function listOccurrenceDocsByOrgWindow(
  ctx: ReadCtx,
  args: ListOccurrenceDocsByOrgWindowArgs,
): Promise<ListOccurrenceDocsResult> {
  const limit = resolveScanLimit(args.limit, MAX_OCCURRENCE_SCAN);
  const order = resolveSortOrder(args.order);
  validateOccurrenceRange(args.rangeStart, args.rangeEndExclusive);
  const rangeStart = args.rangeStart;
  const rangeEndExclusive = args.rangeEndExclusive;
  const status = args.status;
  const cursor =
    args.cursor !== undefined
      ? decodeOccurrencePageCursor(ctx, args.cursor)
      : null;
  const asc = order === "asc";
  const ascLower =
    asc && cursor !== null
      ? rangeStart === undefined
        ? cursor.startsAt
        : Math.max(rangeStart, cursor.startsAt)
      : rangeStart;
  const lowerBound = ascLower ?? -MAX_DATE_MS - 1;
  const rangeOpts = { asc, cursor, lowerBound, rangeEndExclusive };
  const indexed =
    status !== undefined
      ? ctx.db
          .query("occurrences")
          .withIndex("by_org_status_start", (q) =>
            applyOccurrenceWindowRange(
              q.eq("organizationId", args.organizationId).eq("status", status),
              rangeOpts,
            ),
          )
      : ctx.db
          .query("occurrences")
          .withIndex("by_org_start", (q) =>
            applyOccurrenceWindowRange(
              q.eq("organizationId", args.organizationId),
              rangeOpts,
            ),
          );
  const raw = await indexed
    .order(order)
    // Keyset cursor tie-break skips same-key rows after the cursor;
    // the index range already seeks to the cursor key.
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) => {
      if (cursor === null) return true;
      if (asc) {
        return q.or(
          q.gt(q.field("startsAt"), cursor.startsAt),
          q.and(
            q.eq(q.field("startsAt"), cursor.startsAt),
            q.or(
              q.gt(q.field("_creationTime"), cursor.creationTime),
              q.and(
                q.eq(q.field("_creationTime"), cursor.creationTime),
                q.gt(q.field("_id"), cursor.id),
              ),
            ),
          ),
        );
      }
      return q.or(
        q.lt(q.field("startsAt"), cursor.startsAt),
        q.and(
          q.eq(q.field("startsAt"), cursor.startsAt),
          q.or(
            q.lt(q.field("_creationTime"), cursor.creationTime),
            q.and(
              q.eq(q.field("_creationTime"), cursor.creationTime),
              q.lt(q.field("_id"), cursor.id),
            ),
          ),
        ),
      );
    })
    .take(limit + 1);
  const { rows, truncated } = sliceLookaheadPage(raw, limit);
  const last = rows[rows.length - 1];
  return {
    rows,
    truncated,
    ...(truncated && last !== undefined
      ? { nextCursor: encodeOccurrencePageCursor(last) }
      : {}),
  };
}

/** Arguments for `listOccurrenceDocsByTypeWindow`. */
export interface ListOccurrenceDocsByTypeWindowArgs
  extends OccurrenceDocWindowArgs {
  eventTypeId: Id<"eventTypes">;
  /**
   * Optional organization scope check; when supplied, foreign-org rows are
   * filtered out of the returned slice.
   */
  organizationId?: Id<"organizations">;
  /**
   * Optional exact status filter. Supplying it selects the
   * `by_type_status_start` index; omitting it scans all statuses through
   * `by_type_start`.
   */
  status?: Doc<"occurrences">["status"];
}

function applyOptionalStartsAtBounds<
  Q extends {
    gte(
      field: "startsAt",
      value: number,
    ): { lt(field: "startsAt", value: number): R } & R;
    lt(field: "startsAt", value: number): R;
  },
  R,
>(
  base: Q,
  rangeStart: number | undefined,
  rangeEndExclusive: number | undefined,
): Q | R {
  if (rangeStart !== undefined && rangeEndExclusive !== undefined) {
    return base.gte("startsAt", rangeStart).lt("startsAt", rangeEndExclusive);
  }
  if (rangeStart !== undefined) {
    return base.gte("startsAt", rangeStart);
  }
  if (rangeEndExclusive !== undefined) {
    return base.lt("startsAt", rangeEndExclusive);
  }
  return base;
}

/**
 * Bounded raw occurrence doc scan for one event type over a `startsAt` window
 * ordered by `by_type_status_start` (with `status`) or `by_type_start`
 * (without). Same inclusive/exclusive window, validation, deterministic index
 * order, and `{ rows, truncated }` cap contract as
 * `listOccurrenceDocsByOrgWindow`; when `organizationId` is supplied, foreign
 * rows are ignored.
 */
export async function listOccurrenceDocsByTypeWindow(
  ctx: ReadCtx,
  args: ListOccurrenceDocsByTypeWindowArgs,
): Promise<{ rows: Array<Doc<"occurrences">>; truncated: boolean }> {
  const limit = resolveScanLimit(args.limit, MAX_OCCURRENCE_SCAN);
  const order = resolveSortOrder(args.order);
  validateOccurrenceRange(args.rangeStart, args.rangeEndExclusive);
  const rangeStart = args.rangeStart;
  const rangeEndExclusive = args.rangeEndExclusive;
  const status = args.status;
  const indexed =
    status !== undefined
      ? ctx.db
          .query("occurrences")
          .withIndex("by_type_status_start", (q) =>
            applyOptionalStartsAtBounds(
              q.eq("eventTypeId", args.eventTypeId).eq("status", status),
              rangeStart,
              rangeEndExclusive,
            ),
          )
      : ctx.db
          .query("occurrences")
          .withIndex("by_type_start", (q) =>
            applyOptionalStartsAtBounds(
              q.eq("eventTypeId", args.eventTypeId),
              rangeStart,
              rangeEndExclusive,
            ),
          );
  const raw = await indexed.order(order).take(limit + 1);
  const { rows: pageRows, truncated } = sliceLookaheadPage(raw, limit);
  const rows =
    args.organizationId !== undefined
      ? pageRows.filter((o) => o.organizationId === args.organizationId)
      : pageRows;
  return { rows, truncated };
}

/**
 * Bounded count of scheduled future occurrences for an organization strictly
 * after `now` (`startsAt > now`) using `by_org_status_start`. Validates `now`
 * as a safe-integer epoch-ms timestamp and `limit` in `[1, MAX_OCCURRENCE_SCAN]`;
 * returns `{ count, truncated }` with fail-closed overflow reporting.
 */
export async function countScheduledFutureOccurrencesForOrg(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    /** Deterministic reference timestamp; only `startsAt > now` counts. */
    now: number;
    /** Maximum rows to count in `[1, MAX_OCCURRENCE_SCAN]`. */
    limit?: number;
  },
): Promise<{ count: number; truncated: boolean }> {
  assertEpochMs(args.now, "now");
  const limit = resolveScanLimit(args.limit, MAX_OCCURRENCE_SCAN);
  const raw = await ctx.db
    .query("occurrences")
    .withIndex("by_org_status_start", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("status", "scheduled")
        .gt("startsAt", args.now),
    )
    .take(limit + 1);
  const { rows, truncated } = sliceLookaheadPage(raw, limit);
  return {
    count: rows.length,
    truncated,
  };
}

export async function loadOccurrenceInOrg(
  ctx: ReadCtx,
  occurrenceId: Id<"occurrences">,
  organizationId: Id<"organizations">,
): Promise<Doc<"occurrences">> {
  const occurrence = await ctx.db.get("occurrences", occurrenceId);
  if (!occurrence || occurrence.organizationId !== organizationId) {
    throw new ConvexError("Occurrence not found in this organization");
  }
  return occurrence;
}

export interface RepairOccurrenceRegisteredCountArgs {
  organizationId: Id<"organizations">;
  occurrenceId: Id<"occurrences">;
  /** Expected live seat-holding registration count (source of truth). */
  expectedRegisteredCount: number;
}

/**
 * Reconcile an occurrence's cached `registeredCount` to the live seat-holding
 * registration count supplied by the caller. Fails closed on missing/foreign
 * occurrences or negative/unsafe expected values; does not alter
 * registrations, promote waitlisted rows, or write audit rows.
 */
export async function repairOccurrenceRegisteredCount(
  ctx: DbCtx,
  args: RepairOccurrenceRegisteredCountArgs,
): Promise<{ expected: number; actual: number; repaired: boolean }> {
  if (
    !Number.isSafeInteger(args.expectedRegisteredCount) ||
    args.expectedRegisteredCount < 0
  ) {
    throw new ConvexError(
      "expectedRegisteredCount must be a non-negative safe integer",
    );
  }
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  const actual = occurrence.registeredCount;
  if (actual === args.expectedRegisteredCount) {
    return { expected: args.expectedRegisteredCount, actual, repaired: false };
  }
  await ctx.db.patch("occurrences", occurrence._id, {
    registeredCount: args.expectedRegisteredCount,
  });
  return { expected: args.expectedRegisteredCount, actual, repaired: true };
}

/**
 * Create a single (non-recurring) occurrence and its backing `single`-mode
 * event series.
 *
 * Validates the occurrence window bounds/duration, requires an active event
 * type without recurrence, validates explicit or event-type-joined capacity,
 * resource availability/capacity (including active booking-line occupancy),
 * and material stock, then inserts the series/occurrence, resets
 * `originalStartsAt` to the initial start, and writes the
 * `occurrence.created` audit row in the same transaction.
 */
export async function createOccurrence(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    eventTypeId: Id<"eventTypes">;
    startsAt: number;
    endsAt: number;
    capacity?: number;
    resourceIds?: Id<"catalogResources">[];
    materialIds?: Id<"catalogMaterials">[];
  },
): Promise<{
  occurrenceId: Id<"occurrences">;
  eventSeriesId: Id<"eventSeries">;
}> {
  assertOccurrenceWindow(args.startsAt, args.endsAt);
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  if (eventType.status !== "active") {
    throw new ConvexError("Event type is archived");
  }
  if (eventType.recurrenceFreq) {
    throw new ConvexError(
      "Event type has recurrence configured; use createEventSeries instead",
    );
  }
  const capacity =
    args.capacity === undefined
      ? eventType.capacity
      : assertPositiveCapacity(args.capacity);
  const resourceIds =
    args.resourceIds === undefined
      ? await joinedResourceIds(ctx, eventType._id)
      : uniqueIds(args.resourceIds);
  const materialIds =
    args.materialIds === undefined
      ? await joinedMaterialIds(ctx, eventType._id)
      : uniqueIds(args.materialIds);
  await validateOccurrenceResources(ctx, {
    organizationId: args.organizationId,
    resourceIds,
    window: { startTime: args.startsAt, endTime: args.endsAt },
  });
  await validateOccurrenceMaterials(ctx, {
    organizationId: args.organizationId,
    materialIds,
  });
  const eventSeriesId = await ctx.db.insert("eventSeries", {
    organizationId: args.organizationId,
    eventTypeId: eventType._id,
    firstStartTime: args.startsAt,
    firstEndTime: args.endsAt,
    mode: "single",
    status: "active",
  });
  const occurrenceId = await ctx.db.insert("occurrences", {
    organizationId: args.organizationId,
    eventSeriesId,
    eventTypeId: eventType._id,
    startsAt: args.startsAt,
    endsAt: args.endsAt,
    originalStartsAt: args.startsAt,
    capacity,
    registeredCount: 0,
    status: "scheduled",
    resourceIds,
    materialIds,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "occurrence.created",
    targetType: "occurrence",
    targetId: occurrenceId,
    details: `eventType=${eventType._id} series=${eventSeriesId} capacity=${capacity}`,
  });
  return { occurrenceId, eventSeriesId };
}

async function loadLinkedBookingLinesForOccurrence(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
): Promise<{
  linkedBookingIds: Set<Id<"bookings">>;
  linkedLines: Array<Doc<"bookingLines">>;
}> {
  const linkedScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId,
    organizationId,
    limit: MAX_CAPACITY_SCAN,
  });
  if (linkedScan.truncated) {
    throw new ConvexError(
      "Too many linked bookings to validate this occurrence update",
    );
  }
  const linkedBookings = linkedScan.rows.filter(
    (b) => b.status !== "cancelled" && b.status !== "rejected",
  );
  const linkedBookingIds = new Set<Id<"bookings">>();
  for (const booking of linkedBookings) {
    linkedBookingIds.add(booking._id);
  }
  const linkedLines: Array<Doc<"bookingLines">> = [];
  for (const booking of linkedBookings) {
    const linesScan = await listBookingLineDocsByBooking(ctx, {
      bookingId: booking._id,
      organizationId,
      limit: MAX_CAPACITY_SCAN,
    });
    if (linesScan.truncated) {
      throw new ConvexError(
        "Too many linked booking lines to validate this occurrence update",
      );
    }
    linkedLines.push(
      ...linesScan.rows.filter((line) => linkedBookingIds.has(line.bookingId)),
    );
  }
  return { linkedBookingIds, linkedLines };
}

async function validateOccurrenceResourceSwap(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrence: Doc<"occurrences">;
    nextWindow: OccurrenceWindow;
    nextResourceIds: ReadonlyArray<Id<"catalogResources">>;
    windowLines: ReadonlyArray<Doc<"bookingLines">>;
    movingLines: ReadonlyArray<Doc<"bookingLines">>;
    linkedBookingIds: ReadonlySet<Id<"bookings">>;
  },
): Promise<void> {
  const {
    organizationId,
    occurrence,
    nextWindow,
    nextResourceIds,
    windowLines,
    movingLines,
    linkedBookingIds,
  } = args;
  const nextResourceSet = new Set(nextResourceIds);
  const scope = new Set<Id<"catalogResources">>(nextResourceIds);
  for (const line of windowLines) {
    if (line.resourceId) scope.add(line.resourceId);
  }
  const movingLineIds = new Set(movingLines.map((line) => line._id));
  for (const resourceId of scope) {
    const ownedByOccurrence: OwnedByOccurrenceTracker = {
      bookingIds: linkedBookingIds,
      window: nextWindow,
      resourceIds: nextResourceSet,
      creditedBookingIds: new Set<Id<"bookings">>(),
    };
    const resource = await getResourceById(ctx, {
      organizationId,
      resourceId,
    });
    if (!resource) {
      throw new ConvexError("Resource not found in this organization");
    }
    if (resource.status !== "available") {
      throw new ConvexError(`Resource ${resource.name} is ${resource.status}`);
    }
    const quantified = await loadOverlappingScheduledOccurrences(ctx, {
      organizationId,
      rangeStart: nextWindow.startTime,
      rangeEnd: nextWindow.endTime,
      resourceId,
      excludeOccurrenceId: occurrence._id,
    });
    quantified.push(
      ...(await bookingLineWindowsForResource(ctx, {
        organizationId,
        resourceId,
        window: nextWindow,
        excludeLineIds: movingLineIds,
        ownedByOccurrence,
      })),
    );
    for (const line of movingLines) {
      if (line.resourceId !== resourceId) continue;
      // If the occurrence itself owns this resource at the new window, its
      // single unit is absorbed once per (bookingId, resourceId); excess
      // quantity on that line and any subsequent lines still consume pool
      // capacity.
      let lineQuantity = line.quantity;
      if (
        nextResourceSet.has(resourceId) &&
        lineQuantity > 0 &&
        !ownedByOccurrence.creditedBookingIds.has(line.bookingId)
      ) {
        ownedByOccurrence.creditedBookingIds.add(line.bookingId);
        lineQuantity -= 1;
        if (lineQuantity <= 0) continue;
      }
      quantified.push({
        startTime: nextWindow.startTime,
        endTime: nextWindow.endTime,
        quantity: lineQuantity,
      });
    }
    const occurrenceUnits = nextResourceSet.has(resourceId) ? 1 : 0;
    if (
      !canFitQuantity(
        quantified,
        nextWindow,
        occurrenceUnits,
        resource.quantityTotal,
      )
    ) {
      throw new ConvexError(
        `Resource ${resource.name} is over capacity at ${new Date(nextWindow.startTime).toISOString()}`,
      );
    }
  }
}

/**
 * Update a scheduled occurrence's window, capacity, resource ids, and/or
 * material ids.
 *
 * Preserves the first stored `originalStartsAt` on reschedule, blocks capacity
 * below the live seat-holding count, rejects rescheduling when linked booking
 * lines use non-`unit` (time/duration-priced) pricing, validates resource
 * capacity across overlapping occurrences, booking lines, and eagerly moved
 * lines, validates material stock, moves flat linked booking lines in the
 * same transaction, promotes waitlisted registrations when capacity increases,
 * emits `occurrence.rescheduled` only when window/capacity changed, and writes
 * the `occurrence.updated` audit row. Returns `changed: false` without
 * side effects when no field differs.
 */
export async function updateOccurrence(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    occurrenceId: Id<"occurrences">;
    startsAt?: number;
    endsAt?: number;
    capacity?: number;
    resourceIds?: Id<"catalogResources">[];
    materialIds?: Id<"catalogMaterials">[];
  },
): Promise<{ occurrenceId: Id<"occurrences">; changed: boolean }> {
  const organizationId = args.organizationId;
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    organizationId,
  );
  if (occurrence.status !== "scheduled") {
    throw new ConvexError("Only a scheduled occurrence can be updated");
  }
  const eventType = await loadEventType(
    ctx,
    occurrence.eventTypeId,
    organizationId,
  );
  if (eventType.status !== "active") {
    throw new ConvexError("Event type is archived");
  }
  const newStartsAt = args.startsAt ?? occurrence.startsAt;
  const newEndsAt = args.endsAt ?? occurrence.endsAt;
  assertOccurrenceWindow(newStartsAt, newEndsAt);

  let newCapacity = occurrence.capacity;
  if (args.capacity !== undefined) {
    newCapacity = assertPositiveCapacity(args.capacity);
    const seated = await countSeatHolding(ctx, occurrence._id);
    if (newCapacity < seated) {
      throw new ConvexError(
        `capacity cannot be below current registrations (${seated} seated)`,
      );
    }
  }
  const windowChanged =
    newStartsAt !== occurrence.startsAt || newEndsAt !== occurrence.endsAt;
  const capacityChanged = newCapacity !== occurrence.capacity;
  const nextResourceIds =
    args.resourceIds === undefined
      ? occurrence.resourceIds
      : uniqueIds(args.resourceIds);
  const nextMaterialIds =
    args.materialIds === undefined
      ? occurrence.materialIds
      : uniqueIds(args.materialIds);
  const resourcesChanged = !sameIdSet(occurrence.resourceIds, nextResourceIds);
  const materialsChanged = !sameIdSet(occurrence.materialIds, nextMaterialIds);

  let movingLines: Array<Doc<"bookingLines">> = [];
  if (windowChanged || resourcesChanged) {
    const linked = await loadLinkedBookingLinesForOccurrence(
      ctx,
      organizationId,
      occurrence._id,
    );
    // Lines matching the occurrence's current window are rescheduled with
    // it. Time-based/duration-priced lines would silently lose their frozen
    // quote, so block those; flat ("unit") lines follow the new window.
    const windowLines = linked.linkedLines.filter(
      (line) =>
        line.startsAt === occurrence.startsAt &&
        line.endsAt === occurrence.endsAt,
    );
    if (windowChanged) {
      if (windowLines.some((line) => line.unitName !== "unit")) {
        throw new ConvexError(
          "Cannot reschedule an occurrence with linked time-based bookings",
        );
      }
      movingLines = windowLines;
    }
    await validateOccurrenceResourceSwap(ctx, {
      organizationId,
      occurrence,
      nextWindow: { startTime: newStartsAt, endTime: newEndsAt },
      nextResourceIds,
      windowLines,
      movingLines,
      linkedBookingIds: linked.linkedBookingIds,
    });
  }
  if (materialsChanged) {
    await validateOccurrenceMaterials(ctx, {
      organizationId,
      materialIds: nextMaterialIds,
    });
  }

  const changed: string[] = [];
  if (newStartsAt !== occurrence.startsAt) changed.push("startsAt");
  if (newEndsAt !== occurrence.endsAt) changed.push("endsAt");
  if (capacityChanged) changed.push("capacity");
  const auditChanged = [
    ...changed,
    ...(resourcesChanged ? ["resourceIds"] : []),
    ...(materialsChanged ? ["materialIds"] : []),
  ];
  if (auditChanged.length === 0) {
    return { occurrenceId: occurrence._id, changed: false };
  }

  await ctx.db.patch("occurrences", occurrence._id, {
    ...(windowChanged
      ? {
          startsAt: newStartsAt,
          endsAt: newEndsAt,
          originalStartsAt: occurrence.originalStartsAt ?? occurrence.startsAt,
        }
      : {}),
    ...(capacityChanged ? { capacity: newCapacity } : {}),
    ...(resourcesChanged ? { resourceIds: nextResourceIds } : {}),
    ...(materialsChanged ? { materialIds: nextMaterialIds } : {}),
  });
  // Move flat linked booking lines eagerly in the same transaction after
  // capacity validation so the delayed outbox handler cannot move them past
  // capacity later; the outbox no-ops because lines no longer match the
  // previous occurrence window.
  if (windowChanged) {
    await moveBookingLinesForOccurrenceReschedule(ctx, {
      organizationId,
      startsAt: newStartsAt,
      endsAt: newEndsAt,
      movingLines,
    });
  }
  if (args.capacity !== undefined && newCapacity > occurrence.capacity) {
    const fresh = await ctx.db.get("occurrences", occurrence._id);
    if (fresh) await recountAndPromote(ctx, fresh);
  }
  if (changed.length > 0) {
    await emitDomainEvent(ctx, {
      organizationId,
      aggregateType: "occurrence",
      aggregateId: occurrence._id,
      eventType: "occurrence.rescheduled",
      payload: {
        occurrenceId: occurrence._id,
        eventTypeId: occurrence.eventTypeId,
        startsAt: newStartsAt,
        endsAt: newEndsAt,
        previousStartsAt: occurrence.startsAt,
        previousEndsAt: occurrence.endsAt,
        capacity: newCapacity,
        changed,
        actorProfileId: args.actorProfileId,
      },
    });
  }
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "occurrence.updated",
    targetType: "occurrence",
    targetId: occurrence._id,
    details: auditChanged.join(","),
  });
  return { occurrenceId: occurrence._id, changed: true };
}

/**
 * Create a recurring event series from an active event type and immediately
 * materialize its occurrence windows (zoned recurrence expansion / bounded
 * horizon), returning the inserted/skipped counts and capacity/stock conflict
 * messages. Validates timestamp bounds, duration match, non-past start, and
 * that the first start matches the recurrence rule; writes the
 * `eventSeries.created` audit row.
 */
export async function createEventSeries(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    eventTypeId: Id<"eventTypes">;
    firstStartTime: number;
    firstEndTime: number;
  },
): Promise<{
  seriesId: Id<"eventSeries">;
  inserted: number;
  skipped: number;
  conflicts: string[];
}> {
  assertEpochMs(args.firstStartTime, "firstStartTime");
  assertEpochMs(args.firstEndTime, "firstEndTime");
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  if (eventType.status !== "active") {
    throw new ConvexError("Event type is archived");
  }
  if (args.firstEndTime <= args.firstStartTime) {
    throw new ConvexError("firstEndTime must be after firstStartTime");
  }
  if (
    args.firstEndTime - args.firstStartTime !==
    eventType.durationMinutes * 60_000
  ) {
    throw new ConvexError(
      "First occurrence duration must match the event type durationMinutes",
    );
  }
  if (args.firstStartTime <= Date.now()) {
    throw new ConvexError("Series cannot start in the past");
  }
  const rule = recurrenceRuleFor(eventType);
  if (rule) {
    const probe = expandRecurrenceZoned({
      rule: { ...rule, count: 1 },
      firstStartTime: args.firstStartTime,
      firstEndTime: args.firstEndTime,
      timeZone: eventType.timeZone,
      maxOccurrences: 10,
    });
    if (probe.length === 0 || probe[0]?.startTime !== args.firstStartTime) {
      throw new ConvexError(
        "First start does not match the recurrence rule (or produces no occurrence)",
      );
    }
  }
  const seriesId = await ctx.db.insert("eventSeries", {
    organizationId: args.organizationId,
    eventTypeId: eventType._id,
    firstStartTime: args.firstStartTime,
    firstEndTime: args.firstEndTime,
    mode: "recurring",
    status: "active",
  });
  const series = await ctx.db.get("eventSeries", seriesId);
  if (!series) throw new ConvexError("series insert failed");
  const summary = await expandAndInsert(ctx, {
    organizationId: args.organizationId,
    series,
    eventType,
    firstStartTime: args.firstStartTime,
    firstEndTime: args.firstEndTime,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventSeries.created",
    targetType: "eventSeries",
    targetId: seriesId,
    details: `inserted=${summary.inserted} skipped=${summary.skipped}`,
  });
  return { seriesId, ...summary };
}

/**
 * Materialize missing occurrences for an active organization event series
 * over an optional validated `[rangeStart, rangeEndExclusive)` window.
 * Preserves existing `originalStartsAt`/`startsAt` dedupe semantics, reports
 * resource/material conflicts without inserting those windows, and writes the
 * `occurrence.materialized` audit row.
 */
export async function materializeOccurrences(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    seriesId: Id<"eventSeries">;
    rangeStart?: number;
    rangeEndExclusive?: number;
  },
): Promise<{ inserted: number; skipped: number; conflicts: string[] }> {
  const series = await ctx.db.get("eventSeries", args.seriesId);
  if (!series || series.organizationId !== args.organizationId) {
    throw new ConvexError("Series not found in this organization");
  }
  if (series.status !== "active") {
    throw new ConvexError("Series is not active");
  }
  const eventType = await loadEventType(
    ctx,
    series.eventTypeId,
    args.organizationId,
  );
  if (eventType.status !== "active") {
    throw new ConvexError("Event type is archived");
  }
  validateOccurrenceRange(args.rangeStart, args.rangeEndExclusive);
  const summary = await expandAndInsert(ctx, {
    organizationId: args.organizationId,
    series,
    eventType,
    firstStartTime: series.firstStartTime,
    firstEndTime: series.firstEndTime,
    rangeStart: args.rangeStart,
    rangeEndExclusive: args.rangeEndExclusive,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "occurrence.materialized",
    targetType: "eventSeries",
    targetId: series._id,
    details: `eventType=${series.eventTypeId} inserted=${summary.inserted} skipped=${summary.skipped} conflicts=${summary.conflicts.length} rangeStart=${args.rangeStart ?? "none"} rangeEndExclusive=${args.rangeEndExclusive ?? "none"}`,
  });
  return summary;
}

/** Occurrence row enriched with event-type metadata and remaining seats. */
export interface OccurrenceListEntry extends Doc<"occurrences"> {
  eventTypeName: string;
  eventTypeVisibility: Doc<"eventTypes">["visibility"];
  eventTypeStatus: Doc<"eventTypes">["status"];
  remainingCapacity: number;
}

/** Upcoming occurrence row carrying the bounded-scan truncation flag. */
export interface UpcomingOccurrenceListEntry extends OccurrenceListEntry {
  /**
   * True when the bounded 500-row scan cap was reached or when additional
   * visible occurrences existed past the requested `limit`.
   */
  truncated: boolean;
}

async function withTypeName(
  ctx: ReadCtx,
  occurrence: Doc<"occurrences">,
  preloadedEventType?: Doc<"eventTypes"> | null,
): Promise<OccurrenceListEntry> {
  const eventType =
    preloadedEventType === undefined
      ? await ctx.db.get("eventTypes", occurrence.eventTypeId)
      : preloadedEventType;
  return {
    ...occurrence,
    eventTypeName: eventType?.name ?? "Unknown event",
    eventTypeVisibility: eventType?.visibility ?? "private",
    eventTypeStatus: eventType?.status ?? "archived",
    remainingCapacity: Math.max(
      0,
      occurrence.capacity - occurrence.registeredCount,
    ),
  };
}

/**
 * List upcoming scheduled occurrences for an organization viewer.
 *
 * Validates `limit` in `[1, 200]` (default 50). Uses the bounded
 * `listOccurrenceDocsByOrgWindow` helper on the `by_org_status_start` index
 * (organization + scheduled status + `startsAt >= now`, ascending) with a
 * 500-row cap plus overflow detection, hides archived types from everyone, and
 * hides non-active, private, or moderation-hidden event types from non-staff
 * viewers (staff tier sees all moderation states/private types). Returns
 * enriched rows with event-type metadata and remaining capacity, capped at
 * `limit`. Every returned row carries `truncated: true` when the 500-row scan
 * cap was reached or when more visible occurrences exist past `limit`, so
 * callers never receive a silently truncated page.
 */
export async function listUpcomingOccurrences(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    viewerIsStaff: boolean;
    limit?: number;
  },
): Promise<UpcomingOccurrenceListEntry[]> {
  const limit = resolveScanLimit(args.limit, 200, {
    defaultLimit: 50,
    field: "limit",
  });
  const now = Date.now();
  const scan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
    status: "scheduled",
    rangeStart: now,
    order: "asc",
    limit: MAX_UPCOMING_OCCURRENCE_SCAN,
  });
  const isStaffTier = args.viewerIsStaff;
  const eventTypeCache = new Map<Id<"eventTypes">, Doc<"eventTypes"> | null>();
  const visible: OccurrenceListEntry[] = [];
  for (const o of scan.rows) {
    let eventType = eventTypeCache.get(o.eventTypeId);
    if (eventType === undefined) {
      eventType = await ctx.db.get("eventTypes", o.eventTypeId);
      eventTypeCache.set(o.eventTypeId, eventType);
    }
    if (
      !isStaffTier &&
      (!eventType || !isModerationVisible(eventType.moderationStatus))
    ) {
      continue;
    }
    const dto = await withTypeName(ctx, o, eventType);
    if (dto.eventTypeStatus !== "active") continue;
    if (dto.eventTypeVisibility === "private" && !isStaffTier) continue;
    visible.push(dto);
    if (visible.length > limit) break;
  }
  const { rows, truncated: limitTruncated } = sliceLookaheadPage(
    visible,
    limit,
  );
  const truncated = scan.truncated || limitTruncated;
  return rows.map((entry) => ({ ...entry, truncated }));
}

/** Arguments for `listOccurrencesBySeriesPage`. */
export interface ListOccurrencesBySeriesPageArgs {
  organizationId: Id<"organizations">;
  viewerIsStaff: boolean;
  seriesId: Id<"eventSeries">;
  /** Requested page size in `[1, MAX_LIST_SCAN]`; defaults to `MAX_LIST_SCAN`. */
  limit?: number;
  /** Opaque continuation cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

/** Bounded cursor-paginated result for `listOccurrencesBySeriesPage`. */
export interface ListOccurrencesBySeriesPageResult {
  items: OccurrenceListEntry[];
  truncated: boolean;
  hasMore: boolean;
  /** Continuation cursor when `hasMore` is true. */
  nextCursor?: string;
}

/**
 * Cursor-paginated list of occurrences for an organization-scoped event series,
 * ascending by `(startsAt, _creationTime, _id)`, enriched with event-type
 * metadata and remaining capacity.
 *
 * Validates series ownership and requires non-staff viewers to see only
 * active, non-private, moderation-visible event types (otherwise throws
 * `Forbidden: this event is not visible to you`). Staff tier sees all states.
 * Uses `+1` look-ahead keyset pagination so series with >`MAX_LIST_SCAN` rows
 * traverse cleanly across disjoint pages without ever crashing.
 */
export async function listOccurrencesBySeriesPage(
  ctx: ReadCtx,
  args: ListOccurrencesBySeriesPageArgs,
): Promise<ListOccurrencesBySeriesPageResult> {
  const limit = resolveScanLimit(args.limit, MAX_LIST_SCAN);
  const cursor =
    args.cursor !== undefined
      ? decodeOccurrencePageCursor(ctx, args.cursor)
      : null;
  const series = await ctx.db.get("eventSeries", args.seriesId);
  if (!series || series.organizationId !== args.organizationId) {
    throw new ConvexError("Series not found in this organization");
  }
  const eventType = await ctx.db.get("eventTypes", series.eventTypeId);
  const isStaffTier = args.viewerIsStaff;
  if (
    !isStaffTier &&
    (eventType?.status !== "active" ||
      eventType.visibility === "private" ||
      !isModerationVisible(eventType.moderationStatus))
  ) {
    throw new ConvexError("Forbidden: this event is not visible to you");
  }
  const raw = await ctx.db
    .query("occurrences")
    .withIndex("by_series_start", (q) => {
      const base = q.eq("eventSeriesId", series._id);
      return cursor !== null ? base.gte("startsAt", cursor.startsAt) : base;
    })
    .order("asc")
    // Keyset cursor tie-break skips rows at or before the cursor; the index
    // range already seeks to cursor.startsAt.
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) => {
      if (cursor === null) return true;
      return q.or(
        q.gt(q.field("startsAt"), cursor.startsAt),
        q.and(
          q.eq(q.field("startsAt"), cursor.startsAt),
          q.gt(q.field("_creationTime"), cursor.creationTime),
        ),
        q.and(
          q.eq(q.field("startsAt"), cursor.startsAt),
          q.eq(q.field("_creationTime"), cursor.creationTime),
          q.gt(q.field("_id"), cursor.id),
        ),
      );
    })
    .take(limit + 1);
  const { rows: pageRows, truncated } = sliceLookaheadPage(raw, limit);
  const items: OccurrenceListEntry[] = [];
  for (const o of pageRows) {
    items.push(await withTypeName(ctx, o, eventType));
  }
  const last = pageRows[pageRows.length - 1];
  return {
    items,
    truncated,
    hasMore: truncated,
    ...(truncated && last !== undefined
      ? { nextCursor: encodeOccurrencePageCursor(last) }
      : {}),
  };
}

/**
 * List occurrences for an organization-scoped event series, ascending by
 * start time, enriched with event-type metadata and remaining capacity.
 *
 * Returns a bounded first page of up to `limit` (default `MAX_LIST_SCAN`) rows
 * without crashing when a series has more rows; callers needing subsequent
 * pages should use `listOccurrencesBySeriesPage`.
 */
export async function listOccurrencesBySeries(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    viewerIsStaff: boolean;
    seriesId: Id<"eventSeries">;
    limit?: number;
  },
): Promise<OccurrenceListEntry[]> {
  const page = await listOccurrencesBySeriesPage(ctx, args);
  return page.items;
}

/**
 * Full cancellation semantics for a scheduled occurrence: paid/claimed and
 * net-recorded-payment guard, registration cascades, occurrence patch,
 * notification cancellation, occurrence.cancelled domain event, and audit.
 * Shared by cancelOccurrence and archiveEventType so archive cannot bypass
 * these guards/cascades. Cross-domain callers should invoke this helper
 * instead of duplicating occurrence cancellation table writes.
 */
export async function cancelOccurrenceRecord(
  ctx: SchedulerCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrence: Doc<"occurrences">;
    actorProfileId: Id<"userProfile">;
  },
): Promise<void> {
  const { organizationId, occurrence } = args;
  if (occurrence.status === "cancelled") return;
  if (occurrence.status === "completed") {
    throw new ConvexError("A completed occurrence cannot be cancelled");
  }
  const linkedBookingsScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId: occurrence._id,
    organizationId,
  });
  if (linkedBookingsScan.truncated) {
    throw new ConvexError("Too many linked bookings to cancel this occurrence");
  }
  const linkedBookings = linkedBookingsScan.rows;
  for (const booking of linkedBookings) {
    if (booking.organizationId !== organizationId) continue;
    if (booking.status === "paid" || booking.status === "claimed") {
      throw new ConvexError(
        "Refund/void linked payments before cancelling this occurrence",
      );
    }
    const netRecordedCents = await sumRecordedPaymentsByBooking(ctx, {
      organizationId,
      bookingId: booking._id,
    });
    if (netRecordedCents > 0) {
      throw new ConvexError(
        "Refund/void linked payments before cancelling this occurrence",
      );
    }
  }
  const linkedBookingParticipantIds = new Set(
    linkedBookings
      .filter(
        (b) =>
          b.organizationId === organizationId &&
          (b.status === "pending" || b.status === "approved"),
      )
      .map((b) => b.participantProfileId),
  );
  const notifyProfileIds: Array<Id<"userProfile">> = [];
  const seenNotify = new Set<Id<"userProfile">>();
  const regs = assertBoundedRows(
    await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrence._id),
      )
      .take(MAX_OCCURRENCE_REGISTRATION_SCAN + 1),
    MAX_OCCURRENCE_REGISTRATION_SCAN,
    "Registrations for occurrence cancellation",
  );
  let attendedCount = 0;
  for (const r of regs) {
    if (r.status === "attended") {
      attendedCount++;
    } else if (
      r.status === "registered" ||
      r.status === "waitlisted" ||
      r.status === "confirmed" ||
      r.status === "checkedIn" ||
      r.status === "pendingApproval"
    ) {
      if (
        !linkedBookingParticipantIds.has(r.participantProfileId) &&
        !seenNotify.has(r.participantProfileId)
      ) {
        seenNotify.add(r.participantProfileId);
        notifyProfileIds.push(r.participantProfileId);
      }
      await ctx.db.patch("registrations", r._id, { status: "cancelled" });
    }
  }
  await ctx.db.patch("occurrences", occurrence._id, {
    status: "cancelled",
    registeredCount: attendedCount,
  });
  await cancelNotificationsForAggregate(ctx, {
    organizationId,
    aggregateType: "occurrence",
    aggregateId: occurrence._id,
  });
  await emitDomainEvent(ctx, {
    organizationId,
    aggregateType: "occurrence",
    aggregateId: occurrence._id,
    eventType: "occurrence.cancelled",
    payload: {
      occurrenceId: occurrence._id,
      eventTypeId: occurrence.eventTypeId,
      actorProfileId: args.actorProfileId,
      ...(notifyProfileIds.length > 0 ? { notifyProfileIds } : {}),
    },
  });
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "occurrence.cancelled",
    targetType: "occurrence",
    targetId: occurrence._id,
  });
}

/**
 * Cancel an organization-scoped occurrence using the full cancellation
 * semantics (`cancelOccurrenceRecord`): no-ops on already-cancelled rows,
 * rejects completed rows, and enforces the paid/recorded-payment guard.
 */
export async function cancelOccurrence(
  ctx: SchedulerCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    actorProfileId: Id<"userProfile">;
  },
): Promise<void> {
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  await cancelOccurrenceRecord(ctx, {
    organizationId: args.organizationId,
    occurrence,
    actorProfileId: args.actorProfileId,
  });
}

/**
 * Complete a scheduled occurrence: converts registered/confirmed registrations
 * to noShow, waitlisted/pendingApproval registrations to cancelled, keeps
 * checkedIn/attended seats in `registeredCount`, patches the occurrence
 * status, cancels occurrence and linked-booking reminders, and writes the
 * `occurrence.completed` audit row. Rejects non-scheduled occurrences.
 */
export async function completeOccurrence(
  ctx: SchedulerCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    actorProfileId: Id<"userProfile">;
  },
): Promise<void> {
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  if (occurrence.status !== "scheduled") {
    throw new ConvexError("Only a scheduled occurrence can be completed");
  }
  // Fail closed before any completion writes when linked bookings exceed
  // the reminder-cancellation scan cap; a truncated scan would silently
  // leave reminders scheduled for bookings past the cap.
  const linkedBookingsScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId: occurrence._id,
    organizationId: args.organizationId,
    limit: 500,
  });
  if (linkedBookingsScan.truncated) {
    throw new ConvexError(
      "Too many linked bookings to complete this occurrence (max 500)",
    );
  }
  const regs = assertBoundedRows(
    await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrence._id),
      )
      .take(MAX_OCCURRENCE_REGISTRATION_SCAN + 1),
    MAX_OCCURRENCE_REGISTRATION_SCAN,
    "Registrations for occurrence completion",
  );
  let stillSeated = 0;
  for (const r of regs) {
    if (r.status === "registered" || r.status === "confirmed") {
      await ctx.db.patch("registrations", r._id, { status: "noShow" });
    } else if (r.status === "waitlisted" || r.status === "pendingApproval") {
      await ctx.db.patch("registrations", r._id, { status: "cancelled" });
    } else if (r.status === "checkedIn" || r.status === "attended") {
      stillSeated++;
    }
  }
  await ctx.db.patch("occurrences", occurrence._id, {
    status: "completed",
    registeredCount: stillSeated,
  });
  const linkedBookings = linkedBookingsScan.rows;
  await cancelRemindersForAggregate(ctx, {
    organizationId: args.organizationId,
    aggregateType: "occurrence",
    aggregateId: occurrence._id,
  });
  for (const booking of linkedBookings) {
    if (booking.organizationId !== args.organizationId) continue;
    await cancelRemindersForAggregate(ctx, {
      organizationId: args.organizationId,
      aggregateType: "booking",
      aggregateId: booking._id,
    });
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "occurrence.completed",
    targetType: "occurrence",
    targetId: occurrence._id,
  });
}
