// Outbox lane classification and per-aggregate ordering rules.
//
// Every emitted domain event gets a monotonically increasing `sequence` per
// `(aggregateType, aggregateId)`. The outbox routes work into two lanes:
//
// | eventType               | lanes emitted       | purpose                                                                 |
// |-------------------------|---------------------|-------------------------------------------------------------------------|
// | `booking.created`       | effect              | conversation/system message, email, reminders                           |
// | `booking.statusChanged` | effect              | conversation/system message, email, reminder restore/cancel, archival  |
// | `booking.cancelled`     | effect              | reminder/notification cancellation, conversation/system message, email  |
// | `booking.updated`       | effect              | conversation/system message                                             |
// | `payment.recorded`      | effect              | conversation/system message, submitted/recorded email                   |
// | `payment.refunded`      | effect              | conversation/system message, refund email                               |
// | `occurrence.rescheduled`| effect              | conversation/system message, booking reschedule notifications/reminders; flat line moves are projected eagerly in `updateOccurrence` |
// | `occurrence.cancelled`  | effect + state      | effect: recipient notifications + webhook fanout; state: cascade linked pending/approved bookings to `cancelled` |
//
// Mixed events are split into two rows sharing one sequence: the state row
// performs essential business-state projection and the effect row performs
// best-effort side effects (notifications + webhook fanout). Rows are inserted
// effect-first so compatibility readers that pick the first row for a logical
// event resolve the effect row (which owns the webhook fanout), while
// processing always orders the state lane before the effect lane.
//
// Legacy rows with undefined `lane`/`sequence` are treated as combined
// effect/sequential rows at sequence 0 and are still discovered via `by_due`.
import type { Doc } from "../../_generated/dataModel";
import { compareByCreationAsc } from "../../lib/invariants";

/** Dispatcher lane separating state projection from side-effect dispatch. */
export type DomainEventLane = "state" | "effect";

const SPLIT_LANE_EVENT_TYPES = new Set<string>(["occurrence.cancelled"]);

/**
 * Ordered lanes emitted for one logical event. Effect-first is intentional:
 * it keeps the effect row as the compatibility/canonical row for webhook
 * fanout while the processor handles the state row first.
 */
export function lanesForEventType(eventType: string): Array<DomainEventLane> {
  if (SPLIT_LANE_EVENT_TYPES.has(eventType)) return ["effect", "state"];
  return ["effect"];
}

/** Legacy rows without a lane are processed as effect/sequential rows. */
export function normalizeLane(
  lane: DomainEventLane | undefined,
): DomainEventLane {
  return lane ?? "effect";
}

/** Legacy rows without a sequence are treated as version 0. */
export function normalizeSequence(sequence: number | undefined): number {
  return sequence ?? 0;
}

type OrderableEventRow = Pick<
  Doc<"domainEvents">,
  | "_id"
  | "_creationTime"
  | "organizationId"
  | "consumedAt"
  | "deadLetteredAt"
  | "lane"
  | "sequence"
>;

type OrderableAggregateRow = OrderableEventRow & { nextAttemptAt?: number };

/** Outcome of per-aggregate ordering inspection for one event. */
export interface EventOrderDeferral {
  defer: boolean;
  blockedByDeadLetterState: boolean;
  maxBlockingNextAttemptAt: number;
}

function orderPrecedes(
  row: OrderableEventRow,
  event: OrderableEventRow,
  rowSequence: number,
  eventSequence: number,
): boolean {
  return (
    rowSequence < eventSequence ||
    (rowSequence === eventSequence && compareByCreationAsc(row, event) < 0)
  );
}

function noteDeferral(
  state: EventOrderDeferral,
  nextAttemptAt: number | undefined,
): void {
  state.defer = true;
  state.maxBlockingNextAttemptAt = Math.max(
    state.maxBlockingNextAttemptAt,
    nextAttemptAt ?? 0,
  );
}

function collectStateLaneBlockers(
  event: OrderableEventRow,
  eventSequence: number,
  rows: ReadonlyArray<OrderableAggregateRow>,
): EventOrderDeferral {
  const state: EventOrderDeferral = {
    defer: false,
    blockedByDeadLetterState: false,
    maxBlockingNextAttemptAt: 0,
  };
  for (const row of rows) {
    if (row._id === event._id) continue;
    if (row.organizationId !== event.organizationId) continue;
    if (row.consumedAt !== 0 || normalizeLane(row.lane) !== "state") continue;
    const rowSequence = normalizeSequence(row.sequence);
    if (orderPrecedes(row, event, rowSequence, eventSequence)) {
      noteDeferral(state, row.nextAttemptAt);
    }
  }
  return state;
}

function collectEffectLaneBlockers(
  event: OrderableEventRow,
  eventSequence: number,
  rows: ReadonlyArray<OrderableAggregateRow>,
): EventOrderDeferral {
  const state: EventOrderDeferral = {
    defer: false,
    blockedByDeadLetterState: false,
    maxBlockingNextAttemptAt: 0,
  };
  for (const row of rows) {
    if (row._id === event._id) continue;
    if (row.organizationId !== event.organizationId) continue;
    const rowLane = normalizeLane(row.lane);
    const rowSequence = normalizeSequence(row.sequence);
    // Effect lane depends on state projection at or before its version.
    // Pending and dead-lettered state rows both block dependent effects:
    // dead-lettered state rows never completed their business-state projection.
    if (rowLane === "state") {
      if (rowSequence > eventSequence) continue;
      if (row.deadLetteredAt !== undefined) {
        state.defer = true;
        state.blockedByDeadLetterState = true;
      } else if (row.consumedAt === 0) {
        noteDeferral(state, row.nextAttemptAt);
      }
      continue;
    }
    if (row.consumedAt !== 0) continue;
    if (orderPrecedes(row, event, rowSequence, eventSequence)) {
      noteDeferral(state, row.nextAttemptAt);
    }
  }
  return state;
}

/**
 * Inspect per-aggregate ordering blockers for one event:
 * - state lane waits for older unconsumed state rows (never blocked by effects
 *   or dead-lettered state rows, so state projection can continue past a
 *   permanently failed older state row)
 * - effect lane waits for pending OR dead-lettered state rows at or before its
 *   sequence (state projection before dependent effects; a dead-lettered state
 *   row never projected state, so it must keep blocking dependent effects until
 *   staff requeue it and it succeeds) and for older unconsumed effect/legacy
 *   rows (effect FIFO ordering)
 * - legacy rows (undefined lane => effect, sequence 0) keep creation ordering
 *
 * This keeps effect retries/dead-letters from blocking newer state projection
 * while still enforcing ordered state and ordered effects per aggregate.
 */
export function inspectEventOrderDeferral(
  event: OrderableEventRow,
  aggregateRows: ReadonlyArray<OrderableAggregateRow>,
): EventOrderDeferral {
  const eventLane = normalizeLane(event.lane);
  const eventSequence = normalizeSequence(event.sequence);
  if (eventLane === "state") {
    return collectStateLaneBlockers(event, eventSequence, aggregateRows);
  }
  return collectEffectLaneBlockers(event, eventSequence, aggregateRows);
}
