// Generic price-book quoting in integer centavos.
// A price book is data (items + variants); quotePriceBook is a pure function
// with exact integer arithmetic (rounding only where documented).

import {
  assertCents,
  currencyExponent,
  type TimeUnit,
  unitToMinutes,
} from "./money";
import { applyBasisPoints, taxExclusiveCents } from "./verified/basisPoints";

/** Basis-point amount with the safe-product guard (verified core is applyBasisPoints). */
function bpAmount(amountCents: number, bp: number): number {
  if (!Number.isSafeInteger(amountCents * bp)) {
    throw new Error("money multiplication exceeds safe integer range");
  }
  return applyBasisPoints(amountCents, bp);
}

function taxAmount(netCents: number, taxBp: number): number {
  if (!Number.isSafeInteger(netCents * taxBp)) {
    throw new Error("money multiplication exceeds safe integer range");
  }
  return taxExclusiveCents(netCents, taxBp);
}

export interface FlatPriceItem {
  id: string;
  kind: "flat";
  amountCents: number;
  variants?: Array<{ name: string; amountCents: number }>;
}

export interface TimePriceItem {
  id: string;
  kind: "time";
  setupFeeCents: number;
  timeRateCents: number;
  unitName: TimeUnit;
  variants?: Array<{
    name: string;
    setupFeeCents: number;
    timeRateCents: number;
  }>;
}

export type PriceItem = FlatPriceItem | TimePriceItem;

export interface PriceBook {
  id: string;
  currency: string; // e.g. "PHP" — amounts are always minor units (centavos for PHP)
  items: PriceItem[];
}

export interface MaterialLine {
  /** Price per one whole unit, in centavos. */
  unitPriceCents: number;
  /** Quantity in thousandths of a unit (e.g. 1500 = 1.5 units) — keeps math integral. */
  quantityMilli: number;
}

export interface QuoteSelection {
  itemId: string;
  variant?: string | null;
  /** Participants/tickets for this line (default 1). Multiplies base+time; materials are totals as given. */
  quantity?: number;
  durationMinutes?: number; // required for "time" items
  materials?: MaterialLine[];
}

export interface QuoteLine {
  itemId: string;
  variant: string | null;
  quantity: number;
  baseFeeCents: number; // per-unit flat amount, or setup fee for time items
  timeCostCents: number; // per-unit time cost
  materialCostCents: number; // total for the selection (not per-unit)
  lineTotalCents: number;
}

export interface TaxSpec {
  rateBp: number;
  /** true: prices already include tax (tax portion carved out). false: tax added on top. */
  inclusive?: boolean;
}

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

export interface Quote {
  currency: string;
  /** Minor-unit exponent of the currency (PHP=2, JPY=0, KWD=3). */
  exponent: number;
  lines: QuoteLine[];
  subtotalCents: number;
  couponDiscountCents: number;
  appliedCoupons: string[];
  skippedCoupons: Array<{ code: string; reason: "below-minimum" }>;
  discountBp: number;
  discountCents: number;
  /** Subtotal after coupons and bp discount, before tax. */
  netCents: number;
  taxBp: number;
  taxCents: number;
  /** Grand total: net + tax (exclusive) or net (inclusive, tax carved out). */
  totalCents: number;
  depositBp: number;
  depositCents: number;
  balanceDueCents: number;
}

function assertBp(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new Error(
      `${field} must be an integer basis-point value in [0, 10000], got ${value}`,
    );
  }
  return value;
}

/** round(a * b / c) with an exactness guard on the intermediate product. */
function mulDivRound(a: number, b: number, c: number): number {
  const product = a * b;
  if (!Number.isSafeInteger(product))
    throw new Error("money multiplication exceeds safe integer range");
  return Math.round(product / c);
}

function materialCostCents(materials: MaterialLine[] | undefined): number {
  let total = 0;
  for (const m of materials ?? []) {
    assertCents(m.unitPriceCents, "unitPriceCents");
    if (!Number.isSafeInteger(m.quantityMilli) || m.quantityMilli < 0) {
      throw new Error(
        `quantityMilli must be a non-negative safe integer, got ${m.quantityMilli}`,
      );
    }
    total += mulDivRound(m.unitPriceCents, m.quantityMilli, 1000);
  }
  return total;
}

function assertTaxBp(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 100_000) {
    throw new Error(
      `tax rateBp must be an integer in [0, 100000], got ${value}`,
    );
  }
  return value;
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
    if (!coupon.code) throw new Error("coupon code must not be empty");
    if (seen.has(coupon.code))
      throw new Error(`duplicate coupon code: ${coupon.code}`);
    seen.add(coupon.code);
    const min = coupon.minSubtotalCents ?? 0;
    assertCents(min, "minSubtotalCents");
    if (coupon.maxDiscountCents !== undefined)
      assertCents(coupon.maxDiscountCents, "maxDiscountCents");
    if (subtotalCents < min) {
      skippedCoupons.push({ code: coupon.code, reason: "below-minimum" });
      continue;
    }
    let discount =
      coupon.kind === "percent"
        ? bpAmount(subtotalCents, assertBp(coupon.valueBp, "coupon valueBp"))
        : assertCents(coupon.amountCents, "coupon amountCents");
    if (coupon.maxDiscountCents !== undefined)
      discount = Math.min(discount, coupon.maxDiscountCents);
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
  const couponDiscountCents = Math.min(
    subtotalCents,
    evaluated.reduce((sum, e) => sum + e.discountCents, 0),
  );
  return {
    couponDiscountCents,
    appliedCoupons: evaluated.map((e) => e.code),
    skippedCoupons,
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
  if (byId.size !== book.items.length)
    throw new Error(`price book '${book.id}' has duplicate item ids`);

  const lines: QuoteLine[] = request.selections.map((sel) => {
    const item = byId.get(sel.itemId);
    if (!item) throw new Error(`unknown price item: ${sel.itemId}`);
    const variantName =
      !sel.variant || sel.variant === "Default" ? null : sel.variant;
    const quantity = sel.quantity ?? 1;
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new Error(
        `quantity must be a positive safe integer, got ${sel.quantity}`,
      );
    }
    const matCost = materialCostCents(sel.materials);

    if (item.kind === "flat") {
      const variant = variantName
        ? item.variants?.find((v) => v.name === variantName)
        : undefined;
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
        lineTotalCents: baseFeeCents * quantity + matCost,
      };
    }

    const variant = variantName
      ? item.variants?.find((v) => v.name === variantName)
      : undefined;
    const setupFeeCents = assertCents(
      variant ? variant.setupFeeCents : item.setupFeeCents,
      "setupFeeCents",
    );
    const rateCents = assertCents(
      variant ? variant.timeRateCents : item.timeRateCents,
      "timeRateCents",
    );
    const minutes = sel.durationMinutes ?? 0;
    if (!Number.isFinite(minutes) || minutes < 0) {
      throw new Error(
        `durationMinutes must be >= 0 for time item '${item.id}'`,
      );
    }
    const units = minutes / unitToMinutes(item.unitName);
    const timeCostCents = Math.round(units * rateCents);
    if (!Number.isSafeInteger(timeCostCents))
      throw new Error("time cost exceeds safe integer range");
    return {
      itemId: item.id,
      variant: variantName,
      quantity,
      baseFeeCents: setupFeeCents,
      timeCostCents,
      materialCostCents: matCost,
      lineTotalCents: (setupFeeCents + timeCostCents) * quantity + matCost,
    };
  });

  const subtotalCents = lines.reduce((sum, l) => sum + l.lineTotalCents, 0);
  // Order: subtotal -> coupons -> bp discount -> tax -> deposit (on grand total).
  const couponEval = evaluateCoupons(
    subtotalCents,
    request.coupons ?? [],
    request.couponsStack ?? false,
  );
  const afterCoupons = subtotalCents - couponEval.couponDiscountCents;
  const discountCents = bpAmount(afterCoupons, discountBp);
  const netCents = afterCoupons - discountCents;

  const taxBp = request.tax ? assertTaxBp(request.tax.rateBp) : 0;
  let taxCents = 0;
  let totalCents = netCents;
  if (request.tax && taxBp > 0) {
    if (request.tax.inclusive) {
      taxCents = mulDivRound(netCents, taxBp, 10_000 + taxBp);
    } else {
      taxCents = taxAmount(netCents, taxBp);
      totalCents = netCents + taxCents;
    }
  }
  const depositCents = bpAmount(totalCents, depositBp);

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
    balanceDueCents: totalCents - depositCents,
  };
}

// ---------------------------------------------------------------------------
// Refunds and allocation
// ---------------------------------------------------------------------------

export interface RefundTier {
  /** Tier applies while now is at least this many minutes before the event start. */
  minMinutesBefore: number;
  refundBp: number;
}

export function computeRefund(args: {
  paidCents: number;
  eventStartTime: number;
  now: number;
  tiers: RefundTier[];
}): { refundCents: number; forfeitCents: number; tier: RefundTier | null } {
  assertCents(args.paidCents, "paidCents");
  const seen = new Set<number>();
  for (const t of args.tiers) {
    if (!Number.isFinite(t.minMinutesBefore) || t.minMinutesBefore < 0) {
      throw new Error(
        `refund tier minMinutesBefore must be >= 0, got ${t.minMinutesBefore}`,
      );
    }
    assertBp(t.refundBp, "refundBp");
    if (seen.has(t.minMinutesBefore))
      throw new Error(`duplicate refund tier threshold ${t.minMinutesBefore}`);
    seen.add(t.minMinutesBefore);
  }
  const sorted = [...args.tiers].sort(
    (a, b) => b.minMinutesBefore - a.minMinutesBefore,
  );
  const minutesBefore = (args.eventStartTime - args.now) / 60_000;
  const tier = sorted.find((t) => minutesBefore >= t.minMinutesBefore) ?? null;
  const refundCents = tier ? bpAmount(args.paidCents, tier.refundBp) : 0;
  return { refundCents, forfeitCents: args.paidCents - refundCents, tier };
}

/**
 * Split `totalCents` across weights by largest remainder (exact, deterministic;
 * ties go to the lowest index). Result always sums to totalCents.
 */
export function allocateCents(
  totalCents: number,
  weights: ReadonlyArray<number>,
): number[] {
  assertCents(totalCents, "totalCents");
  if (weights.length === 0) throw new Error("weights must not be empty");
  for (const w of weights) {
    if (!Number.isSafeInteger(w) || w < 0)
      throw new Error(`weights must be non-negative safe integers, got ${w}`);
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
    result[i] = (result[i] as bigint) + 1n;
    allocated += 1n;
  }
  return result.map((x) => Number(x));
}
