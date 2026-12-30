import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  addMember,
  DAY_MS,
  HOUR_MS,
  insertBooking,
  insertEventType,
  insertOrg,
} from "./fixtures";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type DbCtx = Parameters<Parameters<Ctx["t"]["run"]>[0]>[0];
type OrgId = Id<"organizations">;
const expectKeys = (rows: Array<Record<string, unknown>>, keys: string[]) => {
  const expected = [...keys].sort();
  for (const row of rows) expect(Object.keys(row).sort()).toEqual(expected);
};
async function ownerOrg(ctx: Ctx, name: string, slug: string) {
  const organizationId = await insertOrg(ctx, { name, slug });
  await addMember(ctx, organizationId, ctx.makerId, "owner");
  return organizationId;
}
const insertType = (
  ctx: Ctx,
  organizationId: OrgId,
  index: number,
  status: "active" | "archived" = "active",
) =>
  insertEventType(ctx, {
    organizationId,
    name: `Event ${String(index).padStart(3, "0")}`,
    slug: `event-${index}`,
    description: "truncation fixture",
    status,
  });
const seedOcc = (
  ctx: Ctx,
  organizationId: OrgId,
  eventTypeId: Id<"eventTypes">,
  base: number,
  count: number,
  stepMs: number,
  useIndexAsRegistered = false,
) =>
  ctx.t.run(async (c) => {
    const eventSeriesId = await c.db.insert("eventSeries", {
      organizationId,
      eventTypeId,
      firstStartTime: base,
      firstEndTime: base + HOUR_MS,
      mode: "single",
      status: "active",
    });
    for (let i = 0; i < count; i += 1) {
      const startsAt = base + i * stepMs;
      await c.db.insert("occurrences", {
        organizationId,
        eventSeriesId,
        eventTypeId,
        startsAt,
        endsAt: startsAt + HOUR_MS,
        capacity: 5,
        registeredCount: useIndexAsRegistered ? i : 0,
        status: "scheduled",
        resourceIds: [],
        materialIds: [],
      });
    }
  });
const insertResource = (
  c: DbCtx,
  organizationId: OrgId,
  name: string,
  overrides: {
    category?: string;
    type?: string;
    moderationStatus?: "clean";
  } = {},
) =>
  c.db.insert("catalogResources", {
    organizationId,
    name,
    category: overrides.category ?? "room",
    type: overrides.type ?? "space",
    description: "cap fixture",
    status: "available",
    quantityTotal: 1,
    imageFileIds: [],
    ...(overrides.moderationStatus
      ? { moderationStatus: overrides.moderationStatus }
      : {}),
  });
describe("read-model truncation contracts", () => {
  test("listPublicEventTypes marks visible rows cut by limit and keeps strict DTO keys", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, {
      name: "Types Truncation Lab",
      slug: "types-truncation-lab",
    });
    for (let i = 0; i < 3; i += 1) await insertType(ctx, org, i);
    const list = (limit: number, search?: string) =>
      ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "types-truncation-lab",
        limit,
        ...(search ? { search } : {}),
      });
    const page = await list(2);
    expect(page.map((row) => row.slug)).toEqual(["event-0", "event-1"]);
    expect(page.every((row) => row.truncated === true)).toBe(true);
    expectKeys(
      page,
      "_id name slug description durationMinutes capacity category tags visibility kind status pricing images samples requirements fileTypes availableDays materials resources truncated".split(
        " ",
      ),
    );
    const full = await list(3);
    expect(full).toHaveLength(3);
    expect(full.every((row) => row.truncated === false)).toBe(true);
    const filtered = await list(1, "Event 001");
    expect(filtered.map((row) => row.slug)).toEqual(["event-1"]);
    expect(filtered[0]?.truncated).toBe(false);
  });
  test("listPublicOccurrences marks visible rows cut by limit and keeps strict DTO keys", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, {
      name: "Occurrences Truncation Lab",
      slug: "occurrences-truncation-lab",
    });
    const type = await insertType(ctx, org, 0);
    await seedOcc(ctx, org, type, Date.now() + DAY_MS, 3, HOUR_MS, true);
    const list = (limit: number) =>
      ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: "occurrences-truncation-lab",
        limit,
      });
    const page = await list(2);
    expect(page).toHaveLength(2);
    expect(page.every((row) => row.truncated === true)).toBe(true);
    expect(page.map((row) => row.registeredCount)).toEqual([0, 1]);
    expectKeys(
      page,
      "_id eventTypeId startsAt endsAt capacity registeredCount remainingCapacity status truncated".split(
        " ",
      ),
    );
    const full = await list(3);
    expect(full).toHaveLength(3);
    expect(full.every((row) => row.truncated === false)).toBe(true);
  });
  test("listUpcomingOccurrences marks limit cuts and 500-row scan caps per entry", async () => {
    const ctx = await setupUsers();
    const limitOrg = await ownerOrg(
      ctx,
      "Upcoming Limit Lab",
      "upcoming-limit-lab",
    );
    const limitType = await insertType(ctx, limitOrg, 0);
    await seedOcc(
      ctx,
      limitOrg,
      limitType,
      Date.now() + DAY_MS,
      3,
      HOUR_MS,
      true,
    );
    const listUpcoming = (organizationId: OrgId, limit: number) =>
      ctx.tMaker.query(api.events.occurrences.listUpcomingOccurrences, {
        organizationId,
        limit,
      });
    const limited = await listUpcoming(limitOrg, 2);
    expect(limited).toHaveLength(2);
    expect(limited.every((row) => row.truncated === true)).toBe(true);
    expect(limited[0]).toMatchObject({
      eventTypeName: "Event 000",
      remainingCapacity: 5,
      truncated: true,
    });
    const exact = await listUpcoming(limitOrg, 3);
    expect(exact).toHaveLength(3);
    expect(exact.every((row) => row.truncated === false)).toBe(true);
    const capOrg = await ownerOrg(ctx, "Upcoming Cap Lab", "upcoming-cap-lab");
    const archivedType = await insertType(ctx, capOrg, 1, "archived");
    const visibleType = await insertType(ctx, capOrg, 2);
    const capBase = Date.now() + 2 * DAY_MS;
    await seedOcc(ctx, capOrg, archivedType, capBase, 302, 1000);
    await seedOcc(ctx, capOrg, visibleType, capBase + 302 * 1000, 201, 1000);
    const scanned = await listUpcoming(capOrg, 200);
    expect(scanned).toHaveLength(198);
    expect(scanned.every((row) => row.truncated === true)).toBe(true);
  }, 30_000);
  test("calendar frame uses exact +1 look-ahead and calendar items return bounded truncated results without crashing", async () => {
    const ctx = await setupUsers();
    const typesOrg = await ownerOrg(
      ctx,
      "Frame Types Cap Lab",
      "frame-types-cap-lab",
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i += 1) {
        await c.db.insert("eventTypes", {
          organizationId: typesOrg,
          name: `Frame Type ${String(i).padStart(3, "0")}`,
          slug: `frame-type-${i}`,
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
    const frame = (organizationId: OrgId) =>
      ctx.tMaker.query(api.calendar.booking.getCalendarFrame, {
        organizationId,
      });
    const typesFrame = await frame(typesOrg);
    expect(typesFrame.services).toHaveLength(500);
    expect(typesFrame.truncated).toBe(true);
    expect(typesFrame.resources).toEqual([]);
    const resourcesOrg = await ownerOrg(
      ctx,
      "Frame Resources Cap Lab",
      "frame-resources-cap-lab",
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 500; i += 1) {
        await insertResource(
          c,
          resourcesOrg,
          `Frame Resource ${String(i).padStart(3, "0")}`,
        );
      }
    });
    const resourcesExactFrame = await frame(resourcesOrg);
    expect(resourcesExactFrame.resources).toHaveLength(500);
    expect(resourcesExactFrame.truncated).toBe(false);
    await ctx.t.run((c) =>
      insertResource(c, resourcesOrg, "Frame Resource 500"),
    );
    const resourcesOverflowFrame = await frame(resourcesOrg);
    expect(resourcesOverflowFrame.resources).toHaveLength(500);
    expect(resourcesOverflowFrame.truncated).toBe(true);
    const bookingsOrg = await ownerOrg(
      ctx,
      "Calendar Item Cap Lab",
      "calendar-item-cap-lab",
    );
    const eventTypeId = await insertEventType(ctx, {
      organizationId: bookingsOrg,
      name: "Cap Service",
      slug: "cap-item",
    });
    const bookingId = await insertBooking(ctx, {
      organizationId: bookingsOrg,
      kind: "event",
      eventTypeId,
      participantProfileId: ctx.makerId,
      title: "Cap Booking",
      totalCents: 0,
    });
    const bookingStart = Date.now() + 10 * DAY_MS;
    await ctx.t.run(async (c) => {
      const resourceId = await insertResource(c, bookingsOrg, "Cap Machine", {
        category: "machine",
        type: "printer",
        moderationStatus: "clean",
      });
      for (let i = 0; i < 1_001; i += 1) {
        const startsAt = bookingStart + i * 1_000;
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
    for (const [tab, expectedCount] of [
      ["services", 1],
      ["resources", 1_000],
    ] as const) {
      const res = await ctx.tMaker.query(
        api.calendar.booking.getCalendarBookings,
        {
          organizationId: bookingsOrg,
          startTime: bookingStart - HOUR_MS,
          endTime: bookingStart + 2 * DAY_MS,
          tab,
        },
      );
      expect(res.items).toHaveLength(expectedCount);
      expect(res.truncated).toBe(true);
      expect(res.items[0]).not.toHaveProperty("truncated");
    }
  }, 60_000);
});
