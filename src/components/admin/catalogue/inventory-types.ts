import type { api } from "@convex/_generated/api";
import type { FunctionReturnType } from "convex/server";

export type ResourceRow = FunctionReturnType<
  typeof api.catalog.resources.listResources
>[number];

export type MaterialRow = FunctionReturnType<
  typeof api.catalog.materials.listMaterials
>[number];

export type ResourceStatus = ResourceRow["status"];

export const RESOURCE_STATUS_OPTIONS = [
  "available",
  "unavailable",
  "maintenance",
] as const satisfies readonly ResourceStatus[];

export const RESOURCE_STATUS_LABELS: Record<ResourceStatus, string> = {
  available: "Available",
  unavailable: "Unavailable",
  maintenance: "Maintenance",
};

export type StockReason = "adjustment" | "usage" | "restore";

export const STOCK_REASON_OPTIONS = [
  "adjustment",
  "usage",
  "restore",
] as const satisfies readonly StockReason[];

export const STOCK_REASON_LABELS: Record<StockReason, string> = {
  adjustment: "Adjustment",
  usage: "Usage",
  restore: "Restore",
};

export type AdjustStockMaterial = {
  _id: MaterialRow["_id"];
  name: string;
  unit: string;
  currentStockMilli: number;
};

/** Staff-only stock field; the member-safe DTO omits it. */
export function materialStockMilli(row: MaterialRow): number | undefined {
  return "currentStockMilli" in row ? row.currentStockMilli : undefined;
}

/** Staff-only reorder threshold; the member-safe DTO omits it. */
export function materialReorderThresholdMilli(
  row: MaterialRow,
): number | undefined {
  if (!("reorderThresholdMilli" in row)) return undefined;
  return row.reorderThresholdMilli ?? undefined;
}

/** Staff-only cost field; the member-safe DTO omits it. */
export function materialCostPerUnitCents(row: MaterialRow): number | undefined {
  if (!("costPerUnitCents" in row)) return undefined;
  return row.costPerUnitCents ?? undefined;
}
