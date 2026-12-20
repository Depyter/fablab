// Pure scheduling predicates over half-open intervals [start, end).
// Touching intervals ([10,20) and [20,30)) do NOT overlap.

export interface TimeWindow {
  startTime: number;
  endTime: number;
}

export function isValidWindow(w: TimeWindow): boolean {
  return (
    Number.isFinite(w.startTime) &&
    Number.isFinite(w.endTime) &&
    w.endTime > w.startTime
  );
}

export function overlaps(a: TimeWindow, b: TimeWindow): boolean {
  return a.startTime < b.endTime && b.startTime < a.endTime;
}

export function overlapsAny(
  candidate: TimeWindow,
  existing: ReadonlyArray<TimeWindow>,
): boolean {
  return existing.some((w) => overlaps(candidate, w));
}

/** Returns the subset of `existing` windows conflicting with `candidate`. */
export function findConflicts(
  candidate: TimeWindow,
  existing: ReadonlyArray<TimeWindow>,
): TimeWindow[] {
  return existing.filter((w) => overlaps(candidate, w));
}

/**
 * Weekday gate. Weekday is 0=Sunday..6=Saturday in lab time.
 * Undefined/empty `availableDays` means every day is allowed (legacy semantics).
 */
export function isWeekdayAllowed(
  weekday: number,
  availableDays?: ReadonlyArray<number>,
): boolean {
  if (!availableDays || availableDays.length === 0) return true;
  return availableDays.includes(weekday);
}

// ---------------------------------------------------------------------------
// Capacity (seats/slots). Capacity 0 means closed — not unlimited.
// ---------------------------------------------------------------------------

function assertCount(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `${field} must be a non-negative safe integer, got ${value}`,
    );
  }
  return value;
}

export function remainingCapacity(capacity: number, used: number): number {
  assertCount(capacity, "capacity");
  assertCount(used, "used");
  return Math.max(0, capacity - used);
}

export function canAccept(
  capacity: number,
  used: number,
  additional = 1,
): boolean {
  assertCount(capacity, "capacity");
  assertCount(used, "used");
  assertCount(additional, "additional");
  return used + additional <= capacity;
}

// ---------------------------------------------------------------------------
// Quantity pools: many units of a resource (e.g. 3 projectors).
// Usage at time t = sum of quantities covering t (half-open).
// ---------------------------------------------------------------------------

export interface QuantifiedWindow extends TimeWindow {
  quantity: number;
}

function assertQuantity(value: number, field = "quantity"): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `${field} must be a non-negative safe integer, got ${value}`,
    );
  }
  return value;
}

/** Peak simultaneous usage over all quantified windows (sweep line; ends before starts at equal times). */
export function maxConcurrentUsage(
  windows: ReadonlyArray<QuantifiedWindow>,
): number {
  const events: Array<{ time: number; delta: number }> = [];
  for (const w of windows) {
    assertQuantity(w.quantity);
    if (!isValidWindow(w))
      throw new Error("quantified window must satisfy start < end");
    events.push({ time: w.startTime, delta: w.quantity });
    events.push({ time: w.endTime, delta: -w.quantity });
  }
  events.sort((a, b) => a.time - b.time || a.delta - b.delta);
  let current = 0;
  let peak = 0;
  for (const e of events) {
    current += e.delta;
    peak = Math.max(peak, current);
  }
  return peak;
}

/** Peak existing usage at any instant inside `window`. */
export function peakUsageDuring(
  existing: ReadonlyArray<QuantifiedWindow>,
  window: TimeWindow,
): number {
  const usageAt = (t: number) =>
    existing.reduce(
      (sum, w) => (w.startTime <= t && t < w.endTime ? sum + w.quantity : sum),
      0,
    );
  const points = [
    window.startTime,
    ...existing
      .map((w) => w.startTime)
      .filter((t) => t > window.startTime && t < window.endTime),
  ];
  return Math.max(0, ...points.map(usageAt));
}

/** True iff adding `candidateQuantity` keeps peak usage within `totalCapacity` throughout the window. */
export function canFitQuantity(
  existing: ReadonlyArray<QuantifiedWindow>,
  candidate: TimeWindow,
  candidateQuantity: number,
  totalCapacity: number,
): boolean {
  assertQuantity(candidateQuantity, "candidateQuantity");
  assertCount(totalCapacity, "totalCapacity");
  if (!isValidWindow(candidate)) return false;
  return (
    peakUsageDuring(existing, candidate) + candidateQuantity <= totalCapacity
  );
}
