// Outbox lane classification and per-aggregate ordering rules.
// Legacy rows with undefined `lane`/`sequence` act as combined effect rows at
// sequence 0 and remain discoverable through `by_due`.
import type { Doc } from "../../_generated/dataModel";
import { compareByCreationAsc } from "../../lib/invariants";

type DomainEventLane = "state" | "effect";

const SPLIT_LANE_EVENT_TYPES = new Set<string>(["occurrence.cancelled"]);

/** Ordered lanes emitted for one logical event (effect-first compatibility). */
export function lanesForEventType(eventType: string): Array<DomainEventLane> {
  return SPLIT_LANE_EVENT_TYPES.has(eventType)
    ? ["effect", "state"]
    : ["effect"];
}

export function normalizeLane(
  lane: DomainEventLane | undefined,
): DomainEventLane {
  return lane ?? "effect";
}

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

interface EventOrderDeferral {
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

/**
 * Inspect per-aggregate ordering blockers for one event. State lane waits only
 * for older unconsumed state rows; effect lane waits for pending/dead-lettered
 * state rows at or before its sequence and older unconsumed effect/legacy rows.
 */
export function inspectEventOrderDeferral(
  event: OrderableEventRow,
  aggregateRows: ReadonlyArray<OrderableAggregateRow>,
): EventOrderDeferral {
  const eventLane = normalizeLane(event.lane);
  const eventSequence = normalizeSequence(event.sequence);
  const state: EventOrderDeferral = {
    defer: false,
    blockedByDeadLetterState: false,
    maxBlockingNextAttemptAt: 0,
  };
  for (const row of aggregateRows) {
    if (row._id === event._id || row.organizationId !== event.organizationId) {
      continue;
    }
    const rowLane = normalizeLane(row.lane);
    const rowSequence = normalizeSequence(row.sequence);
    if (eventLane === "state") {
      if (row.consumedAt !== 0 || rowLane !== "state") continue;
      if (orderPrecedes(row, event, rowSequence, eventSequence)) {
        noteDeferral(state, row.nextAttemptAt);
      }
      continue;
    }
    // Effect lane depends on state projection at or before its version;
    // dead-lettered state rows keep blocking until requeued successfully.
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
