import { describe, expect, test } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../convex/_generated/server";
import { MAX_DATE_MS } from "../convex/lib/invariants";
import { scheduleReminders } from "../convex/notify/service/reminders";
import { processDomainEventsService } from "../convex/outbox/service/outbox";
import { addMember, HOUR_MS, insertBooking, insertOrg } from "./fixtures";
import { flushScheduledFunctions, setupUsers, type TestSetup } from "./helper";

type SchedulerLike = Parameters<typeof scheduleReminders>[0]["scheduler"];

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
  spy: ReturnType<typeof makeSchedulerSpy>,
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
  if (timeZone !== "Asia/Manila") {
    await ctx.t.run((c) =>
      c.db.patch("organizations", organizationId, { timeZone }),
    );
  }
  await addMember(ctx, organizationId, ctx.makerId, "owner");
  return organizationId;
}

type NewDomainEvent = Omit<Doc<"domainEvents">, "_id" | "_creationTime">;
const insertDomainEvent = (
  db: MutationCtx["db"],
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

  test("P3: boundary scheduling clamps reminder jobs to MAX_DATE_MS and skips past-max reminders", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrgFixture(
      ctx,
      "Final Review Boundary Lab",
      "UTC",
    );
    const nearMax = MAX_DATE_MS - 500;
    const { reminderResult, reminderRunAts, boundaryReminder, atMax } =
      await ctx.t.run(async (c) => {
        const reminderRunAts: number[] = [];
        const scheduler = {
          runAt: async (
            ts: number,
            fn: Parameters<typeof c.scheduler.runAt>[1],
            args: Parameters<typeof c.scheduler.runAt>[2],
          ) => {
            reminderRunAts.push(ts);
            return await c.scheduler.runAt(ts, fn, args);
          },
          runAfter: c.scheduler.runAfter.bind(c.scheduler),
          cancel: c.scheduler.cancel.bind(c.scheduler),
        } as unknown as SchedulerLike;
        const reminderResult = await scheduleReminders(
          { db: c.db, scheduler },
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
        );
        const boundaryReminder = await c.db
          .query("reminders")
          .withIndex("by_aggregate", (q) =>
            q
              .eq("organizationId", orgId)
              .eq("aggregateType", "custom")
              .eq("aggregateId", "final-review-boundary-reminder"),
          )
          .first();
        const atMaxRunAts: number[] = [];
        const atMaxScheduler = {
          runAt: async (
            ts: number,
            fn: Parameters<typeof c.scheduler.runAt>[1],
            args: Parameters<typeof c.scheduler.runAt>[2],
          ) => {
            atMaxRunAts.push(ts);
            return await c.scheduler.runAt(ts, fn, args);
          },
          runAfter: c.scheduler.runAfter.bind(c.scheduler),
          cancel: c.scheduler.cancel.bind(c.scheduler),
        } as unknown as SchedulerLike;
        const atMaxResult = await scheduleReminders(
          { db: c.db, scheduler: atMaxScheduler },
          {
            organizationId: orgId,
            recipientProfileId: ctx.makerId,
            aggregateType: "custom",
            aggregateId: "final-review-boundary-past",
            reminderKey: "custom.upcoming",
            referenceTime: MAX_DATE_MS + HOUR_MS + 60_000,
            context: { title: "Past max" },
            now: MAX_DATE_MS,
          },
        );
        return {
          reminderResult,
          reminderRunAts,
          boundaryReminder,
          atMax: { scheduled: atMaxResult.scheduled, runAts: atMaxRunAts },
        };
      });
    expect(reminderResult.scheduled).toBe(1);
    expect(reminderRunAts).toEqual([MAX_DATE_MS]);
    expect(boundaryReminder).toMatchObject({
      status: "scheduled",
      fireAt: MAX_DATE_MS,
    });
    expect(boundaryReminder?.scheduledFunctionId).toBeTruthy();
    expect(atMax.scheduled).toBe(0);
    expect(atMax.runAts).toEqual([]);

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
  });
});
