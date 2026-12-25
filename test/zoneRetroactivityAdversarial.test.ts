// Adversarial coverage for the zone-source decision (M3), quiet-hours
// retroactivity (L7), and span-over-midnight today classification (L8):
// - createEventType defaults an omitted/empty zone from the org zone
//   (explicit zones preserved, invalid zones still rejected);
// - loosening quiet hours pulls deferred pending notifications earlier,
//   tightening leaves them unchanged, retry/sent/other-org rows untouched;
// - staff inbox today schedule and workshop upcoming/past classification
//   include occurrences/lines that started yesterday but overlap today.
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { createEventType } from "../convex/events/service/eventTypes";
import { recomputeQuietDeferredNotificationsForOrg } from "../convex/notify/service/queue";
import { upsertNotificationSettingsForOrg } from "../convex/notify/service/settings";
import {
  applyQuietHoursZoned,
  wallTimeToEpoch,
  zonedDayBounds,
} from "../shared/zonedTime";
import { setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const TEST_TIMEOUT = 45_000;

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function createOrg(
  ctx: Ctx,
  name: string,
  timeZone?: string,
): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name, ...(timeZone !== undefined ? { timeZone } : {}) },
  );
  return created.organizationId as Id<"organizations">;
}

async function insertNotification(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    status?: "pending" | "sent";
    fireAt: number;
    nextAttemptAt: number;
    attempts?: number;
    idempotencyKey: string;
  },
): Promise<Id<"notifications">> {
  return await ctx.t.run((c) =>
    c.db.insert("notifications", {
      organizationId: args.organizationId,
      recipientProfileId: ctx.harleyId,
      channel: "inApp",
      templateKey: "booking.created",
      eventType: "booking.created",
      subject: "Subject",
      body: "Body",
      payload: "{}",
      status: args.status ?? "pending",
      idempotencyKey: args.idempotencyKey,
      fireAt: args.fireAt,
      nextAttemptAt: args.nextAttemptAt,
      attempts: args.attempts ?? 0,
    }),
  );
}

// 2027-01-15 23:30 in Asia/Manila — inside a 22:00-07:00 quiet window.
const QUIET_FIRE_AT = wallTimeToEpoch(
  { year: 2027, month: 1, day: 15, hour: 23, minute: 30, second: 0 },
  "Asia/Manila",
  { onGap: "shift-forward" },
).epochMs;
const STRICT_DEFERRED_TO = applyQuietHoursZoned(QUIET_FIRE_AT, {
  startMinuteOfDay: 22 * 60,
  endMinuteOfDay: 7 * 60,
  timeZone: "Asia/Manila",
});

async function upsertSettings(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  settings: {
    quietHoursEnabled: boolean;
    quietHoursStartMinute: number;
    quietHoursEndMinute: number;
  },
) {
  return await ctx.t.run((c) =>
    upsertNotificationSettingsForOrg(c, {
      organizationId,
      actorProfileId: ctx.harleyId,
      reminderOffsetsMinutes: [60],
      ...settings,
    }),
  );
}

describe("M3 createEventType zone default", () => {
  test(
    "omitted/empty zone defaults to org zone (NY); explicit zone preserved; invalid rejected",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(
        ctx,
        "Zone Default Lab",
        "America/New_York",
      );
      const base = {
        organizationId,
        actorProfileId: ctx.makerId,
        actorIsPlatformAdmin: false,
        description: "zone test",
        durationMinutes: 60,
        capacity: 5,
      };
      const create = (args: { slug: string; timeZone?: string }) =>
        ctx.t.run((c) =>
          createEventType(c, {
            ...base,
            name: args.slug,
            slug: args.slug,
            ...(args.timeZone !== undefined ? { timeZone: args.timeZone } : {}),
          }),
        );

      const omitted = await create({ slug: "zone-omitted" });
      const empty = await create({ slug: "zone-empty", timeZone: "" });
      const blank = await create({ slug: "zone-blank", timeZone: "   " });
      const explicit = await create({
        slug: "zone-explicit",
        timeZone: "Europe/London",
      });
      const zoneOf = async (id: Id<"eventTypes">) =>
        await ctx.t.run(
          async (c) => (await c.db.get("eventTypes", id))?.timeZone,
        );

      // Org zone is America/New_York; omitted/empty must default to it.
      expect(await zoneOf(omitted.eventTypeId)).toBe("America/New_York");
      expect(await zoneOf(empty.eventTypeId)).toBe("America/New_York");
      expect(await zoneOf(blank.eventTypeId)).toBe("America/New_York");
      // Explicit zone is preserved — never forced to equal the org zone.
      expect(await zoneOf(explicit.eventTypeId)).toBe("Europe/London");

      await expect(
        create({ slug: "zone-invalid", timeZone: "Not/AZone" }),
      ).rejects.toThrow(/Invalid IANA time zone/);
    },
    TEST_TIMEOUT,
  );
});

describe("L7 quiet-hours retroactivity", () => {
  test(
    "loosening quiet hours pulls a deferred pending notification earlier (deliverable at fireAt); retry/sent/other-org rows untouched",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(
        ctx,
        "Quiet Loosen Lab",
        "Asia/Manila",
      );
      const otherOrgId = await createOrg(
        ctx,
        "Quiet Loosen Other",
        "Asia/Manila",
      );
      await upsertSettings(ctx, organizationId, {
        quietHoursEnabled: true,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
      });
      await upsertSettings(ctx, otherOrgId, {
        quietHoursEnabled: true,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
      });

      const deferredId = await insertNotification(ctx, {
        organizationId,
        fireAt: QUIET_FIRE_AT,
        nextAttemptAt: STRICT_DEFERRED_TO,
        idempotencyKey: "quiet-loosen-deferred",
      });
      const retryId = await insertNotification(ctx, {
        organizationId,
        fireAt: QUIET_FIRE_AT,
        nextAttemptAt: STRICT_DEFERRED_TO + HOUR,
        attempts: 1,
        idempotencyKey: "quiet-loosen-retry",
      });
      const sentId = await insertNotification(ctx, {
        organizationId,
        status: "sent",
        fireAt: QUIET_FIRE_AT,
        nextAttemptAt: STRICT_DEFERRED_TO,
        attempts: 1,
        idempotencyKey: "quiet-loosen-sent",
      });
      const otherOrgIdRow = await insertNotification(ctx, {
        organizationId: otherOrgId,
        fireAt: QUIET_FIRE_AT,
        nextAttemptAt: STRICT_DEFERRED_TO,
        idempotencyKey: "quiet-loosen-other-org",
      });
      expect(STRICT_DEFERRED_TO).toBeGreaterThan(QUIET_FIRE_AT);

      // Loosen: disable quiet hours entirely.
      await upsertSettings(ctx, organizationId, {
        quietHoursEnabled: false,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
      });

      const rowOf = async (id: Id<"notifications">) =>
        await ctx.t.run((c) => c.db.get("notifications", id));
      const deferred = await rowOf(deferredId);
      // Pulled earlier to the intended fire time — deliverable as soon as
      // the delivery worker runs at/after fireAt.
      expect(deferred?.nextAttemptAt).toBe(QUIET_FIRE_AT);
      expect(deferred?.nextAttemptAt).toBeLessThan(STRICT_DEFERRED_TO);
      // Retry-backoff and sent rows are never pulled by a settings change.
      expect((await rowOf(retryId))?.nextAttemptAt).toBe(
        STRICT_DEFERRED_TO + HOUR,
      );
      expect((await rowOf(sentId))?.nextAttemptAt).toBe(STRICT_DEFERRED_TO);
      // Another org's deferred row is untouched by this org's change.
      expect((await rowOf(otherOrgIdRow))?.nextAttemptAt).toBe(
        STRICT_DEFERRED_TO,
      );
    },
    TEST_TIMEOUT,
  );

  test(
    "tightening quiet hours leaves nextAttemptAt unchanged; partial loosening then pulls to the new quiet end",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(
        ctx,
        "Quiet Tighten Lab",
        "Asia/Manila",
      );
      await upsertSettings(ctx, organizationId, {
        quietHoursEnabled: true,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
      });
      const deferredId = await insertNotification(ctx, {
        organizationId,
        fireAt: QUIET_FIRE_AT,
        nextAttemptAt: STRICT_DEFERRED_TO,
        idempotencyKey: "quiet-tighten-deferred",
      });

      // Tighten: quiet end moves 07:00 -> 08:00. The recomputed candidate
      // (08:00) is later, so the row must stay at 07:00; the delivery
      // worker's recheck will defer again when it reaches 07:00.
      await upsertSettings(ctx, organizationId, {
        quietHoursEnabled: true,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 8 * 60,
      });
      const afterTighten = await ctx.t.run((c) =>
        c.db.get("notifications", deferredId),
      );
      expect(afterTighten?.nextAttemptAt).toBe(STRICT_DEFERRED_TO);

      // Partial loosen: quiet window 22:00-23:45 pulls 23:30 -> 23:45 same day.
      await upsertSettings(ctx, organizationId, {
        quietHoursEnabled: true,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 23 * 60 + 45,
      });
      const afterLoosen = await ctx.t.run((c) =>
        c.db.get("notifications", deferredId),
      );
      const expected = applyQuietHoursZoned(QUIET_FIRE_AT, {
        startMinuteOfDay: 22 * 60,
        endMinuteOfDay: 23 * 60 + 45,
        timeZone: "Asia/Manila",
      });
      expect(expected).toBeGreaterThan(QUIET_FIRE_AT);
      expect(expected).toBeLessThan(STRICT_DEFERRED_TO);
      expect(afterLoosen?.nextAttemptAt).toBe(expected);
    },
    TEST_TIMEOUT,
  );

  test(
    "recomputeQuietDeferredNotificationsForOrg helper reports scanned/pulled counts",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(
        ctx,
        "Quiet Helper Lab",
        "Asia/Manila",
      );
      await upsertSettings(ctx, organizationId, {
        quietHoursEnabled: true,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
      });
      const deferredId = await insertNotification(ctx, {
        organizationId,
        fireAt: QUIET_FIRE_AT,
        nextAttemptAt: STRICT_DEFERRED_TO,
        idempotencyKey: "quiet-helper-deferred",
      });
      // Flip settings directly in the table (bypassing the upsert wiring)
      // and drive the bounded helper itself.
      await ctx.t.run(async (c) => {
        const row = await c.db
          .query("notificationSettings")
          .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
          .first();
        if (!row) throw new Error("settings row missing");
        await c.db.patch("notificationSettings", row._id, {
          quietHoursEnabled: false,
        });
      });
      const result = await ctx.t.run((c) =>
        recomputeQuietDeferredNotificationsForOrg(c, { organizationId }),
      );
      expect(result).toEqual({
        scanned: 1,
        pulledEarlier: 1,
        truncated: false,
      });
      const row = await ctx.t.run((c) => c.db.get("notifications", deferredId));
      expect(row?.nextAttemptAt).toBe(QUIET_FIRE_AT);
    },
    TEST_TIMEOUT,
  );
});

describe("L8 span-over-midnight today classification", () => {
  test(
    "admin inbox todaySchedule and workshop upcoming include yesterday-starting rows overlapping today, exclude ended/tomorrow rows",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Span Lab", "Asia/Manila");
      const bounds = zonedDayBounds("Asia/Manila", Date.now());
      const spanningStart = bounds.startMs - 2 * HOUR;
      const spanningEnd = bounds.startMs + 2 * HOUR;
      const endedStart = bounds.startMs - 5 * HOUR;
      const endedEnd = bounds.startMs - 1 * HOUR;
      const futureStart = bounds.endMs + 1 * HOUR;
      const futureEnd = bounds.endMs + 2 * HOUR;

      const seeded = await ctx.t.run(async (c) => {
        const eventTypeId = await c.db.insert("eventTypes", {
          organizationId,
          name: "Span Workshop",
          slug: "span-workshop",
          description: "Seeded spanning workshop",
          timeZone: "Asia/Manila",
          durationMinutes: 240,
          capacity: 5,
          visibility: "public",
          status: "active",
          moderationStatus: "clean",
        });
        const makeOccurrence = async (
          startsAt: number,
          endsAt: number,
        ): Promise<Id<"occurrences">> => {
          const eventSeriesId = await c.db.insert("eventSeries", {
            organizationId,
            eventTypeId,
            firstStartTime: startsAt,
            firstEndTime: endsAt,
            status: "active",
          });
          return await c.db.insert("occurrences", {
            organizationId,
            eventSeriesId,
            eventTypeId,
            startsAt,
            endsAt,
            capacity: 5,
            registeredCount: 0,
            status: "scheduled",
            resourceIds: [],
            materialIds: [],
          });
        };
        const spanningOccurrenceId = await makeOccurrence(
          spanningStart,
          spanningEnd,
        );
        const endedOccurrenceId = await makeOccurrence(endedStart, endedEnd);
        const futureOccurrenceId = await makeOccurrence(futureStart, futureEnd);

        const makeBooking = async (
          title: string,
          extra: { occurrenceId?: Id<"occurrences"> } = {},
        ): Promise<Id<"bookings">> =>
          await c.db.insert("bookings", {
            organizationId,
            kind: "service_job",
            participantProfileId: ctx.harleyId,
            title,
            description: "Seeded spanning booking",
            notes: "",
            status: "approved",
            totalCents: 10_000,
            totalPaidCents: 4_000,
            stockAllocated: false,
            ...extra,
          });
        const makeLine = async (
          bookingId: Id<"bookings">,
          startsAt: number,
          endsAt: number,
        ) =>
          await c.db.insert("bookingLines", {
            organizationId,
            bookingId,
            itemId: "laser",
            description: "Laser time",
            startsAt,
            endsAt,
            quantity: 60,
            setupFeeCents: 0,
            timeCostCents: 10_000,
            materialCostCents: 0,
            lineTotalCents: 10_000,
            rateCents: 10_000,
            unitName: "minute",
            durationMinutes: 60,
          });

        const spanningLineBookingId = await makeBooking("Spanning Line Job");
        await makeLine(
          spanningLineBookingId,
          bounds.startMs - 1 * HOUR,
          bounds.startMs + 1 * HOUR,
        );
        const endedLineBookingId = await makeBooking("Ended Line Job");
        await makeLine(endedLineBookingId, endedStart, endedEnd);
        const tomorrowLineBookingId = await makeBooking("Tomorrow Line Job");
        await makeLine(tomorrowLineBookingId, futureStart, futureEnd);
        const spanningOccBookingId = await makeBooking("Spanning Occ Job", {
          occurrenceId: spanningOccurrenceId,
        });
        const endedOccBookingId = await makeBooking("Ended Occ Job", {
          occurrenceId: endedOccurrenceId,
        });
        return {
          spanningOccurrenceId,
          endedOccurrenceId,
          futureOccurrenceId,
          spanningLineBookingId,
          endedLineBookingId,
          tomorrowLineBookingId,
          spanningOccBookingId,
          endedOccBookingId,
        };
      });

      // --- Admin inbox todaySchedule (24h lookback + overlap filter) ---
      const inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
        organizationId,
      });
      const todayIds = inbox.todaySchedule.items.map((row) => row.bookingId);
      expect(todayIds).toContain(seeded.spanningLineBookingId);
      expect(todayIds).toContain(seeded.spanningOccBookingId);
      expect(todayIds).not.toContain(seeded.endedLineBookingId);
      expect(todayIds).not.toContain(seeded.endedOccBookingId);
      expect(todayIds).not.toContain(seeded.tomorrowLineBookingId);
      const spanningLineItem = inbox.todaySchedule.items.find(
        (row) => row.bookingId === seeded.spanningLineBookingId,
      );
      expect(spanningLineItem?.startsAt).toBe(bounds.startMs - 1 * HOUR);
      expect(spanningLineItem?.endsAt).toBe(bounds.startMs + 1 * HOUR);
      const spanningOccItem = inbox.todaySchedule.items.find(
        (row) => row.bookingId === seeded.spanningOccBookingId,
      );
      expect(spanningOccItem?.startsAt).toBe(spanningStart);
      expect(spanningOccItem?.endsAt).toBe(spanningEnd);

      // --- Workshop classification ---
      const all = await ctx.tMaker.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId, status: "all" },
      );
      const allUpcoming = all.upcoming.map((row) => row.sessionId);
      const allPast = all.past.map((row) => row.sessionId);
      // Still-running (started yesterday, ends today) counts as upcoming.
      expect(allUpcoming).toContain(seeded.spanningOccurrenceId);
      expect(allUpcoming).toContain(seeded.futureOccurrenceId);
      expect(allPast).toContain(seeded.endedOccurrenceId);
      expect(allPast).not.toContain(seeded.spanningOccurrenceId);
      expect(allUpcoming).not.toContain(seeded.endedOccurrenceId);

      // Default (upcoming-only) mode surfaces the spanning row via the
      // lookback scan, with an empty past bucket.
      const upcomingOnly = await ctx.tMaker.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId },
      );
      expect(upcomingOnly.upcoming.map((row) => row.sessionId)).toContain(
        seeded.spanningOccurrenceId,
      );
      expect(upcomingOnly.past).toEqual([]);

      // Past-only mode excludes the still-running row entirely.
      const pastOnly = await ctx.tMaker.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId, status: "past" },
      );
      expect(pastOnly.past.map((row) => row.sessionId)).toEqual([
        seeded.endedOccurrenceId,
      ]);
      expect(pastOnly.upcoming).toEqual([]);
    },
    TEST_TIMEOUT,
  );
});
