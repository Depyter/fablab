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
  type DomainEventHandler,
  getEffectHandler,
  getLegacyHandler,
  getStateHandler,
} from "./handlers";
import {
  compareEventRows,
  normalizeLane,
  normalizeSequence,
  shouldDeferEventForOrder,
} from "./lanes";
import { createOutboxProviders } from "./providers";
import { isDeadLetteredDomainEvent } from "./read";

const MAX_EVENT_ATTEMPTS = 5;
const MAX_AGGREGATE_ORDER_SCAN = 500;
const MAX_DUE_COUNT_SCAN = 200;
/** Hard cap for the newest-first org event list returned by `listDomainEventsService`. */
export const LIST_DOMAIN_EVENTS_MAX = 100;

function assertLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new ConvexError("limit must be an integer in [1, 200]");
  }
}

function assertNow(now: number): void {
  if (!Number.isSafeInteger(now)) {
    throw new ConvexError("now must be an epoch-ms safe integer");
  }
}

/**
 * Merge a lane's fresh and retry due rows into the selection order consumed
 * by the fair-lane allocator below. Each subgroup is creation-sorted; the
 * merged list alternates retry/fresh (retry first) and dedupes by id, so any
 * lane prefix of length n drawn from a lane holding both subgroups contains
 * the oldest retry row and, by saturation of the smaller subgroup's share,
 * roughly half retry rows — neither subgroup can starve the other across
 * repeated runs under sustained inflow in one subgroup. Output ordering is
 * not this list: selected rows are re-sorted by creation before emission.
 */
function mergeLaneSubgroupsByPriority(
  retryRows: Array<Doc<"domainEvents">>,
  freshRows: Array<Doc<"domainEvents">>,
): Array<Doc<"domainEvents">> {
  const retrySorted = retryRows.slice().sort(compareEventRows);
  const freshSorted = freshRows.slice().sort(compareEventRows);
  const seen = new Set<Id<"domainEvents">>();
  const merged: Array<Doc<"domainEvents">> = [];
  const push = (row: Doc<"domainEvents"> | undefined) => {
    if (!row || seen.has(row._id)) return;
    seen.add(row._id);
    merged.push(row);
  };
  const longest = Math.max(retrySorted.length, freshSorted.length);
  for (let index = 0; index < longest; index++) {
    push(retrySorted[index]);
    push(freshSorted[index]);
  }
  return merged;
}

/**
 * List due domain-event ids with fair per-lane slot reservations. State,
 * effect, and legacy rows are each queried through `by_lane_due` (legacy rows
 * match an `undefined` lane equality) so no lane can be crowded out by a
 * bounded scan or a sustained backlog in another lane.
 *
 * Within a lane, fresh rows (`nextAttemptAt` 0) and due retry rows
 * (`nextAttemptAt` in (0, now]) are queried as separate bounded ranges, each
 * `take(limit)`. A single `nextAttemptAt <= now` range ordered ascending
 * would place every fresh row (0) ahead of every retry row (> 0), so under
 * sustained fresh inflow an older failed row — often the per-aggregate
 * blocker deferring all newer fresh rows behind it — would never be selected
 * (livelock). Separate subgroup queries make retries discoverable within the
 * bounded take, and `mergeLaneSubgroupsByPriority` reserves about half of
 * any lane's early picks for retries while fresh rows keep progressing.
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
  assertLimit(args.limit);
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
      .take(args.limit);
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
      .take(args.limit);
    return mergeLaneSubgroupsByPriority(retryRows, freshRows);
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
  let slotsLeft = args.limit;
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
  const stateSelected = stateLane.selected.slice().sort(compareEventRows);
  const effectAndLegacy = [...effectLane.selected, ...legacyLane.selected].sort(
    compareEventRows,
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
    if (!organization || organization.status === "archived") {
      await ctx.db.patch("domainEvents", event._id, {
        consumedAt: now,
        nextAttemptAt: 0,
        lastError: "organization archived (skipped)",
      });
      if (organization) {
        await writeAudit(ctx, {
          organizationId: event.organizationId,
          action: "domainEvent.skipped",
          targetType: "domainEvent",
          targetId: event._id,
          details: `${event.eventType}: organization archived (skipped)`,
        });
      }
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
  const aggregateRows = [
    ...pendingStateRows,
    ...deadLetteredStateRows,
    ...pendingEffectRows,
    ...pendingLegacyRows,
  ];
  const orderScanTruncated =
    pendingStateRows.length > MAX_AGGREGATE_ORDER_SCAN ||
    deadLetteredStateRows.length > MAX_AGGREGATE_ORDER_SCAN ||
    pendingEffectRows.length > MAX_AGGREGATE_ORDER_SCAN ||
    pendingLegacyRows.length > MAX_AGGREGATE_ORDER_SCAN;
  if (orderScanTruncated || shouldDeferEventForOrder(event, aggregateRows)) {
    return { status: "skipped" };
  }
  const { handler, enqueueWebhooks } = resolveHandler(event);
  let parsed: unknown;
  try {
    parsed = JSON.parse(event.payload);
  } catch {
    throw new Error("Event payload is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Event payload must be a JSON object");
  }
  // Handler runs inside this single mutation transaction: any throw rolls
  // back every write the handler performed before failing.
  await handler(parsed as Record<string, unknown>, ctx, event, providers);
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
    attempts: (event.attempts ?? 0) + 1,
    nextAttemptAt: 0,
    lastError: undefined,
    deadLetteredAt: undefined,
  });
  return { status: "processed" };
}

export async function recordDomainEventFailureService(
  ctx: Pick<MutationCtx, "db">,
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
  const attempts = (event.attempts ?? 0) + 1;
  const dead = attempts >= MAX_EVENT_ATTEMPTS;
  const lastError = dead
    ? `dead-lettered after ${attempts} attempts: ${args.error}`
    : args.error;
  await ctx.db.patch("domainEvents", event._id, {
    consumedAt: dead ? args.now : 0,
    attempts,
    nextAttemptAt: dead
      ? args.now
      : args.now + retryBackoffSeconds(attempts - 1) * 1000,
    lastError,
    ...(dead ? { deadLetteredAt: args.now } : {}),
  });
  if (dead) {
    await writeAudit(ctx, {
      organizationId: event.organizationId,
      action: "domainEvent.deadLettered",
      targetType: "domainEvent",
      targetId: event._id,
      details: `${event.eventType}: ${args.error}`.slice(0, 500),
    });
    console.error(
      `Domain event ${event._id} (${event.eventType}) dead-lettered after ${attempts} attempts: ${args.error}`,
    );
  }
  return { recorded: true, attempts, deadLettered: dead };
}

export async function requeueDeadLetterEventService(
  ctx: Pick<MutationCtx, "db"> & { actor: Actor },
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
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action: "domainEvent.requeued",
    targetType: "domainEvent",
    targetId: event._id,
    details: event.eventType,
  });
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
  const limit = args.limit ?? 50;
  assertLimit(limit);
  const now = args.now ?? Date.now();
  assertNow(now);
  const dueIds: Array<Id<"domainEvents">> = await ctx.runQuery(
    internal.bookings.outbox.listDueDomainEventIds,
    { limit, now },
  );
  let processed = 0;
  let failed = 0;
  let deadLettered = 0;
  for (const eventId of dueIds) {
    try {
      const result: { status: "processed" | "skipped" | "missing" } =
        await ctx.runMutation(
          internal.bookings.outbox.applyDomainEventInternal,
          { eventId, now },
        );
      if (result.status === "processed") processed++;
    } catch (e) {
      failed++;
      const message = e instanceof Error ? e.message : String(e);
      const recorded: {
        recorded: boolean;
        attempts: number;
        deadLettered: boolean;
      } = await ctx.runMutation(
        internal.bookings.outbox.recordDomainEventFailure,
        { eventId, error: message, now },
      );
      if (recorded.deadLettered) deadLettered++;
    }
  }
  const pending: number = await ctx.runQuery(
    internal.bookings.outbox.countDueDomainEvents,
    { now },
  );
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
