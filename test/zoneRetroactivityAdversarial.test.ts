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
import {
  createOrg,
  HOUR_MS,
  insertBooking,
  insertEventType,
  insertNotification,
} from "./fixtures";
import { setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();
const TEST_TIMEOUT = 45_000;
type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type OrgId = Id<"organizations">;
type NotifId = Id<"notifications">;
type QuietExtra = {
  nextAttemptAt?: number;
  attempts?: number;
  status?: "sent";
};
type QuietSettings = {
  quietHoursEnabled: boolean;
  quietHoursStartMinute: number;
  quietHoursEndMinute: number;
};
type QPart = Partial<QuietSettings>;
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
const QUIET_HOURS: QuietSettings = {
  quietHoursEnabled: true,
  quietHoursStartMinute: 22 * 60,
  quietHoursEndMinute: 7 * 60,
};
const upsertSettings = (ctx: Ctx, org: OrgId, overrides: QPart = {}) =>
  ctx.t.run((c) =>
    upsertNotificationSettingsForOrg(c, {
      organizationId: org,
      actorProfileId: ctx.harleyId,
      reminderOffsetsMinutes: [60],
      ...QUIET_HOURS,
      ...overrides,
    }),
  );
const seedQuiet = (ctx: Ctx, org: OrgId, key: string, extra: QuietExtra = {}) =>
  insertNotification(ctx, {
    organizationId: org,
    fireAt: QUIET_FIRE_AT,
    nextAttemptAt: STRICT_DEFERRED_TO,
    idempotencyKey: key,
    ...extra,
  });
const notificationRow = (ctx: Ctx, id: NotifId) =>
  ctx.t.run((c) => c.db.get("notifications", id));
describe("M3 createEventType zone default", () => {
  test(
    "omitted/empty zone defaults to org zone (NY); explicit zone preserved; invalid rejected",
    async () => {
      const ctx = await setupUsers();
      const org = await createOrg(ctx, "Zone Default Lab");
      await ctx.t.run((c) =>
        c.db.patch("organizations", org, { timeZone: "America/New_York" }),
      );
      const base = {
        organizationId: org,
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
      const zoneOf = async (id: Id<"eventTypes">) =>
        (await ctx.t.run((c) => c.db.get("eventTypes", id)))?.timeZone;
      // Org zone is America/New_York; omitted/empty must default to it.
      for (const args of [
        { slug: "zone-omitted" },
        { slug: "zone-empty", timeZone: "" },
        { slug: "zone-blank", timeZone: "   " },
      ]) {
        expect(await zoneOf((await create(args)).eventTypeId)).toBe(
          "America/New_York",
        );
      }
      // Explicit zone is preserved — never forced to equal the org zone.
      const explicit = await create({
        slug: "zone-explicit",
        timeZone: "Europe/London",
      });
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
      const org = await createOrg(ctx, "Quiet Loosen Lab");
      const otherOrg = await createOrg(ctx, "Quiet Loosen Other");
      await upsertSettings(ctx, org);
      await upsertSettings(ctx, otherOrg);
      const deferredId = await seedQuiet(ctx, org, "quiet-loosen-deferred");
      const retryId = await seedQuiet(ctx, org, "quiet-loosen-retry", {
        nextAttemptAt: STRICT_DEFERRED_TO + HOUR_MS,
        attempts: 1,
      });
      const sentId = await seedQuiet(ctx, org, "quiet-loosen-sent", {
        status: "sent",
        attempts: 1,
      });
      const otherRow = await seedQuiet(ctx, otherOrg, "quiet-loosen-other-org");
      expect(STRICT_DEFERRED_TO).toBeGreaterThan(QUIET_FIRE_AT);
      // Loosen: disable quiet hours entirely.
      await upsertSettings(ctx, org, { quietHoursEnabled: false });
      const nextAt = async (id: NotifId) =>
        (await notificationRow(ctx, id))?.nextAttemptAt;
      // Pulled earlier to the intended fire time — deliverable at/after fireAt.
      expect(await nextAt(deferredId)).toBe(QUIET_FIRE_AT);
      expect(await nextAt(deferredId)).toBeLessThan(STRICT_DEFERRED_TO);
      // Retry-backoff and sent rows are never pulled by a settings change.
      expect(await nextAt(retryId)).toBe(STRICT_DEFERRED_TO + HOUR_MS);
      expect(await nextAt(sentId)).toBe(STRICT_DEFERRED_TO);
      // Another org's deferred row is untouched by this org's change.
      expect(await nextAt(otherRow)).toBe(STRICT_DEFERRED_TO);
    },
    TEST_TIMEOUT,
  );
  test(
    "tightening quiet hours leaves nextAttemptAt unchanged; partial loosening then pulls to the new quiet end",
    async () => {
      const ctx = await setupUsers();
      const org = await createOrg(ctx, "Quiet Tighten Lab");
      await upsertSettings(ctx, org);
      const deferredId = await seedQuiet(ctx, org, "quiet-tighten-deferred");
      // Tighten: quiet end moves 07:00 -> 08:00. The recomputed candidate
      // (08:00) is later, so the row must stay at 07:00.
      await upsertSettings(ctx, org, { quietHoursEndMinute: 8 * 60 });
      expect((await notificationRow(ctx, deferredId))?.nextAttemptAt).toBe(
        STRICT_DEFERRED_TO,
      );
      // Partial loosen: quiet window 22:00-23:45 pulls 23:30 -> 23:45 same day.
      await upsertSettings(ctx, org, { quietHoursEndMinute: 23 * 60 + 45 });
      const afterLoosen = await notificationRow(ctx, deferredId);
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
      const org = await createOrg(ctx, "Quiet Helper Lab");
      await upsertSettings(ctx, org);
      const deferredId = await seedQuiet(ctx, org, "quiet-helper-deferred");
      // Flip settings directly in the table (bypassing the upsert wiring)
      // and drive the bounded helper itself.
      await ctx.t.run(async (c) => {
        const row = await c.db
          .query("notificationSettings")
          .withIndex("by_org", (q) => q.eq("organizationId", org))
          .first();
        if (!row) throw new Error("settings row missing");
        await c.db.patch("notificationSettings", row._id, {
          quietHoursEnabled: false,
        });
      });
      const result = await ctx.t.run((c) =>
        recomputeQuietDeferredNotificationsForOrg(c, { organizationId: org }),
      );
      expect(result).toEqual({
        scanned: 1,
        pulledEarlier: 1,
        truncated: false,
      });
      expect((await notificationRow(ctx, deferredId))?.nextAttemptAt).toBe(
        QUIET_FIRE_AT,
      );
    },
    TEST_TIMEOUT,
  );
});
describe("L8 span-over-midnight today classification", () => {
  test(
    "admin inbox todaySchedule and workshop upcoming include yesterday-starting rows overlapping today, exclude ended/tomorrow rows",
    async () => {
      const ctx = await setupUsers();
      const org = await createOrg(ctx, "Span Lab");
      const bounds = zonedDayBounds("Asia/Manila", Date.now());
      const spanningStart = bounds.startMs - 2 * HOUR_MS;
      const spanningEnd = bounds.startMs + 2 * HOUR_MS;
      const endedStart = bounds.startMs - 5 * HOUR_MS;
      const endedEnd = bounds.startMs - 1 * HOUR_MS;
      const futureStart = bounds.endMs + 1 * HOUR_MS;
      const futureEnd = bounds.endMs + 2 * HOUR_MS;
      const eventTypeId = await insertEventType(ctx.t, {
        organizationId: org,
        name: "Span Workshop",
        slug: "span-workshop",
        description: "Seeded spanning workshop",
        durationMinutes: 240,
        moderationStatus: "clean",
      });
      const occurrences = await ctx.t.run(async (c) => {
        const seriesBase = {
          organizationId: org,
          eventTypeId,
          status: "active" as const,
        };
        const occBase = {
          organizationId: org,
          eventTypeId,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled" as const,
          resourceIds: [],
          materialIds: [],
        };
        const makeOccurrence = async (startsAt: number, endsAt: number) => {
          const eventSeriesId = await c.db.insert("eventSeries", {
            ...seriesBase,
            firstStartTime: startsAt,
            firstEndTime: endsAt,
          });
          return await c.db.insert("occurrences", {
            ...occBase,
            eventSeriesId,
            startsAt,
            endsAt,
          });
        };
        return {
          spanning: await makeOccurrence(spanningStart, spanningEnd),
          ended: await makeOccurrence(endedStart, endedEnd),
          future: await makeOccurrence(futureStart, futureEnd),
        };
      });
      const bookingBase = {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        description: "Seeded spanning booking",
        status: "approved" as const,
        totalPaidCents: 4_000,
      };
      const makeBooking = (
        title: string,
        extra: { occurrenceId?: Id<"occurrences"> } = {},
      ) => insertBooking(ctx.t, { ...bookingBase, title, ...extra });
      const spanningLineBookingId = await makeBooking("Spanning Line Job");
      const endedLineBookingId = await makeBooking("Ended Line Job");
      const tomorrowLineBookingId = await makeBooking("Tomorrow Line Job");
      const spanningOccBookingId = await makeBooking("Spanning Occ Job", {
        occurrenceId: occurrences.spanning,
      });
      const endedOccBookingId = await makeBooking("Ended Occ Job", {
        occurrenceId: occurrences.ended,
      });
      await ctx.t.run(async (c) => {
        const makeLine = (
          bookingId: Id<"bookings">,
          startsAt: number,
          endsAt: number,
        ) =>
          c.db.insert("bookingLines", {
            organizationId: org,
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
        await makeLine(
          spanningLineBookingId,
          bounds.startMs - 1 * HOUR_MS,
          bounds.startMs + 1 * HOUR_MS,
        );
        await makeLine(endedLineBookingId, endedStart, endedEnd);
        await makeLine(tomorrowLineBookingId, futureStart, futureEnd);
      });
      // --- Admin inbox todaySchedule (24h lookback + overlap filter) ---
      const inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
        organizationId: org,
      });
      const todayIds = inbox.todaySchedule.items.map((row) => row.bookingId);
      expect(todayIds).toContain(spanningLineBookingId);
      expect(todayIds).toContain(spanningOccBookingId);
      expect(todayIds).not.toContain(endedLineBookingId);
      expect(todayIds).not.toContain(endedOccBookingId);
      expect(todayIds).not.toContain(tomorrowLineBookingId);
      const itemFor = (bookingId: Id<"bookings">) =>
        inbox.todaySchedule.items.find((row) => row.bookingId === bookingId);
      const spanningLineItem = itemFor(spanningLineBookingId);
      expect(spanningLineItem?.startsAt).toBe(bounds.startMs - 1 * HOUR_MS);
      expect(spanningLineItem?.endsAt).toBe(bounds.startMs + 1 * HOUR_MS);
      const spanningOccItem = itemFor(spanningOccBookingId);
      expect(spanningOccItem?.startsAt).toBe(spanningStart);
      expect(spanningOccItem?.endsAt).toBe(spanningEnd);
      // --- Workshop classification ---
      const listWorkshops = (args: { status?: "all" | "past" } = {}) =>
        ctx.tMaker.query(api.events.workshopEvents.listWorkshopEvents, {
          organizationId: org,
          ...args,
        });
      const all = await listWorkshops({ status: "all" });
      const allUpcoming = all.upcoming.map((row) => row.sessionId);
      const allPast = all.past.map((row) => row.sessionId);
      // Still-running (started yesterday, ends today) counts as upcoming.
      expect(allUpcoming).toContain(occurrences.spanning);
      expect(allUpcoming).toContain(occurrences.future);
      expect(allPast).toContain(occurrences.ended);
      expect(allPast).not.toContain(occurrences.spanning);
      expect(allUpcoming).not.toContain(occurrences.ended);
      // Default (upcoming-only) mode surfaces the spanning row via the
      // lookback scan, with an empty past bucket.
      const upcomingOnly = await listWorkshops();
      expect(upcomingOnly.upcoming.map((row) => row.sessionId)).toContain(
        occurrences.spanning,
      );
      expect(upcomingOnly.past).toEqual([]);
      // Past-only mode excludes the still-running row entirely.
      const pastOnly = await listWorkshops({ status: "past" });
      expect(pastOnly.past.map((row) => row.sessionId)).toEqual([
        occurrences.ended,
      ]);
      expect(pastOnly.upcoming).toEqual([]);
    },
    TEST_TIMEOUT,
  );
});
