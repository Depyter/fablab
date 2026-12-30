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
} from "../../lib/invariants";
import { isModerationVisible } from "../../lib/moderationState";
import {
  decodeJsonCursorObject,
  decodeLegacyCursorTimeFields,
  encodeCursorTimeFields,
  normalizeCursorIdWithFakeFallback,
  timeIdTieBreakFilter,
  toLookaheadRowsPage,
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

function fail(message: string): never {
  throw new ConvexError(message);
}
const DEFAULT_HORIZON_MS = 366 * MS_PER_DAY;
const MAX_OCCURRENCE_DURATION_MS = MAX_WINDOW_DURATION_MS;
const MAX_CAPACITY_SCAN = 1000;
const MAX_UPCOMING_OCCURRENCE_SCAN = 500;
const MAX_EVENT_TYPE_JOIN_SCAN = 1000;
const MAX_SERIES_OCCURRENCE_SCAN = 2000;
export const MAX_OCCURRENCE_SCAN = 2000;
type DbCtx = Pick<MutationCtx, "db">;
type SchedulerCtx = Pick<MutationCtx, "db" | "scheduler">;
type ReadCtx = Pick<QueryCtx, "db">;
type OccurrenceWindow = { startTime: number; endTime: number };
function validateOccurrenceRange(
  rangeStart: number | undefined,
  rangeEndExclusive: number | undefined,
) {
  if (rangeStart !== undefined) assertEpochMs(rangeStart, "rangeStart");
  if (rangeEndExclusive !== undefined)
    assertEpochMs(rangeEndExclusive, "rangeEndExclusive");
  if (
    rangeStart !== undefined &&
    rangeEndExclusive !== undefined &&
    rangeStart >= rangeEndExclusive
  )
    fail("rangeStart must be before rangeEndExclusive");
}
function assertOccurrenceWindow(startsAt: number, endsAt: number) {
  assertEpochMs(startsAt, "startsAt");
  assertEpochMs(endsAt, "endsAt");
  if (endsAt <= startsAt) fail("endsAt must be after startsAt");
  if (endsAt - startsAt > MAX_OCCURRENCE_DURATION_MS)
    fail("Occurrence duration must not exceed 31 days");
}
function assertPositiveCapacity(capacity: number) {
  if (!Number.isSafeInteger(capacity) || capacity < 1)
    fail("capacity must be a positive integer");
  return capacity;
}
function uniqueIds<T extends string>(ids: ReadonlyArray<T>) {
  return [...new Set(ids)];
}
function sameIdSet(a: ReadonlyArray<string>, b: ReadonlyArray<string>) {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, index) => value === sortedB[index]);
}
async function joinedResourceIds(ctx: DbCtx, eventTypeId: Id<"eventTypes">) {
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
async function joinedMaterialIds(ctx: DbCtx, eventTypeId: Id<"eventTypes">) {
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
  creditedBookingIds: Set<Id<"bookings">>;
}
async function tryBookingLineWindowsForResource(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
    window: { startTime: number; endTime: number };
    excludeLineIds?: ReadonlySet<Id<"bookingLines">>;
    ownedByOccurrence?: OwnedByOccurrenceTracker;
  },
) {
  const activeLines = await listActiveBookingLinesForResourceWindow(ctx, {
    organizationId: args.organizationId,
    resourceId: args.resourceId,
    rangeStart: args.window.startTime - 32 * MS_PER_DAY,
    rangeEndExclusive: args.window.endTime,
    excludeLineIds: args.excludeLineIds,
    limit: MAX_CAPACITY_SCAN,
  });
  if (activeLines.truncated) return { windows: [], truncated: true };
  const out: QuantifiedWindow[] = [];
  for (const line of activeLines.rows) {
    if (line.startsAt >= args.window.endTime) continue;
    if (line.endsAt <= args.window.startTime) continue;
    const owned = args.ownedByOccurrence;
    if (
      owned?.resourceIds.has(args.resourceId) &&
      owned.bookingIds.has(line.bookingId) &&
      line.startsAt === owned.window.startTime &&
      line.endsAt === owned.window.endTime &&
      line.quantity > 0 &&
      !owned.creditedBookingIds.has(line.bookingId)
    ) {
      owned.creditedBookingIds.add(line.bookingId);
      const excess = line.quantity - 1;
      if (excess > 0)
        out.push({
          startTime: line.startsAt,
          endTime: line.endsAt,
          quantity: excess,
        });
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
async function bookingLineWindowsForResource(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
    window: { startTime: number; endTime: number };
    excludeLineIds?: ReadonlySet<Id<"bookingLines">>;
    ownedByOccurrence?: OwnedByOccurrenceTracker;
  },
) {
  const result = await tryBookingLineWindowsForResource(ctx, args);
  if (result.truncated)
    fail(
      "Too many booking lines to validate resource capacity for this window",
    );
  return result.windows;
}
async function queryOverlappingOccurrenceRows(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    rangeStart: number;
    rangeEnd: number;
  },
) {
  const raw = await ctx.db
    .query("occurrences")
    .withIndex("by_org_start", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .gte("startsAt", args.rangeStart - 32 * MS_PER_DAY)
        .lt("startsAt", args.rangeEnd),
    )
    .take(MAX_CAPACITY_SCAN + 1);
  return toLookaheadRowsPage(raw, MAX_CAPACITY_SCAN);
}
async function loadOverlappingScheduledOccurrences(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    rangeStart: number;
    rangeEnd: number;
    resourceId: Id<"catalogResources">;
    excludeOccurrenceId?: Id<"occurrences">;
  },
) {
  const scan = await queryOverlappingOccurrenceRows(ctx, args);
  if (scan.truncated)
    fail("Too many overlapping occurrences to validate resource capacity");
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
async function loadAvailableResource(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  resourceId: Id<"catalogResources">,
) {
  const resource = await getResourceById(ctx, { organizationId, resourceId });
  if (!resource) fail("Resource not found in this organization");
  if (resource.status !== "available")
    fail(`Resource ${resource.name} is ${resource.status}`);
  return resource;
}
async function resourceQuantifiedWindows(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
    window: OccurrenceWindow;
    excludeOccurrenceId?: Id<"occurrences">;
    excludeLineIds?: ReadonlySet<Id<"bookingLines">>;
    ownedByOccurrence?: OwnedByOccurrenceTracker;
    cachedOccurrences?: ReadonlyArray<QuantifiedWindow>;
    cachedBookingLines?: ReadonlyArray<QuantifiedWindow> | null;
  },
) {
  const { organizationId, resourceId, window } = args;
  const quantified: QuantifiedWindow[] =
    args.cachedOccurrences !== undefined
      ? args.cachedOccurrences.filter(
          (q) => q.startTime < window.endTime && window.startTime < q.endTime,
        )
      : await loadOverlappingScheduledOccurrences(ctx, {
          organizationId,
          rangeStart: window.startTime,
          rangeEnd: window.endTime,
          resourceId,
          excludeOccurrenceId: args.excludeOccurrenceId,
        });
  if (
    args.cachedBookingLines !== undefined &&
    args.cachedBookingLines !== null
  ) {
    for (const lineWindow of args.cachedBookingLines)
      if (
        lineWindow.startTime < window.endTime &&
        window.startTime < lineWindow.endTime
      )
        quantified.push(lineWindow);
  } else {
    quantified.push(
      ...(await bookingLineWindowsForResource(ctx, {
        organizationId,
        resourceId,
        window,
        excludeLineIds: args.excludeLineIds,
        ownedByOccurrence: args.ownedByOccurrence,
      })),
    );
  }
  return quantified;
}
async function validateOccurrenceResources(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
    window: OccurrenceWindow;
    excludeOccurrenceId?: Id<"occurrences">;
  },
) {
  for (const resourceId of args.resourceIds) {
    const resource = await loadAvailableResource(
      ctx,
      args.organizationId,
      resourceId,
    );
    const quantified = await resourceQuantifiedWindows(ctx, {
      organizationId: args.organizationId,
      resourceId,
      window: args.window,
      excludeOccurrenceId: args.excludeOccurrenceId,
    });
    if (!canFitQuantity(quantified, args.window, 1, resource.quantityTotal))
      fail(
        `Resource ${resource.name} is over capacity at ${new Date(args.window.startTime).toISOString()}`,
      );
  }
}
async function validateOccurrenceMaterials(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    materialIds: ReadonlyArray<Id<"catalogMaterials">>;
  },
) {
  for (const materialId of args.materialIds) {
    const material = await getMaterialById(ctx, {
      organizationId: args.organizationId,
      materialId,
    });
    if (!material) fail("Material not found in this organization");
    if (
      deriveStockStatus(
        material.currentStockMilli,
        material.reorderThresholdMilli,
      ) === "OUT_OF_STOCK"
    )
      fail(`Material ${material.name} is out of stock`);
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
function collectSeriesWindows(args: {
  eventType: Doc<"eventTypes">;
  firstStartTime: number;
  firstEndTime: number;
  rangeStart?: number;
  rangeEndExclusive?: number;
}) {
  const { eventType } = args;
  const rule = recurrenceRuleFor(eventType);
  if (rule)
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
  return [
    { startTime: args.firstStartTime, endTime: args.firstEndTime },
  ].filter(
    (w) =>
      (args.rangeStart === undefined || w.endTime > args.rangeStart) &&
      (args.rangeEndExclusive === undefined ||
        w.startTime < args.rangeEndExclusive),
  );
}
async function preloadSeriesCatalogDocs(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
    materialIds: ReadonlyArray<Id<"catalogMaterials">>;
  },
) {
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
  const resourceById = new Map(
    args.resourceIds.map((id, i) => [id, resources[i] ?? null] as const),
  );
  const materialById = new Map(
    args.materialIds.map((id, i) => [id, materials[i] ?? null] as const),
  );
  return { resourceById, materialById };
}
async function buildSeriesCapacityCache(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
    pendingWindows: ReadonlyArray<OccurrenceWindow>;
    resourceById: ReadonlyMap<
      Id<"catalogResources">,
      Doc<"catalogResources"> | null
    >;
  },
) {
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
  )
    return { occurrencesByResource: null, unionBookingLinesByResource };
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
  if (unionScan.truncated)
    return { occurrencesByResource: null, unionBookingLinesByResource };
  const occurrencesByResource = new Map<
    Id<"catalogResources">,
    QuantifiedWindow[]
  >();
  for (const resourceId of args.resourceIds)
    occurrencesByResource.set(resourceId, []);
  for (const o of unionScan.rows) {
    if (o.status !== "scheduled") continue;
    const entry: QuantifiedWindow = {
      startTime: o.startsAt,
      endTime: o.endsAt,
      quantity: 1,
    };
    for (const resourceId of args.resourceIds)
      if (o.resourceIds.includes(resourceId))
        occurrencesByResource.get(resourceId)?.push(entry);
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
function seriesMaterialConflict(
  material: Doc<"catalogMaterials"> | null,
  materialId: Id<"catalogMaterials">,
) {
  if (!material) return `material ${materialId} not found (deleted)`;
  return deriveStockStatus(
    material.currentStockMilli,
    material.reorderThresholdMilli,
  ) === "OUT_OF_STOCK"
    ? `material ${material.name} is out of stock`
    : null;
}
async function seriesWindowConflict(
  ctx: DbCtx,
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
) {
  const w = args.window;
  for (const resourceId of args.resourceIds) {
    const resource = args.resourceById.get(resourceId) ?? null;
    if (!resource) return `resource ${resourceId} not found (deleted)`;
    if (resource.status !== "available")
      return `resource ${resource.name} is ${resource.status}`;
    const quantified = await resourceQuantifiedWindows(ctx, {
      organizationId: args.organizationId,
      resourceId,
      window: w,
      cachedOccurrences: args.occurrencesByResource?.get(resourceId),
      cachedBookingLines: args.unionBookingLinesByResource.get(resourceId),
    });
    if (!canFitQuantity(quantified, w, 1, resource.quantityTotal))
      return `resource ${resource.name} over capacity at ${new Date(w.startTime).toISOString()}`;
  }
  for (const materialId of args.materialIds) {
    const conflict = seriesMaterialConflict(
      args.materialById.get(materialId) ?? null,
      materialId,
    );
    if (conflict !== null) return conflict;
  }
  return null;
}
async function expandAndInsert(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    series: Doc<"eventSeries">;
    eventType: Doc<"eventTypes">;
    firstStartTime: number;
    firstEndTime: number;
    rangeStart?: number;
    rangeEndExclusive?: number;
  },
) {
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
  for (const w of windows) assertOccurrenceWindow(w.startTime, w.endTime);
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
      for (const resourceId of resourceIds)
        occurrencesByResource.get(resourceId)?.push(insertedWindow);
    }
    existingStarts.add(w.startTime);
    inserted++;
  }
  return { inserted, skipped, conflicts };
}
export async function getOccurrenceById(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
  },
) {
  const occurrence = await ctx.db.get("occurrences", args.occurrenceId);
  if (!occurrence || occurrence.organizationId !== args.organizationId)
    return null;
  return occurrence;
}
type OccurrenceRangeWindow = {
  rangeStart?: number;
  rangeEndExclusive?: number;
};
export type OccurrenceDocWindowArgs = OccurrenceRangeWindow & {
  order?: "asc" | "desc";
  limit?: number;
};
export type ListOccurrenceDocsByOrgWindowArgs = OccurrenceDocWindowArgs & {
  organizationId: Id<"organizations">;
  status?: Doc<"occurrences">["status"];
  cursor?: string;
};

const OCCURRENCE_CURSOR_KEYS: ReadonlySet<string> = new Set([
  "startsAt",
  "creationTime",
  "creationTimeFraction",
  "id",
]);
type OccurrencePageCursor = {
  startsAt: number;
  creationTime: number;
  id: string;
};
async function decodeOccurrencePageCursor(ctx: ReadCtx, raw: string) {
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
  )
    fail(message);
  const creationTime = decodeLegacyCursorTimeFields(obj, message);
  const rawId = obj.id;
  if (typeof rawId !== "string" || rawId.length === 0) fail(message);
  const id = await normalizeCursorIdWithFakeFallback<Id<"occurrences">>(
    rawId,
    message,
    {
      ...(typeof ctx.db.normalizeId === "function"
        ? {
            normalizeId: (value: string) =>
              ctx.db.normalizeId("occurrences", value),
          }
        : {}),
      ...(typeof ctx.db.get === "function"
        ? {
            lookup: (value: Id<"occurrences">) =>
              ctx.db.get("occurrences", value),
          }
        : {}),
    },
  );
  return { startsAt, creationTime, id };
}
function encodeOccurrencePageCursor(occurrence: Doc<"occurrences">) {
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
) {
  if (opts.asc)
    return base
      .gte("startsAt", opts.lowerBound)
      .lt("startsAt", opts.rangeEndExclusive ?? MAX_DATE_MS + 1);
  if (opts.cursor !== null) {
    if (
      opts.rangeEndExclusive !== undefined &&
      opts.rangeEndExclusive <= opts.cursor.startsAt
    )
      return base
        .gte("startsAt", opts.lowerBound)
        .lt("startsAt", opts.rangeEndExclusive);
    return base
      .gte("startsAt", opts.lowerBound)
      .lte("startsAt", opts.cursor.startsAt);
  }
  return base
    .gte("startsAt", opts.lowerBound)
    .lt("startsAt", opts.rangeEndExclusive ?? MAX_DATE_MS + 1);
}
export async function listOccurrenceDocsByOrgWindow(
  ctx: ReadCtx,
  args: ListOccurrenceDocsByOrgWindowArgs,
) {
  const limit = resolveScanLimit(args.limit, MAX_OCCURRENCE_SCAN);
  const order = resolveSortOrder(args.order);
  validateOccurrenceRange(args.rangeStart, args.rangeEndExclusive);
  const rangeStart = args.rangeStart;
  const rangeEndExclusive = args.rangeEndExclusive;
  const status = args.status;
  const cursor =
    args.cursor !== undefined
      ? await decodeOccurrencePageCursor(ctx, args.cursor)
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
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) => {
      if (cursor === null) return true;
      const tie = timeIdTieBreakFilter(q, cursor, asc ? "asc" : "desc");
      const afterStart = asc
        ? q.gt(q.field("startsAt"), cursor.startsAt)
        : q.lt(q.field("startsAt"), cursor.startsAt);
      return q.or(
        afterStart,
        q.and(q.eq(q.field("startsAt"), cursor.startsAt), tie),
      );
    })
    .take(limit + 1);
  return toLookaheadRowsPage(raw, limit, encodeOccurrencePageCursor);
}
export type ListOccurrenceDocsByTypeWindowArgs = OccurrenceDocWindowArgs & {
  eventTypeId: Id<"eventTypes">;
  organizationId?: Id<"organizations">;
  status?: Doc<"occurrences">["status"];
};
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
) {
  if (rangeStart !== undefined && rangeEndExclusive !== undefined)
    return base.gte("startsAt", rangeStart).lt("startsAt", rangeEndExclusive);
  if (rangeStart !== undefined) return base.gte("startsAt", rangeStart);
  if (rangeEndExclusive !== undefined)
    return base.lt("startsAt", rangeEndExclusive);
  return base;
}
export async function listOccurrenceDocsByTypeWindow(
  ctx: ReadCtx,
  args: ListOccurrenceDocsByTypeWindowArgs,
) {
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
  const page = toLookaheadRowsPage(raw, limit);
  const rows =
    args.organizationId !== undefined
      ? page.rows.filter((o) => o.organizationId === args.organizationId)
      : page.rows;
  return { rows, truncated: page.truncated };
}
export async function countScheduledFutureOccurrencesForOrg(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    now: number;
    limit?: number;
  },
) {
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
  const page = toLookaheadRowsPage(raw, limit);
  return { count: page.rows.length, truncated: page.truncated };
}
export async function loadOccurrenceInOrg(
  ctx: ReadCtx,
  occurrenceId: Id<"occurrences">,
  organizationId: Id<"organizations">,
) {
  const occurrence = await ctx.db.get("occurrences", occurrenceId);
  if (!occurrence || occurrence.organizationId !== organizationId)
    fail("Occurrence not found in this organization");
  return occurrence;
}
export type RepairOccurrenceRegisteredCountArgs = {
  organizationId: Id<"organizations">;
  occurrenceId: Id<"occurrences">;
  expectedRegisteredCount: number;
};
export async function repairOccurrenceRegisteredCount(
  ctx: DbCtx,
  args: RepairOccurrenceRegisteredCountArgs,
) {
  if (
    !Number.isSafeInteger(args.expectedRegisteredCount) ||
    args.expectedRegisteredCount < 0
  )
    fail("expectedRegisteredCount must be a non-negative safe integer");
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  const actual = occurrence.registeredCount;
  if (actual === args.expectedRegisteredCount)
    return { expected: args.expectedRegisteredCount, actual, repaired: false };
  await ctx.db.patch("occurrences", occurrence._id, {
    registeredCount: args.expectedRegisteredCount,
  });
  return { expected: args.expectedRegisteredCount, actual, repaired: true };
}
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
) {
  assertOccurrenceWindow(args.startsAt, args.endsAt);
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  if (eventType.status !== "active") fail("Event type is archived");
  if (eventType.recurrenceFreq)
    fail("Event type has recurrence configured; use createEventSeries instead");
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
) {
  const linkedScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId,
    organizationId,
    limit: MAX_CAPACITY_SCAN,
  });
  if (linkedScan.truncated)
    fail("Too many linked bookings to validate this occurrence update");
  const linkedBookings = linkedScan.rows.filter(
    (b) => b.status !== "cancelled" && b.status !== "rejected",
  );
  const linkedBookingIds = new Set<Id<"bookings">>();
  for (const booking of linkedBookings) linkedBookingIds.add(booking._id);
  const linkedLines: Array<Doc<"bookingLines">> = [];
  for (const booking of linkedBookings) {
    const linesScan = await listBookingLineDocsByBooking(ctx, {
      bookingId: booking._id,
      organizationId,
      limit: MAX_CAPACITY_SCAN,
    });
    if (linesScan.truncated)
      fail("Too many linked booking lines to validate this occurrence update");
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
) {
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
  for (const line of windowLines)
    if (line.resourceId) scope.add(line.resourceId);
  const movingLineIds = new Set(movingLines.map((line) => line._id));
  for (const resourceId of scope) {
    const ownedByOccurrence: OwnedByOccurrenceTracker = {
      bookingIds: linkedBookingIds,
      window: nextWindow,
      resourceIds: nextResourceSet,
      creditedBookingIds: new Set<Id<"bookings">>(),
    };
    const resource = await loadAvailableResource(
      ctx,
      organizationId,
      resourceId,
    );
    const quantified = await resourceQuantifiedWindows(ctx, {
      organizationId,
      resourceId,
      window: nextWindow,
      excludeOccurrenceId: occurrence._id,
      excludeLineIds: movingLineIds,
      ownedByOccurrence,
    });
    for (const line of movingLines) {
      if (line.resourceId !== resourceId) continue;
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
    )
      fail(
        `Resource ${resource.name} is over capacity at ${new Date(nextWindow.startTime).toISOString()}`,
      );
  }
}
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
) {
  const organizationId = args.organizationId;
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    organizationId,
  );
  if (occurrence.status !== "scheduled")
    fail("Only a scheduled occurrence can be updated");
  const eventType = await loadEventType(
    ctx,
    occurrence.eventTypeId,
    organizationId,
  );
  if (eventType.status !== "active") fail("Event type is archived");
  const newStartsAt = args.startsAt ?? occurrence.startsAt;
  const newEndsAt = args.endsAt ?? occurrence.endsAt;
  assertOccurrenceWindow(newStartsAt, newEndsAt);
  let newCapacity = occurrence.capacity;
  if (args.capacity !== undefined) {
    newCapacity = assertPositiveCapacity(args.capacity);
    const seated = await countSeatHolding(ctx, occurrence._id);
    if (newCapacity < seated)
      fail(`capacity cannot be below current registrations (${seated} seated)`);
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
    const windowLines = linked.linkedLines.filter(
      (line) =>
        line.startsAt === occurrence.startsAt &&
        line.endsAt === occurrence.endsAt,
    );
    if (windowChanged) {
      if (windowLines.some((line) => line.unitName !== "unit"))
        fail("Cannot reschedule an occurrence with linked time-based bookings");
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
  if (materialsChanged)
    await validateOccurrenceMaterials(ctx, {
      organizationId,
      materialIds: nextMaterialIds,
    });
  const changed: string[] = [];
  if (newStartsAt !== occurrence.startsAt) changed.push("startsAt");
  if (newEndsAt !== occurrence.endsAt) changed.push("endsAt");
  if (capacityChanged) changed.push("capacity");
  const auditChanged = [
    ...changed,
    ...(resourcesChanged ? ["resourceIds"] : []),
    ...(materialsChanged ? ["materialIds"] : []),
  ];
  if (auditChanged.length === 0)
    return { occurrenceId: occurrence._id, changed: false };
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
  if (windowChanged)
    await moveBookingLinesForOccurrenceReschedule(ctx, {
      organizationId,
      startsAt: newStartsAt,
      endsAt: newEndsAt,
      movingLines,
    });
  if (args.capacity !== undefined && newCapacity > occurrence.capacity) {
    const fresh = await ctx.db.get("occurrences", occurrence._id);
    if (fresh) await recountAndPromote(ctx, fresh);
  }
  if (changed.length > 0)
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
export async function createEventSeries(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    eventTypeId: Id<"eventTypes">;
    firstStartTime: number;
    firstEndTime: number;
  },
) {
  assertEpochMs(args.firstStartTime, "firstStartTime");
  assertEpochMs(args.firstEndTime, "firstEndTime");
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  if (eventType.status !== "active") fail("Event type is archived");
  if (args.firstEndTime <= args.firstStartTime)
    fail("firstEndTime must be after firstStartTime");
  if (
    args.firstEndTime - args.firstStartTime !==
    eventType.durationMinutes * 60_000
  )
    fail("First occurrence duration must match the event type durationMinutes");
  if (args.firstStartTime <= Date.now())
    fail("Series cannot start in the past");
  const rule = recurrenceRuleFor(eventType);
  if (rule) {
    const probe = expandRecurrenceZoned({
      rule: { ...rule, count: 1 },
      firstStartTime: args.firstStartTime,
      firstEndTime: args.firstEndTime,
      timeZone: eventType.timeZone,
      maxOccurrences: 10,
    });
    if (probe.length === 0 || probe[0]?.startTime !== args.firstStartTime)
      fail(
        "First start does not match the recurrence rule (or produces no occurrence)",
      );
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
  if (!series) fail("series insert failed");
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
export async function materializeOccurrences(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    seriesId: Id<"eventSeries">;
    rangeStart?: number;
    rangeEndExclusive?: number;
  },
) {
  const series = await ctx.db.get("eventSeries", args.seriesId);
  if (!series || series.organizationId !== args.organizationId)
    fail("Series not found in this organization");
  if (series.status !== "active") fail("Series is not active");
  const eventType = await loadEventType(
    ctx,
    series.eventTypeId,
    args.organizationId,
  );
  if (eventType.status !== "active") fail("Event type is archived");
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
export type OccurrenceListEntry = Doc<"occurrences"> & {
  eventTypeName: string;
  eventTypeVisibility: Doc<"eventTypes">["visibility"];
  eventTypeStatus: Doc<"eventTypes">["status"];
  remainingCapacity: number;
};

function occurrenceListEntry(
  occurrence: Doc<"occurrences">,
  eventType: Doc<"eventTypes"> | null | undefined,
) {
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
export async function listUpcomingOccurrences(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    viewerIsStaff: boolean;
    limit?: number;
  },
) {
  const limit = resolveScanLimit(args.limit, 200, {
    defaultLimit: 50,
    field: "limit",
  });
  const scan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
    status: "scheduled",
    rangeStart: Date.now(),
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
    )
      continue;
    const dto = occurrenceListEntry(o, eventType);
    if (dto.eventTypeStatus !== "active") continue;
    if (dto.eventTypeVisibility === "private" && !isStaffTier) continue;
    visible.push(dto);
    if (visible.length > limit) break;
  }
  const page = toLookaheadRowsPage(visible, limit);
  const truncated = scan.truncated || page.truncated;
  return page.rows.map((entry) => ({ ...entry, truncated }));
}
export type ListOccurrencesBySeriesPageArgs = {
  organizationId: Id<"organizations">;
  viewerIsStaff: boolean;
  seriesId: Id<"eventSeries">;
  limit?: number;
  cursor?: string;
};

export async function listOccurrencesBySeriesPage(
  ctx: ReadCtx,
  args: ListOccurrencesBySeriesPageArgs,
) {
  const limit = resolveScanLimit(args.limit, MAX_LIST_SCAN);
  const cursor =
    args.cursor !== undefined
      ? await decodeOccurrencePageCursor(ctx, args.cursor)
      : null;
  const series = await ctx.db.get("eventSeries", args.seriesId);
  if (!series || series.organizationId !== args.organizationId)
    fail("Series not found in this organization");
  const eventType = await ctx.db.get("eventTypes", series.eventTypeId);
  if (
    !args.viewerIsStaff &&
    (eventType?.status !== "active" ||
      eventType.visibility === "private" ||
      !isModerationVisible(eventType.moderationStatus))
  )
    fail("Forbidden: this event is not visible to you");
  const raw = await ctx.db
    .query("occurrences")
    .withIndex("by_series_start", (q) => {
      const base = q.eq("eventSeriesId", series._id);
      return cursor !== null ? base.gte("startsAt", cursor.startsAt) : base;
    })
    .order("asc")
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) => {
      if (cursor === null) return true;
      return q.or(
        q.gt(q.field("startsAt"), cursor.startsAt),
        q.and(
          q.eq(q.field("startsAt"), cursor.startsAt),
          timeIdTieBreakFilter(q, cursor, "asc"),
        ),
      );
    })
    .take(limit + 1);
  const page = toLookaheadRowsPage(raw, limit, encodeOccurrencePageCursor);
  return {
    items: page.rows.map((o) => occurrenceListEntry(o, eventType)),
    truncated: page.truncated,
    hasMore: page.truncated,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}
export async function listOccurrencesBySeries(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    viewerIsStaff: boolean;
    seriesId: Id<"eventSeries">;
    limit?: number;
  },
) {
  const page = await listOccurrencesBySeriesPage(ctx, args);
  return page.items;
}
export async function cancelOccurrenceRecord(
  ctx: SchedulerCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrence: Doc<"occurrences">;
    actorProfileId: Id<"userProfile">;
  },
) {
  const { organizationId, occurrence } = args;
  if (occurrence.status === "cancelled") return;
  if (occurrence.status === "completed")
    fail("A completed occurrence cannot be cancelled");
  const linkedBookingsScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId: occurrence._id,
    organizationId,
  });
  if (linkedBookingsScan.truncated)
    fail("Too many linked bookings to cancel this occurrence");
  const linkedBookings = linkedBookingsScan.rows;
  for (const booking of linkedBookings) {
    if (booking.organizationId !== organizationId) continue;
    if (booking.status === "paid" || booking.status === "claimed")
      fail("Refund/void linked payments before cancelling this occurrence");
    const netRecordedCents = await sumRecordedPaymentsByBooking(ctx, {
      organizationId,
      bookingId: booking._id,
    });
    if (netRecordedCents > 0)
      fail("Refund/void linked payments before cancelling this occurrence");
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
  for (const r of regs)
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
export async function cancelOccurrence(
  ctx: SchedulerCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    actorProfileId: Id<"userProfile">;
  },
) {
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
export async function completeOccurrence(
  ctx: SchedulerCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    actorProfileId: Id<"userProfile">;
  },
) {
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  if (occurrence.status !== "scheduled")
    fail("Only a scheduled occurrence can be completed");
  const linkedBookingsScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId: occurrence._id,
    organizationId: args.organizationId,
    limit: 500,
  });
  if (linkedBookingsScan.truncated)
    fail("Too many linked bookings to complete this occurrence (max 500)");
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
  for (const r of regs)
    if (r.status === "registered" || r.status === "confirmed") {
      await ctx.db.patch("registrations", r._id, { status: "noShow" });
    } else if (r.status === "waitlisted" || r.status === "pendingApproval") {
      await ctx.db.patch("registrations", r._id, { status: "cancelled" });
    } else if (r.status === "checkedIn" || r.status === "attended")
      stillSeated++;
  await ctx.db.patch("occurrences", occurrence._id, {
    status: "completed",
    registeredCount: stillSeated,
  });
  await cancelRemindersForAggregate(ctx, {
    organizationId: args.organizationId,
    aggregateType: "occurrence",
    aggregateId: occurrence._id,
  });
  for (const booking of linkedBookingsScan.rows) {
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
