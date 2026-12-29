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

/** True when the event type has business-state projection handled by state lane. */
export function hasStateProjection(eventType: string): boolean {
  return SPLIT_LANE_EVENT_TYPES.has(eventType);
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

/** Deterministic creation-order tie-break matching the previous outbox sort. */
export function compareEventRows(
  a: Pick<Doc<"domainEvents">, "_id" | "_creationTime">,
  b: Pick<Doc<"domainEvents">, "_id" | "_creationTime">,
): number {
  if (a._creationTime !== b._creationTime) {
    return a._creationTime - b._creationTime;
  }
  return a._id < b._id ? -1 : a._id > b._id ? 1 : 0;
}

function isOlderByCreation(
  row: Pick<Doc<"domainEvents">, "_id" | "_creationTime">,
  event: Pick<Doc<"domainEvents">, "_id" | "_creationTime">,
): boolean {
  if (row._creationTime !== event._creationTime) {
    return row._creationTime < event._creationTime;
  }
  return row._id < event._id;
}

/** Outcome of per-aggregate ordering inspection for one event. */
export interface EventOrderDeferral {
  defer: boolean;
  blockedByDeadLetterState: boolean;
  maxBlockingNextAttemptAt: number;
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
  event: Pick<
    Doc<"domainEvents">,
    | "_id"
    | "_creationTime"
    | "organizationId"
    | "consumedAt"
    | "deadLetteredAt"
    | "lane"
    | "sequence"
  >,
  aggregateRows: ReadonlyArray<
    Pick<
      Doc<"domainEvents">,
      | "_id"
      | "_creationTime"
      | "organizationId"
      | "consumedAt"
      | "deadLetteredAt"
      | "lane"
      | "sequence"
    > & { nextAttemptAt?: number }
  >,
): EventOrderDeferral {
  const eventLane = normalizeLane(event.lane);
  const eventSequence = normalizeSequence(event.sequence);
  let defer = false;
  let blockedByDeadLetterState = false;
  let maxBlockingNextAttemptAt = 0;
  for (const row of aggregateRows) {
    if (row._id === event._id) continue;
    if (row.organizationId !== event.organizationId) continue;
    const rowLane = normalizeLane(row.lane);
    const rowSequence = normalizeSequence(row.sequence);
    if (eventLane === "state") {
      if (row.consumedAt !== 0 || rowLane !== "state") continue;
      if (
        rowSequence < eventSequence ||
        (rowSequence === eventSequence && isOlderByCreation(row, event))
      ) {
        defer = true;
        maxBlockingNextAttemptAt = Math.max(
          maxBlockingNextAttemptAt,
          row.nextAttemptAt ?? 0,
        );
      }
      continue;
    }
    // Effect lane depends on state projection at or before its version.
    // Pending and dead-lettered state rows both block dependent effects:
    // dead-lettered state rows never completed their business-state projection.
    if (rowLane === "state") {
      if (rowSequence <= eventSequence) {
        if (row.deadLetteredAt !== undefined) {
          defer = true;
          blockedByDeadLetterState = true;
        } else if (row.consumedAt === 0) {
          defer = true;
          maxBlockingNextAttemptAt = Math.max(
            maxBlockingNextAttemptAt,
            row.nextAttemptAt ?? 0,
          );
        }
      }
      continue;
    }
    if (row.consumedAt !== 0) continue;
    if (
      rowSequence < eventSequence ||
      (rowSequence === eventSequence && isOlderByCreation(row, event))
    ) {
      defer = true;
      maxBlockingNextAttemptAt = Math.max(
        maxBlockingNextAttemptAt,
        row.nextAttemptAt ?? 0,
      );
    }
  }
  return { defer, blockedByDeadLetterState, maxBlockingNextAttemptAt };
}

/**
 * Boolean convenience wrapper around {@link inspectEventOrderDeferral}.
 */
export function shouldDeferEventForOrder(
  event: Pick<
    Doc<"domainEvents">,
    | "_id"
    | "_creationTime"
    | "organizationId"
    | "consumedAt"
    | "deadLetteredAt"
    | "lane"
    | "sequence"
  >,
  aggregateRows: ReadonlyArray<
    Pick<
      Doc<"domainEvents">,
      | "_id"
      | "_creationTime"
      | "organizationId"
      | "consumedAt"
      | "deadLetteredAt"
      | "lane"
      | "sequence"
    >
  >,
): boolean {
  return inspectEventOrderDeferral(event, aggregateRows).defer;
}
