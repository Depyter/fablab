import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import * as bookingsService from "../convex/bookings/service";
import * as availabilityService from "../convex/bookings/service/availability";
import * as bookingsCreateService from "../convex/bookings/service/bookingsCreate";
import * as bookingsManageService from "../convex/bookings/service/bookingsManage";
import * as lifecycleService from "../convex/bookings/service/lifecycle";
import * as linesService from "../convex/bookings/service/lines";
import * as paymentDtoService from "../convex/bookings/service/paymentDto";
import * as paymentIntentsService from "../convex/bookings/service/paymentIntents";
import * as paymentsService from "../convex/bookings/service/payments";
import * as queriesService from "../convex/bookings/service/queries";
import * as servicePricingService from "../convex/bookings/service/servicePricing";

function readSource(relativePath: string): string {
  return readFileSync(path.resolve(relativePath), "utf8");
}

describe("bookings service boundary routing", () => {
  test("service barrel re-exports every bookings service submodule API", () => {
    const expectedKeys = [
      ...new Set([
        ...Object.keys(availabilityService),
        ...Object.keys(bookingsCreateService),
        ...Object.keys(bookingsManageService),
        ...Object.keys(lifecycleService),
        ...Object.keys(linesService),
        ...Object.keys(paymentDtoService),
        ...Object.keys(paymentIntentsService),
        ...Object.keys(paymentsService),
        ...Object.keys(queriesService),
        ...Object.keys(servicePricingService),
      ]),
    ].sort();

    expect(Object.keys(bookingsService).sort()).toEqual(expectedKeys);
    expect(bookingsService.getBookedTimeSlots).toBe(
      availabilityService.getBookedTimeSlots,
    );
    expect(bookingsService.loadBooking).toBe(bookingsManageService.loadBooking);
    expect(bookingsService.getBookingDetailsForViewer).toBe(
      queriesService.getBookingDetailsForViewer,
    );
    expect(bookingsService.loadBookingPriceBook).toBe(
      servicePricingService.loadBookingPriceBook,
    );
    expect(bookingsService.buildPaymentDto).toBe(
      paymentDtoService.buildPaymentDto,
    );
  });

  test("read-model services only access own bookings tables directly and use domain service APIs", () => {
    const serviceDir = path.resolve("convex/bookings/service");
    const allowedTablesByFile: Record<string, Set<string>> = {
      "availability.ts": new Set(["bookings", "bookingLines"]),
      "queries.ts": new Set([
        "bookings",
        "bookingLines",
        "bookingMaterials",
        "payments",
      ]),
      "servicePricing.ts": new Set(),
      "paymentDto.ts": new Set(),
    };

    for (const [file, allowedTables] of Object.entries(allowedTablesByFile)) {
      const source = readFileSync(path.join(serviceDir, file), "utf8");
      const matches = [
        ...source.matchAll(
          /ctx\.db(?:\.system)?\.(?:get|query|insert|patch|replace|delete)\(\s*"([^"]+)"/g,
        ),
      ];
      for (const match of matches) {
        const table = match[1] ?? "";
        expect(
          allowedTables.has(table),
          `${file}: direct ${table} access`,
        ).toBe(true);
      }
    }

    const availabilitySource = readSource(
      "convex/bookings/service/availability.ts",
    );
    expect(availabilitySource).toMatch(/from "\.\.\/\.\.\/identity\/service"/);
    expect(availabilitySource).toMatch(/from "\.\.\/\.\.\/events\/service"/);
    expect(availabilitySource).not.toMatch(
      /\.query\((?:\.\.\.|")?(?:organizations|eventTypes|occurrences)"/,
    );

    const queriesSource = readSource("convex/bookings/service/queries.ts");
    for (const domain of ["catalog", "comms", "events", "identity"]) {
      expect(queriesSource).toContain(`from "../../${domain}/service"`);
    }
    expect(queriesSource).toContain('from "../../filesGateway/service"');
    expect(queriesSource).not.toMatch(
      /(?:get|query|insert|patch|replace|delete)\(\s*"(?:eventTypes|eventTypeMaterials|eventTypeResources|occurrences|priceBooks|priceItems|catalogResources|catalogMaterials|commsConversations|commsThreads|userProfile|fileRecords)"/,
    );

    const servicePricingSource = readSource(
      "convex/bookings/service/servicePricing.ts",
    );
    expect(servicePricingSource).toMatch(/from "\.\.\/\.\.\/catalog\/service"/);
    expect(servicePricingSource).not.toMatch(
      /(?:get|query|insert|patch|replace|delete)\(\s*"(?:priceBooks|priceItems)"/,
    );

    const paymentDtoSource = readSource(
      "convex/bookings/service/paymentDto.ts",
    );
    expect(paymentDtoSource).toMatch(
      /from "\.\.\/\.\.\/filesGateway\/service"/,
    );
    expect(paymentDtoSource).toMatch(/from "\.\.\/\.\.\/identity\/service"/);
    expect(paymentDtoSource).not.toMatch(
      /(?:get|query|insert|patch|replace|delete)\(\s*"(?:fileRecords|userProfile)"/,
    );
  });
});
