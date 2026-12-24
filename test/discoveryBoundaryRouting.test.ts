import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import * as catalogService from "../convex/catalog/service";
import * as eventsService from "../convex/events/service";
import * as filesGatewayService from "../convex/filesGateway/service";
import * as identityService from "../convex/identity/service";

function readDiscoverySource(): string {
  return readFileSync(
    path.resolve("convex/publishing/service/discovery.ts"),
    "utf8",
  );
}

describe("publishing discovery boundary routing", () => {
  test("discovery projection has no direct ctx.db table access", () => {
    const source = readDiscoverySource();
    expect(source).not.toMatch(/\bctx\.db\b/);
    expect(source).not.toMatch(
      /(?:get|query|insert|patch|replace|delete)\(\s*"(?:organizations|eventTypes|eventTypeMaterials|eventTypeResources|occurrences|priceBooks|priceItems|catalogMaterials|catalogResources|fileRecords|fileClaims)"/,
    );
  });

  test("discovery imports provider domain service barrels, not submodules", () => {
    const source = readDiscoverySource();
    expect(source).toContain('from "../../events/service"');
    expect(source).toContain('from "../../catalog/service"');
    expect(source).toContain('from "../../identity/service"');
    expect(source).toContain('from "../../filesGateway/service"');
    expect(source).not.toContain("events/service/");
    expect(source).not.toContain("catalog/service/");
    expect(source).not.toContain("identity/service/");
    expect(source).not.toContain("filesGateway/claims");
  });

  test("discovery uses provider context APIs for every cross-domain read", () => {
    const source = readDiscoverySource();
    const expectedProviderHelpers: Record<string, readonly string[]> = {
      events: [
        "getEventTypeById",
        "getEventTypeBySlugRaw",
        "listEventTypeDocsByOrgStatusVisibilityPage",
        "listEventTypeMaterialDocs",
        "listEventTypeResourceDocs",
        "listOccurrenceDocsByOrgWindow",
        "listOccurrenceDocsByTypeWindow",
      ],
      catalog: [
        "getPriceBookById",
        "listPriceBookRowsPage",
        "getMaterialById",
        "getResourceById",
      ],
      identity: ["getActiveOrganizationBySlug", "getOldestActiveOrganization"],
      filesGateway: [
        "resolveFileRefForStorageId",
        "resolveFileRefsForStorageIds",
      ],
    };
    const providers: Record<string, Record<string, unknown>> = {
      events: eventsService,
      catalog: catalogService,
      identity: identityService,
      filesGateway: filesGatewayService,
    };
    for (const [domain, helpers] of Object.entries(expectedProviderHelpers)) {
      for (const helper of helpers) {
        expect(source, `${domain}.${helper} import usage`).toContain(helper);
        expect(
          typeof providers[domain]?.[helper],
          `${domain}.${helper} export`,
        ).toBe("function");
      }
    }
  });

  test("discovery preserves strict moderation visibility and DTO projection", () => {
    const source = readDiscoverySource();
    expect(source).toContain("isModerationVisible");
    expect(source).toContain("buildIcalFeed");
    expect(source).not.toMatch(
      /\{\s*\.\.\.(?:eventType|occurrence|material|resource|org)\b/,
    );
  });
});
