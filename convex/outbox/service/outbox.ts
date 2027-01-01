// Outbox domain service: owns `domainEvents` table access and processing.
// Processing enforces per-aggregate ordering per lane, runs state before
// dependent effects, retries with backoff, dead-letters after 5 attempts,
// supports staff requeue, and keeps legacy rows processable through `by_due`.
import { ConvexError } from "convex/values";
import { retryBackoffSeconds } from "../../../shared/notifications";
import { isRecord } from "../../../shared/primitives";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import {
  type Actor,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../../lib/authz";
import {
  compareByCreationAsc,
  MAX_DATE_MS,
  resolveScanLimit,
} from "../../lib/invariants";
import { truncateUtf16Safe } from "../../lib/text";
import {
  getEffectHandler,
  getLegacyHandler,
  getStateHandler,
} from "./handlers";
import {
  inspectEventOrderDeferral,
  normalizeLane,
  normalizeSequence,
} from "./lanes";
import { createOutboxProviders } from "./providers";
import { isDeadLetteredDomainEvent } from "./read";
import {
  MAX_EVENT_ATTEMPTS,
  OUTBOX_WAKEUP_DELAY_MS,
  scheduleOutboxWakeup,
} from "./runtime";

const MAX_AGGREGATE_ORDER_SCAN = 500;
const MAX_DUE_COUNT_SCAN = 200;
const TRANSIENT_DEFER_MS = 15_000;
const DEAD_LETTER_DEFER_MS = 60 * 60 * 1000;
const MAX_UNPARK_BATCH = 200;
const ORDER_DEFERRAL_LAST_ERROR =
  "deferred: waiting for earlier aggregate event";
export const LIST_DOMAIN_EVENTS_MAX = 100;

function assertNow(now: number): void {
  if (!Number.isSafeInteger(now)) {
    throw new ConvexError("now must be an epoch-ms safe integer");
  }
}

function resolveFutureScheduleTime(
  now: number,
  timestamp: number,
): number | null {
  if (!Number.isFinite(now) || !Number.isFinite(timestamp)) return null;
  if (now >= MAX_DATE_MS) return null;
  const clamped = Math.min(MAX_DATE_MS, Math.trunc(timestamp));
  return clamped > now ? clamped : null;
}

/** Unpark order-deferred pending effect rows for an aggregate. */
async function unparkDeferredEffectEvents(
  ctx: Pick<MutationCtx, "db">,
  args: {
    aggregateType: string;
    aggregateId: string;
    organizationId: Doc<"domainEvents">["organizationId"];
  },
): Promise<void> {
  const pendingEffects = await ctx.db
    .query("domainEvents")
    .withIndex("by_aggregate_lane_consumed_sequence", (q) =>
      q
        .eq("aggregateType", args.aggregateType)
        .eq("aggregateId", args.aggregateId)
        .eq("lane", "effect")
        .eq("consumedAt", 0),
    )
    .order("asc")
    .take(MAX_AGGREGATE_ORDER_SCAN);
  let unparked = 0;
  for (const row of pendingEffects) {
    if (row.organizationId !== args.organizationId) continue;
    if ((row.nextAttemptAt ?? 0) <= 0) continue;
    if (row.attempts !== 0 && row.lastError !== ORDER_DEFERRAL_LAST_ERROR) {
      continue;
    }
    await ctx.db.patch("domainEvents", row._id, {
      nextAttemptAt: 0,
      ...(row.lastError === ORDER_DEFERRAL_LAST_ERROR
        ? { lastError: undefined }
        : {}),
    });
    unparked++;
    if (unparked >= MAX_UNPARK_BATCH) break;
  }
}

/** Round-robin merge of creation-sorted lane subgroups (retry-first priority). */
function mergeLaneSubgroupsByPriority(
  subgroups: ReadonlyArray<ReadonlyArray<Doc<"domainEvents">>>,
): Array<Doc<"domainEvents">> {
  const sortedGroups = subgroups.map((rows) =>
    rows.slice().sort(compareByCreationAsc),
  );
  const seen = new Set<Id<"domainEvents">>();
  const merged: Array<Doc<"domainEvents">> = [];
  const longest = Math.max(...sortedGroups.map((group) => group.length));
  for (let index = 0; index < longest; index++) {
    for (const group of sortedGroups) {
      const row = group[index];
      if (!row || seen.has(row._id)) continue;
      seen.add(row._id);
      merged.push(row);
    }
  }
  return merged;
}

/**
 * List due domain-event ids with fair per-lane slot reservations across state,
 * effect, and legacy (undefined lane) rows. Within each lane fresh, retry, and
 * legacy-missing-nextAttemptAt subgroups are queried separately then merged so
 * no subgroup can starve under a bounded take.
 */
export async function listDueDomainEventIdsService(
  ctx: Pick<QueryCtx, "db">,
  args: { limit: number; now: number },
): Promise<Array<Id<"domainEvents">>> {
  const limit = resolveScanLimit(args.limit, 200);
  assertNow(args.now);
  type Lane = Doc<"domainEvents">["lane"];
  const queryLaneSubgroups = async (
    lane: Lane,
  ): Promise<Array<Doc<"domainEvents">>> => {
    const freshRows = await ctx.db
      .query("domainEvents")
      .withIndex("by_lane_due", (q) =>
        q.eq("lane", lane).eq("consumedAt", 0).eq("nextAttemptAt", 0),
      )
      .order("asc")
      .take(limit);
    const retryRows = await ctx.db
      .query("domainEvents")
      .withIndex("by_lane_due", (q) =>
        q
          .eq("lane", lane)
          .eq("consumedAt", 0)
          .gt("nextAttemptAt", 0)
          .lte("nextAttemptAt", args.now),
      )
      .order("asc")
      .take(limit);
    const missingNextAttemptRows = await ctx.db
      .query("domainEvents")
      .withIndex("by_lane_due", (q) =>
        q.eq("lane", lane).eq("consumedAt", 0).eq("nextAttemptAt", undefined),
      )
      .order("asc")
      .take(limit);
    return mergeLaneSubgroupsByPriority([
      retryRows,
      missingNextAttemptRows,
      freshRows,
    ]);
  };
  const makeLane = async (lane: Lane) => ({
    rows: await queryLaneSubgroups(lane),
    offset: 0,
    selected: [] as Array<Doc<"domainEvents">>,
  });
  const stateLane = await makeLane("state");
  const effectLane = await makeLane("effect");
  const legacyLane = await makeLane(undefined);
  const lanes = [stateLane, effectLane, legacyLane];
  let slotsLeft = limit;
  while (slotsLeft > 0) {
    const available = lanes.filter((lane) => lane.offset < lane.rows.length);
    if (available.length === 0) break;
    const share = Math.floor(slotsLeft / available.length);
    if (share === 0) {
      for (const lane of available) {
        if (slotsLeft === 0) break;
        const row = lane.rows[lane.offset];
        if (!row) continue;
        lane.selected.push(row);
        lane.offset += 1;
        slotsLeft -= 1;
      }
      break;
    }
    for (const lane of available) {
      const take = Math.min(share, lane.rows.length - lane.offset);
      lane.selected.push(...lane.rows.slice(lane.offset, lane.offset + take));
      lane.offset += take;
      slotsLeft -= take;
    }
  }
  const stateSelected = stateLane.selected.slice().sort(compareByCreationAsc);
  const effectAndLegacy = [...effectLane.selected, ...legacyLane.selected].sort(
    compareByCreationAsc,
  );
  return [...stateSelected, ...effectAndLegacy].map((row) => row._id);
}

export async function countDueDomainEventsService(
  ctx: Pick<QueryCtx, "db">,
  args: { now: number },
): Promise<number> {
  assertNow(args.now);
  const rows = await ctx.db
    .query("domainEvents")
    .withIndex("by_due", (q) =>
      q.eq("consumedAt", 0).lte("nextAttemptAt", args.now),
    )
    .take(MAX_DUE_COUNT_SCAN + 1);
  return rows.length;
}

function resolveHandler(event: Doc<"domainEvents">) {
  if (event.lane === "state") {
    const handler = getStateHandler(event.eventType);
    if (!handler) {
      throw new Error(`No state handler registered for ${event.eventType}`);
    }
    return { handler, enqueueWebhooks: false };
  }
  const handler =
    event.lane === "effect"
      ? getEffectHandler(event.eventType)
      : getLegacyHandler(event.eventType);
  if (!handler) {
    throw new Error(`No handler registered for ${event.eventType}`);
  }
  return { handler, enqueueWebhooks: true };
}

async function skipEventForOrganization(
  ctx: Pick<MutationCtx, "db">,
  event: Doc<"domainEvents">,
  now: number,
  reason: string,
): Promise<void> {
  const message = `${reason} (skipped)`;
  await ctx.db.patch("domainEvents", event._id, {
    consumedAt: now,
    nextAttemptAt: 0,
    lastError: message,
  });
  await writeAudit(ctx, {
    organizationId: event.organizationId,
    action: "domainEvent.skipped",
    targetType: "domainEvent",
    targetId: event._id,
    details: `${event.eventType}: ${message}`,
  });
}

async function loadOrderBlockers(
  ctx: Pick<MutationCtx, "db">,
  event: Doc<"domainEvents">,
  eventLane: "state" | "effect",
  eventSequence: number,
): Promise<{ aggregateRows: Array<Doc<"domainEvents">>; truncated: boolean }> {
  const orderQueryLimit = MAX_AGGREGATE_ORDER_SCAN + 1;
  const pendingRows = (
    lane: "state" | "effect" | undefined,
  ): Promise<Array<Doc<"domainEvents">>> =>
    ctx.db
      .query("domainEvents")
      .withIndex("by_aggregate_lane_consumed_sequence", (q) =>
        q
          .eq("aggregateType", event.aggregateType)
          .eq("aggregateId", event.aggregateId)
          .eq("lane", lane)
          .eq("consumedAt", 0)
          .lte("sequence", eventSequence),
      )
      .order("asc")
      .take(orderQueryLimit);
  const pendingStateRows = await pendingRows("state");
  if (eventLane !== "effect") {
    return {
      aggregateRows: pendingStateRows,
      truncated: pendingStateRows.length > MAX_AGGREGATE_ORDER_SCAN,
    };
  }
  const deadLetteredStateRows = await ctx.db
    .query("domainEvents")
    .withIndex("by_aggregate_lane_deadletter_sequence", (q) =>
      q
        .eq("aggregateType", event.aggregateType)
        .eq("aggregateId", event.aggregateId)
        .eq("lane", "state")
        .gt("deadLetteredAt", undefined),
    )
    .order("asc")
    .take(orderQueryLimit);
  const pendingEffectRows = await pendingRows("effect");
  const pendingLegacyRows = await pendingRows(undefined);
  const rowGroups = [
    pendingStateRows,
    deadLetteredStateRows,
    pendingEffectRows,
    pendingLegacyRows,
  ];
  return {
    aggregateRows: rowGroups.flat(),
    truncated: rowGroups.some((rows) => rows.length > MAX_AGGREGATE_ORDER_SCAN),
  };
}

async function persistOrderDeferral(
  ctx: Pick<MutationCtx, "db">,
  event: Doc<"domainEvents">,
  deferral: {
    blockedByDeadLetterState: boolean;
    maxBlockingNextAttemptAt: number;
  },
  now: number,
): Promise<void> {
  const desiredTarget = deferral.blockedByDeadLetterState
    ? now + DEAD_LETTER_DEFER_MS
    : Math.max(now + TRANSIENT_DEFER_MS, deferral.maxBlockingNextAttemptAt);
  const targetNextAttemptAt = resolveFutureScheduleTime(
    now,
    Math.max(0, desiredTarget),
  );
  if (targetNextAttemptAt === null) {
    const lastError = `dead-lettered: order deferral exceeds maximum Date range (${event.eventType})`;
    await ctx.db.patch("domainEvents", event._id, {
      consumedAt: now,
      nextAttemptAt: now,
      deadLetteredAt: now,
      lastError,
    });
    await writeAudit(ctx, {
      organizationId: event.organizationId,
      action: "domainEvent.deadLettered",
      targetType: "domainEvent",
      targetId: event._id,
      details: truncateUtf16Safe(lastError, 500),
    });
    console.error(
      `Domain event ${event._id} (${event.eventType}) dead-lettered: order deferral exceeds maximum Date range`,
    );
    return;
  }
  const markOrderDeferral = event.attempts > 0;
  const nextChanged = (event.nextAttemptAt ?? 0) !== targetNextAttemptAt;
  const markerChanged =
    markOrderDeferral && event.lastError !== ORDER_DEFERRAL_LAST_ERROR;
  if (nextChanged || markerChanged) {
    await ctx.db.patch("domainEvents", event._id, {
      ...(nextChanged ? { nextAttemptAt: targetNextAttemptAt } : {}),
      ...(markOrderDeferral ? { lastError: ORDER_DEFERRAL_LAST_ERROR } : {}),
    });
  }
}

export async function applyDomainEventInternalService(
  ctx: MutationCtx,
  args: { eventId: Id<"domainEvents">; now?: number },
): Promise<{ status: "processed" | "skipped" | "missing" }> {
  const event = await ctx.db.get("domainEvents", args.eventId);
  if (!event) return { status: "missing" };
  if (event.consumedAt !== 0) return { status: "skipped" };
  const now = args.now ?? Date.now();
  assertNow(now);
  if (args.now !== undefined && (event.nextAttemptAt ?? 0) > args.now) {
    return { status: "skipped" };
  }
  const providers = createOutboxProviders();
  if (event.organizationId !== undefined) {
    const organization = await providers.identity.getOrganizationById(
      ctx,
      event.organizationId,
    );
    if (!organization) {
      await skipEventForOrganization(ctx, event, now, "organization not found");
      return { status: "skipped" };
    }
    if (organization.status === "archived") {
      await skipEventForOrganization(ctx, event, now, "organization archived");
      return { status: "skipped" };
    }
  }
  const eventLane = normalizeLane(event.lane);
  const eventSequence = normalizeSequence(event.sequence);
  const blockers = await loadOrderBlockers(
    ctx,
    event,
    eventLane,
    eventSequence,
  );
  const deferral = inspectEventOrderDeferral(event, blockers.aggregateRows);
  if (blockers.truncated || deferral.defer) {
    await persistOrderDeferral(ctx, event, deferral, now);
    return { status: "skipped" };
  }
  const { handler, enqueueWebhooks } = resolveHandler(event);
  let parsed: unknown;
  try {
    parsed = JSON.parse(event.payload);
  } catch {
    throw new Error("Event payload is not valid JSON");
  }
  if (!isRecord(parsed)) {
    throw new Error("Event payload must be a JSON object");
  }
  await handler({ payload: parsed, ctx, event, providers });
  if (enqueueWebhooks && event.organizationId !== undefined) {
    await providers.webhooks.enqueueWebhookDeliveriesForEvent(ctx, {
      organizationId: event.organizationId,
      eventId: String(event._id),
      eventType: event.eventType,
      payload: event.payload,
      now,
    });
  }
  await ctx.db.patch("domainEvents", event._id, {
    consumedAt: now,
    attempts: event.attempts + 1,
    nextAttemptAt: 0,
    lastError: undefined,
    deadLetteredAt: undefined,
  });
  await unparkDeferredEffectEvents(ctx, {
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    organizationId: event.organizationId,
  });
  return { status: "processed" };
}

export async function recordDomainEventFailureService(
  ctx: Pick<MutationCtx, "db"> & Partial<Pick<MutationCtx, "scheduler">>,
  args: { eventId: Id<"domainEvents">; error: string; now: number },
) {
  assertNow(args.now);
  const event = await ctx.db.get("domainEvents", args.eventId);
  if (event?.consumedAt !== 0) {
    return {
      recorded: false,
      attempts: event?.attempts ?? 0,
      deadLettered: false,
    };
  }
  const attempts = event.attempts + 1;
  const backoffMs = retryBackoffSeconds(attempts - 1) * 1000;
  const retryAt =
    attempts >= MAX_EVENT_ATTEMPTS
      ? null
      : resolveFutureScheduleTime(args.now, Math.max(0, args.now + backoffMs));
  const dead = attempts >= MAX_EVENT_ATTEMPTS || retryAt === null;
  const lastError = dead
    ? `dead-lettered after ${attempts} attempts: ${args.error}`
    : args.error;
  await ctx.db.patch("domainEvents", event._id, {
    consumedAt: dead ? args.now : 0,
    attempts,
    nextAttemptAt: retryAt ?? args.now,
    lastError,
    ...(dead ? { deadLetteredAt: args.now } : {}),
  });
  if (dead) {
    await writeAudit(ctx, {
      organizationId: event.organizationId,
      action: "domainEvent.deadLettered",
      targetType: "domainEvent",
      targetId: event._id,
      details: truncateUtf16Safe(`${event.eventType}: ${args.error}`, 500),
    });
    console.error(
      `Domain event ${event._id} (${event.eventType}) dead-lettered after ${attempts} attempts: ${args.error}`,
    );
  } else {
    await scheduleOutboxWakeup(
      ctx,
      Math.max(OUTBOX_WAKEUP_DELAY_MS, backoffMs),
    );
  }
  return { recorded: true, attempts, deadLettered: dead };
}

export async function requeueDeadLetterEventService(
  ctx: Pick<MutationCtx, "db"> &
    Partial<Pick<MutationCtx, "scheduler">> & { actor: Actor },
  args: { eventId: Id<"domainEvents">; organizationId?: Id<"organizations"> },
): Promise<{ eventId: Id<"domainEvents">; requeued: true }> {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "session.manage");
  const event = await ctx.db.get("domainEvents", args.eventId);
  if (!event || event.organizationId !== org._id) {
    throw new ConvexError("Domain event not found in this organization");
  }
  if (!isDeadLetteredDomainEvent(event)) {
    throw new ConvexError("Domain event is not dead-lettered");
  }
  await ctx.db.patch("domainEvents", event._id, {
    consumedAt: 0,
    attempts: 0,
    nextAttemptAt: 0,
    lastError: undefined,
    deadLetteredAt: undefined,
  });
  if (normalizeLane(event.lane) === "state") {
    await unparkDeferredEffectEvents(ctx, {
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
      organizationId: event.organizationId,
    });
  }
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action: "domainEvent.requeued",
    targetType: "domainEvent",
    targetId: event._id,
    details: event.eventType,
  });
  await scheduleOutboxWakeup(ctx);
  return { eventId: event._id, requeued: true };
}

export async function processDomainEventsService(
  ctx: ActionCtx,
  args: { limit?: number; now?: number },
): Promise<{
  processed: number;
  failed: number;
  deadLettered: number;
  pending: number;
}> {
  const limit = resolveScanLimit(args.limit, 200, { defaultLimit: 50 });
  const now = args.now ?? Date.now();
  assertNow(now);
  const dueIds: Array<Id<"domainEvents">> = await ctx.runQuery(
    internal.bookings.outbox.listDueDomainEventIds,
    { limit, now },
  );
  let processed = 0;
  let failed = 0;
  let deadLettered = 0;
  let skipped = 0;
  let missing = 0;
  for (const eventId of dueIds) {
    try {
      const result = await ctx.runMutation(
        internal.bookings.outbox.applyDomainEventInternal,
        { eventId, now },
      );
      if (result.status === "processed") processed++;
      else if (result.status === "skipped") skipped++;
      else missing++;
    } catch (e) {
      failed++;
      const message = e instanceof Error ? e.message : String(e);
      const recorded = await ctx.runMutation(
        internal.bookings.outbox.recordDomainEventFailure,
        { eventId, error: message, now },
      );
      if (recorded.deadLettered) deadLettered++;
    }
  }
  const pending = await ctx.runQuery(
    internal.bookings.outbox.countDueDomainEvents,
    { now },
  );
  const fullBatchConsumed = dueIds.length === limit;
  const batchProgressed = processed + failed + skipped + missing > 0;
  if (pending > 0 && fullBatchConsumed && batchProgressed) {
    await scheduleOutboxWakeup(ctx);
  }
  return { processed, failed, deadLettered, pending };
}

const WAKE_BOOKING_MODERATION_SCAN = 100;

/** Wake booking events that were deferred or dead-lettered on moderation. */
export async function wakeBookingModerationEffects(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  args: { bookingId: string },
): Promise<void> {
  const rows = await ctx.db
    .query("domainEvents")
    .withIndex("by_aggregate", (q) =>
      q.eq("aggregateType", "booking").eq("aggregateId", args.bookingId),
    )
    .order("asc")
    .take(WAKE_BOOKING_MODERATION_SCAN);
  let woke = false;
  for (const row of rows) {
    if (row.consumedAt !== 0 && row.deadLetteredAt === undefined) continue;
    if (!row.lastError?.includes("Booking moderation pending")) continue;
    await ctx.db.patch("domainEvents", row._id, {
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
      deadLetteredAt: undefined,
      lastError: undefined,
    });
    woke = true;
  }
  if (woke) {
    await scheduleOutboxWakeup(ctx, 0);
  }
}

export async function listDomainEventsService(
  ctx: Pick<QueryCtx, "db"> & { actor: Actor },
  _args: { organizationId?: Id<"organizations"> } = {},
) {
  const org = requireOrganization(ctx.actor);
  requireStaffTier(ctx.actor);
  const rows = await ctx.db
    .query("domainEvents")
    .withIndex("by_org", (q) => q.eq("organizationId", org._id))
    .order("desc")
    .take(LIST_DOMAIN_EVENTS_MAX);
  return rows.map((event) => ({
    _id: event._id,
    _creationTime: event._creationTime,
    organizationId: event.organizationId ?? null,
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    eventType: event.eventType,
    sequence: event.sequence ?? null,
    lane: event.lane ?? null,
    attempts: event.attempts,
    consumedAt: event.consumedAt,
    nextAttemptAt: event.nextAttemptAt ?? null,
    lastError: event.lastError ?? null,
    deadLetteredAt: event.deadLetteredAt ?? null,
  }));
}
