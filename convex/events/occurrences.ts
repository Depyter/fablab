// Phase 2 events: series materialization into occurrences (the generic
// replacement for workshopSessions), with resource-capacity enforcement
// via the kernel quantity-pool primitives.
import { ConvexError, v } from "convex/values";
import {
  canFitQuantity,
  type QuantifiedWindow,
} from "../../shared/availability";
import { deriveStockStatus } from "../../shared/ledger";
import type { RecurrenceRule } from "../../shared/schedule";
import { expandRecurrenceZoned } from "../../shared/zonedTime";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { emitDomainEvent } from "../bookings/events";
import { isModerationStaff } from "../content/moderation";
import { isPubliclyVisibleModeration } from "../content/moderationQueue";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { cancelNotificationsForAggregate } from "../notify/queue";
import { cancelRemindersForAggregate } from "../notify/reminders";
import { loadEventType } from "./eventTypes";
import { countSeatHolding, recountAndPromote } from "./registrations";

const DAY_MS = 86_400_000;
const DEFAULT_HORIZON_MS = 366 * DAY_MS;
const MAX_OCCURRENCE_DURATION_MS = 31 * DAY_MS;
const MAX_DATE_MS = 8_640_000_000_000_000;
const MAX_CAPACITY_SCAN = 1000;

function assertTimestampMs(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || Math.abs(value) > MAX_DATE_MS) {
    throw new ConvexError(
      `${field} must be a safe-integer epoch-ms timestamp within Date range`,
    );
  }
  return value;
}

function assertOptionalRange(value: number | undefined, field: string): void {
  if (value !== undefined) assertTimestampMs(value, field);
}

function assertOccurrenceWindow(startsAt: number, endsAt: number): void {
  assertTimestampMs(startsAt, "startsAt");
  assertTimestampMs(endsAt, "endsAt");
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
  const joins = await ctx.db
    .query("eventTypeResources")
    .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
    .collect();
  return joins.map((j) => j.resourceId);
}

async function joinedMaterialIds(
  ctx: Pick<MutationCtx, "db">,
  eventTypeId: Id<"eventTypes">,
): Promise<Array<Id<"catalogMaterials">>> {
  const joins = await ctx.db
    .query("eventTypeMaterials")
    .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
    .collect();
  return joins.map((j) => j.materialId);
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
    ownedByOccurrence?: {
      bookingIds: ReadonlySet<Id<"bookings">>;
      window: { startTime: number; endTime: number };
      resourceIds: ReadonlySet<Id<"catalogResources">>;
    };
  },
): Promise<QuantifiedWindow[]> {
  const lines = await ctx.db
    .query("bookingLines")
    .withIndex("by_resource_start", (q) =>
      q
        .eq("resourceId", args.resourceId)
        .gte("startsAt", args.window.startTime - 32 * DAY_MS)
        .lt("startsAt", args.window.endTime),
    )
    .take(MAX_CAPACITY_SCAN + 1);
  if (lines.length > MAX_CAPACITY_SCAN) {
    throw new ConvexError(
      "Too many booking lines to validate resource capacity for this window",
    );
  }
  const activeBookingCache = new Map<Id<"bookings">, boolean>();
  const isActiveBooking = async (
    bookingId: Id<"bookings">,
  ): Promise<boolean> => {
    const cached = activeBookingCache.get(bookingId);
    if (cached !== undefined) return cached;
    const booking = await ctx.db.get("bookings", bookingId);
    const active =
      booking !== null &&
      booking.organizationId === args.organizationId &&
      booking.status !== "cancelled" &&
      booking.status !== "rejected";
    activeBookingCache.set(bookingId, active);
    return active;
  };
  const out: QuantifiedWindow[] = [];
  for (const line of lines) {
    if (line.organizationId !== args.organizationId) continue;
    if (args.excludeLineIds?.has(line._id)) continue;
    if (
      args.ownedByOccurrence?.resourceIds.has(args.resourceId) &&
      args.ownedByOccurrence.bookingIds.has(line.bookingId) &&
      line.startsAt === args.ownedByOccurrence.window.startTime &&
      line.endsAt === args.ownedByOccurrence.window.endTime
    ) {
      continue;
    }
    if (line.startsAt >= args.window.endTime) continue;
    if (line.endsAt <= args.window.startTime) continue;
    if (!(await isActiveBooking(line.bookingId))) continue;
    out.push({
      startTime: line.startsAt,
      endTime: line.endsAt,
      quantity: line.quantity,
    });
  }
  return out;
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
    const resource = await ctx.db.get("catalogResources", resourceId);
    if (!resource || resource.organizationId !== args.organizationId) {
      throw new ConvexError("Resource not found in this organization");
    }
    if (resource.status !== "available") {
      throw new ConvexError(`Resource ${resource.name} is ${resource.status}`);
    }
    const overlapping = await ctx.db
      .query("occurrences")
      .withIndex("by_org_start", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .gte("startsAt", args.window.startTime - 32 * DAY_MS)
          .lt("startsAt", args.window.endTime),
      )
      .take(MAX_CAPACITY_SCAN + 1);
    if (overlapping.length > MAX_CAPACITY_SCAN) {
      throw new ConvexError(
        "Too many overlapping occurrences to validate resource capacity",
      );
    }
    const quantified: QuantifiedWindow[] = overlapping
      .filter(
        (o) =>
          o.status === "scheduled" &&
          o._id !== args.excludeOccurrenceId &&
          o.resourceIds.includes(resourceId) &&
          o.startsAt < args.window.endTime &&
          args.window.startTime < o.endsAt,
      )
      .map((o) => ({
        startTime: o.startsAt,
        endTime: o.endsAt,
        quantity: 1,
      }));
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
    const material = await ctx.db.get("catalogMaterials", materialId);
    if (!material || material.organizationId !== args.organizationId) {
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
  const rule = recurrenceRuleFor(eventType);
  const windows = rule
    ? expandRecurrenceZoned({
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
      })
    : [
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

  const resourceJoins = await ctx.db
    .query("eventTypeResources")
    .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
    .collect();
  const materialJoins = await ctx.db
    .query("eventTypeMaterials")
    .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
    .collect();
  const resourceIds = resourceJoins.map((j) => j.resourceId);
  const materialIds = materialJoins.map((j) => j.materialId);

  const existing = await ctx.db
    .query("occurrences")
    .withIndex("by_series_start", (q) => q.eq("eventSeriesId", args.series._id))
    .collect();
  const existingStarts = new Set<number>();
  for (const o of existing) {
    existingStarts.add(o.startsAt);
    existingStarts.add(o.originalStartsAt ?? o.startsAt);
  }

  let inserted = 0;
  let skipped = 0;
  const conflicts: string[] = [];

  for (const w of windows) {
    assertOccurrenceWindow(w.startTime, w.endTime);
    if (existingStarts.has(w.startTime)) {
      skipped++;
      continue;
    }
    // Resource capacity: each occurrence consumes 1 unit of each required
    // resource; overlapping occurrences must not exceed quantityTotal.
    let conflict: string | null = null;
    for (const resourceId of resourceIds) {
      const resource = await ctx.db.get("catalogResources", resourceId);
      if (!resource) {
        conflict = `resource ${resourceId} not found (deleted)`;
        break;
      }
      if (resource.status !== "available") {
        conflict = `resource ${resource.name} is ${resource.status}`;
        break;
      }
      const overlapping = await ctx.db
        .query("occurrences")
        .withIndex("by_org_start", (q) =>
          q
            .eq("organizationId", args.organizationId)
            .gte("startsAt", w.startTime - 32 * DAY_MS)
            .lt("startsAt", w.endTime),
        )
        .take(MAX_CAPACITY_SCAN + 1);
      if (overlapping.length > MAX_CAPACITY_SCAN) {
        throw new ConvexError(
          "Too many overlapping occurrences to validate resource capacity",
        );
      }
      const quantified: QuantifiedWindow[] = overlapping
        .filter(
          (o) =>
            o.status === "scheduled" &&
            o.resourceIds.includes(resourceId) &&
            o.startsAt < w.endTime &&
            w.startTime < o.endsAt,
        )
        .map((o) => ({
          startTime: o.startsAt,
          endTime: o.endsAt,
          quantity: 1,
        }));
      quantified.push(
        ...(await bookingLineWindowsForResource(ctx, {
          organizationId: args.organizationId,
          resourceId,
          window: w,
        })),
      );
      if (!canFitQuantity(quantified, w, 1, resource.quantityTotal)) {
        conflict = `resource ${resource.name} over capacity at ${new Date(w.startTime).toISOString()}`;
        break;
      }
    }
    if (!conflict) {
      for (const materialId of materialIds) {
        const material = await ctx.db.get("catalogMaterials", materialId);
        if (!material) {
          conflict = `material ${materialId} not found (deleted)`;
          break;
        }
        if (
          deriveStockStatus(
            material.currentStockMilli,
            material.reorderThresholdMilli,
          ) === "OUT_OF_STOCK"
        ) {
          conflict = `material ${material.name} is out of stock`;
          break;
        }
      }
    }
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
    existingStarts.add(w.startTime);
    inserted++;
  }
  return { inserted, skipped, conflicts };
}

export const createOccurrence = authzMutation({
  args: {
    eventTypeId: v.id("eventTypes"),
    startsAt: v.number(),
    endsAt: v.number(),
    capacity: v.optional(v.number()),
    resourceIds: v.optional(v.array(v.id("catalogResources"))),
    materialIds: v.optional(v.array(v.id("catalogMaterials"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    assertOccurrenceWindow(args.startsAt, args.endsAt);
    const eventType = await loadEventType(ctx, args.eventTypeId, org._id);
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
      organizationId: org._id,
      resourceIds,
      window: { startTime: args.startsAt, endTime: args.endsAt },
    });
    await validateOccurrenceMaterials(ctx, {
      organizationId: org._id,
      materialIds,
    });
    const eventSeriesId = await ctx.db.insert("eventSeries", {
      organizationId: org._id,
      eventTypeId: eventType._id,
      firstStartTime: args.startsAt,
      firstEndTime: args.endsAt,
      mode: "single",
      status: "active",
    });
    const occurrenceId = await ctx.db.insert("occurrences", {
      organizationId: org._id,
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
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "occurrence.created",
      targetType: "occurrence",
      targetId: occurrenceId,
      details: `eventType=${eventType._id} series=${eventSeriesId} capacity=${capacity}`,
    });
    return { occurrenceId, eventSeriesId };
  },
});

export const updateOccurrence = authzMutation({
  args: {
    occurrenceId: v.id("occurrences"),
    startsAt: v.optional(v.number()),
    endsAt: v.optional(v.number()),
    capacity: v.optional(v.number()),
    resourceIds: v.optional(v.array(v.id("catalogResources"))),
    materialIds: v.optional(v.array(v.id("catalogMaterials"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    const occurrence = await ctx.db.get("occurrences", args.occurrenceId);
    if (!occurrence || occurrence.organizationId !== org._id) {
      throw new ConvexError("Occurrence not found in this organization");
    }
    if (occurrence.status !== "scheduled") {
      throw new ConvexError("Only a scheduled occurrence can be updated");
    }
    const eventType = await loadEventType(ctx, occurrence.eventTypeId, org._id);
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
    const resourcesChanged = !sameIdSet(
      occurrence.resourceIds,
      nextResourceIds,
    );
    const materialsChanged = !sameIdSet(
      occurrence.materialIds,
      nextMaterialIds,
    );

    let movingLines: Array<Doc<"bookingLines">> = [];
    if (windowChanged || resourcesChanged) {
      const rawLinkedBookings = await ctx.db
        .query("bookings")
        .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrence._id))
        .take(MAX_CAPACITY_SCAN + 1);
      if (rawLinkedBookings.length > MAX_CAPACITY_SCAN) {
        throw new ConvexError(
          "Too many linked bookings to validate this occurrence update",
        );
      }
      const linkedBookings = rawLinkedBookings.filter(
        (b) =>
          b.organizationId === org._id &&
          b.status !== "cancelled" &&
          b.status !== "rejected",
      );
      const linkedBookingIds = new Set<Id<"bookings">>();
      for (const booking of linkedBookings) {
        linkedBookingIds.add(booking._id);
      }
      const linkedLines: Array<Doc<"bookingLines">> = [];
      for (const booking of linkedBookings) {
        const lines = await ctx.db
          .query("bookingLines")
          .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
          .take(MAX_CAPACITY_SCAN + 1);
        if (lines.length > MAX_CAPACITY_SCAN) {
          throw new ConvexError(
            "Too many linked booking lines to validate this occurrence update",
          );
        }
        linkedLines.push(
          ...lines.filter(
            (line) =>
              line.organizationId === org._id &&
              linkedBookingIds.has(line.bookingId),
          ),
        );
      }
      // Lines matching the occurrence's current window are rescheduled with
      // it. Time-based/duration-priced lines would silently lose their frozen
      // quote, so block those; flat ("unit") lines follow the new window.
      const windowLines = linkedLines.filter(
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
      const nextWindow = { startTime: newStartsAt, endTime: newEndsAt };
      const nextResourceSet = new Set(nextResourceIds);
      const scope = new Set<Id<"catalogResources">>(nextResourceIds);
      for (const line of windowLines) {
        if (line.resourceId) scope.add(line.resourceId);
      }
      const movingLineIds = new Set(movingLines.map((line) => line._id));
      const ownedByOccurrence = {
        bookingIds: linkedBookingIds,
        window: nextWindow,
        resourceIds: nextResourceSet,
      };
      for (const resourceId of scope) {
        const resource = await ctx.db.get("catalogResources", resourceId);
        if (!resource || resource.organizationId !== org._id) {
          throw new ConvexError("Resource not found in this organization");
        }
        if (resource.status !== "available") {
          throw new ConvexError(
            `Resource ${resource.name} is ${resource.status}`,
          );
        }
        const overlapping = await ctx.db
          .query("occurrences")
          .withIndex("by_org_start", (q) =>
            q
              .eq("organizationId", org._id)
              .gte("startsAt", newStartsAt - 32 * DAY_MS)
              .lt("startsAt", newEndsAt),
          )
          .take(MAX_CAPACITY_SCAN + 1);
        if (overlapping.length > MAX_CAPACITY_SCAN) {
          throw new ConvexError(
            "Too many overlapping occurrences to validate resource capacity",
          );
        }
        const quantified: QuantifiedWindow[] = overlapping
          .filter(
            (o) =>
              o.status === "scheduled" &&
              o._id !== occurrence._id &&
              o.resourceIds.includes(resourceId) &&
              o.startsAt < newEndsAt &&
              newStartsAt < o.endsAt,
          )
          .map((o) => ({
            startTime: o.startsAt,
            endTime: o.endsAt,
            quantity: 1,
          }));
        quantified.push(
          ...(await bookingLineWindowsForResource(ctx, {
            organizationId: org._id,
            resourceId,
            window: nextWindow,
            excludeLineIds: movingLineIds,
            ownedByOccurrence,
          })),
        );
        for (const line of movingLines) {
          if (line.resourceId !== resourceId) continue;
          // If the occurrence itself owns this resource at the new window it
          // is counted once below; otherwise the moved line uses the resource
          // independently at the new window.
          if (nextResourceSet.has(resourceId)) continue;
          quantified.push({
            startTime: newStartsAt,
            endTime: newEndsAt,
            quantity: line.quantity,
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
            `Resource ${resource.name} is over capacity at ${new Date(newStartsAt).toISOString()}`,
          );
        }
      }
    }
    if (materialsChanged) {
      await validateOccurrenceMaterials(ctx, {
        organizationId: org._id,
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
            originalStartsAt:
              occurrence.originalStartsAt ?? occurrence.startsAt,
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
      const newDurationMinutes = (newEndsAt - newStartsAt) / 60_000;
      for (const line of movingLines) {
        await ctx.db.patch("bookingLines", line._id, {
          startsAt: newStartsAt,
          endsAt: newEndsAt,
          durationMinutes: newDurationMinutes,
        });
      }
    }
    if (args.capacity !== undefined && newCapacity > occurrence.capacity) {
      const fresh = await ctx.db.get("occurrences", occurrence._id);
      if (fresh) await recountAndPromote(ctx, fresh);
    }
    if (changed.length > 0) {
      await emitDomainEvent(ctx, {
        organizationId: org._id,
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
          actorProfileId: ctx.actor.profile._id,
        },
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "occurrence.updated",
      targetType: "occurrence",
      targetId: occurrence._id,
      details: auditChanged.join(","),
    });
    return { occurrenceId: occurrence._id, changed: true };
  },
});

export const createEventSeries = authzMutation({
  args: {
    eventTypeId: v.id("eventTypes"),
    firstStartTime: v.number(),
    firstEndTime: v.number(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    assertTimestampMs(args.firstStartTime, "firstStartTime");
    assertTimestampMs(args.firstEndTime, "firstEndTime");
    const eventType = await loadEventType(ctx, args.eventTypeId, org._id);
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
      organizationId: org._id,
      eventTypeId: eventType._id,
      firstStartTime: args.firstStartTime,
      firstEndTime: args.firstEndTime,
      mode: "recurring",
      status: "active",
    });
    const series = await ctx.db.get("eventSeries", seriesId);
    if (!series) throw new Error("series insert failed");
    const summary = await expandAndInsert(ctx, {
      organizationId: org._id,
      series,
      eventType,
      firstStartTime: args.firstStartTime,
      firstEndTime: args.firstEndTime,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "eventSeries.created",
      targetType: "eventSeries",
      targetId: seriesId,
      details: `inserted=${summary.inserted} skipped=${summary.skipped}`,
    });
    return { seriesId, ...summary };
  },
});

export const materializeOccurrences = authzMutation({
  args: {
    seriesId: v.id("eventSeries"),
    rangeStart: v.optional(v.number()),
    rangeEndExclusive: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    const series = await ctx.db.get("eventSeries", args.seriesId);
    if (!series || series.organizationId !== org._id) {
      throw new ConvexError("Series not found in this organization");
    }
    if (series.status !== "active") {
      throw new ConvexError("Series is not active");
    }
    const eventType = await loadEventType(ctx, series.eventTypeId, org._id);
    if (eventType.status !== "active") {
      throw new ConvexError("Event type is archived");
    }
    assertOptionalRange(args.rangeStart, "rangeStart");
    assertOptionalRange(args.rangeEndExclusive, "rangeEndExclusive");
    if (
      args.rangeStart !== undefined &&
      args.rangeEndExclusive !== undefined &&
      args.rangeStart >= args.rangeEndExclusive
    ) {
      throw new ConvexError("rangeStart must be before rangeEndExclusive");
    }
    const summary = await expandAndInsert(ctx, {
      organizationId: org._id,
      series,
      eventType,
      firstStartTime: series.firstStartTime,
      firstEndTime: series.firstEndTime,
      rangeStart: args.rangeStart,
      rangeEndExclusive: args.rangeEndExclusive,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "occurrence.materialized",
      targetType: "eventSeries",
      targetId: series._id,
      details: `eventType=${series.eventTypeId} inserted=${summary.inserted} skipped=${summary.skipped} conflicts=${summary.conflicts.length} rangeStart=${args.rangeStart ?? "none"} rangeEndExclusive=${args.rangeEndExclusive ?? "none"}`,
    });
    return summary;
  },
});

async function withTypeName(
  ctx: {
    db: {
      get: (
        t: "eventTypes",
        id: Id<"eventTypes">,
      ) => Promise<Doc<"eventTypes"> | null>;
    };
  },
  occurrence: Doc<"occurrences">,
  preloadedEventType?: Doc<"eventTypes"> | null,
) {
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

export const listUpcomingOccurrences = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const limit = args.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new ConvexError("limit must be an integer in [1, 200]");
    }
    const now = Date.now();
    const rows = await ctx.db
      .query("occurrences")
      .withIndex("by_org_status_start", (q) =>
        q
          .eq("organizationId", org._id)
          .eq("status", "scheduled")
          .gte("startsAt", now),
      )
      .order("asc")
      .take(500); // bounded scan; filter below may return fewer than limit if most are cancelled
    const isStaffTier = isModerationStaff(ctx.actor);
    const out = [];
    for (const o of rows) {
      if (o.status !== "scheduled") continue;
      const eventType = await ctx.db.get("eventTypes", o.eventTypeId);
      if (
        !isStaffTier &&
        (!eventType || !isPubliclyVisibleModeration(eventType.moderationStatus))
      ) {
        continue;
      }
      const dto = await withTypeName(ctx, o, eventType);
      if (dto.eventTypeStatus !== "active") continue;
      if (dto.eventTypeVisibility === "private" && !isStaffTier) continue;
      out.push(dto);
      if (out.length >= limit) break;
    }
    return out;
  },
});

export const listOccurrencesBySeries = authzQuery({
  args: { seriesId: v.id("eventSeries") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const series = await ctx.db.get("eventSeries", args.seriesId);
    if (!series || series.organizationId !== org._id) {
      throw new ConvexError("Series not found in this organization");
    }
    const eventType = await ctx.db.get("eventTypes", series.eventTypeId);
    const isStaffTier = isModerationStaff(ctx.actor);
    if (
      !isStaffTier &&
      (eventType?.status !== "active" ||
        eventType.visibility === "private" ||
        !isPubliclyVisibleModeration(eventType.moderationStatus))
    ) {
      throw new ConvexError("Forbidden: this event is not visible to you");
    }
    const rows = await ctx.db
      .query("occurrences")
      .withIndex("by_series_start", (q) => q.eq("eventSeriesId", series._id))
      .order("asc")
      .collect();
    const out = [];
    for (const o of rows) out.push(await withTypeName(ctx, o));
    return out;
  },
});

/**
 * Full cancellation semantics for a scheduled occurrence: paid/claimed and
 * net-recorded-payment guard, registration cascades, occurrence patch,
 * notification cancellation, occurrence.cancelled domain event, and audit.
 * Shared by cancelOccurrence and archiveEventType so archive cannot bypass
 * these guards/cascades.
 */
export async function cancelOccurrenceRecord(
  ctx: Pick<MutationCtx, "db">,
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
  const linkedBookings = await ctx.db
    .query("bookings")
    .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrence._id))
    .collect();
  for (const booking of linkedBookings) {
    if (booking.organizationId !== organizationId) continue;
    if (booking.status === "paid" || booking.status === "claimed") {
      throw new ConvexError(
        "Refund/void linked payments before cancelling this occurrence",
      );
    }
    const payments = await ctx.db
      .query("payments")
      .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
      .collect();
    const netRecordedCents = payments.reduce((sum, p) => {
      if (p.status !== "recorded") return sum;
      return sum + (p.kind === "payment" ? p.amountCents : -p.amountCents);
    }, 0);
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
  const regs = await ctx.db
    .query("registrations")
    .withIndex("by_occurrence_status", (q) =>
      q.eq("occurrenceId", occurrence._id),
    )
    .collect();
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

export const cancelOccurrence = authzMutation({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    const occurrence = await ctx.db.get("occurrences", args.occurrenceId);
    if (!occurrence || occurrence.organizationId !== org._id) {
      throw new ConvexError("Occurrence not found in this organization");
    }
    if (occurrence.status === "cancelled") return;
    if (occurrence.status === "completed") {
      throw new ConvexError("A completed occurrence cannot be cancelled");
    }
    await cancelOccurrenceRecord(ctx, {
      organizationId: org._id,
      occurrence,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const completeOccurrence = authzMutation({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    const occurrence = await ctx.db.get("occurrences", args.occurrenceId);
    if (!occurrence || occurrence.organizationId !== org._id) {
      throw new ConvexError("Occurrence not found in this organization");
    }
    if (occurrence.status !== "scheduled") {
      throw new ConvexError("Only a scheduled occurrence can be completed");
    }
    const regs = await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrence._id),
      )
      .collect();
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
    const linkedBookings = await ctx.db
      .query("bookings")
      .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrence._id))
      .take(500);
    await cancelRemindersForAggregate(ctx, {
      organizationId: org._id,
      aggregateType: "occurrence",
      aggregateId: occurrence._id,
    });
    for (const booking of linkedBookings) {
      if (booking.organizationId !== org._id) continue;
      await cancelRemindersForAggregate(ctx, {
        organizationId: org._id,
        aggregateType: "booking",
        aggregateId: booking._id,
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "occurrence.completed",
      targetType: "occurrence",
      targetId: occurrence._id,
    });
  },
});
