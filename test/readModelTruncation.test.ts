import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { setupUsers } from "./helper";

const HOUR = 3_600_000;
const DAY = 86_400_000;

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

function sortedKeys(keys: string[]): string[] {
  return [...keys].sort();
}

async function insertOrg(
  ctx: Ctx,
  args: { name: string; slug: string; withOwner?: boolean },
): Promise<Id<"organizations">> {
  return await ctx.t.run(async (c) => {
    const organizationId = await c.db.insert("organizations", {
      name: args.name,
      slug: args.slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    });
    if (args.withOwner) {
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: ctx.makerId,
        role: "owner",
        status: "active",
      });
    }
    return organizationId;
  });
}

async function insertType(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  args: {
    index: number;
    status?: "active" | "archived";
    moderationStatus?: "clean" | "pending";
  },
): Promise<Id<"eventTypes">> {
  return await ctx.t.run((c) =>
    c.db.insert("eventTypes", {
      organizationId,
      name: `Event ${String(args.index).padStart(3, "0")}`,
      slug: `event-${args.index}`,
      description: "truncation fixture",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: "public",
      status: args.status ?? "active",
      moderationStatus: args.moderationStatus ?? "clean",
    }),
  );
}

async function insertSeries(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  firstStartTime: number,
): Promise<Id<"eventSeries">> {
  return await ctx.t.run((c) =>
    c.db.insert("eventSeries", {
      organizationId,
      eventTypeId,
      firstStartTime,
      firstEndTime: firstStartTime + HOUR,
      mode: "single",
      status: "active",
    }),
  );
}

describe("read-model truncation contracts", () => {
  test("listPublicEventTypes marks visible rows cut by limit and keeps strict DTO keys", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, {
      name: "Types Truncation Lab",
      slug: "types-truncation-lab",
    });
    for (let index = 0; index < 3; index += 1) {
      await insertType(ctx, org, { index });
    }

    const page = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "types-truncation-lab", limit: 2 },
    );
    expect(page.map((row) => row.slug)).toEqual(["event-0", "event-1"]);
    expect(page.every((row) => row.truncated === true)).toBe(true);
    const expectedKeys = sortedKeys([
      "_id",
      "name",
      "slug",
      "description",
      "durationMinutes",
      "capacity",
      "category",
      "tags",
      "visibility",
      "kind",
      "status",
      "pricing",
      "images",
      "samples",
      "requirements",
      "fileTypes",
      "availableDays",
      "materials",
      "resources",
      "truncated",
    ]);
    for (const row of page) {
      expect(sortedKeys(Object.keys(row))).toEqual(expectedKeys);
    }

    const full = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "types-truncation-lab", limit: 3 },
    );
    expect(full).toHaveLength(3);
    expect(full.every((row) => row.truncated === false)).toBe(true);

    const filtered = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "types-truncation-lab", search: "Event 001", limit: 1 },
    );
    expect(filtered.map((row) => row.slug)).toEqual(["event-1"]);
    expect(filtered[0]?.truncated).toBe(false);
  });

  test("listPublicOccurrences marks visible rows cut by limit and keeps strict DTO keys", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, {
      name: "Occurrences Truncation Lab",
      slug: "occurrences-truncation-lab",
    });
    const type = await insertType(ctx, org, { index: 0 });
    const base = Date.now() + DAY;
    const series = await insertSeries(ctx, org, type, base);
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 3; index += 1) {
        const startsAt = base + index * HOUR;
        await c.db.insert("occurrences", {
          organizationId: org,
          eventSeriesId: series,
          eventTypeId: type,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 5,
          registeredCount: index,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      }
    });

    const page = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "occurrences-truncation-lab", limit: 2 },
    );
    expect(page).toHaveLength(2);
    expect(page.every((row) => row.truncated === true)).toBe(true);
    expect(page.map((row) => row.registeredCount)).toEqual([0, 1]);
    const expectedKeys = sortedKeys([
      "_id",
      "eventTypeId",
      "startsAt",
      "endsAt",
      "capacity",
      "registeredCount",
      "remainingCapacity",
      "status",
      "truncated",
    ]);
    for (const row of page) {
      expect(sortedKeys(Object.keys(row))).toEqual(expectedKeys);
    }

    const full = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "occurrences-truncation-lab", limit: 3 },
    );
    expect(full).toHaveLength(3);
    expect(full.every((row) => row.truncated === false)).toBe(true);
  });

  test("listUpcomingOccurrences marks limit cuts and 500-row scan caps per entry", async () => {
    const ctx = await setupUsers();
    const limitOrg = await insertOrg(ctx, {
      name: "Upcoming Limit Lab",
      slug: "upcoming-limit-lab",
      withOwner: true,
    });
    const limitType = await insertType(ctx, limitOrg, { index: 0 });
    const base = Date.now() + DAY;
    const limitSeries = await insertSeries(ctx, limitOrg, limitType, base);
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 3; index += 1) {
        const startsAt = base + index * HOUR;
        await c.db.insert("occurrences", {
          organizationId: limitOrg,
          eventSeriesId: limitSeries,
          eventTypeId: limitType,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 5,
          registeredCount: index,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      }
    });
    const limited = await ctx.tMaker.query(
      api.events.occurrences.listUpcomingOccurrences,
      { organizationId: limitOrg, limit: 2 },
    );
    expect(limited).toHaveLength(2);
    expect(limited.every((row) => row.truncated === true)).toBe(true);
    expect(limited[0]).toMatchObject({
      eventTypeName: "Event 000",
      remainingCapacity: 5,
      truncated: true,
    });
    const exact = await ctx.tMaker.query(
      api.events.occurrences.listUpcomingOccurrences,
      { organizationId: limitOrg, limit: 3 },
    );
    expect(exact).toHaveLength(3);
    expect(exact.every((row) => row.truncated === false)).toBe(true);

    const capOrg = await insertOrg(ctx, {
      name: "Upcoming Cap Lab",
      slug: "upcoming-cap-lab",
      withOwner: true,
    });
    const archivedType = await insertType(ctx, capOrg, {
      index: 1,
      status: "archived",
    });
    const visibleType = await insertType(ctx, capOrg, { index: 2 });
    const capBase = Date.now() + 2 * DAY;
    const archivedSeries = await insertSeries(
      ctx,
      capOrg,
      archivedType,
      capBase,
    );
    const visibleSeries = await insertSeries(
      ctx,
      capOrg,
      visibleType,
      capBase + 302 * 1000,
    );
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 302; index += 1) {
        const startsAt = capBase + index * 1000;
        await c.db.insert("occurrences", {
          organizationId: capOrg,
          eventSeriesId: archivedSeries,
          eventTypeId: archivedType,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      }
      // 199 visible rows fall inside the 500-row scan window; two more fall
      // past it so the bounded scan reports truncation while limit 200 is not
      // reached by the visible subset.
      for (let index = 0; index < 201; index += 1) {
        const startsAt = capBase + (302 + index) * 1000;
        await c.db.insert("occurrences", {
          organizationId: capOrg,
          eventSeriesId: visibleSeries,
          eventTypeId: visibleType,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      }
    });
    const scanned = await ctx.tMaker.query(
      api.events.occurrences.listUpcomingOccurrences,
      { organizationId: capOrg, limit: 200 },
    );
    expect(scanned).toHaveLength(198);
    expect(scanned.every((row) => row.truncated === true)).toBe(true);
  }, 30_000);

  test("calendar frame uses exact +1 look-ahead and calendar items return bounded truncated results without crashing", async () => {
    const ctx = await setupUsers();
    const typesOrg = await insertOrg(ctx, {
      name: "Frame Types Cap Lab",
      slug: "frame-types-cap-lab",
      withOwner: true,
    });
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 501; index += 1) {
        await c.db.insert("eventTypes", {
          organizationId: typesOrg,
          name: `Frame Type ${String(index).padStart(3, "0")}`,
          slug: `frame-type-${index}`,
          description: "cap fixture",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "public",
          status: "active",
          moderationStatus: "clean",
        });
      }
    });
    const typesFrame = await ctx.tMaker.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId: typesOrg },
    );
    expect(typesFrame.services).toHaveLength(500);
    expect(typesFrame.truncated).toBe(true);
    expect(typesFrame.resources).toEqual([]);

    const resourcesOrg = await insertOrg(ctx, {
      name: "Frame Resources Cap Lab",
      slug: "frame-resources-cap-lab",
      withOwner: true,
    });
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 500; index += 1) {
        await c.db.insert("catalogResources", {
          organizationId: resourcesOrg,
          name: `Frame Resource ${String(index).padStart(3, "0")}`,
          category: "room",
          type: "space",
          description: "cap fixture",
          status: "available",
          quantityTotal: 1,
          imageFileIds: [],
        });
      }
    });
    // Exact 500-resource cap must report truncated=false (+1 look-ahead, no >= false positive).
    const resourcesExactFrame = await ctx.tMaker.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId: resourcesOrg },
    );
    expect(resourcesExactFrame.resources).toHaveLength(500);
    expect(resourcesExactFrame.truncated).toBe(false);

    // 501st resource flips truncated to true while preserving the 500-item page.
    await ctx.t.run((c) =>
      c.db.insert("catalogResources", {
        organizationId: resourcesOrg,
        name: "Frame Resource 500",
        category: "room",
        type: "space",
        description: "cap fixture",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
      }),
    );
    const resourcesOverflowFrame = await ctx.tMaker.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId: resourcesOrg },
    );
    expect(resourcesOverflowFrame.resources).toHaveLength(500);
    expect(resourcesOverflowFrame.truncated).toBe(true);

    const bookingsOrg = await insertOrg(ctx, {
      name: "Calendar Item Cap Lab",
      slug: "calendar-item-cap-lab",
      withOwner: true,
    });
    const bookingStart = Date.now() + 10 * DAY;
    await ctx.t.run(async (c) => {
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: bookingsOrg,
        name: "Cap Service",
        slug: "cap-item",
        description: "cap fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      const resourceId = await c.db.insert("catalogResources", {
        organizationId: bookingsOrg,
        name: "Cap Machine",
        category: "machine",
        type: "printer",
        description: "cap fixture",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "clean",
      });
      const bookingId = await c.db.insert("bookings", {
        organizationId: bookingsOrg,
        kind: "event",
        eventTypeId,
        participantProfileId: ctx.makerId,
        title: "Cap Booking",
        description: "cap fixture",
        notes: "",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
        moderationStatus: "clean",
      });
      for (let index = 0; index < 1_001; index += 1) {
        const startsAt = bookingStart + index * 1_000;
        await c.db.insert("bookingLines", {
          organizationId: bookingsOrg,
          bookingId,
          itemId: "cap-item",
          description: "cap",
          startsAt,
          endsAt: startsAt + 1_000,
          resourceId,
          quantity: 1,
          setupFeeCents: 0,
          timeCostCents: 0,
          materialCostCents: 0,
          lineTotalCents: 0,
          rateCents: 0,
          unitName: "unit",
          durationMinutes: 1,
        });
      }
    });
    const serviceRes = await ctx.tMaker.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId: bookingsOrg,
        startTime: bookingStart - HOUR,
        endTime: bookingStart + 2 * DAY,
        tab: "services",
      },
    );
    expect(serviceRes.items).toHaveLength(1);
    expect(serviceRes.truncated).toBe(true);
    expect(serviceRes.items[0]).not.toHaveProperty("truncated");

    const resourceRes = await ctx.tMaker.query(
      api.calendar.booking.getCalendarBookings,
      {
        organizationId: bookingsOrg,
        startTime: bookingStart - HOUR,
        endTime: bookingStart + 2 * DAY,
        tab: "resources",
      },
    );
    expect(resourceRes.items).toHaveLength(1_000);
    expect(resourceRes.truncated).toBe(true);
    expect(resourceRes.items[0]).not.toHaveProperty("truncated");
  }, 60_000);
});
