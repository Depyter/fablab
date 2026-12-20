// Pure ledger/integrity primitives: stock movements over integer
// milli-units, idempotency-key retention, and shallow audit diffs.

export type StockStatus = "IN_STOCK" | "LOW_STOCK" | "OUT_OF_STOCK";

/**
 * Apply a stock movement. Quantities are integer milli-units.
 * Throws if the result would go below `minimum` unless allowNegative.
 */
export function applyStockMovement(args: {
  currentMilli: number;
  deltaMilli: number;
  minimumMilli?: number;
  allowNegative?: boolean;
}): number {
  const { currentMilli, deltaMilli } = args;
  const minimum = args.minimumMilli ?? 0;
  if (
    !Number.isSafeInteger(currentMilli) ||
    !Number.isSafeInteger(deltaMilli)
  ) {
    throw new Error("stock quantities must be safe integers (milli-units)");
  }
  const next = currentMilli + deltaMilli;
  if (!Number.isSafeInteger(next)) throw new Error("stock overflow");
  if (!args.allowNegative && next < minimum) {
    throw new Error(`stock would go below minimum: ${next} < ${minimum}`);
  }
  return next;
}

/** Derived status (never stored from client input): 0=OUT, <=threshold=LOW, else IN. */
export function deriveStockStatus(
  stockMilli: number,
  reorderThresholdMilli?: number,
): StockStatus {
  if (stockMilli <= 0) return "OUT_OF_STOCK";
  if (
    reorderThresholdMilli !== undefined &&
    stockMilli <= reorderThresholdMilli
  )
    return "LOW_STOCK";
  return "IN_STOCK";
}

export interface SeenKey {
  key: string;
  seenAt: number;
}

/** Retains idempotency keys younger than the TTL (for replay-safe handlers). */
export function pruneIdempotencyKeys(
  keys: SeenKey[],
  now: number,
  ttlMs: number,
): SeenKey[] {
  if (!Number.isInteger(ttlMs) || ttlMs < 0)
    throw new Error("ttlMs must be a non-negative integer");
  return keys.filter((k) => now - k.seenAt < ttlMs);
}

export interface FieldChange {
  key: string;
  from: unknown;
  to: unknown;
}

/** Shallow diff over own enumerable keys, for audit events. Missing keys read as undefined. */
export function diffObjects(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): FieldChange[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changes: FieldChange[] = [];
  for (const key of [...keys].sort()) {
    const from = before[key];
    const to = after[key];
    if (JSON.stringify(from) !== JSON.stringify(to))
      changes.push({ key, from, to });
  }
  return changes;
}
