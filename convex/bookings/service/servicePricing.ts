// Price-book resolution service: loads stored price books, builds kernel price
// books with per-variant time units, and projects service-category pricing DTOs
// for booking creation/editing and read models. Compatibility entrypoint
// ../servicePricing.ts re-exports these helpers.
//
// Price book and price item reads route through the catalog service barrel.
import { ConvexError } from "convex/values";
import {
  resolveVariantName,
  timeRateCostCents,
  timeRateCostCentsForMs,
} from "../../../shared/money";
import type {
  PriceBook as KernelPriceBook,
  PriceItem as KernelPriceItem,
} from "../../../shared/pricingEngine";
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import {
  getPriceBookById,
  listPriceBookRows,
  toKernelBook,
} from "../../catalog/service";
import { compareStrings } from "../../lib/invariants";
import { safeMoneyCall } from "./moneyGuards";

type PricingReadCtx = { db: QueryCtx["db"] };

export interface LoadedBookingPriceBook {
  book: Doc<"priceBooks">;
  rows: Array<Doc<"priceItems">>;
  kernelBook: KernelPriceBook;
  baseRow: Doc<"priceItems">;
  primaryItemId: string;
  kernelItem: KernelPriceItem;
  normalizedVariant: string | null;
  selectedRow: Doc<"priceItems">;
}

export function normalizePricingVariant(
  pricingVariant?: string | null,
): string | null {
  return resolveVariantName(pricingVariant);
}

export function pricingVariantForStorage(
  pricingVariant?: string | null,
): string | undefined {
  return normalizePricingVariant(pricingVariant) ?? undefined;
}

/**
 * Build the kernel price book and carry each time-variant row's schema
 * `unitName` into the kernel variant so quoting and booking-line snapshots
 * agree on the variant's time unit (shared/pricingEngine supports per-variant
 * unitName).
 */
export function kernelBookWithRowUnits(
  book: Doc<"priceBooks">,
  rows: Array<Doc<"priceItems">>,
): KernelPriceBook {
  const kernel = toKernelBook(book, rows);
  const variantRows = new Map<string, Doc<"priceItems">>();
  for (const row of rows) {
    if (!row.variantName) continue;
    variantRows.set(`${row.itemId}\u0000${row.variantName}`, row);
  }
  return {
    ...kernel,
    items: kernel.items.map((item) => {
      if (item.kind !== "time" || !item.variants) return item;
      return {
        ...item,
        variants: item.variants.map((variant) => {
          const row = variantRows.get(`${item.id}\u0000${variant.name}`);
          if (!row?.unitName) return variant;
          return { ...variant, unitName: row.unitName };
        }),
      };
    }),
  };
}

/**
 * Load an organization's price book with deterministic row order and select
 * the primary base item (earliest base row) plus the requested normalized
 * pricing variant. Throws ConvexError on missing/foreign/archived books,
 * malformed base rows, or unknown variants.
 */
export async function loadBookingPriceBook(
  ctx: PricingReadCtx,
  args: {
    organizationId: Id<"organizations">;
    priceBookId: Id<"priceBooks"> | undefined;
    pricingVariant?: string | null;
    requireActive?: boolean;
  },
): Promise<LoadedBookingPriceBook> {
  if (!args.priceBookId) {
    throw new ConvexError("Event type has no price book configured");
  }
  const book = await getPriceBookById(ctx, {
    organizationId: args.organizationId,
    priceBookId: args.priceBookId,
  });
  if (!book) {
    throw new ConvexError("Price book not found in this organization");
  }
  if (args.requireActive && book.status !== "active") {
    throw new ConvexError("Price book is archived");
  }
  const rawRows = await listPriceBookRows(ctx, book._id);
  const rows = [...rawRows].sort(
    (a, b) => a._creationTime - b._creationTime || compareStrings(a._id, b._id),
  );
  const baseRows = rows.filter((row) => !row.variantName);
  const [baseRow] = baseRows;
  if (baseRow === undefined) {
    throw new ConvexError("Price book has no base price item");
  }
  const primaryItemId = baseRow.itemId;
  const kernelBook = kernelBookWithRowUnits(book, rows);
  const kernelItem = kernelBook.items.find((item) => item.id === primaryItemId);
  if (!kernelItem) {
    throw new ConvexError(`Price item not found: ${primaryItemId}`);
  }
  const normalizedVariant = normalizePricingVariant(args.pricingVariant);
  let selectedRow = baseRow;
  if (normalizedVariant !== null) {
    const match = rows.find(
      (row) =>
        row.itemId === primaryItemId && row.variantName === normalizedVariant,
    );
    if (!match) {
      throw new ConvexError(
        `Unknown price variant ${normalizedVariant} for item ${primaryItemId}`,
      );
    }
    selectedRow = match;
  }
  return {
    book,
    rows,
    kernelBook,
    baseRow,
    primaryItemId,
    kernelItem,
    normalizedVariant,
    selectedRow,
  };
}

function selectedKernelVariant<Variant extends { name: string }>(
  variants: ReadonlyArray<Variant> | undefined,
  normalizedVariant: string | null,
): Variant | undefined {
  if (!normalizedVariant) return undefined;
  return variants?.find((variant) => variant.name === normalizedVariant);
}

export function timeTermsForSelection(loaded: LoadedBookingPriceBook): {
  setupFeeCents: number;
  rateCents: number;
  unitName: string;
} {
  const item = loaded.kernelItem;
  if (item.kind !== "time") {
    throw new ConvexError(`Price item ${item.id} is not time-based`);
  }
  const variant = selectedKernelVariant(
    item.variants,
    loaded.normalizedVariant,
  );
  return {
    setupFeeCents: variant ? variant.setupFeeCents : item.setupFeeCents,
    rateCents: variant ? variant.timeRateCents : item.timeRateCents,
    unitName: loaded.selectedRow.unitName ?? variant?.unitName ?? item.unitName,
  };
}

export function flatAmountForSelection(loaded: LoadedBookingPriceBook): number {
  const item = loaded.kernelItem;
  if (item.kind !== "flat") {
    throw new ConvexError(`Price item ${item.id} is not flat-priced`);
  }
  const variant = selectedKernelVariant(
    item.variants,
    loaded.normalizedVariant,
  );
  return variant ? variant.amountCents : item.amountCents;
}

/**
 * Time cost in minor units using the shared exact round-half-up kernel so
 * booking lines/repricing match quotePriceBook identically (no float math).
 */
export function timeCostCentsFor(args: {
  rateCents: number;
  unitName: string;
  durationMinutes?: number;
  durationMs?: number;
}): number {
  return safeMoneyCall(() =>
    args.durationMs !== undefined
      ? timeRateCostCentsForMs(args.rateCents, args.durationMs, args.unitName)
      : timeRateCostCents(
          args.rateCents,
          args.durationMinutes ?? 0,
          args.unitName,
        ),
  );
}

export interface ServiceCategoryWorkshopDto {
  type: "WORKSHOP";
  amountCents: number;
  amount: number;
  variants: Array<{ name: string; amountCents: number; amount: number }>;
}

export interface ServiceCategoryFabricationDto {
  type: "FABRICATION";
  availableDays: Array<number>;
  materials: Array<Id<"catalogMaterials">>;
  setupFeeCents: number;
  setupFee: number;
  unitName: string;
  timeRateCents: number;
  timeRate: number;
  variants: Array<{
    name: string;
    setupFeeCents: number;
    setupFee: number;
    timeRateCents: number;
    timeRate: number;
  }>;
}

export type ServiceCategoryDto =
  ServiceCategoryWorkshopDto | ServiceCategoryFabricationDto;

export function buildServiceCategoryDto(args: {
  item: KernelPriceItem;
  availableDays?: Array<number>;
  materialIds: Array<Id<"catalogMaterials">>;
}): ServiceCategoryDto {
  const { item } = args;
  if (item.kind === "flat") {
    return {
      type: "WORKSHOP",
      amountCents: item.amountCents,
      amount: item.amountCents,
      variants: (item.variants ?? []).map((v) => ({
        name: v.name,
        amountCents: v.amountCents,
        amount: v.amountCents,
      })),
    };
  }
  return {
    type: "FABRICATION",
    availableDays: args.availableDays ?? [],
    materials: args.materialIds,
    setupFeeCents: item.setupFeeCents,
    setupFee: item.setupFeeCents,
    unitName: item.unitName,
    timeRateCents: item.timeRateCents,
    timeRate: item.timeRateCents,
    variants: (item.variants ?? []).map((v) => ({
      name: v.name,
      setupFeeCents: v.setupFeeCents,
      setupFee: v.setupFeeCents,
      timeRateCents: v.timeRateCents,
      timeRate: v.timeRateCents,
    })),
  };
}
