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
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { cancelNotificationsForAggregate } from "../notify/queue";
import { loadEventType } from "./eventTypes";

const DAY_MS = 86_400_000;
const DEFAULT_HORIZON_MS = 366 * DAY_MS;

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
  const existingStarts = new Set(existing.map((o) => o.startsAt));

  let inserted = 0;
  let skipped = 0;
  const conflicts: string[] = [];

  for (const w of windows) {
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
        .collect();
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

export const createEventSeries = authzMutation({
  args: {
    eventTypeId: v.id("eventTypes"),
    firstStartTime: v.number(),
    firstEndTime: v.number(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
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
    return expandAndInsert(ctx, {
      organizationId: org._id,
      series,
      eventType,
      firstStartTime: series.firstStartTime,
      firstEndTime: series.firstEndTime,
      rangeStart: args.rangeStart,
      rangeEndExclusive: args.rangeEndExclusive,
    });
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
) {
  const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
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
      .withIndex("by_org_start", (q) =>
        q.eq("organizationId", org._id).gte("startsAt", now),
      )
      .order("asc")
      .take(500); // bounded scan; filter below may return fewer than limit if most are cancelled
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    const out = [];
    for (const o of rows) {
      if (o.status !== "scheduled") continue;
      const dto = await withTypeName(ctx, o);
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
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    if (
      !isStaffTier &&
      (eventType?.status !== "active" || eventType.visibility === "private")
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
        await ctx.db.patch("registrations", r._id, { status: "cancelled" });
      }
    }
    await ctx.db.patch("occurrences", occurrence._id, {
      status: "cancelled",
      registeredCount: attendedCount,
    });
    await cancelNotificationsForAggregate(ctx, {
      organizationId: org._id,
      aggregateType: "occurrence",
      aggregateId: occurrence._id,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "occurrence.cancelled",
      targetType: "occurrence",
      targetId: occurrence._id,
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
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "occurrence.completed",
      targetType: "occurrence",
      targetId: occurrence._id,
    });
  },
});
