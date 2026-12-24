import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import * as bookingsService from "../convex/bookings/service";
import * as contentService from "../convex/content/service";
import * as eventsService from "../convex/events/service";
import * as filesGatewayService from "../convex/filesGateway/service";

function readSource(relativePath: string): string {
  return readFileSync(path.resolve(relativePath), "utf8");
}

const tableAccess =
  /ctx\.db(?:\.system)?\.(?:get|query|insert|patch|replace|delete)\(\s*"([^"]+)"/g;

describe("catalog service boundary routing", () => {
  test("resource/materials services only directly access catalog-owned tables", () => {
    const serviceDir = path.resolve("convex/catalog/service");
    const allowedTablesByFile: Record<string, Set<string>> = {
      "resources.ts": new Set(["catalogResources"]),
      "materials.ts": new Set(["catalogMaterials", "stockMovements"]),
    };
    for (const [file, allowedTables] of Object.entries(allowedTablesByFile)) {
      const source = readFileSync(path.join(serviceDir, file), "utf8");
      const matches = [...source.matchAll(tableAccess)];
      expect(matches.length, `${file}: expected table access`).toBeGreaterThan(
        0,
      );
      for (const match of matches) {
        const table = match[1] ?? "";
        expect(
          allowedTables.has(table),
          `${file}: direct ${table} access`,
        ).toBe(true);
      }
    }
  });

  test("resources route bookings, events, and files through domain service barrels", () => {
    const source = readSource("convex/catalog/service/resources.ts");
    expect(source).toContain('from "../../bookings/service"');
    expect(source).toContain('from "../../events/service"');
    expect(source).toContain('from "../../filesGateway/service"');
    expect(source).not.toContain("events/service/eventTypes");
    expect(source).not.toContain("filesGateway/claims");
    expect(source).toContain('from "../../content/service"');
    expect(source).not.toContain('from "../../content/service/moderation"');
    expect(source).not.toContain(
      'from "../../content/service/moderationQueue"',
    );
    expect(source).not.toContain('from "../../content/moderation"');
    expect(source).not.toContain('from "../../content/moderationQueue"');
    for (const helper of [
      "getBookingById",
      "listActiveBookingLinesForResourceWindow",
      "listBookingLineDocsByResourceWindow",
      "getEventTypeById",
      "listEventTypeResourceDocsByResource",
      "listOccurrenceDocsByOrgWindow",
      "claimGatewayFileIds",
      "releaseGatewayFileClaimsByStorageIds",
      "resolveFileRefForStorageId",
      "catalogResourceModerationTexts",
      "enqueueTargetModeration",
    ]) {
      expect(source).toContain(helper);
    }
    expect(source).not.toMatch(
      /(?:get|query|insert|patch|replace|delete)\(\s*"(?:bookings|bookingLines|occurrences|eventTypes|eventTypeResources|fileRecords|fileClaims)"/,
    );
    expect(typeof bookingsService.listActiveBookingLinesForResourceWindow).toBe(
      "function",
    );
    expect(typeof bookingsService.listBookingLineDocsByResourceWindow).toBe(
      "function",
    );
    expect(typeof eventsService.listOccurrenceDocsByOrgWindow).toBe("function");
    expect(typeof filesGatewayService.claimGatewayFileIds).toBe("function");
    expect(typeof contentService.catalogResourceModerationTexts).toBe(
      "function",
    );
    expect(typeof contentService.enqueueTargetModeration).toBe("function");
  });

  test("materials route bookings, events, and files through domain service barrels", () => {
    const source = readSource("convex/catalog/service/materials.ts");
    expect(source).toContain('from "../../bookings/service"');
    expect(source).toContain('from "../../events/service"');
    expect(source).toContain('from "../../filesGateway/service"');
    expect(source).not.toContain("events/service/eventTypes");
    expect(source).not.toContain("filesGateway/claims");
    expect(source).toContain('from "../../content/service"');
    expect(source).not.toContain('from "../../content/service/moderation"');
    expect(source).not.toContain(
      'from "../../content/service/moderationQueue"',
    );
    expect(source).not.toContain('from "../../content/moderation"');
    expect(source).not.toContain('from "../../content/moderationQueue"');
    for (const helper of [
      "listBookingMaterialsByOrgMaterial",
      "getEventTypeById",
      "listEventTypeMaterialDocsByMaterial",
      "listOccurrenceDocsByOrgWindow",
      "claimGatewayFileIds",
      "releaseGatewayFileClaimsByStorageIds",
      "resolveFileRefForStorageId",
      "catalogMaterialModerationTexts",
      "enqueueTargetModeration",
    ]) {
      expect(source).toContain(helper);
    }
    expect(source).not.toMatch(
      /(?:get|query|insert|patch|replace|delete)\(\s*"(?:bookingMaterials|occurrences|eventTypes|eventTypeMaterials|fileRecords|fileClaims)"/,
    );
    expect(typeof bookingsService.listBookingMaterialsByOrgMaterial).toBe(
      "function",
    );
    expect(typeof eventsService.listOccurrenceDocsByOrgWindow).toBe("function");
    expect(
      typeof filesGatewayService.releaseGatewayFileClaimsByStorageIds,
    ).toBe("function");
    expect(typeof contentService.catalogMaterialModerationTexts).toBe(
      "function",
    );
    expect(typeof contentService.enqueueTargetModeration).toBe("function");
  });
});
