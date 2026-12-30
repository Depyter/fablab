// FabLab preset pricing — swapped out entirely for other deployments.
// Uses only the generic kernel primitives from ../../money.
// (Legacy semantics preserved: self-service waives the setup fee,
// unknown variants fall back to base, time cost rounds half-up to the
// nearest centavo using exact integer arithmetic.)

import {
  assertSafeMoney,
  durationUnitsFromMinutes,
  resolveVariantName,
  safeAddMoney,
  type TimeUnit,
  timeRateCostCents,
  unitToMinutes,
} from "../../money";

export type FulfillmentMode = "self-service" | "full-service";

export interface WorkshopPricing {
  type: "WORKSHOP";
  amountCents: number;
  variants?: Array<{ name: string; amountCents: number }>;
}

export interface FabricationPricing {
  type: "FABRICATION";
  setupFeeCents: number;
  unitName: TimeUnit;
  timeRateCents: number;
  variants?: Array<{
    name: string;
    setupFeeCents: number;
    timeRateCents: number;
    unitName?: TimeUnit;
  }>;
}

export type ServicePricing = WorkshopPricing | FabricationPricing;

export interface PricingBreakdown {
  setupFeeCents: number;
  timeCostCents: number;
  materialCostCents: number;
  totalCents: number;
  /** Duration expressed in `unitName` units (may be fractional). */
  durationUnits: number;
  rateCents: number;
  unitName: string;
}

function findVariant<T extends { name: string }>(
  variants: ReadonlyArray<T> | undefined,
  variantName: string | null,
): T | undefined {
  return variantName
    ? variants?.find((variant) => variant.name === variantName)
    : undefined;
}

function deriveWorkshopPricing(
  pricing: WorkshopPricing,
  variantName: string | null,
  isSelfService: boolean,
  material: number,
): PricingBreakdown {
  const variant = findVariant(pricing.variants, variantName);
  const amount = assertSafeMoney(
    variant ? variant.amountCents : pricing.amountCents,
    "amountCents",
  );
  const setupFeeCents = isSelfService ? 0 : amount;
  return {
    setupFeeCents,
    timeCostCents: 0,
    materialCostCents: material,
    totalCents: safeAddMoney(setupFeeCents, material, "pricing totalCents"),
    durationUnits: 0,
    rateCents: 0,
    unitName: "unit",
  };
}

function deriveFabricationPricing(
  pricing: FabricationPricing,
  variantName: string | null,
  isSelfService: boolean,
  bookingDurationMinutes: number,
  material: number,
): PricingBreakdown {
  // Unknown/non-Default variant names fall back to base (legacy behavior);
  // when a variant is found its shape/fields are validated below.
  const variant = findVariant(pricing.variants, variantName);
  unitToMinutes(pricing.unitName);
  if (variant?.unitName !== undefined) unitToMinutes(variant.unitName);
  const unitName = variant?.unitName ?? pricing.unitName;
  const rateCents = assertSafeMoney(
    variant ? variant.timeRateCents : pricing.timeRateCents,
    "timeRateCents",
  );
  const baseSetup = assertSafeMoney(
    variant ? variant.setupFeeCents : pricing.setupFeeCents,
    "setupFeeCents",
  );
  const setupFeeCents = isSelfService ? 0 : baseSetup;
  const durationUnits = durationUnitsFromMinutes(
    bookingDurationMinutes,
    unitName,
  );
  const timeCostCents = timeRateCostCents(
    rateCents,
    bookingDurationMinutes,
    unitName,
  );
  const setupAndTime = safeAddMoney(
    setupFeeCents,
    timeCostCents,
    "pricing totalCents",
  );
  return {
    setupFeeCents,
    timeCostCents,
    materialCostCents: material,
    totalCents: safeAddMoney(setupAndTime, material, "pricing totalCents"),
    durationUnits,
    rateCents,
    unitName,
  };
}

export function derivePricing(args: {
  servicePricing?: ServicePricing | null;
  pricingVariant?: string | null;
  serviceType?: FulfillmentMode | null;
  bookingDurationMinutes?: number;
  materialCostCents?: number;
}): PricingBreakdown {
  const {
    servicePricing,
    pricingVariant,
    serviceType,
    bookingDurationMinutes = 0,
    materialCostCents = 0,
  } = args;

  const material = assertSafeMoney(materialCostCents, "materialCostCents");
  if (!Number.isFinite(bookingDurationMinutes) || bookingDurationMinutes < 0) {
    throw new Error(
      `bookingDurationMinutes must be >= 0, got ${bookingDurationMinutes}`,
    );
  }

  const isSelfService = serviceType === "self-service";
  const variantName = resolveVariantName(pricingVariant);

  if (!servicePricing) {
    return {
      setupFeeCents: 0,
      timeCostCents: 0,
      materialCostCents: material,
      totalCents: material,
      durationUnits: 0,
      rateCents: 0,
      unitName: "unit",
    };
  }

  switch (servicePricing.type) {
    case "WORKSHOP":
      return deriveWorkshopPricing(
        servicePricing,
        variantName,
        isSelfService,
        material,
      );
    case "FABRICATION":
      return deriveFabricationPricing(
        servicePricing,
        variantName,
        isSelfService,
        bookingDurationMinutes,
        material,
      );
    default: {
      const exhaustive: never = servicePricing;
      const unknownType: unknown = (exhaustive as { type?: unknown }).type;
      throw new Error(`Unknown service pricing type: ${String(unknownType)}`);
    }
  }
}
