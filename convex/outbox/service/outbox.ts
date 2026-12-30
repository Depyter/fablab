// Outbox domain service: owns `domainEvents` table access and processing.
//
// Event log is ordered per `(aggregateType, aggregateId)` via `sequence` and
// split across `state` (essential business-state projection) and `effect`
// (best-effort notifications/messages/reminders/webhooks) lanes. The processor
// enforces per-aggregate ordering within each lane, runs state before dependent
// effects, retries with exponential backoff, dead-letters after 5 attempts,
// supports staff requeue, and keeps legacy rows (undefined lane/sequence)
// processable through the `by_due` fallback.
//
// Boundary routing: all reads/writes outside `domainEvents` route through the
// provider context services in `./providers`; only `domainEvents` uses ctx.db
// directly in this service.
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
  type DomainEventHandler,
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
/**
 * Marker stored in `lastError` when an attempts>0 row is parked by per-
 * aggregate ordering (not a handler failure), so unpark can distinguish it
 * from genuine retry backoff without a schema change.
 */
const ORDER_DEFERRAL_LAST_ERROR =
  "deferred: waiting for earlier aggregate event";
/** Hard cap for the newest-first org event list returned by `listDomainEventsService`. */
export const LIST_DOMAIN_EVENTS_MAX = 100;

function assertNow(now: number): void {
  if (!Number.isSafeInteger(now)) {
    throw new ConvexError("now must be an epoch-ms safe integer");
  }
}

function clampNextAttemptAt(timestamp: number): number {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return 0;
  return Math.min(MAX_DATE_MS, Math.trunc(timestamp));
}

function resolveNextAttemptAt(now: number, desired: number): number | null {
  if (!Number.isFinite(now) || !Number.isFinite(desired)) return null;
  if (now >= MAX_DATE_MS) return null;
  const clamped = clampNextAttemptAt(desired);
  return clamped > now ? clamped : null;
}

/**
 * Unpark order-deferred pending `effect` rows for an aggregate so once a
 * blocking state/effect row completes or a dead-lettered state row is
 * requeued they become immediately eligible. Order deferrals never burn an
 * attempt (`attempts === 0`) and mark `lastError` when they park an already-
 * attempted row; genuine retry backoff keeps its own error and timestamp.
 */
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
    const isOrderDeferred =
      row.attempts === 0 || row.lastError === ORDER_DEFERRAL_LAST_ERROR;
    if (!isOrderDeferred) continue;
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

/**
 * Merge a lane's due subgroups (retry, missing-nextAttemptAt legacy, fresh)
 * into the selection order consumed by the fair-lane allocator below. Each
 * subgroup is creation-sorted; the merged list round-robins across subgroups
 * (retry first) and dedupes by id, so any lane prefix of length n contains
 * the oldest retry row and each subgroup's share scales with the smaller
 * subgroups' sizes — neither retries nor legacy missing-field rows can be
 * starved by fresh inflow. Output ordering is not this list: selected rows
 * are re-sorted by creation before emission.
 */
function mergeLaneSubgroupsByPriority(
  subgroups: ReadonlyArray<ReadonlyArray<Doc<"domainEvents">>>,
): Array<Doc<"domainEvents">> {
  const sortedGroups = subgroups.map((rows) =>
    rows.slice().sort(compareByCreationAsc),
  );
  const seen = new Set<Id<"domainEvents">>();
  const merged: Array<Doc<"domainEvents">> = [];
  const push = (row: Doc<"domainEvents"> | undefined) => {
    if (!row || seen.has(row._id)) return;
    seen.add(row._id);
    merged.push(row);
  };
  let longest = 0;
  for (const group of sortedGroups) {
    longest = Math.max(longest, group.length);
  }
  for (let index = 0; index < longest; index++) {
    for (const group of sortedGroups) {
      push(group[index]);
    }
  }
  return merged;
}

/**
 * List due domain-event ids with fair per-lane slot reservations. State,
 * effect, and legacy rows are each queried through `by_lane_due` (legacy rows
 * match an `undefined` lane equality) so no lane can be crowded out by a
 * bounded scan or a sustained backlog in another lane.
 *
 * Within a lane, fresh rows (`nextAttemptAt` 0), due retry rows
 * (`nextAttemptAt` in (0, now]), and legacy rows with missing/undefined
 * `nextAttemptAt` are queried as separate bounded ranges, each `take(limit)`.
 * A single `nextAttemptAt <= now` range ordered ascending would place every
 * fresh row (0) ahead of every retry row (> 0), so under sustained fresh
 * inflow an older failed row — often the per-aggregate blocker deferring all
 * newer fresh rows behind it — would never be selected (livelock). Separate
 * subgroup queries make retries and missing-field legacy rows discoverable
 * within the bounded take, and `mergeLaneSubgroupsByPriority` round-robins
 * across the subgroups so no subgroup can starve.
 *
 * Slots are divided evenly across lanes that still have due rows, with unused
 * quota from drained lanes redistributed to the remaining lanes. Selected
 * rows are emitted in creation order within each lane, and state rows are
 * emitted before effect/legacy rows so state projection runs before
 * dependent effects.
 */
export async function listDueDomainEventIdsService(
  ctx: Pick<QueryCtx, "db">,
  args: { limit: number; now: number },
): Promise<Array<Id<"domainEvents">>> {
  const limit = resolveScanLimit(args.limit, 200);
  assertNow(args.now);
  const queryLaneSubgroups = async (
    lane: Doc<"domainEvents">["lane"],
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
    // Legacy rows may omit `nextAttemptAt` entirely; they are indexed as
    // undefined and match neither eq(0) nor gt(0). Query that subgroup
    // explicitly so due selection never starves rows that countDue sees.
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
  const stateLane = {
    rows: await queryLaneSubgroups("state"),
    offset: 0,
    selected: [] as Array<Doc<"domainEvents">>,
  };
  const effectLane = {
    rows: await queryLaneSubgroups("effect"),
    offset: 0,
    selected: [] as Array<Doc<"domainEvents">>,
  };
  // Legacy rows have no lane field. Query them directly through the same
  // lane index using an `undefined` equality (Convex indexes missing fields
  // as undefined) so pre-lane pending rows cannot be crowded out by a bounded
  // `by_due` scan over newer lane rows.
  const legacyLane = {
    rows: await queryLaneSubgroups(undefined),
    offset: 0,
    selected: [] as Array<Doc<"domainEvents">>,
  };
  const lanes = [stateLane, effectLane, legacyLane];
  // Reserve a fair share for every lane with due rows before filling any
  // leftover capacity. This prevents a continuous state inflow (or any other
  // lane backlog) from starving effect/legacy work across repeated runs.
  let slotsLeft = limit;
  while (slotsLeft > 0) {
    const available = lanes.filter((lane) => lane.offset < lane.rows.length);
    if (available.length === 0) break;
    const share = Math.floor(slotsLeft / available.length);
    if (share === 0) {
      // Fewer slots than active lanes: assign remaining slots deterministically
      // in lane order (state, effect, legacy) without exceeding the limit.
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
      const batch = lane.rows.slice(lane.offset, lane.offset + take);
      lane.selected.push(...batch);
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

function resolveHandler(event: Doc<"domainEvents">): {
  handler: DomainEventHandler;
  enqueueWebhooks: boolean;
} {
  if (event.lane === "state") {
    const handler = getStateHandler(event.eventType);
    if (!handler) {
      throw new Error(`No state handler registered for ${event.eventType}`);
    }
    return { handler, enqueueWebhooks: false };
  }
  if (event.lane === "effect") {
    const handler = getEffectHandler(event.eventType);
    if (!handler) {
      throw new Error(`No handler registered for ${event.eventType}`);
    }
    return { handler, enqueueWebhooks: true };
  }
  const handler = getLegacyHandler(event.eventType);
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

interface LoadedOrderBlockers {
  aggregateRows: Array<Doc<"domainEvents">>;
  truncated: boolean;
}

/** Load bounded same-aggregate rows that can block this event's ordering. */
async function loadOrderBlockers(
  ctx: Pick<MutationCtx, "db">,
  event: Doc<"domainEvents">,
  eventLane: "state" | "effect",
  eventSequence: number,
): Promise<LoadedOrderBlockers> {
  const orderQueryLimit = MAX_AGGREGATE_ORDER_SCAN + 1;
  const pendingStateRows = await ctx.db
    .query("domainEvents")
    .withIndex("by_aggregate_lane_consumed_sequence", (q) =>
      q
        .eq("aggregateType", event.aggregateType)
        .eq("aggregateId", event.aggregateId)
        .eq("lane", "state")
        .eq("consumedAt", 0)
        .lte("sequence", eventSequence),
    )
    .order("asc")
    .take(orderQueryLimit);
  const deadLetteredStateRows =
    eventLane === "effect"
      ? await ctx.db
          .query("domainEvents")
          .withIndex("by_aggregate_lane_deadletter_sequence", (q) =>
            q
              .eq("aggregateType", event.aggregateType)
              .eq("aggregateId", event.aggregateId)
              .eq("lane", "state")
              .gt("deadLetteredAt", undefined),
          )
          .order("asc")
          .take(orderQueryLimit)
      : [];
  const pendingEffectRows =
    eventLane === "effect"
      ? await ctx.db
          .query("domainEvents")
          .withIndex("by_aggregate_lane_consumed_sequence", (q) =>
            q
              .eq("aggregateType", event.aggregateType)
              .eq("aggregateId", event.aggregateId)
              .eq("lane", "effect")
              .eq("consumedAt", 0)
              .lte("sequence", eventSequence),
          )
          .order("asc")
          .take(orderQueryLimit)
      : [];
  const pendingLegacyRows =
    eventLane === "effect"
      ? await ctx.db
          .query("domainEvents")
          .withIndex("by_aggregate_lane_consumed_sequence", (q) =>
            q
              .eq("aggregateType", event.aggregateType)
              .eq("aggregateId", event.aggregateId)
              .eq("lane", undefined)
              .eq("consumedAt", 0)
              .lte("sequence", eventSequence),
          )
          .order("asc")
          .take(orderQueryLimit)
      : [];
  return {
    aggregateRows: [
      ...pendingStateRows,
      ...deadLetteredStateRows,
      ...pendingEffectRows,
      ...pendingLegacyRows,
    ],
    truncated:
      pendingStateRows.length > MAX_AGGREGATE_ORDER_SCAN ||
      deadLetteredStateRows.length > MAX_AGGREGATE_ORDER_SCAN ||
      pendingEffectRows.length > MAX_AGGREGATE_ORDER_SCAN ||
      pendingLegacyRows.length > MAX_AGGREGATE_ORDER_SCAN,
  };
}

/** Persist an order deferral (or dead-letter when no future date exists). */
async function persistOrderDeferral(
  ctx: Pick<MutationCtx, "db">,
  event: Doc<"domainEvents">,
  deferral: {
    blockedByDeadLetterState: boolean;
    maxBlockingNextAttemptAt: number;
  },
  now: number,
): Promise<void> {
  // Push deferred rows past nextAttemptAt=0 without burning attempts so
  // globally blocked aggregates cannot crowd out other orgs in freshRows.
  const desiredTarget = deferral.blockedByDeadLetterState
    ? now + DEAD_LETTER_DEFER_MS
    : Math.max(now + TRANSIENT_DEFER_MS, deferral.maxBlockingNextAttemptAt);
  const targetNextAttemptAt = resolveNextAttemptAt(now, desiredTarget);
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
  // Archived/deleted organization: never run handlers or enqueue webhooks;
  // consume the event with an auditable skip marker.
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
  // Per-aggregate ordering: defer this row while an older unconsumed (or
  // dead-lettered state) row blocks it. Queries use the lane+consumed index so
  // consumed history cannot crowd out a pending blocker past the scan cap.
  // Deferral does not burn an attempt; if any bounded query truncates we fail
  // closed (defer) rather than risk skipping a real blocker.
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
    const payload: unknown = JSON.parse(event.payload);
    parsed = payload;
  } catch {
    throw new Error("Event payload is not valid JSON");
  }
  if (!isRecord(parsed)) {
    throw new Error("Event payload must be a JSON object");
  }
  // Handler runs inside this single mutation transaction: any throw rolls
  // back every write the handler performed before failing.
  await handler(parsed, ctx, event, providers);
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
): Promise<{
  recorded: boolean;
  attempts: number;
  deadLettered: boolean;
}> {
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
      : resolveNextAttemptAt(args.now, args.now + backoffMs);
  const dead = attempts >= MAX_EVENT_ATTEMPTS || retryAt === null;
  const lastError = dead
    ? `dead-lettered after ${attempts} attempts: ${args.error}`
    : args.error;
  const nextAttemptAt = retryAt === null ? args.now : retryAt;
  await ctx.db.patch("domainEvents", event._id, {
    consumedAt: dead ? args.now : 0,
    attempts,
    nextAttemptAt: dead ? args.now : nextAttemptAt,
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
  // A full bounded scan whose rows all moved (processed, failed/retried,
  // blocked/deferred, or already gone) must keep draining even when nothing
  // counted as `processed`: later currently-due orgs/rows would otherwise be
  // stranded until the hourly sweep. Rows that did not move (e.g. a
  // fully-leased patch) never satisfy this because no full batch left the due
  // set.
  const fullBatchConsumed = dueIds.length === limit;
  const batchProgressed = processed + failed + skipped + missing > 0;
  if (pending > 0 && fullBatchConsumed && batchProgressed) {
    await scheduleOutboxWakeup(ctx);
  }
  return { processed, failed, deadLettered, pending };
}

/**
 * Privacy-safe allowlisted row returned by `listDomainEventsService`.
 * Exposes scheduling/status metadata only: `payload` and `snapshot` are never
 * included. Optional schema fields are normalized to `null` so serialization
 * is deterministic across Convex and direct calls.
 */
export interface DomainEventListItemDto {
  _id: Id<"domainEvents">;
  _creationTime: number;
  organizationId: NonNullable<Doc<"domainEvents">["organizationId"]> | null;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  sequence: number | null;
  lane: NonNullable<Doc<"domainEvents">["lane"]> | null;
  attempts: number;
  consumedAt: number;
  nextAttemptAt: number | null;
  lastError: string | null;
  deadLetteredAt: number | null;
}

function toDomainEventListItemDto(
  event: Doc<"domainEvents">,
): DomainEventListItemDto {
  return {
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
  };
}

/**
 * List the newest `LIST_DOMAIN_EVENTS_MAX` (100) domain events for the caller's
 * active organization, newest first.
 *
 * Requires staff tier through the canonical `requireStaffTier` policy gate
 * (owner/admin/staff or platform.admin org member). Rows are explicit
 * allowlist DTOs and never expose `payload` or `snapshot`.
 */
export async function listDomainEventsService(
  ctx: Pick<QueryCtx, "db"> & { actor: Actor },
  _args: { organizationId?: Id<"organizations"> } = {},
): Promise<DomainEventListItemDto[]> {
  const org = requireOrganization(ctx.actor);
  requireStaffTier(ctx.actor);
  const rows = await ctx.db
    .query("domainEvents")
    .withIndex("by_org", (q) => q.eq("organizationId", org._id))
    .order("desc")
    .take(LIST_DOMAIN_EVENTS_MAX);
  return rows.map(toDomainEventListItemDto);
}
