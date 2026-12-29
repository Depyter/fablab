import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { setupUsers } from "./helper";

const HOUR = 3_600_000;
const DAY = 86_400_000;

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function insertOrg(
  t: Ctx["t"],
  name: string,
  slug: string,
): Promise<Id<"organizations">> {
  return await t.run((c) =>
    c.db.insert("organizations", {
      name,
      slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    }),
  );
}

describe("export and iCal cap boundaries", () => {
  test("iCal feed enforces event-type scan cap and 1000-VEVENT truncation cap", async () => {
    const ctx = await setupUsers();
    const typeCapOrg = await insertOrg(ctx.t, "Ical Type Cap", "ical-type-cap");
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 501; index += 1) {
        await c.db.insert("eventTypes", {
          organizationId: typeCapOrg,
          name: `Ical Cap ${index}`,
          slug: `ical-cap-${index}`,
          description: "cap",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "public",
          status: "active",
          moderationStatus: "clean",
        });
      }
    });
    const typeCapFeed = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "ical-type-cap" },
    );
    expect(typeCapFeed.filename).toBe("ical-type-cap.ics");
    expect(typeCapFeed.truncated).toBe(true);
    expect(typeCapFeed.ics.match(/BEGIN:VEVENT/g)).toBeNull();

    const occOrg = await insertOrg(ctx.t, "Ical Occ Cap", "ical-occ-cap");
    const { eventTypeId, seriesId } = await ctx.t.run(async (c) => {
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: occOrg,
        name: "Ical Cap Event",
        slug: "cap-event",
        description: "cap",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      const first = Date.now() + DAY;
      const seriesId = await c.db.insert("eventSeries", {
        organizationId: occOrg,
        eventTypeId,
        firstStartTime: first,
        firstEndTime: first + HOUR,
        mode: "single",
        status: "active",
      });
      const base = first;
      for (let index = 0; index < 1005; index += 1) {
        const startsAt = base + index * 1000;
        await c.db.insert("occurrences", {
          organizationId: occOrg,
          eventSeriesId: seriesId,
          eventTypeId,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      }
      return { eventTypeId, seriesId };
    });
    expect(eventTypeId).toBeTruthy();
    expect(seriesId).toBeTruthy();

    const orgFeed = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "ical-occ-cap" },
    );
    expect(orgFeed.filename).toBe("ical-occ-cap.ics");
    expect(orgFeed.truncated).toBe(true);
    expect(orgFeed.ics.match(/BEGIN:VEVENT/g)).toHaveLength(1000);

    const singleFeed = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "ical-occ-cap", eventTypeSlug: "cap-event" },
    );
    expect(singleFeed.filename).toBe("ical-occ-cap-cap-event.ics");
    expect(singleFeed.truncated).toBe(true);
    expect(singleFeed.ics.match(/BEGIN:VEVENT/g)).toHaveLength(1000);
  }, 30_000);

  test("CSV exports allow exactly 5000 rows and fail closed at 5001 rows", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Export Cap Lab", "export-cap-lab");
    await ctx.t.run((c) =>
      c.db.insert("memberships", {
        organizationId: org,
        userProfileId: ctx.makerId,
        role: "owner",
        status: "active",
      }),
    );

    const firstBookingId = await ctx.t.run(async (c) => {
      const firstId = await c.db.insert("bookings", {
        organizationId: org,
        kind: "event",
        participantProfileId: ctx.harleyId,
        title: "Seed Booking",
        description: "",
        notes: "",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
      });
      for (let index = 1; index < 5000; index += 1) {
        await c.db.insert("bookings", {
          organizationId: org,
          kind: "event",
          participantProfileId: ctx.harleyId,
          title: `Booking ${index}`,
          description: "",
          notes: "",
          status: "pending",
          totalCents: index,
          totalPaidCents: 0,
          stockAllocated: false,
        });
      }
      return firstId;
    });

    const bookingsAtCap = await ctx.tMaker.query(
      api.reporting.exports.exportBookingsCsv,
      { organizationId: org },
    );
    expect(bookingsAtCap.filename).toBe(`bookings-${org}.csv`);
    expect(bookingsAtCap.csv.endsWith("\r\n")).toBe(true);
    expect(bookingsAtCap.csv.trimEnd().split("\r\n")).toHaveLength(5001);

    await ctx.t.run((c) =>
      c.db.insert("bookings", {
        organizationId: org,
        kind: "event",
        participantProfileId: ctx.harleyId,
        title: "Over Cap Booking",
        description: "",
        notes: "",
        status: "pending",
        totalCents: 1,
        totalPaidCents: 0,
        stockAllocated: false,
      }),
    );
    await expect(
      ctx.tMaker.query(api.reporting.exports.exportBookingsCsv, {
        organizationId: org,
      }),
    ).rejects.toThrow(/Booking export exceeds the maximum of 5000 rows/);

    await ctx.t.run(async (c) => {
      for (let index = 0; index < 5000; index += 1) {
        await c.db.insert("payments", {
          organizationId: org,
          bookingId: firstBookingId,
          kind: "payment",
          amountCents: index,
          mode: "cash",
          reference: `pay-${index}`,
          status: "recorded",
          recordedBy: ctx.makerId,
          proofFileIds: [],
        });
      }
    });
    const paymentsAtCap = await ctx.tMaker.query(
      api.reporting.exports.exportPaymentsCsv,
      { organizationId: org },
    );
    expect(paymentsAtCap.filename).toBe(`payments-${org}.csv`);
    expect(paymentsAtCap.csv.endsWith("\r\n")).toBe(true);
    expect(paymentsAtCap.csv.trimEnd().split("\r\n")).toHaveLength(5001);

    await ctx.t.run((c) =>
      c.db.insert("payments", {
        organizationId: org,
        bookingId: firstBookingId,
        kind: "payment",
        amountCents: 1,
        mode: "cash",
        reference: "over-cap",
        status: "recorded",
        recordedBy: ctx.makerId,
        proofFileIds: [],
      }),
    );
    await expect(
      ctx.tMaker.query(api.reporting.exports.exportPaymentsCsv, {
        organizationId: org,
      }),
    ).rejects.toThrow(/Payment export exceeds the maximum of 5000 rows/);
  }, 90_000);
});
