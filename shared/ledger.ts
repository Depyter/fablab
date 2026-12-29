// Pure ledger primitives: stock movements over integer milli-units and
// derived stock status.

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
  if (
    reorderThresholdMilli !== undefined &&
    (!Number.isSafeInteger(reorderThresholdMilli) || reorderThresholdMilli < 0)
  ) {
    throw new Error(
      `reorderThresholdMilli must be a non-negative safe integer, got ${reorderThresholdMilli}`,
    );
  }
  if (stockMilli <= 0) return "OUT_OF_STOCK";
  if (
    reorderThresholdMilli !== undefined &&
    stockMilli <= reorderThresholdMilli
  )
    return "LOW_STOCK";
  return "IN_STOCK";
}
