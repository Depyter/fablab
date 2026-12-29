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
    case "WORKSHOP": {
      const variant = variantName
        ? servicePricing.variants?.find((v) => v.name === variantName)
        : undefined;
      const amount = assertSafeMoney(
        variant ? variant.amountCents : servicePricing.amountCents,
        "amountCents",
      );
      const setupFeeCents = isSelfService ? 0 : amount;
      const totalCents = safeAddMoney(
        setupFeeCents,
        material,
        "pricing totalCents",
      );
      return {
        setupFeeCents,
        timeCostCents: 0,
        materialCostCents: material,
        totalCents,
        durationUnits: 0,
        rateCents: 0,
        unitName: "unit",
      };
    }
    case "FABRICATION": {
      // Unknown/non-Default variant names fall back to base (legacy behavior);
      // when a variant is found its shape/fields are validated below.
      const variant = variantName
        ? servicePricing.variants?.find((v) => v.name === variantName)
        : undefined;
      unitToMinutes(servicePricing.unitName);
      if (variant?.unitName !== undefined) unitToMinutes(variant.unitName);
      const unitName = variant?.unitName ?? servicePricing.unitName;
      const rateCents = assertSafeMoney(
        variant ? variant.timeRateCents : servicePricing.timeRateCents,
        "timeRateCents",
      );
      const baseSetup = assertSafeMoney(
        variant ? variant.setupFeeCents : servicePricing.setupFeeCents,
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
      const totalCents = safeAddMoney(
        safeAddMoney(setupFeeCents, timeCostCents, "pricing totalCents"),
        material,
        "pricing totalCents",
      );

      return {
        setupFeeCents,
        timeCostCents,
        materialCostCents: material,
        totalCents,
        durationUnits,
        rateCents,
        unitName,
      };
    }
    default: {
      const exhaustive: never = servicePricing;
      const unknownType: unknown = (exhaustive as { type?: unknown }).type;
      throw new Error(`Unknown service pricing type: ${String(unknownType)}`);
    }
  }
}
