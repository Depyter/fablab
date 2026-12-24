import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { getEventTypeBySlug } from "../convex/events/service/eventTypes";
import { listWorkshopEventsForViewer } from "../convex/events/service/workshopEvents";
import { setupUsers } from "./helper";

const OWNED_SERVICE_FILES = [
  "eventTypes.ts",
  "occurrences.ts",
  "registrations.ts",
  "workshopEvents.ts",
];
const EVENTS_TABLES = new Set([
  "eventTypes",
  "eventSeries",
  "occurrences",
  "registrations",
  "eventTypeResources",
  "eventTypeMaterials",
  "eventFeedback",
]);
const DAY = 86_400_000;

function readEventService(file: string): string {
  return readFileSync(path.resolve("convex/events/service", file), "utf8");
}

describe("events boundary routing", () => {
  test("owned events service files only access events-domain tables via ctx.db", () => {
    for (const file of OWNED_SERVICE_FILES) {
      const source = readEventService(file);
      const matches = [
        ...source.matchAll(
          /ctx\.db(?:\.system)?\.(?:get|query|insert|patch|replace|delete)\(\s*"([^"]+)"/g,
        ),
      ];
      expect(matches.length, `${file} has db table access`).toBeGreaterThan(0);
      for (const match of matches) {
        const table = match[1];
        expect(
          EVENTS_TABLES.has(table ?? ""),
          `${file}: cross-domain table ${table}`,
        ).toBe(true);
      }
      expect(source).not.toMatch(/ctx\.db\.system/);
    }
  });

  test("owned events service files import provider service APIs, not handler shims", () => {
    const eventTypes = readEventService("eventTypes.ts");
    expect(eventTypes).toMatch(/from "\.\.\/\.\.\/catalog\/service"/);
    expect(eventTypes).toContain("getPriceBookById");
    expect(eventTypes).toContain("listPriceBookRows");
    expect(eventTypes).toContain("getResourceById");
    expect(eventTypes).toContain("getMaterialById");
    expect(eventTypes).toMatch(/from "\.\.\/\.\.\/content\/service"/);
    expect(eventTypes).not.toMatch(
      /from "\.\.\/\.\.\/content\/service\/moderation"/,
    );
    expect(eventTypes).not.toMatch(
      /from "\.\.\/\.\.\/content\/service\/moderationQueue"/,
    );
    expect(eventTypes).toContain("eventTypeModerationTexts");
    expect(eventTypes).toContain("enqueueTargetModeration");
    expect(eventTypes).toMatch(/from "\.\.\/\.\.\/filesGateway\/service"/);
    expect(eventTypes).toMatch(/from "\.\/occurrences"/);
    expect(eventTypes).toMatch(/from "\.\/registrations"/);
    expect(eventTypes).not.toMatch(/from "\.\.\/\.\.\/content\/moderation"/);
    expect(eventTypes).not.toMatch(
      /from "\.\.\/\.\.\/content\/moderationQueue"/,
    );
    expect(eventTypes).not.toMatch(/from "\.\.\/\.\.\/filesGateway\/claims"/);
    expect(eventTypes).not.toMatch(/from "\.\.\/occurrences"/);
    expect(eventTypes).not.toMatch(/from "\.\.\/registrations"/);

    const occurrences = readEventService("occurrences.ts");
    expect(occurrences).toMatch(/from "\.\.\/\.\.\/bookings\/service"/);
    expect(occurrences).toContain("listBookingDocsByOccurrence");
    expect(occurrences).toContain("listBookingLineDocsByBooking");
    expect(occurrences).toContain("listActiveBookingLinesForResourceWindow");
    expect(occurrences).toContain("moveBookingLinesForOccurrenceReschedule");
    expect(occurrences).toContain("listPaymentDocsByBooking");
    expect(occurrences).toContain("sumRecordedPayments");
    expect(occurrences).toMatch(/from "\.\.\/\.\.\/catalog\/service"/);
    expect(occurrences).toMatch(/from "\.\.\/\.\.\/notify\/service"/);
    expect(occurrences).toMatch(/from "\.\/eventTypes"/);
    expect(occurrences).toMatch(/from "\.\/registrations"/);
    expect(occurrences).not.toMatch(/from "\.\.\/eventTypes"/);
    expect(occurrences).not.toMatch(/from "\.\.\/registrations"/);
    expect(occurrences).not.toMatch(/from "\.\.\/\.\.\/notify\/queue"/);
    expect(occurrences).not.toMatch(/from "\.\.\/\.\.\/notify\/reminders"/);

    const registrations = readEventService("registrations.ts");
    expect(registrations).toMatch(/from "\.\.\/\.\.\/bookings\/service"/);
    expect(registrations).toMatch(/from "\.\.\/\.\.\/identity\/service"/);
    expect(registrations).toMatch(/from "\.\.\/\.\.\/content\/service"/);
    expect(registrations).not.toMatch(
      /from "\.\.\/\.\.\/content\/service\/moderation"/,
    );
    expect(registrations).not.toMatch(
      /from "\.\.\/\.\.\/content\/service\/moderationQueue"/,
    );
    expect(registrations).toContain("MODERATION_LIMITS");
    expect(registrations).toContain("normalizeBoundedText");
    expect(registrations).toContain("getBookingById");
    expect(registrations).toContain("listBookingDocsByOccurrence");
    expect(registrations).toContain("getProfileById");
    expect(registrations).toContain("getMembership");
    expect(registrations).not.toMatch(/from "\.\.\/\.\.\/content\/moderation"/);
    expect(registrations).not.toMatch(/from "\.\.\/\.\.\/lib\/authz"/);

    const workshopEvents = readEventService("workshopEvents.ts");
    expect(workshopEvents).toMatch(/from "\.\.\/\.\.\/bookings\/service"/);
    expect(workshopEvents).toMatch(/from "\.\.\/\.\.\/catalog\/service"/);
    expect(workshopEvents).toMatch(/from "\.\.\/\.\.\/comms\/service"/);
    expect(workshopEvents).toMatch(/from "\.\.\/\.\.\/identity\/service"/);
    expect(workshopEvents).toContain("listBookingDocsByOccurrence");
    expect(workshopEvents).toContain("getResourceById");
    expect(workshopEvents).toContain("getMaterialById");
    expect(workshopEvents).toContain("getConversationLocatorForEntity");
    expect(workshopEvents).toContain("getProfileById");
  });

  test("event type staff detail hydrates price book and joins through catalog service", async () => {
    const ctx = await setupUsers();
    const fixture = await ctx.t.run(async (c) => {
      const org = await c.db.insert("organizations", {
        name: "Boundary Events Lab",
        slug: "boundary-events-lab",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const otherOrg = await c.db.insert("organizations", {
        name: "Boundary Other Lab",
        slug: "boundary-other-lab",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const book = await c.db.insert("priceBooks", {
        organizationId: org,
        name: "Boundary Book",
        currency: "PHP",
        version: 1,
        status: "active",
      });
      await c.db.insert("priceItems", {
        priceBookId: book,
        itemId: "z-item",
        kind: "flat",
        amountCents: 500,
      });
      await c.db.insert("priceItems", {
        priceBookId: book,
        itemId: "a-item",
        variantName: "B",
        kind: "flat",
        amountCents: 600,
      });
      await c.db.insert("priceItems", {
        priceBookId: book,
        itemId: "a-item",
        variantName: "A",
        kind: "flat",
        amountCents: 700,
      });
      const foreignBook = await c.db.insert("priceBooks", {
        organizationId: otherOrg,
        name: "Foreign Book",
        currency: "PHP",
        version: 1,
        status: "active",
      });
      const resourceId = await c.db.insert("catalogResources", {
        organizationId: org,
        name: "Boundary Kiln",
        category: "room",
        type: "space",
        description: "kiln",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "clean",
      });
      const materialId = await c.db.insert("catalogMaterials", {
        organizationId: org,
        name: "Boundary Clay",
        category: "supplies",
        unit: "kg",
        currentStockMilli: 5_000,
        moderationStatus: "clean",
      });
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: org,
        name: "Boundary Event",
        slug: "boundary-event",
        description: "boundary",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: book,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      await c.db.insert("eventTypeResources", { eventTypeId, resourceId });
      await c.db.insert("eventTypeMaterials", { eventTypeId, materialId });
      const foreignBookEventTypeId = await c.db.insert("eventTypes", {
        organizationId: org,
        name: "Boundary Foreign Book Event",
        slug: "boundary-foreign-book-event",
        description: "boundary",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: foreignBook,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      return { org, book, resourceId, materialId, foreignBookEventTypeId };
    });

    const detail = await ctx.t.run((c) =>
      getEventTypeBySlug(c, {
        organizationId: fixture.org,
        slug: "boundary-event",
      }),
    );
    expect(detail.priceBook).not.toBeNull();
    expect(detail.priceBook?._id).toBe(fixture.book);
    expect(
      detail.priceBook?.items.map((item) => [
        item.itemId,
        item.variantName ?? "",
      ]),
    ).toEqual([
      ["a-item", "A"],
      ["a-item", "B"],
      ["z-item", ""],
    ]);
    expect(detail.resourceIds).toEqual([fixture.resourceId]);
    expect(detail.materialIds).toEqual([fixture.materialId]);

    const foreignBookDetail = await ctx.t.run((c) =>
      getEventTypeBySlug(c, {
        organizationId: fixture.org,
        slug: "boundary-foreign-book-event",
      }),
    );
    expect(foreignBookDetail.priceBook).toBeNull();
  });

  test("workshop schedule view resolves attendees, locators, and catalog names through service APIs", async () => {
    const ctx = await setupUsers();
    const now = Date.now();
    const fixture = await ctx.t.run(async (c) => {
      const org = await c.db.insert("organizations", {
        name: "Boundary Workshop Lab",
        slug: "boundary-workshop-lab",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const staffId = await c.db.insert("userProfile", {
        userId: "boundary-workshop-staff",
        name: "Boundary Staff",
        email: "staff@example.test",
        privileges: [],
        accountStatus: "active",
      });
      const participantId = await c.db.insert("userProfile", {
        userId: "boundary-workshop-participant",
        name: "Boundary Participant",
        email: "participant@example.test",
        privileges: [],
        accountStatus: "active",
      });
      const resourceId = await c.db.insert("catalogResources", {
        organizationId: org,
        name: "Boundary Kiln",
        category: "room",
        type: "space",
        description: "kiln",
        status: "available",
        quantityTotal: 2,
        imageFileIds: [],
        moderationStatus: "clean",
      });
      const materialId = await c.db.insert("catalogMaterials", {
        organizationId: org,
        name: "Boundary Clay",
        category: "supplies",
        unit: "kg",
        currentStockMilli: 5_000,
        moderationStatus: "clean",
      });
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: org,
        name: "Boundary Workshop",
        slug: "boundary-workshop",
        description: "workshop",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      const startsAt = now + DAY;
      const endsAt = startsAt + 3_600_000;
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId: org,
        eventTypeId,
        firstStartTime: startsAt,
        firstEndTime: endsAt,
        mode: "single",
        status: "active",
      });
      const occurrenceId = await c.db.insert("occurrences", {
        organizationId: org,
        eventSeriesId,
        eventTypeId,
        startsAt,
        endsAt,
        originalStartsAt: startsAt,
        capacity: 5,
        registeredCount: 1,
        status: "scheduled",
        resourceIds: [resourceId],
        materialIds: [materialId],
      });
      const bookingId = await c.db.insert("bookings", {
        organizationId: org,
        kind: "event",
        eventTypeId,
        occurrenceId,
        participantProfileId: participantId,
        title: "Boundary Workshop Booking",
        description: "booking",
        notes: "",
        status: "approved",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
      });
      const conversationId = await c.db.insert("commsConversations", {
        organizationId: org,
        title: "Boundary Workshop Room",
        kind: "linked",
        visibility: "private",
        linkedType: "booking",
        linkedId: String(bookingId),
        archived: false,
      });
      const threadId = await c.db.insert("commsThreads", {
        organizationId: org,
        conversationId,
        title: "Updates",
        archived: false,
        messageCount: 0,
      });
      return {
        org,
        staffId,
        participantId,
        resourceId,
        materialId,
        occurrenceId,
        bookingId,
        conversationId,
        threadId,
      };
    });

    const view = await ctx.t.run((c) =>
      listWorkshopEventsForViewer(c, {
        organizationId: fixture.org,
        organizationTimeZone: "Asia/Manila",
        viewerProfileId: fixture.staffId,
        viewerIsStaff: true,
        status: "upcoming",
      }),
    );
    expect(view.upcoming).toHaveLength(1);
    const session = view.upcoming[0];
    expect(session?.sessionId).toBe(fixture.occurrenceId);
    expect(session?.resources).toEqual([
      { _id: fixture.resourceId, name: "Boundary Kiln" },
    ]);
    expect(session?.availableMaterials).toEqual([
      { _id: fixture.materialId, name: "Boundary Clay" },
    ]);
    expect(session?.attendees).toHaveLength(1);
    expect(session?.attendees[0]).toMatchObject({
      bookingId: fixture.bookingId,
      userId: fixture.participantId,
      name: "Boundary Participant",
      email: "participant@example.test",
      status: "approved",
      roomId: fixture.conversationId,
      threadId: fixture.threadId,
      conversationId: fixture.conversationId,
    });
  });
});
