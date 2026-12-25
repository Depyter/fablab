import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import * as filesGatewayService from "../convex/filesGateway/service";
import * as adminFilesService from "../convex/filesGateway/service/admin";
import * as outboxService from "../convex/outbox/service";
import * as outboxReadService from "../convex/outbox/service/read";
import {
  isDeadLetteredDomainEvent,
  listDomainEventFailureProjectionForOrg,
} from "../convex/outbox/service/read";
import { setupUsers } from "./helper";

function readSource(relativePath: string): string {
  return readFileSync(path.resolve(relativePath), "utf8");
}

function directTableAccess(source: string): string[] {
  return [
    ...source.matchAll(
      /\.db(?:\.system)?\s*\.\s*(?:get|query|insert|patch|replace|delete)\(\s*"([^"]+)"/g,
    ),
  ].map((match) => match[1] ?? "");
}

describe("admin inbox boundary routing", () => {
  test("inbox service has no direct table access and routes every domain through service barrels", () => {
    const source = readSource("convex/admin/service/inbox.ts");
    expect(source).not.toContain("ctx.db");
    expect(source).not.toMatch(/\.db(?:\.system)?\s*\./);
    expect(directTableAccess(source)).toEqual([]);

    for (const domain of [
      "bookings",
      "events",
      "filesGateway",
      "identity",
      "notify",
      "outbox",
      "webhooks",
    ]) {
      expect(source).toContain(`from "../../${domain}/service"`);
    }

    for (const helper of [
      "listBookingDocsByOrg",
      "listBookingLineDocsByOrgWindow",
      "getBookingById",
      "listBookingDocsByOccurrence",
      "listUnverifiedPaymentDocsForOrg",
      "listOpenPaymentIntentsForOrg",
      "getEventTypeById",
      "getOccurrenceById",
      "listOccurrenceDocsByOrgWindow",
      "listRegistrationDocsByOrgStatus",
      "getStaffInboxFilesAttentionProjection",
      "getProfileDisplayName",
      "listNotificationFailureProjectionForOrg",
      "listDomainEventFailureProjectionForOrg",
      "getWebhookDeliveryFailureProjection",
    ]) {
      expect(source).toContain(helper);
    }
  });

  test("outbox read projection owns domainEvents scans and is exported from the service barrel", () => {
    const source = readSource("convex/outbox/service/read.ts");
    const tables = directTableAccess(source);
    expect(tables.length).toBeGreaterThan(0);
    for (const table of tables) {
      expect(table).toBe("domainEvents");
    }
    expect(source).toContain("by_org");
    expect(outboxService.listDomainEventFailureProjectionForOrg).toBe(
      listDomainEventFailureProjectionForOrg,
    );
    expect(outboxService.isDeadLetteredDomainEvent).toBe(
      isDeadLetteredDomainEvent,
    );
    expect(Object.keys(outboxService)).toEqual(
      expect.arrayContaining([
        "listDomainEventFailureProjectionForOrg",
        "isDeadLetteredDomainEvent",
      ]),
    );
    expect(outboxReadService.listDomainEventFailureProjectionForOrg).toBe(
      outboxService.listDomainEventFailureProjectionForOrg,
    );
  });

  test("outbox dead-letter projection preserves marker/legacy predicate and bounded scan semantics", async () => {
    // Malformed marker-only row: still pending (consumedAt 0), not dead —
    // the shared predicate requires consumption for both branches so the
    // read projection and requeue agree.
    expect(
      isDeadLetteredDomainEvent({
        deadLetteredAt: 123,
        consumedAt: 0,
        attempts: 0,
      }),
    ).toBe(false);
    expect(
      isDeadLetteredDomainEvent({
        deadLetteredAt: 123,
        consumedAt: 100,
        attempts: 0,
      }),
    ).toBe(true);
    expect(
      isDeadLetteredDomainEvent({
        consumedAt: 100,
        attempts: 5,
        lastError: "attempts exhausted",
      }),
    ).toBe(true);
    expect(
      isDeadLetteredDomainEvent({
        consumedAt: 100,
        attempts: 5,
      }),
    ).toBe(false);
    expect(
      isDeadLetteredDomainEvent({
        consumedAt: 0,
        attempts: 5,
        lastError: "still retrying",
      }),
    ).toBe(false);

    const ctx = await setupUsers();
    const now = Date.now();
    const fixture = await ctx.t.run(async (c) => {
      const organizationId = await c.db.insert("organizations", {
        name: "Inbox Boundary Outbox Org",
        slug: "inbox-boundary-outbox-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const insertEvent = async (args: {
        eventType: string;
        consumedAt: number;
        attempts: number;
        lastError?: string;
        deadLetteredAt?: number;
      }) =>
        await c.db.insert("domainEvents", {
          organizationId,
          aggregateType: "booking",
          aggregateId: args.eventType,
          eventType: args.eventType,
          payload: '{"secret":"must-not-leak"}',
          consumedAt: args.consumedAt,
          attempts: args.attempts,
          ...(args.lastError !== undefined
            ? { lastError: args.lastError }
            : {}),
          ...(args.deadLetteredAt !== undefined
            ? { deadLetteredAt: args.deadLetteredAt }
            : {}),
        });
      const deadId = await insertEvent({
        eventType: "booking.created",
        consumedAt: now,
        attempts: 0,
        deadLetteredAt: now,
      });
      const legacyDeadId = await insertEvent({
        eventType: "payment.recorded",
        consumedAt: now,
        attempts: 5,
        lastError: "exhausted",
      });
      await insertEvent({
        eventType: "booking.ok",
        consumedAt: now,
        attempts: 1,
      });
      await insertEvent({
        eventType: "booking.retrying",
        consumedAt: 0,
        attempts: 4,
        lastError: "temporary",
      });
      return { organizationId, deadId, legacyDeadId };
    });

    const projection = await ctx.t.run((c) =>
      listDomainEventFailureProjectionForOrg(c, {
        organizationId: fixture.organizationId,
        scanLimit: 10,
        recentLimit: 1,
      }),
    );
    expect(projection.count).toBe(2);
    expect(projection.items.map((row) => row.eventId)).toEqual(
      expect.arrayContaining([fixture.deadId, fixture.legacyDeadId]),
    );
    expect(projection.recent).toHaveLength(1);
    expect(projection.recentTruncated).toBe(true);
    expect(projection.truncated).toBe(true);
    expect(projection.scanned).toBe(4);
    expect(projection.countsCapped).toBe(false);
    for (const row of projection.items) {
      expect(row).not.toHaveProperty("payload");
      expect(row).not.toHaveProperty("snapshot");
    }

    const capped = await ctx.t.run((c) =>
      listDomainEventFailureProjectionForOrg(c, {
        organizationId: fixture.organizationId,
        scanLimit: 2,
        recentLimit: 10,
      }),
    );
    expect(capped.scanned).toBe(2);
    expect(capped.countsCapped).toBe(true);
    expect(capped.truncated).toBe(true);
  });

  test("files gateway inbox projection is exported from the barrier and only reads fileRecords", () => {
    const source = readSource("convex/filesGateway/service/admin.ts");
    const tables = directTableAccess(source);
    expect(tables.length).toBeGreaterThan(0);
    for (const table of tables) {
      expect(table).toBe("fileRecords");
    }
    expect(source).toContain('from "../../identity/service"');
    expect(filesGatewayService.getStaffInboxFilesAttentionProjection).toBe(
      adminFilesService.getStaffInboxFilesAttentionProjection,
    );
  });

  test("files inbox projection preserves scan caps, recent truncation and privacy-safe DTO fields", async () => {
    const ctx = await setupUsers();
    const fixture = await ctx.t.run(async (c) => {
      const organizationId = await c.db.insert("organizations", {
        name: "Inbox Boundary Files Org",
        slug: "inbox-boundary-files-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const uploaderId = await c.db.insert("userProfile", {
        userId: "inbox-boundary-uploader",
        name: "Inbox Boundary Uploader",
        email: "inbox-boundary-uploader@example.test",
        privileges: [],
        accountStatus: "active",
      });
      for (let i = 0; i < 2; i += 1) {
        const storageId = await c.storage.store(
          new Blob([`flagged-${i}`], { type: "image/png" }),
        );
        await c.db.insert("fileRecords", {
          organizationId,
          storageId,
          originalName: `boundary-flagged-${i}.png`,
          mimeType: "image/png",
          status: "flagged",
          moderationStatus: "flagged",
          uploadedBy: uploaderId,
        });
      }
      return { organizationId };
    });

    const projection = await ctx.t.run((c) =>
      adminFilesService.getStaffInboxFilesAttentionProjection(c, {
        organizationId: fixture.organizationId,
        actorIsPlatformAdmin: false,
        scanLimit: 2,
        recentLimit: 1,
      }),
    );
    expect(projection.flaggedCount).toBe(2);
    expect(projection.flagged).toHaveLength(1);
    expect(projection.countsCapped).toBe(true);
    expect(projection.truncated).toBe(true);
    expect(projection.flagged[0]).toEqual({
      fileId: expect.any(String),
      originalName: expect.stringMatching(/^boundary-flagged-/),
      mimeType: "image/png",
      uploadedByName: "Inbox Boundary Uploader",
      createdAt: expect.any(Number),
    });
    expect(projection.flagged[0]).not.toHaveProperty("storageId");
  });
});
