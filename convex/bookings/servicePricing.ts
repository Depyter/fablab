// Shared price-book resolution for service-based booking creation and staff
// line editing compatibility entrypoint. FabLab event types point at a price
// book; the primary base price item (first base row in creation order)
// supplies the service pricing and `pricing` selects a variant of that item
// (""/"Default" = base). Implementation and table access live in
// service/servicePricing.ts.
export type {
  LoadedBookingPriceBook,
  ServiceCategoryDto,
  ServiceCategoryFabricationDto,
  ServiceCategoryWorkshopDto,
} from "./service/servicePricing";
export {
  buildServiceCategoryDto,
  flatAmountForSelection,
  kernelBookWithRowUnits,
  loadBookingPriceBook,
  normalizePricingVariant,
  pricingVariantForStorage,
  timeCostCentsFor,
  timeTermsForSelection,
} from "./service/servicePricing";
