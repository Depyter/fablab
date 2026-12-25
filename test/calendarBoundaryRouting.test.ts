import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import * as bookingsService from "../convex/bookings/service";
import * as catalogService from "../convex/catalog/service";
import * as eventsService from "../convex/events/service";
import * as identityService from "../convex/identity/service";

function readCalendarService(): string {
  return readFileSync(
    path.resolve("convex/calendar/service/booking.ts"),
    "utf8",
  );
}

describe("calendar boundary routing", () => {
  test("calendar read model performs no direct table access", () => {
    const source = readCalendarService();
    expect(source).not.toMatch(/ctx\.db|\.db\./);
    expect(source).not.toMatch(
      /\b(?:query|get|insert|patch|replace|delete)\(\s*"(?:eventTypes|occurrences|bookings|bookingLines|catalogResources|priceItems|priceBooks|userProfile)"/,
    );
  });

  test("calendar read model imports provider service barrels, not domain handlers or submodules", () => {
    const source = readCalendarService();
    for (const domain of ["bookings", "catalog", "events", "identity"]) {
      expect(source).toContain(`from "../../${domain}/service"`);
    }
    expect(source).not.toMatch(
      /from "\.\.\/\.\.\/(?:events|bookings|catalog|identity)\/(?!service")/,
    );
    expect(source).not.toMatch(
      /from "\.\.\/\.\.\/(?:events|bookings|catalog|identity)\/(?:service\/)?(?:booking|eventTypes|occurrences|resources|priceBooks|profiles)"/,
    );
  });

  test("calendar read model routes each cross-domain read through its owner API", () => {
    const source = readCalendarService();
    for (const helper of [
      // bookings provider
      "getBookingById",
      "listBookingDocsByOccurrence",
      "listBookingLineDocsByBooking",
      "listBookingLineDocsByOrgWindow",
      // catalog provider
      "listPriceBookRows",
      "listResourceDocs",
      // events provider
      "getEventTypeById",
      "getEventTypeBySlugRaw",
      "getOccurrenceById",
      "listEventTypeDocsForOrgByStatus",
      "listOccurrenceDocsByOrgWindow",
      // identity provider
      "getProfileDisplayName",
    ]) {
      expect(source, `missing provider API ${helper}`).toContain(helper);
    }

    expect(typeof bookingsService.getBookingById).toBe("function");
    expect(typeof bookingsService.listBookingDocsByOccurrence).toBe("function");
    expect(typeof bookingsService.listBookingLineDocsByBooking).toBe(
      "function",
    );
    expect(typeof bookingsService.listBookingLineDocsByOrgWindow).toBe(
      "function",
    );
    expect(typeof catalogService.listPriceBookRows).toBe("function");
    expect(typeof catalogService.listResourceDocs).toBe("function");
    expect(typeof eventsService.getEventTypeById).toBe("function");
    expect(typeof eventsService.getEventTypeBySlugRaw).toBe("function");
    expect(typeof eventsService.getOccurrenceById).toBe("function");
    expect(typeof eventsService.listEventTypeDocsForOrgByStatus).toBe(
      "function",
    );
    expect(typeof eventsService.listOccurrenceDocsByOrgWindow).toBe("function");
    expect(typeof identityService.getProfileDisplayName).toBe("function");
  });
});
