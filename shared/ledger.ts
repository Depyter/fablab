// Pure ledger primitives: stock movements over integer milli-units and
// derived stock status.
import { assertNonNegativeSafeInt } from "./primitives";
export type StockStatus = "IN_STOCK" | "LOW_STOCK" | "OUT_OF_STOCK";
/** Apply a stock movement; throws if below `minimum` unless allowNegative. */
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
  if (!Number.isSafeInteger(minimum)) {
    throw new Error("minimumMilli must be a safe integer (milli-units)");
  }
  const next = currentMilli + deltaMilli;
  if (!Number.isSafeInteger(next)) throw new Error("stock overflow");
  if (!args.allowNegative && next < minimum) {
    throw new Error(`stock would go below minimum: ${next} < ${minimum}`);
  }
  return next;
}
/** 0=OUT, <=threshold=LOW, else IN. */
export function deriveStockStatus(
  stockMilli: number,
  reorderThresholdMilli?: number,
): StockStatus {
  if (!Number.isSafeInteger(stockMilli)) {
    throw new Error(`stockMilli must be a safe integer, got ${stockMilli}`);
  }
  if (reorderThresholdMilli !== undefined) {
    assertNonNegativeSafeInt(reorderThresholdMilli, "reorderThresholdMilli");
  }
  if (stockMilli <= 0) return "OUT_OF_STOCK";
  if (
    reorderThresholdMilli !== undefined &&
    stockMilli <= reorderThresholdMilli
  ) {
    return "LOW_STOCK";
  }
  return "IN_STOCK";
}
