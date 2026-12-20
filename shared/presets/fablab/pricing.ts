// FabLab preset pricing — swapped out entirely for other deployments.
// Uses only the generic kernel primitives from ../../money.
// (Legacy semantics preserved: self-service waives the setup fee,
// unknown variants fall back to base, time cost rounds to nearest centavo.)

import {
  assertCents,
  durationUnitsFromMinutes,
  resolveVariantName,
  type TimeUnit,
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

  assertCents(materialCostCents, "materialCostCents");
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
      materialCostCents,
      totalCents: materialCostCents,
      durationUnits: 0,
      rateCents: 0,
      unitName: "unit",
    };
  }

  if (servicePricing.type === "WORKSHOP") {
    const variant = variantName
      ? servicePricing.variants?.find((v) => v.name === variantName)
      : undefined;
    const amount = assertCents(
      variant ? variant.amountCents : servicePricing.amountCents,
      "amountCents",
    );
    const setupFeeCents = isSelfService ? 0 : amount;
    return {
      setupFeeCents,
      timeCostCents: 0,
      materialCostCents,
      totalCents: setupFeeCents + materialCostCents,
      durationUnits: 0,
      rateCents: 0,
      unitName: "unit",
    };
  }

  const variant = variantName
    ? servicePricing.variants?.find((v) => v.name === variantName)
    : undefined;
  const unitName = servicePricing.unitName;
  const rateCents = assertCents(
    variant ? variant.timeRateCents : servicePricing.timeRateCents,
    "timeRateCents",
  );
  const baseSetup = assertCents(
    variant ? variant.setupFeeCents : servicePricing.setupFeeCents,
    "setupFeeCents",
  );
  const setupFeeCents = isSelfService ? 0 : baseSetup;
  const durationUnits = durationUnitsFromMinutes(
    bookingDurationMinutes,
    unitName,
  );
  const timeCostCents = Math.round(durationUnits * rateCents);

  return {
    setupFeeCents,
    timeCostCents,
    materialCostCents,
    totalCents: setupFeeCents + timeCostCents + materialCostCents,
    durationUnits,
    rateCents,
    unitName,
  };
}
