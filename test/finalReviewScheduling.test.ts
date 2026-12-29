import { describe, expect, test } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { ActionCtx } from "../convex/_generated/server";
import { MAX_DATE_MS } from "../convex/lib/invariants";
import type { ResendComponentAdapter } from "../convex/lib/providers/resend";
import {
  deliverDueNotifications,
  enqueueNotification,
  resolveSafeWakeAt,
} from "../convex/notify/service/queue";
import {
  dispatchDueReminders,
  hasDueReminders,
  scheduleReminders,
} from "../convex/notify/service/reminders";
import {
  continueQuietDeferredRecompute,
  upsertNotificationSettingsForOrg,
} from "../convex/notify/service/settings";
import { processDomainEventsService } from "../convex/outbox/service/outbox";
import { sweepDueQueues } from "../convex/reconciliation/service";
import {
  claimDueWebhookDeliveries,
  dispatchDueWebhookDeliveries,
  recordWebhookDeliveryResult,
} from "../convex/webhooks/service/delivery";
import {
  applyQuietHoursZoned,
  wallPartsAt,
  wallTimeToEpoch,
} from "../shared/zonedTime";
import { flushScheduledFunctions, setupUsers, withFakeClock } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type SchedulerLike = NonNullable<
  Parameters<typeof enqueueNotification>[0]["scheduler"]
>;

const HOUR_MS = 3_600_000;

function makeSchedulerSpy() {
  const runAt: Array<{ ts: number; fn: unknown }> = [];
  const runAfter: Array<{ delay: number; fn: unknown; args?: unknown }> = [];
  const scheduler = {
    runAt: async (ts: number, fn: unknown) => {
      runAt.push({ ts, fn });
      return "sched_at" as Id<"_scheduled_functions">;
    },
    runAfter: async (delay: number, fn: unknown, args?: unknown) => {
      runAfter.push({ delay, fn, args });
      return "sched_after" as Id<"_scheduled_functions">;
    },
    cancel: async () => undefined,
  } as unknown as SchedulerLike;
  return { scheduler, runAt, runAfter };
}

async function withActionScheduler<T>(
  ctx: Ctx,
  spy: ReturnType<typeof makeSchedulerSpy>,
  fn: (actionCtx: ActionCtx) => Promise<T>,
): Promise<T> {
  return await ctx.t.action(async (actionCtx) => {
    const withScheduler = {
      ...actionCtx,
      scheduler: spy.scheduler,
    } as unknown as ActionCtx;
    return await fn(withScheduler);
  });
}

async function createOrgFixture(
  ctx: Ctx,
  name: string,
  timeZone = "Asia/Manila",
): Promise<Id<"organizations">> {
  return await ctx.t.run(async (c) => {
    const organizationId = await c.db.insert("organizations", {
      name,
      slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      timeZone,
      currency: "PHP",
      status: "active",
    });
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: ctx.makerId,
      role: "owner",
      status: "active",
    });
    return organizationId;
  });
}

function failingTransientResend(): ResendComponentAdapter {
  return {
    sender: {
      sendEmail: async () => {
        throw Object.assign(new Error("upstream unavailable"), {
          status: 503,
        });
      },
    },
    statusReader: { status: async () => null },
  };
}

function quietTimes(anchorMs: number): {
  quietAt: number;
  quietEnd: number;
  secondAt: number;
} {
  const today = wallPartsAt(anchorMs, "Asia/Manila");
  const quietAt = wallTimeToEpoch(
    {
      year: today.year,
      month: today.month,
      day: today.day,
      hour: 23,
      minute: 30,
      second: 0,
    },
    "Asia/Manila",
    { onGap: "shift-forward" },
  ).epochMs;
  const quietEnd = applyQuietHoursZoned(quietAt, {
    startMinuteOfDay: 22 * 60,
    endMinuteOfDay: 7 * 60,
    timeZone: "Asia/Manila",
  });
  return { quietAt, quietEnd, secondAt: quietAt + 30 * 60_000 };
}

async function insertPendingNotification(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    fireAt: number;
    nextAttemptAt: number;
    idempotencyKey: string;
    attempts?: number;
    channel?: "email" | "inApp";
  },
): Promise<Id<"notifications">> {
  return await ctx.t.run((c) =>
    c.db.insert("notifications", {
      organizationId: args.organizationId,
      recipientProfileId: ctx.makerId,
      channel: args.channel ?? "email",
      templateKey: "booking.created",
      eventType: "booking.created",
      subject: "Subject",
      body: "Body",
      payload: "{}",
      status: "pending",
      idempotencyKey: args.idempotencyKey,
      fireAt: args.fireAt,
      nextAttemptAt: args.nextAttemptAt,
      attempts: args.attempts ?? 0,
    }),
  );
}

async function insertWebhookFixture(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  revision: number,
): Promise<Id<"webhookEndpoints">> {
  return await ctx.t.run((c) =>
    c.db.insert("webhookEndpoints", {
      organizationId,
      url: "https://example.org/final-review-hook",
      secret: "final-review-webhook-secret-0123456789abcdef",
      active: true,
      events: ["booking.created"],
      revision,
    }),
  );
}

async function seedWebhookDelivery(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    endpointId: Id<"webhookEndpoints">;
    eventId: string;
    nextAttemptAt: number;
    revision?: number;
    leaseUntil?: number;
  },
): Promise<Id<"webhookDeliveries">> {
  return await ctx.t.run((c) =>
    c.db.insert("webhookDeliveries", {
      organizationId: args.organizationId,
      endpointId: args.endpointId,
      eventId: args.eventId,
      eventType: "booking.created",
      payload: "{}",
      status: "pending",
      attempts: 0,
      nextAttemptAt: args.nextAttemptAt,
      ...(args.revision !== undefined ? { revision: args.revision } : {}),
      ...(args.leaseUntil !== undefined ? { leaseUntil: args.leaseUntil } : {}),
    }),
  );
}

describe("final review scheduling regressions", () => {
  test("P2: legacy domain events with undefined nextAttemptAt are selected per lane without duplicates", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 60_000;
    const { missingIds, dueCount } = await ctx.t.run(async (c) => {
      const missingIds: Array<Id<"domainEvents">> = [];
      const lanes = ["state", "effect", undefined] as const;
      for (const lane of lanes) {
        const laneFields = lane === undefined ? {} : { lane };
        // Legacy/partial rows with the optional field entirely absent.
        missingIds.push(
          await c.db.insert("domainEvents", {
            aggregateType: "occurrence",
            aggregateId: `missing-${lane ?? "legacy"}`,
            eventType: "occurrence.cancelled",
            payload: "{}",
            consumedAt: 0,
            attempts: 0,
            sequence: 1,
            ...laneFields,
          }),
        );
        for (let index = 0; index < 2; index++) {
          await c.db.insert("domainEvents", {
            aggregateType: "occurrence",
            aggregateId: `retry-${lane ?? "legacy"}-${index}`,
            eventType: "occurrence.cancelled",
            payload: "{}",
            consumedAt: 0,
            attempts: 1,
            nextAttemptAt: now - 1_000,
            sequence: 1,
            ...laneFields,
          });
          await c.db.insert("domainEvents", {
            aggregateType: "occurrence",
            aggregateId: `fresh-${lane ?? "legacy"}-${index}`,
            eventType: "occurrence.cancelled",
            payload: "{}",
            consumedAt: 0,
            attempts: 0,
            nextAttemptAt: 0,
            sequence: 1,
            ...laneFields,
          });
        }
      }
      return {
        missingIds,
        dueCount: await c.db
          .query("domainEvents")
          .withIndex("by_due", (q) =>
            q.eq("consumedAt", 0).lte("nextAttemptAt", now),
          )
          .take(200),
      };
    });
    expect(dueCount.length).toBeGreaterThan(0);

    const dueIds: Array<Id<"domainEvents">> = await ctx.t.query(
      internal.bookings.outbox.listDueDomainEventIds,
      { limit: 6, now },
    );
    expect(dueIds).toHaveLength(6);
    expect(new Set(dueIds).size).toBe(6);
    for (const id of missingIds) {
      expect(dueIds).toContain(id);
    }
    const counted: number = await ctx.t.query(
      internal.bookings.outbox.countDueDomainEvents,
      { now },
    );
    expect(counted).toBeGreaterThanOrEqual(dueIds.length);
  });

  test("P2: quiet-hours enqueue preserves original fire time, disable pulls earlier and schedules earliest wake across toggles", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgFixture(
      ctx,
      "Final Review Quiet Lab",
      "Asia/Manila",
    );
    const fakeNow = Date.now();
    await withFakeClock(fakeNow, async () => {
      const { quietAt, quietEnd, secondAt } = quietTimes(fakeNow);
      expect(secondAt).toBeLessThan(quietEnd);
      const spy = makeSchedulerSpy();
      await ctx.t.run((c) =>
        upsertNotificationSettingsForOrg(
          { db: c.db, scheduler: spy.scheduler },
          {
            organizationId,
            actorProfileId: ctx.makerId,
            quietHoursEnabled: true,
            quietHoursStartMinute: 22 * 60,
            quietHoursEndMinute: 7 * 60,
            reminderOffsetsMinutes: [60],
          },
        ),
      );
      spy.runAt.length = 0;
      spy.runAfter.length = 0;

      const { firstId, secondId } = await ctx.t.run(async (c) => {
        const withScheduler = {
          db: c.db,
          scheduler: spy.scheduler,
        };
        const first = await enqueueNotification(withScheduler, {
          organizationId,
          recipientProfileId: ctx.makerId,
          channel: "inApp",
          templateKey: "booking.created",
          eventType: "booking.created",
          payload: {
            bookingTitle: "Quiet first",
            participantName: "Maker",
            totalCents: 0,
          },
          idempotencyKey: "final-review-quiet-first",
          now: quietAt,
        });
        const second = await enqueueNotification(withScheduler, {
          organizationId,
          recipientProfileId: ctx.makerId,
          channel: "inApp",
          templateKey: "booking.created",
          eventType: "booking.created",
          payload: {
            bookingTitle: "Quiet second",
            participantName: "Maker",
            totalCents: 0,
          },
          idempotencyKey: "final-review-quiet-second",
          now: secondAt,
        });
        return {
          firstId: first.notificationId,
          secondId: second.notificationId,
        };
      });
      const rowsBefore = await ctx.t.run(async (c) => ({
        first: await c.db.get("notifications", firstId),
        second: await c.db.get("notifications", secondId),
      }));
      expect(rowsBefore.first?.nextAttemptAt).toBe(quietEnd);
      expect(rowsBefore.second?.nextAttemptAt).toBe(quietEnd);
      // Existing contract keeps fireAt at the effective deferred time.
      expect(rowsBefore.first?.fireAt).toBe(quietEnd);
      spy.runAt.length = 0;
      spy.runAfter.length = 0;

      // Disabling pulls both rows to their original requested times and
      // schedules the earliest newly-pulled wake.
      await ctx.t.run((c) =>
        upsertNotificationSettingsForOrg(
          { db: c.db, scheduler: spy.scheduler },
          {
            organizationId,
            actorProfileId: ctx.makerId,
            quietHoursEnabled: false,
            quietHoursStartMinute: 22 * 60,
            quietHoursEndMinute: 7 * 60,
            reminderOffsetsMinutes: [60],
          },
        ),
      );
      const rowsDisabled = await ctx.t.run(async (c) => ({
        first: await c.db.get("notifications", firstId),
        second: await c.db.get("notifications", secondId),
      }));
      expect(rowsDisabled.first?.nextAttemptAt).toBe(quietAt);
      expect(rowsDisabled.second?.nextAttemptAt).toBe(secondAt);
      const expectedWake = Math.max(fakeNow + 1_000, quietAt);
      expect(expectedWake).toBeLessThanOrEqual(MAX_DATE_MS);
      expect(spy.runAt).toHaveLength(1);
      expect(spy.runAt[0]?.ts).toBe(expectedWake);

      // Re-enabling quiet does not push already-due rows later; the delivery
      // worker re-checks and defers the due row back to quietEnd.
      spy.runAt.length = 0;
      spy.runAfter.length = 0;
      await ctx.t.run((c) =>
        upsertNotificationSettingsForOrg(
          { db: c.db, scheduler: spy.scheduler },
          {
            organizationId,
            actorProfileId: ctx.makerId,
            quietHoursEnabled: true,
            quietHoursStartMinute: 22 * 60,
            quietHoursEndMinute: 7 * 60,
            reminderOffsetsMinutes: [60],
          },
        ),
      );
      const afterEnable = await ctx.t.run((c) =>
        c.db.get("notifications", firstId),
      );
      expect(afterEnable?.nextAttemptAt).toBe(quietAt);
      expect(spy.runAt).toHaveLength(0);

      const deferredAgain = await ctx.t.run((c) =>
        deliverDueNotifications(
          { db: c.db, scheduler: spy.scheduler },
          { now: quietAt, limit: 10 },
        ),
      );
      expect(deferredAgain).toMatchObject({
        processed: 1,
        deferred: 1,
        sent: 0,
      });
      const rowAfterRecheck = await ctx.t.run((c) =>
        c.db.get("notifications", firstId),
      );
      expect(rowAfterRecheck?.nextAttemptAt).toBe(quietEnd);

      // Disabling again pulls the re-deferred row earlier and wakes again.
      spy.runAt.length = 0;
      await ctx.t.run((c) =>
        upsertNotificationSettingsForOrg(
          { db: c.db, scheduler: spy.scheduler },
          {
            organizationId,
            actorProfileId: ctx.makerId,
            quietHoursEnabled: false,
            quietHoursStartMinute: 22 * 60,
            quietHoursEndMinute: 7 * 60,
            reminderOffsetsMinutes: [60],
          },
        ),
      );
      const finalRow = await ctx.t.run((c) =>
        c.db.get("notifications", firstId),
      );
      expect(finalRow?.nextAttemptAt).toBe(quietAt);
      expect(spy.runAt).toHaveLength(1);
      expect(spy.runAt[0]?.ts).toBe(expectedWake);
    });
  });

  test("P2: quiet recompute continues past 2000 pending rows until all are pulled", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgFixture(
      ctx,
      "Final Review Quiet Continuation Lab",
      "Asia/Manila",
    );
    const now = Date.now();
    const requestedAt = now - 120_000;
    const quietEnd = now + HOUR_MS;
    const total = 2_001;
    await ctx.t.run(async (c) => {
      await c.db.insert("notificationSettings", {
        organizationId,
        quietHoursEnabled: true,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
        reminderOffsetsMinutes: [60],
        updatedBy: ctx.makerId,
      });
    });
    for (let start = 0; start < total; start += 500) {
      await ctx.t.run(async (c) => {
        for (let index = start; index < Math.min(total, start + 500); index++) {
          await c.db.insert("notifications", {
            organizationId,
            recipientProfileId: ctx.makerId,
            channel: "inApp",
            templateKey: "booking.created",
            eventType: "booking.created",
            subject: `Quiet continuation ${index}`,
            body: "Body",
            payload: "{}",
            status: "pending",
            idempotencyKey: `quiet-continuation-${index}`,
            fireAt: quietEnd,
            requestedFireAt: requestedAt,
            nextAttemptAt: quietEnd,
            attempts: 0,
          });
        }
      });
    }
    const spy = makeSchedulerSpy();
    await ctx.t.run((c) =>
      upsertNotificationSettingsForOrg(
        { db: c.db, scheduler: spy.scheduler },
        {
          organizationId,
          actorProfileId: ctx.makerId,
          quietHoursEnabled: false,
          quietHoursStartMinute: 22 * 60,
          quietHoursEndMinute: 7 * 60,
          reminderOffsetsMinutes: [60],
        },
      ),
    );
    const continuation = spy.runAfter.find((call) => call.delay === 0);
    expect(continuation).toBeDefined();
    const continuationArgs = continuation?.args as
      | {
          organizationId: Id<"organizations">;
          cursor: string;
          generation: number;
        }
      | undefined;
    expect(continuationArgs?.organizationId).toBe(organizationId);
    expect(continuationArgs?.generation).toBeTypeOf("number");
    const pulledAfterFirst = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("notifications")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", organizationId).eq("status", "pending"),
        )
        .collect();
      return rows.filter((row) => row.nextAttemptAt === requestedAt).length;
    });
    expect(pulledAfterFirst).toBe(2_000);

    await ctx.t.run((c) =>
      continueQuietDeferredRecompute(
        { db: c.db, scheduler: spy.scheduler },
        {
          organizationId,
          cursor: continuationArgs?.cursor ?? "",
          ...(continuationArgs?.generation !== undefined
            ? { generation: continuationArgs.generation }
            : {}),
        },
      ),
    );
    const pulledAfterContinue = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("notifications")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", organizationId).eq("status", "pending"),
        )
        .collect();
      return rows.filter((row) => row.nextAttemptAt === requestedAt).length;
    });
    expect(pulledAfterContinue).toBe(total);
  }, 30_000);

  test("P2: full quiet-deferred notification batch schedules bounded continuation for later due rows", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgFixture(
      ctx,
      "Final Review Queue Fairness Lab",
      "Asia/Manila",
    );
    const { quietAt } = quietTimes(Date.now());
    await ctx.t.run((c) =>
      upsertNotificationSettingsForOrg(
        { db: c.db },
        {
          organizationId,
          actorProfileId: ctx.makerId,
          quietHoursEnabled: true,
          quietHoursStartMinute: 22 * 60,
          quietHoursEndMinute: 7 * 60,
          reminderOffsetsMinutes: [60],
        },
      ),
    );
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 3; index++) {
        await c.db.insert("notifications", {
          organizationId,
          recipientProfileId: ctx.makerId,
          channel: "inApp",
          templateKey: "booking.created",
          eventType: "booking.created",
          subject: `Subject ${index}`,
          body: "Body",
          payload: "{}",
          status: "pending",
          idempotencyKey: `final-review-deferred-${index}`,
          fireAt: quietAt,
          nextAttemptAt: quietAt,
          attempts: 0,
        });
      }
    });
    const spy = makeSchedulerSpy();
    const result = await ctx.t.run((c) =>
      deliverDueNotifications(
        { db: c.db, scheduler: spy.scheduler },
        { now: quietAt, limit: 2 },
      ),
    );
    expect(result).toMatchObject({
      processed: 2,
      deferred: 2,
      sent: 0,
      retried: 0,
    });
    expect(spy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
  });

  test("P2: full failing reminder batch schedules bounded continuation for later due reminders", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgFixture(
      ctx,
      "Final Review Reminder Fairness Lab",
    );
    const now = Date.now() + 60_000;
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 3; index++) {
        await c.db.insert("reminders", {
          organizationId,
          recipientProfileId: ctx.makerId,
          aggregateType: "custom",
          aggregateId: `final-review-reminder-${index}`,
          reminderKey: "custom.upcoming",
          referenceTime: now + HOUR_MS,
          offsetMinutesBefore: 60,
          fireAt: now,
          channel: "inApp",
          status: "scheduled",
          idempotencyKey: `final-review-reminder-${index}`,
          context: "not-json",
          attempts: 0,
          nextAttemptAt: now,
        });
      }
    });
    const spy = makeSchedulerSpy();
    const result = await ctx.t.run((c) =>
      dispatchDueReminders(
        { db: c.db, scheduler: spy.scheduler },
        { now, limit: 2 },
      ),
    );
    expect(result).toMatchObject({
      dispatched: 0,
      notificationsCreated: 0,
      failed: 2,
      cancelled: 0,
    });
    expect(spy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
  });

  test("P1: reminder due loader skips future legacy and retry-backoff rows", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgFixture(
      ctx,
      "Final Review Reminder Legacy Lab",
    );
    const now = Date.now() + 60_000;
    const dueId = await ctx.t.run(async (c) => {
      for (let index = 0; index < 50; index++) {
        await c.db.insert("reminders", {
          organizationId,
          recipientProfileId: ctx.makerId,
          aggregateType: "custom",
          aggregateId: `legacy-future-${index}`,
          reminderKey: "custom.upcoming",
          referenceTime: MAX_DATE_MS,
          offsetMinutesBefore: 60,
          fireAt: MAX_DATE_MS,
          channel: "inApp",
          status: "scheduled",
          idempotencyKey: `legacy-future-${index}`,
          context: "{}",
        });
      }
      for (let index = 0; index < 200; index++) {
        await c.db.insert("reminders", {
          organizationId,
          recipientProfileId: ctx.makerId,
          aggregateType: "custom",
          aggregateId: `retry-backoff-${index}`,
          reminderKey: "custom.upcoming",
          referenceTime: now + HOUR_MS,
          offsetMinutesBefore: 60,
          fireAt: now - HOUR_MS,
          channel: "inApp",
          status: "scheduled",
          idempotencyKey: `retry-backoff-${index}`,
          context: "{}",
          attempts: 1,
          nextAttemptAt: now + HOUR_MS,
        });
      }
      return await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: ctx.makerId,
        aggregateType: "custom",
        aggregateId: "truly-due",
        reminderKey: "custom.upcoming",
        referenceTime: now + HOUR_MS,
        offsetMinutesBefore: 60,
        fireAt: now - 5 * 60_000,
        channel: "inApp",
        status: "scheduled",
        idempotencyKey: "truly-due",
        context: "not-json",
        attempts: 0,
        nextAttemptAt: now - 5 * 60_000,
      });
    });
    const spy = makeSchedulerSpy();
    const result = await ctx.t.run((c) =>
      dispatchDueReminders(
        { db: c.db, scheduler: spy.scheduler },
        { now, limit: 50 },
      ),
    );
    expect(result.failed + result.cancelled + result.dispatched).toBe(1);
    const dueRow = await ctx.t.run((c) => c.db.get("reminders", dueId));
    expect(dueRow?.attempts).toBe(1);
  });

  test("P2/P3: stale-revision webhook cancellation continues past the candidate pool", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgFixture(
      ctx,
      "Final Review Webhook Stale Lab",
    );
    const endpointId = await insertWebhookFixture(ctx, organizationId, 1);
    const now = Date.now() + 120_000;
    const freshIds = await ctx.t.run(async (c) => {
      const fresh: Array<Id<"webhookDeliveries">> = [];
      for (let index = 0; index < 5; index++) {
        fresh.push(
          await c.db.insert("webhookDeliveries", {
            organizationId,
            endpointId,
            eventId: `fresh-${index}`,
            eventType: "booking.created",
            payload: "{}",
            status: "pending",
            attempts: 0,
            nextAttemptAt: now,
            revision: 1,
          }),
        );
      }
      for (let index = 0; index < 100; index++) {
        await c.db.insert("webhookDeliveries", {
          organizationId,
          endpointId,
          eventId: `stale-${index}`,
          eventType: "booking.created",
          payload: "{}",
          status: "pending",
          attempts: 0,
          nextAttemptAt: now,
          revision: 0,
        });
      }
      return fresh;
    });
    const spy = makeSchedulerSpy();
    const firstResult = await withActionScheduler(ctx, spy, (actionCtx) =>
      dispatchDueWebhookDeliveries(
        actionCtx,
        { limit: 10, now },
        {
          fetchImpl: async () => new Response(null, { status: 204 }),
        },
      ),
    );
    expect(firstResult).toMatchObject({
      processed: 5,
      delivered: 5,
      failed: 0,
      deadLettered: 0,
      cancelled: 55,
    });
    expect(spy.runAfter.some((call) => call.delay === 1_000)).toBe(true);

    // The continuation-equivalent next bounded call drains the remaining
    // stale rows that were outside the first candidate pool.
    const secondResult = await withActionScheduler(
      ctx,
      makeSchedulerSpy(),
      (actionCtx) =>
        dispatchDueWebhookDeliveries(
          actionCtx,
          { limit: 10, now },
          {
            fetchImpl: async () => new Response(null, { status: 204 }),
          },
        ),
    );
    expect(secondResult).toMatchObject({
      processed: 0,
      delivered: 0,
      cancelled: 45,
    });
    const remaining = await ctx.t.run((c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_endpoint", (q) => q.eq("endpointId", endpointId))
        .collect(),
    );
    expect(remaining.map((row) => row._id).sort()).toEqual(
      freshIds.slice().sort(),
    );
    expect(remaining.every((row) => row.status === "delivered")).toBe(true);
  });

  test("P2: full failing webhook batch schedules bounded continuation for later due rows", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgFixture(
      ctx,
      "Final Review Webhook Failure Lab",
    );
    const endpointId = await insertWebhookFixture(ctx, organizationId, 0);
    const now = Date.now() + 180_000;
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 3; index++) {
        await c.db.insert("webhookDeliveries", {
          organizationId,
          endpointId,
          eventId: `failure-${index}`,
          eventType: "booking.created",
          payload: "{}",
          status: "pending",
          attempts: 0,
          nextAttemptAt: now,
          revision: 0,
        });
      }
    });
    const spy = makeSchedulerSpy();
    const result = await withActionScheduler(ctx, spy, (actionCtx) =>
      dispatchDueWebhookDeliveries(
        actionCtx,
        { limit: 2, now },
        {
          fetchImpl: async () => new Response(null, { status: 503 }),
        },
      ),
    );
    expect(result).toMatchObject({
      processed: 2,
      delivered: 0,
      failed: 2,
      deadLettered: 0,
    });
    expect(spy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
  });

  test("P2: full blocked/failed outbox batch schedules bounded continuation", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 60_000;
    const { blockedIds, failedIds } = await ctx.t.run(async (c) => {
      await c.db.insert("domainEvents", {
        aggregateType: "occurrence",
        aggregateId: "final-review-blocked-agg",
        eventType: "occurrence.cancelled",
        payload: "{}",
        consumedAt: now,
        attempts: 5,
        nextAttemptAt: now,
        lastError: "dead-lettered state",
        deadLetteredAt: now,
        sequence: 1,
        lane: "state",
      });
      const blockedIds = [
        await c.db.insert("domainEvents", {
          aggregateType: "occurrence",
          aggregateId: "final-review-blocked-agg",
          eventType: "occurrence.cancelled",
          payload: "{}",
          consumedAt: 0,
          attempts: 0,
          nextAttemptAt: 0,
          sequence: 2,
          lane: "effect",
        }),
        await c.db.insert("domainEvents", {
          aggregateType: "occurrence",
          aggregateId: "final-review-blocked-agg",
          eventType: "occurrence.cancelled",
          payload: "{}",
          consumedAt: 0,
          attempts: 0,
          nextAttemptAt: 0,
          sequence: 3,
          lane: "effect",
        }),
      ];
      const failedIds = [
        await c.db.insert("domainEvents", {
          aggregateType: "booking",
          aggregateId: "final-review-fail-1",
          eventType: "unknown.failure.event",
          payload: "{}",
          consumedAt: 0,
          attempts: 0,
          nextAttemptAt: 0,
          sequence: 1,
          lane: "effect",
        }),
        await c.db.insert("domainEvents", {
          aggregateType: "booking",
          aggregateId: "final-review-fail-2",
          eventType: "unknown.failure.event",
          payload: "{}",
          consumedAt: 0,
          attempts: 0,
          nextAttemptAt: 0,
          sequence: 1,
          lane: "effect",
        }),
      ];
      return { blockedIds, failedIds };
    });

    const blockedSpy = makeSchedulerSpy();
    const blockedRun = await withActionScheduler(ctx, blockedSpy, (actionCtx) =>
      processDomainEventsService(actionCtx, { limit: 1, now }),
    );
    expect(blockedRun).toMatchObject({
      processed: 0,
      failed: 0,
      deadLettered: 0,
    });
    expect(blockedRun.pending).toBeGreaterThan(0);
    expect(blockedSpy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
    const blockedAfter = await ctx.t.run(async (c) => ({
      first: await c.db.get(
        "domainEvents",
        blockedIds[0] as Id<"domainEvents">,
      ),
      second: await c.db.get(
        "domainEvents",
        blockedIds[1] as Id<"domainEvents">,
      ),
    }));
    expect(blockedAfter.first?.nextAttemptAt).toBeGreaterThan(now);
    expect(blockedAfter.second?.nextAttemptAt).toBe(0);

    // Remove remaining blocked rows so the failure-only full batch is
    // deterministic.
    await ctx.t.run(async (c) => {
      await c.db.delete("domainEvents", blockedIds[0] as Id<"domainEvents">);
      await c.db.delete("domainEvents", blockedIds[1] as Id<"domainEvents">);
    });
    const failedSpy = makeSchedulerSpy();
    const failedRun = await withActionScheduler(ctx, failedSpy, (actionCtx) =>
      processDomainEventsService(actionCtx, { limit: 1, now }),
    );
    expect(failedRun).toMatchObject({
      processed: 0,
      failed: 1,
      deadLettered: 0,
    });
    expect(failedRun.pending).toBeGreaterThan(0);
    expect(failedSpy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
    expect(failedIds).toHaveLength(2);
  });

  test("P3: order-deferred effect row with attempts>0 is unparked while genuine retry backoff is preserved", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgFixture(
      ctx,
      "Final Review Unpark Lab",
      "UTC",
    );
    const now = Date.now() + 60_000;
    const { bookingId } = await ctx.t.run(async (c) => {
      const bookingId = await c.db.insert("bookings", {
        organizationId,
        kind: "service_job",
        participantProfileId: ctx.makerId,
        title: "Unpark booking",
        description: "x",
        notes: "",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
        moderationStatus: "clean",
      });
      return { bookingId };
    });
    const payload = JSON.stringify({ bookingId });
    const { blockerId, deferredId, retryId } = await ctx.t.run(async (c) => {
      const blockerId = await c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.updated",
        payload,
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 1,
        lane: "effect",
      });
      const deferredId = await c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.updated",
        payload,
        consumedAt: 0,
        attempts: 1,
        lastError: "prior handler failure",
        nextAttemptAt: 0,
        sequence: 2,
        lane: "effect",
      });
      const retryId = await c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.updated",
        payload,
        consumedAt: 0,
        attempts: 1,
        lastError: "genuine retry backoff",
        nextAttemptAt: now + 60_000,
        sequence: 3,
        lane: "effect",
      });
      return { blockerId, deferredId, retryId };
    });

    const deferred = await ctx.t.mutation(
      internal.bookings.outbox.applyDomainEventInternal,
      { eventId: deferredId, now },
    );
    expect(deferred).toEqual({ status: "skipped" });
    const deferredRow = await ctx.t.run((c) =>
      c.db.get("domainEvents", deferredId),
    );
    expect(deferredRow?.nextAttemptAt).toBeGreaterThan(now);

    const blockerApplied = await ctx.t.mutation(
      internal.bookings.outbox.applyDomainEventInternal,
      { eventId: blockerId, now },
    );
    expect(blockerApplied).toEqual({ status: "processed" });
    const rowsAfterUnpark = await ctx.t.run(async (c) => ({
      deferred: await c.db.get("domainEvents", deferredId),
      retry: await c.db.get("domainEvents", retryId),
    }));
    expect(rowsAfterUnpark.deferred?.nextAttemptAt).toBe(0);
    expect(rowsAfterUnpark.deferred?.lastError).toBeUndefined();
    expect(rowsAfterUnpark.retry?.nextAttemptAt).toBe(now + 60_000);
    expect(rowsAfterUnpark.retry?.lastError).toBe("genuine retry backoff");
    await flushScheduledFunctions(ctx.t);
  });

  test("P3: leased due prefix beyond the bounded scan is parked forward so later eligible rows are claimed", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgFixture(
      ctx,
      "Final Review Leased Prefix Lab",
    );
    const endpointId = await insertWebhookFixture(ctx, organizationId, 0);
    const now = Date.now() + 300_000;
    const leasedFuture = now + 60_000;
    const { leasedIds, eligibleIds } = await ctx.t.run(async (c) => {
      const leasedIds: Array<Id<"webhookDeliveries">> = [];
      for (let index = 0; index < 25; index++) {
        leasedIds.push(
          await c.db.insert("webhookDeliveries", {
            organizationId,
            endpointId,
            eventId: `leased-${index}`,
            eventType: "booking.created",
            payload: "{}",
            status: "pending",
            attempts: 0,
            nextAttemptAt: now - 5_000 + index,
            leaseUntil: leasedFuture,
            revision: 0,
          }),
        );
      }
      const eligibleIds: Array<Id<"webhookDeliveries">> = [];
      for (let index = 0; index < 2; index++) {
        eligibleIds.push(
          await c.db.insert("webhookDeliveries", {
            organizationId,
            endpointId,
            eventId: `eligible-${index}`,
            eventType: "booking.created",
            payload: "{}",
            status: "pending",
            attempts: 0,
            nextAttemptAt: now - 1_000 + index,
            revision: 0,
          }),
        );
      }
      return { leasedIds, eligibleIds };
    });

    const first = await ctx.t.run((c) =>
      claimDueWebhookDeliveries(c, { limit: 2, now }, { scanMaxRows: 20 }),
    );
    expect(first.deliveries).toEqual([]);
    expect(first.truncated).toBe(true);
    expect(first.parkedLeased).toBe(20);
    const parkedRows = await ctx.t.run((c) =>
      Promise.all(
        leasedIds.slice(0, 20).map((id) => c.db.get("webhookDeliveries", id)),
      ),
    );
    expect(
      parkedRows.every(
        (row) =>
          row?.nextAttemptAt === leasedFuture &&
          row.leaseUntil === leasedFuture &&
          row.status === "pending",
      ),
    ).toBe(true);

    const second = await ctx.t.run((c) =>
      claimDueWebhookDeliveries(c, { limit: 2, now }, { scanMaxRows: 20 }),
    );
    expect(second.deliveries.map((delivery) => delivery._id)).toEqual(
      eligibleIds,
    );
  });

  test("P3: boundary scheduling clamps wakes/retries to MAX_DATE_MS and terminates non-progressing retries", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgFixture(
      ctx,
      "Final Review Boundary Lab",
      "UTC",
    );
    const nearMax = MAX_DATE_MS - 500;

    // Queue retry near the Date upper bound clamps persisted retry + wake.
    await insertPendingNotification(ctx, {
      organizationId,
      fireAt: nearMax,
      nextAttemptAt: nearMax,
      idempotencyKey: "final-review-boundary-queue",
    });
    const queueSpy = makeSchedulerSpy();
    const retryResult = await ctx.t.run((c) =>
      deliverDueNotifications(
        { db: c.db, scheduler: queueSpy.scheduler },
        { now: nearMax, limit: 10 },
        { resend: failingTransientResend() },
      ),
    );
    expect(retryResult).toMatchObject({ processed: 1, retried: 1 });
    const queueRow = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_idempotency", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("idempotencyKey", "final-review-boundary-queue"),
        )
        .first(),
    );
    expect(queueRow?.nextAttemptAt).toBe(MAX_DATE_MS);
    expect(queueSpy.runAt.every((call) => call.ts <= MAX_DATE_MS)).toBe(true);
    expect(queueSpy.runAt[0]?.ts).toBe(MAX_DATE_MS);
    if (!queueRow) throw new Error("boundary notification row missing");
    await ctx.t.run((c) => c.db.delete("notifications", queueRow._id));

    // At exactly MAX_DATE_MS no future retry exists; terminal dead-letter
    // prevents a same-timestamp retry loop.
    await insertPendingNotification(ctx, {
      organizationId,
      fireAt: MAX_DATE_MS,
      nextAttemptAt: MAX_DATE_MS,
      idempotencyKey: "final-review-boundary-queue-max",
    });
    const maxRetry = await ctx.t.run((c) =>
      deliverDueNotifications(
        { db: c.db, scheduler: makeSchedulerSpy().scheduler },
        { now: MAX_DATE_MS, limit: 10 },
        { resend: failingTransientResend() },
      ),
    );
    expect(maxRetry).toMatchObject({
      processed: 1,
      retried: 0,
      deadLettered: 1,
    });
    const maxRow = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_idempotency", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("idempotencyKey", "final-review-boundary-queue-max"),
        )
        .first(),
    );
    expect(maxRow?.status).toBe("deadLetter");

    // Reminder scheduling near the upper bound clamps its wake timestamp.
    const reminderSpy = makeSchedulerSpy();
    const reminderResult = await ctx.t.run((c) =>
      scheduleReminders(
        { db: c.db, scheduler: reminderSpy.scheduler },
        {
          organizationId,
          recipientProfileId: ctx.makerId,
          aggregateType: "custom",
          aggregateId: "final-review-boundary-reminder",
          reminderKey: "custom.upcoming",
          referenceTime: MAX_DATE_MS + 60 * 60_000 + 60_000,
          context: { title: "Boundary" },
          now: nearMax,
        },
      ),
    );
    expect(reminderResult.scheduled).toBe(1);
    expect(reminderSpy.runAt.every((call) => call.ts <= MAX_DATE_MS)).toBe(
      true,
    );
    expect(reminderSpy.runAt[0]?.ts).toBe(MAX_DATE_MS);
    expect(resolveSafeWakeAt(MAX_DATE_MS, MAX_DATE_MS)).toBeNull();

    // Outbox failure at the boundary dead-letters instead of retrying at the
    // same timestamp forever.
    const failureEventId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        aggregateType: "booking",
        aggregateId: "final-review-boundary-event",
        eventType: "unknown.failure.event",
        payload: "{}",
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 1,
        lane: "effect",
      }),
    );
    const recorded = await ctx.t.mutation(
      internal.bookings.outbox.recordDomainEventFailure,
      {
        eventId: failureEventId,
        error: "boundary failure",
        now: MAX_DATE_MS,
      },
    );
    expect(recorded).toMatchObject({
      recorded: true,
      attempts: 1,
      deadLettered: true,
    });

    // Webhook failure at the boundary also terminates as deadLetter with
    // nextAttemptAt clamped within Date range.
    const endpointId = await insertWebhookFixture(ctx, organizationId, 0);
    const deliveryId = await seedWebhookDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "final-review-boundary-webhook",
      nextAttemptAt: MAX_DATE_MS,
      revision: 0,
    });
    const webhookResult = await ctx.t.run((c) =>
      recordWebhookDeliveryResult(c, {
        deliveryId,
        success: false,
        statusCode: 503,
        error: "boundary failure",
        now: MAX_DATE_MS,
        leaseToken: undefined,
      }),
    );
    expect(webhookResult).toMatchObject({
      attempt: 1,
      status: "deadLetter",
      deadLettered: true,
    });
  });

  test("head-of-line stale future-fire reminders cannot hide a due reminder from hasDueReminders, sweep, or dispatch", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgFixture(
      ctx,
      "Final Review Reminder Head Of Line Lab",
    );
    const now = Date.now() + 120_000;
    const staleFireAt = now + HOUR_MS;
    const { staleIds, dueId } = await ctx.t.run(async (c) => {
      const staleIds: Array<Id<"reminders">> = [];
      for (let index = 0; index < 25; index++) {
        staleIds.push(
          await c.db.insert("reminders", {
            organizationId,
            recipientProfileId: ctx.makerId,
            aggregateType: "custom",
            aggregateId: `final-review-stale-head-${index}`,
            reminderKey: "custom.upcoming",
            referenceTime: staleFireAt,
            offsetMinutesBefore: 60,
            fireAt: staleFireAt,
            channel: "inApp",
            status: "scheduled",
            idempotencyKey: `final-review-stale-head-${index}`,
            context: "{}",
            attempts: 0,
            nextAttemptAt: now - 60_000 + index,
          }),
        );
      }
      const dueId = await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: ctx.makerId,
        aggregateType: "custom",
        aggregateId: "final-review-truly-due-head",
        reminderKey: "custom.upcoming",
        referenceTime: now + HOUR_MS,
        offsetMinutesBefore: 60,
        fireAt: now - 1_000,
        channel: "inApp",
        status: "scheduled",
        idempotencyKey: "final-review-truly-due-head",
        context: JSON.stringify({
          bookingTitle: "Head-of-line due",
          participantName: "Maker",
          startsAt: new Date(now + HOUR_MS).toISOString(),
        }),
        attempts: 0,
        nextAttemptAt: now - 1_000,
      });
      return { staleIds, dueId };
    });
    // `dueId` sorts after all 25 stale rows in by_status_next_fire; the old
    // 20-row probe never reached it and the sweep stayed idle.
    const hasDue = await ctx.t.run((c) => hasDueReminders({ db: c.db }, now));
    expect(hasDue).toBe(true);

    const sweepSpy = makeSchedulerSpy();
    const sweep = await ctx.t.run((c) =>
      sweepDueQueues({ db: c.db, scheduler: sweepSpy.scheduler }, { now }),
    );
    expect(sweep.reminders).toBe(true);
    expect(sweepSpy.runAfter).toHaveLength(1);
    expect(sweepSpy.runAfter[0]?.delay).toBe(0);

    const dispatchSpy = makeSchedulerSpy();
    const dispatched = await ctx.t.run((c) =>
      dispatchDueReminders(
        { db: c.db, scheduler: dispatchSpy.scheduler },
        { now },
      ),
    );
    expect(dispatched).toMatchObject({
      dispatched: 1,
      notificationsCreated: 1,
      failed: 0,
      cancelled: 0,
    });
    // Parking stale future-fire rows schedules a runAt wake-up for their
    // earliest fire time so they do not wait up to 60 minutes for sweepDueQueues.
    expect(dispatchSpy.runAt.some((call) => call.ts === staleFireAt)).toBe(
      true,
    );
    const rows = await ctx.t.run(async (c) => ({
      due: await c.db.get("reminders", dueId),
      stale: await Promise.all(staleIds.map((id) => c.db.get("reminders", id))),
    }));
    expect(rows.due?.status).toBe("dispatched");
    expect(
      rows.stale.every(
        (row) =>
          row?.status === "scheduled" &&
          row.nextAttemptAt === row.fireAt &&
          row.fireAt === staleFireAt,
      ),
    ).toBe(true);

    // A saturated probe window of stale future-fire rows reports due
    // conservatively and dispatch parks a bounded batch + schedules continuation.
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 100; index++) {
        await c.db.insert("reminders", {
          organizationId,
          recipientProfileId: ctx.makerId,
          aggregateType: "custom",
          aggregateId: `final-review-stale-backlog-${index}`,
          reminderKey: "custom.upcoming",
          referenceTime: staleFireAt,
          offsetMinutesBefore: 60,
          fireAt: staleFireAt,
          channel: "inApp",
          status: "scheduled",
          idempotencyKey: `final-review-stale-backlog-${index}`,
          context: "{}",
          attempts: 0,
          nextAttemptAt: now - 60_000,
        });
      }
    });
    expect(await ctx.t.run((c) => hasDueReminders({ db: c.db }, now))).toBe(
      true,
    );
    const backlogSpy = makeSchedulerSpy();
    const backlogResult = await ctx.t.run((c) =>
      dispatchDueReminders(
        { db: c.db, scheduler: backlogSpy.scheduler },
        { now, limit: 50 },
      ),
    );
    expect(backlogResult).toMatchObject({
      dispatched: 0,
      notificationsCreated: 0,
      failed: 0,
      cancelled: 0,
    });
    expect(backlogSpy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
    expect(backlogSpy.runAt).toHaveLength(1);
    expect(backlogSpy.runAt[0]?.ts).toBe(staleFireAt);
    const remainingDueRange = await ctx.t.run((c) =>
      c.db
        .query("reminders")
        .withIndex("by_status_next_fire", (q) =>
          q
            .eq("status", "scheduled")
            .gte("nextAttemptAt", -MAX_DATE_MS)
            .lte("nextAttemptAt", now),
        )
        .take(100),
    );
    expect(remainingDueRange).toHaveLength(50);

    // Malformed fireAt (NaN or beyond MAX_DATE_MS at MAX_DATE_MS clock) is
    // cancelled cleanly instead of dispatching or persisting out-of-range times.
    const { nanId, infId, outOfRangeId } = await ctx.t.run(async (c) => {
      const nanId = await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: ctx.makerId,
        aggregateType: "custom",
        aggregateId: "malformed-nan",
        reminderKey: "custom.upcoming",
        referenceTime: now + HOUR_MS,
        offsetMinutesBefore: 60,
        fireAt: Number.NaN,
        channel: "inApp",
        status: "scheduled",
        idempotencyKey: "malformed-nan",
        context: "{}",
        attempts: 0,
        nextAttemptAt: now - 1_000,
      });
      const infId = await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: ctx.makerId,
        aggregateType: "custom",
        aggregateId: "malformed-inf",
        reminderKey: "custom.upcoming",
        referenceTime: now + HOUR_MS,
        offsetMinutesBefore: 60,
        fireAt: Number.POSITIVE_INFINITY,
        channel: "inApp",
        status: "scheduled",
        idempotencyKey: "malformed-inf",
        context: "{}",
        attempts: 0,
        nextAttemptAt: now - 1_000,
      });
      const outOfRangeId = await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: ctx.makerId,
        aggregateType: "custom",
        aggregateId: "malformed-max-date",
        reminderKey: "custom.upcoming",
        referenceTime: MAX_DATE_MS,
        offsetMinutesBefore: 60,
        fireAt: MAX_DATE_MS + 10_000,
        channel: "inApp",
        status: "scheduled",
        idempotencyKey: "malformed-max-date",
        context: "{}",
        attempts: 0,
        nextAttemptAt: now - 1_000,
      });
      return { nanId, infId, outOfRangeId };
    });
    const malformedSpy = makeSchedulerSpy();
    const malformedResult = await ctx.t.run((c) =>
      dispatchDueReminders(
        { db: c.db, scheduler: malformedSpy.scheduler },
        { now: MAX_DATE_MS, limit: 200 },
      ),
    );
    expect(malformedResult.cancelled).toBeGreaterThanOrEqual(3);
    const malformedRows = await ctx.t.run(async (c) => ({
      nan: await c.db.get("reminders", nanId),
      inf: await c.db.get("reminders", infId),
      outOfRange: await c.db.get("reminders", outOfRangeId),
    }));
    expect(malformedRows.nan?.status).toBe("cancelled");
    expect(malformedRows.inf?.status).toBe("cancelled");
    expect(malformedRows.outOfRange?.status).toBe("cancelled");
  });

  test("distinct parked and retry wake-ups do not swallow each other, and full legacyDue scans continue past -Infinity rows", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgFixture(
      ctx,
      "Final Review Distinct Reminder Wakes Lab",
      "Asia/Manila",
    );
    const now = Date.now();
    const parkedFireAt = now + 5_000;

    // 1. Distinct parked (now+5s) and retry (now+30s) targets both get runAt.
    await ctx.t.run(async (c) => {
      await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: ctx.makerId,
        aggregateType: "custom",
        aggregateId: "distinct-parked",
        reminderKey: "custom.upcoming",
        referenceTime: now + HOUR_MS,
        offsetMinutesBefore: 60,
        fireAt: parkedFireAt,
        channel: "inApp",
        status: "scheduled",
        idempotencyKey: "distinct-parked",
        context: "{}",
        attempts: 0,
        nextAttemptAt: now - 1_000,
      });
      await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: ctx.makerId,
        aggregateType: "custom",
        aggregateId: "distinct-retry",
        reminderKey: "custom.upcoming",
        referenceTime: now + HOUR_MS,
        offsetMinutesBefore: 60,
        fireAt: now - 1_000,
        channel: "inApp",
        status: "scheduled",
        idempotencyKey: "distinct-retry",
        context: "not-json",
        attempts: 0,
        nextAttemptAt: now - 1_000,
      });
    });
    const wakeSpy = makeSchedulerSpy();
    const wakeResult = await ctx.t.run((c) =>
      dispatchDueReminders(
        { db: c.db, scheduler: wakeSpy.scheduler },
        { now, limit: 10 },
      ),
    );
    expect(wakeResult.failed).toBe(1);
    const wakeTimes = wakeSpy.runAt
      .map((call) => call.ts)
      .sort((a, b) => a - b);
    expect(wakeTimes).toEqual([parkedFireAt, now + 30_000]);

    // 2. hasDueReminders detects non-finite fireAt rows so sweeps clean them.
    await ctx.t.run(async (c) => {
      await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: ctx.makerId,
        aggregateType: "custom",
        aggregateId: "probe-nan",
        reminderKey: "custom.upcoming",
        referenceTime: now + HOUR_MS,
        offsetMinutesBefore: 60,
        fireAt: Number.NaN,
        channel: "inApp",
        status: "scheduled",
        idempotencyKey: "probe-nan",
        context: "{}",
        attempts: 0,
        nextAttemptAt: now - 1_000,
      });
    });
    expect(await ctx.t.run((c) => hasDueReminders({ db: c.db }, now))).toBe(
      true,
    );
    await ctx.t.run((c) =>
      dispatchDueReminders({ db: c.db }, { now, limit: 10 }),
    );

    // 3. Full legacyDue scan with a -Infinity row still schedules continuation.
    const { negInfId, legacyIds } = await ctx.t.run(async (c) => {
      const negInfId = await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: ctx.makerId,
        aggregateType: "custom",
        aggregateId: "legacy-neg-inf",
        reminderKey: "custom.upcoming",
        referenceTime: now + HOUR_MS,
        offsetMinutesBefore: 60,
        fireAt: Number.NEGATIVE_INFINITY,
        channel: "inApp",
        status: "scheduled",
        idempotencyKey: "legacy-neg-inf",
        context: "{}",
      });
      const legacyIds: Array<Id<"reminders">> = [];
      for (let i = 0; i < 2; i++) {
        legacyIds.push(
          await c.db.insert("reminders", {
            organizationId,
            recipientProfileId: ctx.makerId,
            aggregateType: "custom",
            aggregateId: `legacy-valid-${i}`,
            reminderKey: "custom.upcoming",
            referenceTime: now + HOUR_MS,
            offsetMinutesBefore: 60,
            fireAt: now - 1_000 + i,
            channel: "inApp",
            status: "scheduled",
            idempotencyKey: `legacy-valid-${i}`,
            context: JSON.stringify({
              bookingTitle: `Legacy Valid ${i}`,
              participantName: "Maker",
              startsAt: new Date(now + HOUR_MS).toISOString(),
            }),
          }),
        );
      }
      return { negInfId, legacyIds };
    });
    const legacySpy = makeSchedulerSpy();
    const legacyResult = await ctx.t.run((c) =>
      dispatchDueReminders(
        { db: c.db, scheduler: legacySpy.scheduler },
        { now, limit: 2 },
      ),
    );
    expect(legacyResult.cancelled).toBe(1);
    expect(legacyResult.dispatched).toBe(1);
    expect(legacySpy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
    expect(
      (await ctx.t.run((c) => c.db.get("reminders", negInfId)))?.status,
    ).toBe("cancelled");
    const legacyFollowUp = await ctx.t.run((c) =>
      dispatchDueReminders({ db: c.db }, { now, limit: 2 }),
    );
    expect(legacyFollowUp.dispatched).toBe(1);
    const finalLegacyStatuses = await ctx.t.run((c) =>
      Promise.all(legacyIds.map((id) => c.db.get("reminders", id))),
    );
    expect(finalLegacyStatuses.every((r) => r?.status === "dispatched")).toBe(
      true,
    );
  });
});
