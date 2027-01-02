// Generic price-book quoting in integer centavos. A price book is data
// (items + variants); quotePriceBook is pure exact-integer arithmetic.
import {
  assertCents,
  assertSafeMoney,
  currencyExponent,
  mulDivRoundHalfUp,
  resolveVariantName,
  safeAddMoney,
  safeMulMoney,
  type TimeUnit,
  timeRateCostCents,
  timeRateCostCentsForMs,
  unitToMinutes,
} from "./money";
import { findNamedVariant } from "./primitives";
export function applyBasisPoints(amountCents: number, bp: number): number {
  return mulDivRoundHalfUp(
    assertSafeMoney(amountCents, "amountCents"),
    assertBp(bp, "bp"),
    10_000,
  );
}
/** Tax-exclusive amount; allows tax bp in [0, 100_000]. */
export function taxExclusiveCents(netCents: number, bp: number): number {
  return mulDivRoundHalfUp(
    assertSafeMoney(netCents, "netCents"),
    assertTaxBp(bp),
    10_000,
  );
}
export type FlatPriceItem = {
  id: string;
  kind: "flat";
  amountCents: number;
  variants?: Array<{ name: string; amountCents: number }>;
};
export type TimePriceItem = {
  id: string;
  kind: "time";
  setupFeeCents: number;
  timeRateCents: number;
  unitName: TimeUnit;
  variants?: Array<{
    name: string;
    setupFeeCents: number;
    timeRateCents: number;
    unitName?: TimeUnit;
  }>;
};
export type PriceItem = FlatPriceItem | TimePriceItem;
export type PriceBook = { id: string; currency: string; items: PriceItem[] };
export type MaterialLine = {
  unitPriceCents: number;
  /** Thousandths of a unit (1500 = 1.5 units). */
  quantityMilli: number;
};
export type QuoteSelection = {
  itemId: string;
  variant?: string | null;
  quantity?: number;
  durationMinutes?: number;
  durationMs?: number;
  materials?: MaterialLine[];
};
export type QuoteLine = {
  itemId: string;
  variant: string | null;
  quantity: number;
  baseFeeCents: number;
  timeCostCents: number;
  materialCostCents: number;
  lineTotalCents: number;
};
export type TaxSpec = {
  rateBp: number;
  /** true: prices include tax; false: tax added on top. */
  inclusive?: boolean;
};
export type Coupon =
  | {
      code: string;
      kind: "percent";
      valueBp: number;
      minSubtotalCents?: number;
      maxDiscountCents?: number;
    }
  | {
      code: string;
      kind: "fixed";
      amountCents: number;
      minSubtotalCents?: number;
      maxDiscountCents?: number;
    };
export type Quote = {
  currency: string;
  exponent: number;
  lines: QuoteLine[];
  subtotalCents: number;
  couponDiscountCents: number;
  appliedCoupons: string[];
  skippedCoupons: Array<{ code: string; reason: "below-minimum" }>;
  discountBp: number;
  discountCents: number;
  netCents: number;
  taxBp: number;
  taxCents: number;
  totalCents: number;
  depositBp: number;
  depositCents: number;
  balanceDueCents: number;
};
function assertBpValue(value: number, field: string, max: number): number {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Error(
      `${field} must be an integer basis-point value in [0, ${max}], got ${value}`,
    );
  }
  return value;
}
const assertBp = (value: number, field: string) =>
  assertBpValue(value, field, 10_000);
const assertTaxBp = (value: number) =>
  assertBpValue(value, "tax rateBp", 100_000);
function materialCostCents(materials: MaterialLine[] | undefined): number {
  let total = 0;
  for (const m of materials ?? []) {
    const unitPrice = assertSafeMoney(m.unitPriceCents, "unitPriceCents");
    if (!Number.isSafeInteger(m.quantityMilli) || m.quantityMilli < 0) {
      throw new Error(
        `quantityMilli must be a non-negative safe integer, got ${m.quantityMilli}`,
      );
    }
    const product = safeMulMoney(unitPrice, m.quantityMilli, "material cost");
    total = safeAddMoney(
      total,
      mulDivRoundHalfUp(product, 1, 1000),
      "material cost total",
    );
  }
  return total;
}
function evaluateCoupons(
  subtotalCents: number,
  coupons: Coupon[],
  stack: boolean,
): Pick<Quote, "couponDiscountCents" | "appliedCoupons" | "skippedCoupons"> {
  const seen = new Set<string>();
  const skippedCoupons: Quote["skippedCoupons"] = [];
  const evaluated: Array<{ code: string; discountCents: number }> = [];
  for (const coupon of coupons) {
    if (typeof coupon.code !== "string" || coupon.code.trim().length === 0) {
      throw new Error("coupon code must be a non-empty string");
    }
    if (seen.has(coupon.code)) {
      throw new Error(`duplicate coupon code: ${coupon.code}`);
    }
    seen.add(coupon.code);
    let value:
      | { kind: "percent"; valueBp: number }
      | { kind: "fixed"; amountCents: number };
    switch (coupon.kind) {
      case "percent":
        value = {
          kind: "percent",
          valueBp: assertBp(coupon.valueBp, "coupon valueBp"),
        };
        break;
      case "fixed":
        value = {
          kind: "fixed",
          amountCents: assertCents(coupon.amountCents, "coupon amountCents"),
        };
        break;
      default: {
        const exhaustive: never = coupon;
        const unknownKind: unknown = (exhaustive as { kind?: unknown }).kind;
        throw new Error(`unknown coupon kind: ${String(unknownKind)}`);
      }
    }
    const min = coupon.minSubtotalCents ?? 0;
    assertCents(min, "minSubtotalCents");
    if (coupon.maxDiscountCents !== undefined) {
      assertCents(coupon.maxDiscountCents, "maxDiscountCents");
    }
    if (subtotalCents < min) {
      skippedCoupons.push({ code: coupon.code, reason: "below-minimum" });
      continue;
    }
    let discount =
      value.kind === "percent"
        ? applyBasisPoints(subtotalCents, value.valueBp)
        : value.amountCents;
    if (coupon.maxDiscountCents !== undefined) {
      discount = Math.min(discount, coupon.maxDiscountCents);
    }
    evaluated.push({
      code: coupon.code,
      discountCents: Math.min(discount, subtotalCents),
    });
  }
  if (evaluated.length === 0) {
    return { couponDiscountCents: 0, appliedCoupons: [], skippedCoupons };
  }
  if (!stack) {
    const best = evaluated.reduce((a, b) =>
      b.discountCents > a.discountCents ? b : a,
    );
    return {
      couponDiscountCents: best.discountCents,
      appliedCoupons: [best.code],
      skippedCoupons,
    };
  }
  const stackedTotal = evaluated.reduce(
    (sum, e) => safeAddMoney(sum, e.discountCents, "stacked coupon discount"),
    0,
  );
  return {
    couponDiscountCents: Math.min(subtotalCents, stackedTotal),
    appliedCoupons: evaluated.map((e) => e.code),
    skippedCoupons,
  };
}
function assertKnownItemKind(item: PriceItem): void {
  const kind: unknown = (item as { kind?: unknown }).kind;
  if (kind !== "flat" && kind !== "time") {
    throw new Error(`unknown price item kind: ${String(kind)}`);
  }
}
function timeCostCentsForSelection(
  selection: QuoteSelection,
  itemId: string,
  rateCents: number,
  unitName: TimeUnit,
): number {
  if (selection.durationMs !== undefined) {
    if (
      !Number.isSafeInteger(selection.durationMs) ||
      selection.durationMs < 0
    ) {
      throw new Error(
        `durationMs must be a non-negative safe integer for time item '${itemId}'`,
      );
    }
    return timeRateCostCentsForMs(rateCents, selection.durationMs, unitName);
  }
  const minutes = selection.durationMinutes ?? 0;
  if (!Number.isFinite(minutes) || minutes < 0) {
    throw new Error(`durationMinutes must be >= 0 for time item '${itemId}'`);
  }
  return timeRateCostCents(rateCents, minutes, unitName);
}
function priceSelection(
  selection: QuoteSelection,
  byId: Map<string, PriceItem>,
): QuoteLine {
  const item = byId.get(selection.itemId);
  if (!item) throw new Error(`unknown price item: ${selection.itemId}`);
  const variantName = resolveVariantName(selection.variant);
  const quantity = selection.quantity ?? 1;
  if (!Number.isSafeInteger(quantity) || quantity < 1) {
    throw new Error(
      `quantity must be a positive safe integer, got ${selection.quantity}`,
    );
  }
  const matCost = materialCostCents(selection.materials);
  if (item.kind === "flat") {
    const variant = findNamedVariant(item.variants, variantName);
    const baseFeeCents = assertCents(
      variant ? variant.amountCents : item.amountCents,
      "amountCents",
    );
    return {
      itemId: item.id,
      variant: variantName,
      quantity,
      baseFeeCents,
      timeCostCents: 0,
      materialCostCents: matCost,
      lineTotalCents: safeAddMoney(
        safeMulMoney(baseFeeCents, quantity, "flat line total"),
        matCost,
        "flat line total",
      ),
    };
  }
  const variant = findNamedVariant(item.variants, variantName);
  const setupFeeCents = assertCents(
    variant ? variant.setupFeeCents : item.setupFeeCents,
    "setupFeeCents",
  );
  const rateCents = assertCents(
    variant ? variant.timeRateCents : item.timeRateCents,
    "timeRateCents",
  );
  unitToMinutes(item.unitName);
  if (variant?.unitName !== undefined) unitToMinutes(variant.unitName);
  const timeCostCents = timeCostCentsForSelection(
    selection,
    item.id,
    rateCents,
    variant?.unitName ?? item.unitName,
  );
  const perUnitCents = safeAddMoney(
    setupFeeCents,
    timeCostCents,
    "time line unit total",
  );
  return {
    itemId: item.id,
    variant: variantName,
    quantity,
    baseFeeCents: setupFeeCents,
    timeCostCents,
    materialCostCents: matCost,
    lineTotalCents: safeAddMoney(
      safeMulMoney(perUnitCents, quantity, "time line total"),
      matCost,
      "time line total",
    ),
  };
}
export function quotePriceBook(
  book: PriceBook,
  request: {
    selections: QuoteSelection[];
    discountBp?: number;
    depositBp?: number;
    tax?: TaxSpec;
    coupons?: Coupon[];
    couponsStack?: boolean;
  },
): Quote {
  if (!/^[A-Z]{3}$/.test(book.currency)) {
    throw new Error(
      `currency must be a 3-letter uppercase code, got ${book.currency}`,
    );
  }
  const discountBp = assertBp(request.discountBp ?? 0, "discountBp");
  const depositBp = assertBp(request.depositBp ?? 0, "depositBp");
  const byId = new Map(book.items.map((i) => [i.id, i]));
  if (byId.size !== book.items.length) {
    throw new Error(`price book '${book.id}' has duplicate item ids`);
  }
  for (const item of book.items) assertKnownItemKind(item);
  const lines = request.selections.map((s) => priceSelection(s, byId));
  const subtotalCents = lines.reduce(
    (sum, line) => safeAddMoney(sum, line.lineTotalCents, "subtotalCents"),
    0,
  );
  // Order: subtotal -> coupons -> bp discount -> tax -> deposit (on grand total).
  const couponEval = evaluateCoupons(
    subtotalCents,
    request.coupons ?? [],
    request.couponsStack ?? false,
  );
  const afterCoupons = assertSafeMoney(
    subtotalCents - couponEval.couponDiscountCents,
    "afterCoupons",
  );
  const discountCents = applyBasisPoints(afterCoupons, discountBp);
  const netCents = assertSafeMoney(afterCoupons - discountCents, "netCents");
  const taxBp = request.tax ? assertTaxBp(request.tax.rateBp) : 0;
  let taxCents = 0;
  let totalCents = netCents;
  if (request.tax && taxBp > 0) {
    if (request.tax.inclusive) {
      taxCents = mulDivRoundHalfUp(netCents, taxBp, 10_000 + taxBp);
    } else {
      taxCents = taxExclusiveCents(netCents, taxBp);
      totalCents = safeAddMoney(netCents, taxCents, "tax-exclusive total");
    }
  }
  const depositCents = applyBasisPoints(totalCents, depositBp);
  return {
    currency: book.currency,
    exponent: currencyExponent(book.currency),
    lines,
    subtotalCents,
    couponDiscountCents: couponEval.couponDiscountCents,
    appliedCoupons: couponEval.appliedCoupons,
    skippedCoupons: couponEval.skippedCoupons,
    discountBp,
    discountCents,
    netCents,
    taxBp,
    taxCents,
    totalCents,
    depositBp,
    depositCents,
    balanceDueCents: assertSafeMoney(
      totalCents - depositCents,
      "balanceDueCents",
    ),
  };
}
export type RefundTier = { minMinutesBefore: number; refundBp: number };
function assertSafeTimestamp(value: number, field: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(
      `${field} must be a finite safe integer timestamp, got ${value}`,
    );
  }
  return value;
}
export function computeRefund(args: {
  paidCents: number;
  eventStartTime: number;
  now: number;
  tiers: RefundTier[];
}): { refundCents: number; forfeitCents: number; tier: RefundTier | null } {
  assertCents(args.paidCents, "paidCents");
  const eventStartTime = assertSafeTimestamp(
    args.eventStartTime,
    "eventStartTime",
  );
  const now = assertSafeTimestamp(args.now, "now");
  const seen = new Set<number>();
  for (const t of args.tiers) {
    if (!Number.isFinite(t.minMinutesBefore) || t.minMinutesBefore < 0) {
      throw new Error(
        `refund tier minMinutesBefore must be >= 0, got ${t.minMinutesBefore}`,
      );
    }
    assertBp(t.refundBp, "refundBp");
    if (seen.has(t.minMinutesBefore)) {
      throw new Error(`duplicate refund tier threshold ${t.minMinutesBefore}`);
    }
    seen.add(t.minMinutesBefore);
  }
  const minutesBefore = (eventStartTime - now) / 60_000;
  const tier =
    [...args.tiers]
      .sort((a, b) => b.minMinutesBefore - a.minMinutesBefore)
      .find((t) => minutesBefore >= t.minMinutesBefore) ?? null;
  const refundCents = tier
    ? applyBasisPoints(args.paidCents, tier.refundBp)
    : 0;
  return {
    refundCents,
    forfeitCents: assertSafeMoney(args.paidCents - refundCents, "forfeitCents"),
    tier,
  };
}
/** Split `totalCents` by largest remainder; ties go to the lowest index. */
export function allocateCents(
  totalCents: number,
  weights: ReadonlyArray<number>,
): number[] {
  assertCents(totalCents, "totalCents");
  if (weights.length === 0) throw new Error("weights must not be empty");
  for (const w of weights) {
    if (!Number.isSafeInteger(w) || w < 0) {
      throw new Error(`weights must be non-negative safe integers, got ${w}`);
    }
  }
  const totalWeight = weights.reduce((s, w) => s + BigInt(w), 0n);
  if (totalWeight === 0n)
    throw new Error("at least one weight must be positive");
  const total = BigInt(totalCents);
  const shares = weights.map((w) => {
    const exact = total * BigInt(w);
    return { floor: exact / totalWeight, remainder: exact % totalWeight };
  });
  let allocated = shares.reduce((s, x) => s + x.floor, 0n);
  const order = shares
    .map((x, i) => ({ i, remainder: x.remainder }))
    .sort((a, b) =>
      a.remainder === b.remainder
        ? a.i - b.i
        : a.remainder > b.remainder
          ? -1
          : 1,
    );
  const result = shares.map((x) => x.floor);
  for (const { i } of order) {
    if (allocated >= total) break;
    const current = result[i];
    if (current === undefined)
      throw new Error(`allocation index out of range: ${i}`);
    result[i] = current + 1n;
    allocated += 1n;
  }
  return result.map((x) => Number(x));
}
