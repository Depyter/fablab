import { describe, expect, test } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../convex/_generated/server";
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
import {
  addMember,
  HOUR_MS,
  insertBooking,
  insertNotification,
  insertOrg,
} from "./fixtures";
import {
  flushScheduledFunctions,
  setupUsers,
  type TestSetup,
  withFakeClock,
} from "./helper";

type SchedulerLike = NonNullable<
  Parameters<typeof enqueueNotification>[0]["scheduler"]
>;
type Db = MutationCtx["db"];
type Spy = ReturnType<typeof makeSchedulerSpy>;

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
  } as never as SchedulerLike;
  return { scheduler, runAt, runAfter };
}

const withActionScheduler = <T>(
  ctx: TestSetup,
  spy: Spy,
  fn: (actionCtx: ActionCtx) => Promise<T>,
) =>
  ctx.t.action((actionCtx) =>
    fn({ ...actionCtx, scheduler: spy.scheduler } as never as ActionCtx),
  );
const dbGet = <
  T extends
    | "notifications"
    | "domainEvents"
    | "reminders"
    | "webhookDeliveries",
>(
  ctx: TestSetup,
  table: T,
  id: Id<T>,
) => ctx.t.run((c) => c.db.get(table, id));

async function createOrgFixture(
  ctx: TestSetup,
  name: string,
  timeZone = "Asia/Manila",
) {
  const organizationId = await insertOrg(ctx.t, name);
  if (timeZone !== "Asia/Manila")
    await ctx.t.run((c) =>
      c.db.patch("organizations", organizationId, { timeZone }),
    );
  await addMember(ctx, organizationId, ctx.makerId, "owner");
  return organizationId;
}

const failingTransientResend = (): ResendComponentAdapter => ({
  sender: {
    sendEmail: async () => {
      throw Object.assign(new Error("upstream unavailable"), { status: 503 });
    },
  },
  statusReader: { status: async () => null },
});

function quietTimes(anchorMs: number) {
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
    {
      onGap: "shift-forward",
    },
  ).epochMs;
  const quietEnd = applyQuietHoursZoned(quietAt, {
    startMinuteOfDay: 22 * 60,
    endMinuteOfDay: 7 * 60,
    timeZone: "Asia/Manila",
  });
  return { quietAt, quietEnd, secondAt: quietAt + 30 * 60_000 };
}

const upsertQuiet = (
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  quietHoursEnabled: boolean,
  spy?: Spy,
) =>
  ctx.t.run((c) =>
    upsertNotificationSettingsForOrg(
      { db: c.db, ...(spy ? { scheduler: spy.scheduler } : {}) },
      {
        organizationId,
        actorProfileId: ctx.makerId,
        quietHoursEnabled,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
        reminderOffsetsMinutes: [60],
      },
    ),
  );

type NewDomainEvent = Omit<Doc<"domainEvents">, "_id" | "_creationTime">;
const insertDomainEvent = (
  db: Db,
  args: Partial<NewDomainEvent> & Pick<NewDomainEvent, "aggregateId">,
) =>
  db.insert("domainEvents", {
    aggregateType: "occurrence",
    eventType: "occurrence.cancelled",
    payload: "{}",
    consumedAt: 0,
    attempts: 0,
    sequence: 1,
    ...args,
  });

type NewReminder = Omit<Doc<"reminders">, "_id" | "_creationTime">;
const seedReminder = (
  db: Db,
  ctx: TestSetup,
  orgId: Id<"organizations">,
  key: string,
  ov: Partial<NewReminder>,
) =>
  db.insert("reminders", {
    organizationId: orgId,
    recipientProfileId: ctx.makerId,
    aggregateType: "custom",
    aggregateId: key,
    reminderKey: "custom.upcoming",
    offsetMinutesBefore: 60,
    channel: "inApp",
    status: "scheduled",
    idempotencyKey: key,
    context: "{}",
    referenceTime: 0,
    fireAt: 0,
    ...ov,
  });

const insertWebhookFixture = (
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  revision: number,
) =>
  ctx.t.run((c) =>
    c.db.insert("webhookEndpoints", {
      organizationId,
      url: "https://example.org/final-review-hook",
      secret: "final-review-webhook-secret-0123456789abcdef",
      active: true,
      events: ["booking.created"],
      revision,
    }),
  );

type NewWebhookDelivery = Omit<
  Doc<"webhookDeliveries">,
  "_id" | "_creationTime"
>;
const insertWebhookDelivery = (
  db: Db,
  args: Partial<NewWebhookDelivery> &
    Pick<
      NewWebhookDelivery,
      "organizationId" | "endpointId" | "eventId" | "nextAttemptAt"
    >,
) =>
  db.insert("webhookDeliveries", {
    eventType: "booking.created",
    payload: "{}",
    status: "pending",
    attempts: 0,
    ...args,
  });

const deliver = (
  ctx: TestSetup,
  spy: Spy,
  now: number,
  limit = 10,
  resend?: ResendComponentAdapter,
) =>
  ctx.t.run((c) =>
    deliverDueNotifications(
      { db: c.db, scheduler: spy.scheduler },
      { now, limit },
      resend ? { resend } : undefined,
    ),
  );
const dispatchReminders = (
  ctx: TestSetup,
  now: number,
  spy?: Spy,
  limit?: number,
) =>
  ctx.t.run((c) =>
    dispatchDueReminders(
      { db: c.db, ...(spy ? { scheduler: spy.scheduler } : {}) },
      { now, ...(limit !== undefined ? { limit } : {}) },
    ),
  );
const hasDue = (ctx: TestSetup, now: number) =>
  ctx.t.run((c) => hasDueReminders({ db: c.db }, now));

describe("final review scheduling regressions", () => {
  test("P2: legacy domain events with undefined nextAttemptAt are selected per lane without duplicates", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 60_000;
    const { missingIds, dueCount } = await ctx.t.run(async (c) => {
      const missingIds: Array<Id<"domainEvents">> = [];
      for (const lane of ["state", "effect", undefined] as const) {
        const lf = lane === undefined ? {} : { lane };
        missingIds.push(
          await insertDomainEvent(c.db, {
            aggregateId: `missing-${lane ?? "legacy"}`,
            ...lf,
          }),
        );
        for (let i = 0; i < 2; i++) {
          await insertDomainEvent(c.db, {
            aggregateId: `retry-${lane ?? "legacy"}-${i}`,
            attempts: 1,
            nextAttemptAt: now - 1_000,
            ...lf,
          });
          await insertDomainEvent(c.db, {
            aggregateId: `fresh-${lane ?? "legacy"}-${i}`,
            nextAttemptAt: 0,
            ...lf,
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
    for (const id of missingIds) expect(dueIds).toContain(id);
    expect(
      await ctx.t.query(internal.bookings.outbox.countDueDomainEvents, { now }),
    ).toBeGreaterThanOrEqual(dueIds.length);
  });

  test("P2: quiet-hours enqueue preserves original fire time, disable pulls earlier and schedules earliest wake across toggles", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrgFixture(ctx, "Final Review Quiet Lab");
    const fakeNow = Date.now();
    await withFakeClock(fakeNow, async () => {
      const { quietAt, quietEnd, secondAt } = quietTimes(fakeNow);
      expect(secondAt).toBeLessThan(quietEnd);
      const spy = makeSchedulerSpy();
      await upsertQuiet(ctx, orgId, true, spy);
      spy.runAt.length = 0;
      spy.runAfter.length = 0;

      const { firstId, secondId } = await ctx.t.run(async (c) => {
        const deps = { db: c.db, scheduler: spy.scheduler };
        const enqueue = (
          bookingTitle: string,
          idempotencyKey: string,
          now: number,
        ) =>
          enqueueNotification(deps, {
            organizationId: orgId,
            recipientProfileId: ctx.makerId,
            channel: "inApp",
            templateKey: "booking.created",
            eventType: "booking.created",
            payload: { bookingTitle, participantName: "Maker", totalCents: 0 },
            idempotencyKey,
            now,
          });
        return {
          firstId: (
            await enqueue("Quiet first", "final-review-quiet-first", quietAt)
          ).notificationId,
          secondId: (
            await enqueue("Quiet second", "final-review-quiet-second", secondAt)
          ).notificationId,
        };
      });
      const getPair = async () => ({
        first: await dbGet(ctx, "notifications", firstId),
        second: await dbGet(ctx, "notifications", secondId),
      });

      const rowsBefore = await getPair();
      expect(rowsBefore.first?.nextAttemptAt).toBe(quietEnd);
      expect(rowsBefore.second?.nextAttemptAt).toBe(quietEnd);
      expect(rowsBefore.first?.fireAt).toBe(quietEnd);
      spy.runAt.length = 0;
      spy.runAfter.length = 0;

      await upsertQuiet(ctx, orgId, false, spy);
      const rowsDisabled = await getPair();
      expect(rowsDisabled.first?.nextAttemptAt).toBe(quietAt);
      expect(rowsDisabled.second?.nextAttemptAt).toBe(secondAt);
      const expectedWake = Math.max(fakeNow + 1_000, quietAt);
      expect(expectedWake).toBeLessThanOrEqual(MAX_DATE_MS);
      expect(spy.runAt).toHaveLength(1);
      expect(spy.runAt[0]?.ts).toBe(expectedWake);

      spy.runAt.length = 0;
      spy.runAfter.length = 0;
      await upsertQuiet(ctx, orgId, true, spy);
      expect((await getPair()).first?.nextAttemptAt).toBe(quietAt);
      expect(spy.runAt).toHaveLength(0);

      expect(await deliver(ctx, spy, quietAt, 10)).toMatchObject({
        processed: 1,
        deferred: 1,
        sent: 0,
      });
      expect((await getPair()).first?.nextAttemptAt).toBe(quietEnd);

      spy.runAt.length = 0;
      await upsertQuiet(ctx, orgId, false, spy);
      expect((await getPair()).first?.nextAttemptAt).toBe(quietAt);
      expect(spy.runAt).toHaveLength(1);
      expect(spy.runAt[0]?.ts).toBe(expectedWake);
    });
  });

  test("P2: quiet recompute continues past 2000 pending rows until all are pulled", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrgFixture(
      ctx,
      "Final Review Quiet Continuation Lab",
    );
    const now = Date.now();
    const requestedAt = now - 120_000;
    const quietEnd = now + HOUR_MS;
    const total = 2_001;
    await ctx.t.run((c) =>
      c.db.insert("notificationSettings", {
        organizationId: orgId,
        quietHoursEnabled: true,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
        reminderOffsetsMinutes: [60],
        updatedBy: ctx.makerId,
      }),
    );
    for (let start = 0; start < total; start += 500) {
      await ctx.t.run(async (c) => {
        for (let i = start; i < Math.min(total, start + 500); i++) {
          await c.db.insert("notifications", {
            organizationId: orgId,
            recipientProfileId: ctx.makerId,
            channel: "inApp",
            templateKey: "booking.created",
            eventType: "booking.created",
            subject: `Quiet continuation ${i}`,
            body: "Body",
            payload: "{}",
            status: "pending",
            idempotencyKey: `quiet-continuation-${i}`,
            fireAt: quietEnd,
            requestedFireAt: requestedAt,
            nextAttemptAt: quietEnd,
            attempts: 0,
          });
        }
      });
    }
    const spy = makeSchedulerSpy();
    await upsertQuiet(ctx, orgId, false, spy);
    const continuation = spy.runAfter.find((call) => call.delay === 0);
    expect(continuation).toBeDefined();
    const continuationArgs = continuation?.args as
      | {
          organizationId: Id<"organizations">;
          cursor: string;
          generation: number;
        }
      | undefined;
    expect(continuationArgs?.organizationId).toBe(orgId);
    expect(continuationArgs?.generation).toBeTypeOf("number");

    const countPulled = () =>
      ctx.t.run(
        async (c) =>
          (
            await c.db
              .query("notifications")
              .withIndex("by_org_status", (q) =>
                q.eq("organizationId", orgId).eq("status", "pending"),
              )
              .collect()
          ).filter((row) => row.nextAttemptAt === requestedAt).length,
      );
    expect(await countPulled()).toBe(2_000);

    await ctx.t.run((c) =>
      continueQuietDeferredRecompute(
        { db: c.db, scheduler: spy.scheduler },
        {
          organizationId: orgId,
          cursor: continuationArgs?.cursor ?? "",
          ...(continuationArgs?.generation !== undefined
            ? { generation: continuationArgs.generation }
            : {}),
        },
      ),
    );
    expect(await countPulled()).toBe(total);
  }, 30_000);

  test("P2: full quiet-deferred notification batch schedules bounded continuation for later due rows", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrgFixture(
      ctx,
      "Final Review Queue Fairness Lab",
    );
    const { quietAt } = quietTimes(Date.now());
    await upsertQuiet(ctx, orgId, true);
    for (let i = 0; i < 3; i++) {
      await insertNotification(ctx, {
        organizationId: orgId,
        channel: "inApp",
        subject: `Subject ${i}`,
        idempotencyKey: `final-review-deferred-${i}`,
        fireAt: quietAt,
        nextAttemptAt: quietAt,
      });
    }
    const spy = makeSchedulerSpy();
    expect(await deliver(ctx, spy, quietAt, 2)).toMatchObject({
      processed: 2,
      deferred: 2,
      sent: 0,
      retried: 0,
    });
    expect(spy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
  });

  test("P2: full failing reminder batch schedules bounded continuation for later due reminders", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrgFixture(
      ctx,
      "Final Review Reminder Fairness Lab",
    );
    const now = Date.now() + 60_000;
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 3; i++) {
        await seedReminder(c.db, ctx, orgId, `final-review-reminder-${i}`, {
          referenceTime: now + HOUR_MS,
          fireAt: now,
          context: "not-json",
          attempts: 0,
          nextAttemptAt: now,
        });
      }
    });
    const spy = makeSchedulerSpy();
    expect(await dispatchReminders(ctx, now, spy, 2)).toMatchObject({
      dispatched: 0,
      notificationsCreated: 0,
      failed: 2,
      cancelled: 0,
    });
    expect(spy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
  });

  test("P1: reminder due loader skips future legacy and retry-backoff rows", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrgFixture(
      ctx,
      "Final Review Reminder Legacy Lab",
    );
    const now = Date.now() + 60_000;
    const dueId = await ctx.t.run(async (c) => {
      for (let i = 0; i < 50; i++)
        await seedReminder(c.db, ctx, orgId, `legacy-future-${i}`, {
          referenceTime: MAX_DATE_MS,
          fireAt: MAX_DATE_MS,
        });
      for (let i = 0; i < 200; i++) {
        await seedReminder(c.db, ctx, orgId, `retry-backoff-${i}`, {
          referenceTime: now + HOUR_MS,
          fireAt: now - HOUR_MS,
          attempts: 1,
          nextAttemptAt: now + HOUR_MS,
        });
      }
      return await seedReminder(c.db, ctx, orgId, "truly-due", {
        referenceTime: now + HOUR_MS,
        fireAt: now - 5 * 60_000,
        context: "not-json",
        attempts: 0,
        nextAttemptAt: now - 5 * 60_000,
      });
    });
    const result = await dispatchReminders(ctx, now, makeSchedulerSpy(), 50);
    expect(result.failed + result.cancelled + result.dispatched).toBe(1);
    expect((await dbGet(ctx, "reminders", dueId))?.attempts).toBe(1);
  });

  test("P2/P3: stale-revision webhook cancellation continues past the candidate pool", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrgFixture(ctx, "Final Review Webhook Stale Lab");
    const endpointId = await insertWebhookFixture(ctx, orgId, 1);
    const now = Date.now() + 120_000;
    const freshIds = await ctx.t.run(async (c) => {
      const fresh: Array<Id<"webhookDeliveries">> = [];
      for (let i = 0; i < 5; i++)
        fresh.push(
          await insertWebhookDelivery(c.db, {
            organizationId: orgId,
            endpointId,
            eventId: `fresh-${i}`,
            nextAttemptAt: now,
            revision: 1,
          }),
        );
      for (let i = 0; i < 100; i++)
        await insertWebhookDelivery(c.db, {
          organizationId: orgId,
          endpointId,
          eventId: `stale-${i}`,
          nextAttemptAt: now,
          revision: 0,
        });
      return fresh;
    });
    const spy = makeSchedulerSpy();
    const dispatchOk = (dispatchSpy = makeSchedulerSpy()) =>
      withActionScheduler(ctx, dispatchSpy, (actionCtx) =>
        dispatchDueWebhookDeliveries(
          actionCtx,
          { limit: 10, now },
          { fetchImpl: async () => new Response(null, { status: 204 }) },
        ),
      );
    expect(await dispatchOk(spy)).toMatchObject({
      processed: 5,
      delivered: 5,
      failed: 0,
      deadLettered: 0,
      cancelled: 55,
    });
    expect(spy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
    expect(await dispatchOk()).toMatchObject({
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
    expect(remaining.map((r) => r._id).sort()).toEqual(freshIds.slice().sort());
    expect(remaining.every((r) => r.status === "delivered")).toBe(true);
  });

  test("P2: full failing webhook batch schedules bounded continuation for later due rows", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrgFixture(
      ctx,
      "Final Review Webhook Failure Lab",
    );
    const endpointId = await insertWebhookFixture(ctx, orgId, 0);
    const now = Date.now() + 180_000;
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 3; i++)
        await insertWebhookDelivery(c.db, {
          organizationId: orgId,
          endpointId,
          eventId: `failure-${i}`,
          nextAttemptAt: now,
          revision: 0,
        });
    });
    const spy = makeSchedulerSpy();
    expect(
      await withActionScheduler(ctx, spy, (actionCtx) =>
        dispatchDueWebhookDeliveries(
          actionCtx,
          { limit: 2, now },
          { fetchImpl: async () => new Response(null, { status: 503 }) },
        ),
      ),
    ).toMatchObject({ processed: 2, delivered: 0, failed: 2, deadLettered: 0 });
    expect(spy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
  });

  test("P2: full blocked/failed outbox batch schedules bounded continuation", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 60_000;
    const { blockedIds, failedIds } = await ctx.t.run(async (c) => {
      await insertDomainEvent(c.db, {
        aggregateId: "final-review-blocked-agg",
        consumedAt: now,
        attempts: 5,
        nextAttemptAt: now,
        lastError: "dead-lettered state",
        deadLetteredAt: now,
        lane: "state",
      });
      const blockedIds = [
        await insertDomainEvent(c.db, {
          aggregateId: "final-review-blocked-agg",
          nextAttemptAt: 0,
          sequence: 2,
          lane: "effect",
        }),
        await insertDomainEvent(c.db, {
          aggregateId: "final-review-blocked-agg",
          nextAttemptAt: 0,
          sequence: 3,
          lane: "effect",
        }),
      ];
      const failedIds = [
        await insertDomainEvent(c.db, {
          aggregateType: "booking",
          aggregateId: "final-review-fail-1",
          eventType: "unknown.failure.event",
          nextAttemptAt: 0,
          lane: "effect",
        }),
        await insertDomainEvent(c.db, {
          aggregateType: "booking",
          aggregateId: "final-review-fail-2",
          eventType: "unknown.failure.event",
          nextAttemptAt: 0,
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
    expect(
      (await dbGet(ctx, "domainEvents", blockedIds[0] as Id<"domainEvents">))
        ?.nextAttemptAt,
    ).toBeGreaterThan(now);
    expect(
      (await dbGet(ctx, "domainEvents", blockedIds[1] as Id<"domainEvents">))
        ?.nextAttemptAt,
    ).toBe(0);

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
    const orgId = await createOrgFixture(ctx, "Final Review Unpark Lab", "UTC");
    const now = Date.now() + 60_000;
    const bookingId = await insertBooking(ctx.t, {
      organizationId: orgId,
      participantProfileId: ctx.makerId,
      title: "Unpark booking",
      description: "x",
      totalCents: 0,
    });
    const payload = JSON.stringify({ bookingId });
    const { blockerId, deferredId, retryId } = await ctx.t.run(async (c) => {
      const base = {
        organizationId: orgId,
        aggregateType: "booking" as const,
        aggregateId: bookingId,
        eventType: "booking.updated",
        payload,
        lane: "effect" as const,
      };
      return {
        blockerId: await insertDomainEvent(c.db, {
          ...base,
          nextAttemptAt: 0,
          sequence: 1,
        }),
        deferredId: await insertDomainEvent(c.db, {
          ...base,
          attempts: 1,
          lastError: "prior handler failure",
          nextAttemptAt: 0,
          sequence: 2,
        }),
        retryId: await insertDomainEvent(c.db, {
          ...base,
          attempts: 1,
          lastError: "genuine retry backoff",
          nextAttemptAt: now + 60_000,
          sequence: 3,
        }),
      };
    });

    expect(
      await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
        eventId: deferredId,
        now,
      }),
    ).toEqual({ status: "skipped" });
    expect(
      (await dbGet(ctx, "domainEvents", deferredId))?.nextAttemptAt,
    ).toBeGreaterThan(now);

    expect(
      await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
        eventId: blockerId,
        now,
      }),
    ).toEqual({ status: "processed" });
    const deferredAfter = await dbGet(ctx, "domainEvents", deferredId);
    const retryAfter = await dbGet(ctx, "domainEvents", retryId);
    expect(deferredAfter?.nextAttemptAt).toBe(0);
    expect(deferredAfter?.lastError).toBeUndefined();
    expect(retryAfter?.nextAttemptAt).toBe(now + 60_000);
    expect(retryAfter?.lastError).toBe("genuine retry backoff");
    await flushScheduledFunctions(ctx.t);
  });

  test("P3: leased due prefix beyond the bounded scan is parked forward so later eligible rows are claimed", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrgFixture(ctx, "Final Review Leased Prefix Lab");
    const endpointId = await insertWebhookFixture(ctx, orgId, 0);
    const now = Date.now() + 300_000;
    const leasedFuture = now + 60_000;
    const { leasedIds, eligibleIds } = await ctx.t.run(async (c) => {
      const leasedIds: Array<Id<"webhookDeliveries">> = [];
      for (let i = 0; i < 25; i++)
        leasedIds.push(
          await insertWebhookDelivery(c.db, {
            organizationId: orgId,
            endpointId,
            eventId: `leased-${i}`,
            nextAttemptAt: now - 5_000 + i,
            leaseUntil: leasedFuture,
            revision: 0,
          }),
        );
      const eligibleIds: Array<Id<"webhookDeliveries">> = [];
      for (let i = 0; i < 2; i++)
        eligibleIds.push(
          await insertWebhookDelivery(c.db, {
            organizationId: orgId,
            endpointId,
            eventId: `eligible-${i}`,
            nextAttemptAt: now - 1_000 + i,
            revision: 0,
          }),
        );
      return { leasedIds, eligibleIds };
    });

    const first = await ctx.t.run((c) =>
      claimDueWebhookDeliveries(c, { limit: 2, now }, { scanMaxRows: 20 }),
    );
    expect(first.deliveries).toEqual([]);
    expect(first.truncated).toBe(true);
    expect(first.parkedLeased).toBe(20);
    const parkedRows = await Promise.all(
      leasedIds.slice(0, 20).map((id) => dbGet(ctx, "webhookDeliveries", id)),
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
    expect(second.deliveries.map((d) => d._id)).toEqual(eligibleIds);
  });

  test("P3: boundary scheduling clamps wakes/retries to MAX_DATE_MS and terminates non-progressing retries", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrgFixture(
      ctx,
      "Final Review Boundary Lab",
      "UTC",
    );
    const nearMax = MAX_DATE_MS - 500;

    const nearRowId = await insertNotification(ctx, {
      organizationId: orgId,
      fireAt: nearMax,
      nextAttemptAt: nearMax,
      idempotencyKey: "final-review-boundary-queue",
    });
    const queueSpy = makeSchedulerSpy();
    expect(
      await deliver(ctx, queueSpy, nearMax, 10, failingTransientResend()),
    ).toMatchObject({ processed: 1, retried: 1 });
    expect((await dbGet(ctx, "notifications", nearRowId))?.nextAttemptAt).toBe(
      MAX_DATE_MS,
    );
    expect(queueSpy.runAt.every((call) => call.ts <= MAX_DATE_MS)).toBe(true);
    expect(queueSpy.runAt[0]?.ts).toBe(MAX_DATE_MS);
    await ctx.t.run((c) => c.db.delete("notifications", nearRowId));

    const maxRowId = await insertNotification(ctx, {
      organizationId: orgId,
      fireAt: MAX_DATE_MS,
      nextAttemptAt: MAX_DATE_MS,
      idempotencyKey: "final-review-boundary-queue-max",
    });
    expect(
      await deliver(
        ctx,
        makeSchedulerSpy(),
        MAX_DATE_MS,
        10,
        failingTransientResend(),
      ),
    ).toMatchObject({ processed: 1, retried: 0, deadLettered: 1 });
    expect((await dbGet(ctx, "notifications", maxRowId))?.status).toBe(
      "deadLetter",
    );

    const reminderSpy = makeSchedulerSpy();
    const reminderResult = await ctx.t.run((c) =>
      scheduleReminders(
        { db: c.db, scheduler: reminderSpy.scheduler },
        {
          organizationId: orgId,
          recipientProfileId: ctx.makerId,
          aggregateType: "custom",
          aggregateId: "final-review-boundary-reminder",
          reminderKey: "custom.upcoming",
          referenceTime: MAX_DATE_MS + HOUR_MS + 60_000,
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

    const failureEventId = await ctx.t.run((c) =>
      insertDomainEvent(c.db, {
        aggregateType: "booking",
        aggregateId: "final-review-boundary-event",
        eventType: "unknown.failure.event",
        nextAttemptAt: 0,
        lane: "effect",
      }),
    );
    expect(
      await ctx.t.mutation(internal.bookings.outbox.recordDomainEventFailure, {
        eventId: failureEventId,
        error: "boundary failure",
        now: MAX_DATE_MS,
      }),
    ).toMatchObject({ recorded: true, attempts: 1, deadLettered: true });

    const endpointId = await insertWebhookFixture(ctx, orgId, 0);
    const deliveryId = await ctx.t.run((c) =>
      insertWebhookDelivery(c.db, {
        organizationId: orgId,
        endpointId,
        eventId: "final-review-boundary-webhook",
        nextAttemptAt: MAX_DATE_MS,
        revision: 0,
      }),
    );
    expect(
      await ctx.t.run((c) =>
        recordWebhookDeliveryResult(c, {
          deliveryId,
          success: false,
          statusCode: 503,
          error: "boundary failure",
          now: MAX_DATE_MS,
          leaseToken: undefined,
        }),
      ),
    ).toMatchObject({ attempt: 1, status: "deadLetter", deadLettered: true });
  });

  test("head-of-line stale future-fire reminders cannot hide a due reminder from hasDueReminders, sweep, or dispatch", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrgFixture(
      ctx,
      "Final Review Reminder Head Of Line Lab",
    );
    const now = Date.now() + 120_000;
    const staleFireAt = now + HOUR_MS;
    const { staleIds, dueId } = await ctx.t.run(async (c) => {
      const staleIds: Array<Id<"reminders">> = [];
      for (let i = 0; i < 25; i++) {
        staleIds.push(
          await seedReminder(c.db, ctx, orgId, `final-review-stale-head-${i}`, {
            referenceTime: staleFireAt,
            fireAt: staleFireAt,
            attempts: 0,
            nextAttemptAt: now - 60_000 + i,
          }),
        );
      }
      const dueId = await seedReminder(
        c.db,
        ctx,
        orgId,
        "final-review-truly-due-head",
        {
          referenceTime: now + HOUR_MS,
          fireAt: now - 1_000,
          context: JSON.stringify({
            bookingTitle: "Head-of-line due",
            participantName: "Maker",
            startsAt: new Date(now + HOUR_MS).toISOString(),
          }),
          attempts: 0,
          nextAttemptAt: now - 1_000,
        },
      );
      return { staleIds, dueId };
    });

    expect(await hasDue(ctx, now)).toBe(true);
    const sweepSpy = makeSchedulerSpy();
    expect(
      (
        await ctx.t.run((c) =>
          sweepDueQueues({ db: c.db, scheduler: sweepSpy.scheduler }, { now }),
        )
      ).reminders,
    ).toBe(true);
    expect(sweepSpy.runAfter).toHaveLength(1);
    expect(sweepSpy.runAfter[0]?.delay).toBe(0);

    const dispatchSpy = makeSchedulerSpy();
    expect(await dispatchReminders(ctx, now, dispatchSpy)).toMatchObject({
      dispatched: 1,
      notificationsCreated: 1,
      failed: 0,
      cancelled: 0,
    });
    expect(dispatchSpy.runAt.some((call) => call.ts === staleFireAt)).toBe(
      true,
    );
    expect((await dbGet(ctx, "reminders", dueId))?.status).toBe("dispatched");
    const staleRows = await Promise.all(
      staleIds.map((id) => dbGet(ctx, "reminders", id)),
    );
    expect(
      staleRows.every(
        (row) =>
          row?.status === "scheduled" &&
          row.nextAttemptAt === row.fireAt &&
          row.fireAt === staleFireAt,
      ),
    ).toBe(true);

    await ctx.t.run(async (c) => {
      for (let i = 0; i < 100; i++)
        await seedReminder(
          c.db,
          ctx,
          orgId,
          `final-review-stale-backlog-${i}`,
          {
            referenceTime: staleFireAt,
            fireAt: staleFireAt,
            attempts: 0,
            nextAttemptAt: now - 60_000,
          },
        );
    });
    expect(await hasDue(ctx, now)).toBe(true);
    const backlogSpy = makeSchedulerSpy();
    expect(await dispatchReminders(ctx, now, backlogSpy, 50)).toMatchObject({
      dispatched: 0,
      notificationsCreated: 0,
      failed: 0,
      cancelled: 0,
    });
    expect(backlogSpy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
    expect(backlogSpy.runAt).toHaveLength(1);
    expect(backlogSpy.runAt[0]?.ts).toBe(staleFireAt);
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("reminders")
          .withIndex("by_status_next_fire", (q) =>
            q
              .eq("status", "scheduled")
              .gte("nextAttemptAt", -MAX_DATE_MS)
              .lte("nextAttemptAt", now),
          )
          .take(100),
      ),
    ).toHaveLength(50);

    const malformedIds = await ctx.t.run(async (c) => [
      await seedReminder(c.db, ctx, orgId, "malformed-nan", {
        referenceTime: now + HOUR_MS,
        fireAt: Number.NaN,
        attempts: 0,
        nextAttemptAt: now - 1_000,
      }),
      await seedReminder(c.db, ctx, orgId, "malformed-inf", {
        referenceTime: now + HOUR_MS,
        fireAt: Number.POSITIVE_INFINITY,
        attempts: 0,
        nextAttemptAt: now - 1_000,
      }),
      await seedReminder(c.db, ctx, orgId, "malformed-max-date", {
        referenceTime: MAX_DATE_MS,
        fireAt: MAX_DATE_MS + 10_000,
        attempts: 0,
        nextAttemptAt: now - 1_000,
      }),
    ]);
    expect(
      (await dispatchReminders(ctx, MAX_DATE_MS, makeSchedulerSpy(), 200))
        .cancelled,
    ).toBeGreaterThanOrEqual(3);
    expect(
      (
        await Promise.all(malformedIds.map((id) => dbGet(ctx, "reminders", id)))
      ).every((r) => r?.status === "cancelled"),
    ).toBe(true);
  });

  test("distinct parked and retry wake-ups do not swallow each other, and full legacyDue scans continue past -Infinity rows", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrgFixture(
      ctx,
      "Final Review Distinct Reminder Wakes Lab",
    );
    const now = Date.now();
    const parkedFireAt = now + 5_000;

    await ctx.t.run(async (c) => {
      await seedReminder(c.db, ctx, orgId, "distinct-parked", {
        referenceTime: now + HOUR_MS,
        fireAt: parkedFireAt,
        attempts: 0,
        nextAttemptAt: now - 1_000,
      });
      await seedReminder(c.db, ctx, orgId, "distinct-retry", {
        referenceTime: now + HOUR_MS,
        fireAt: now - 1_000,
        context: "not-json",
        attempts: 0,
        nextAttemptAt: now - 1_000,
      });
    });
    const wakeSpy = makeSchedulerSpy();
    expect((await dispatchReminders(ctx, now, wakeSpy, 10)).failed).toBe(1);
    expect(wakeSpy.runAt.map((call) => call.ts).sort((a, b) => a - b)).toEqual([
      parkedFireAt,
      now + 30_000,
    ]);

    await ctx.t.run((c) =>
      seedReminder(c.db, ctx, orgId, "probe-nan", {
        referenceTime: now + HOUR_MS,
        fireAt: Number.NaN,
        attempts: 0,
        nextAttemptAt: now - 1_000,
      }),
    );
    expect(await hasDue(ctx, now)).toBe(true);
    await dispatchReminders(ctx, now, undefined, 10);

    const { negInfId, legacyIds } = await ctx.t.run(async (c) => {
      const negInfId = await seedReminder(c.db, ctx, orgId, "legacy-neg-inf", {
        referenceTime: now + HOUR_MS,
        fireAt: Number.NEGATIVE_INFINITY,
      });
      const legacyIds: Array<Id<"reminders">> = [];
      for (let i = 0; i < 2; i++) {
        legacyIds.push(
          await seedReminder(c.db, ctx, orgId, `legacy-valid-${i}`, {
            referenceTime: now + HOUR_MS,
            fireAt: now - 1_000 + i,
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
    const legacyResult = await dispatchReminders(ctx, now, legacySpy, 2);
    expect(legacyResult.cancelled).toBe(1);
    expect(legacyResult.dispatched).toBe(1);
    expect(legacySpy.runAfter.some((call) => call.delay === 1_000)).toBe(true);
    expect((await dbGet(ctx, "reminders", negInfId))?.status).toBe("cancelled");
    expect((await dispatchReminders(ctx, now, undefined, 2)).dispatched).toBe(
      1,
    );
    expect(
      (
        await Promise.all(legacyIds.map((id) => dbGet(ctx, "reminders", id)))
      ).every((r) => r?.status === "dispatched"),
    ).toBe(true);
  });
});
