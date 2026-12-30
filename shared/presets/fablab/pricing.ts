// FabLab preset pricing — swapped out entirely for other deployments.
// (Legacy semantics: self-service waives setup fee, unknown variants fall
// back to base, time cost rounds half-up per centavo via exact integers.)
import {
  assertSafeMoney,
  durationUnitsFromMinutes,
  resolveVariantName,
  safeAddMoney,
  type TimeUnit,
  timeRateCostCents,
  unitToMinutes,
} from "../../money";
import { findNamedVariant } from "../../primitives";
export type FulfillmentMode = "self-service" | "full-service";
export type WorkshopPricing = {
  type: "WORKSHOP";
  amountCents: number;
  variants?: Array<{ name: string; amountCents: number }>;
};
export type FabricationPricing = {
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
};
export type ServicePricing = WorkshopPricing | FabricationPricing;
export type PricingBreakdown = {
  setupFeeCents: number;
  timeCostCents: number;
  materialCostCents: number;
  totalCents: number;
  durationUnits: number;
  rateCents: number;
  unitName: string;
};
function emptyBreakdown(material: number): PricingBreakdown {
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
    materialCostCents: materialRaw = 0,
  } = args;
  const material = assertSafeMoney(materialRaw, "materialCostCents");
  if (!Number.isFinite(bookingDurationMinutes) || bookingDurationMinutes < 0) {
    throw new Error(
      `bookingDurationMinutes must be >= 0, got ${bookingDurationMinutes}`,
    );
  }
  if (!servicePricing) return emptyBreakdown(material);
  const isSelfService = serviceType === "self-service";
  const variantName = resolveVariantName(pricingVariant);
  switch (servicePricing.type) {
    case "WORKSHOP": {
      const variant = findNamedVariant(servicePricing.variants, variantName);
      const amount = assertSafeMoney(
        variant ? variant.amountCents : servicePricing.amountCents,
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
    case "FABRICATION":
      break;
    default: {
      const exhaustive: never = servicePricing;
      const unknownType: unknown = (exhaustive as { type?: unknown }).type;
      throw new Error(`Unknown service pricing type: ${String(unknownType)}`);
    }
  }
  const variant = findNamedVariant(servicePricing.variants, variantName);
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
  const timeCostCents = timeRateCostCents(
    rateCents,
    bookingDurationMinutes,
    unitName,
  );
  return {
    setupFeeCents,
    timeCostCents,
    materialCostCents: material,
    totalCents: safeAddMoney(
      safeAddMoney(setupFeeCents, timeCostCents, "pricing totalCents"),
      material,
      "pricing totalCents",
    ),
    durationUnits: durationUnitsFromMinutes(bookingDurationMinutes, unitName),
    rateCents,
    unitName,
  };
}
