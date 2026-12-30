import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { assertBoundedRows } from "../convex/lib/boundedRows";
import * as notifyService from "../convex/notify/service";
import {
  cancelPendingNotificationsForAggregate,
  cancelScheduledRemindersForAggregate,
  getNotificationStatusCountsForOrg,
  listNotificationFailureProjectionForOrg,
  listNotificationsForOrg,
} from "../convex/notify/service";
import { processEmailEvent } from "../convex/notify/service/emailEvents";
import { insertNotification, insertOrg } from "./fixtures";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type NotificationStatus = Doc<"notifications">["status"];
type ReminderStatus = Doc<"reminders">["status"];

const BASE_TIME = 1_800_000_000_000;

const seedNotif = (ctx: Ctx, args: Parameters<typeof insertNotification>[1]) =>
  insertNotification(ctx, {
    recipientProfileId: ctx.harleyId,
    eventType: "outbox.event",
    subject: "Subject line",
    body: "<p>Secret body</p>",
    payload: JSON.stringify({ bookingTitle: "Secret payload" }),
    fireAt: BASE_TIME,
    nextAttemptAt: BASE_TIME,
    ...args,
  });

const seedReminder = (
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    aggregateType: string;
    aggregateId: string;
    status: ReminderStatus;
    idempotencyKey: string;
    lastError?: string;
  },
) =>
  ctx.t.run((c) =>
    c.db.insert("reminders", {
      ...args,
      recipientProfileId: ctx.harleyId,
      reminderKey: "booking.upcoming",
      referenceTime: BASE_TIME,
      offsetMinutesBefore: 60,
      fireAt: BASE_TIME - 60_000,
      channel: "email",
      context: JSON.stringify({ bookingTitle: "Reminder" }),
      attempts: 0,
    }),
  );

const auditsOf = (ctx: Ctx) =>
  ctx.t.run((c) => c.db.query("auditEvents").collect());

describe("notify service API additions", () => {
  test("dead-letter failure projection is org-scoped, bounded, truncated, and privacy-safe", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Notify Failure Org A");
    const orgB = await insertOrg(ctx, "Notify Failure Org B");

    const deadIds = await Promise.all(
      (
        [
          ["booking.created", "failure-a-1", 5, "first failure"],
          ["booking.cancelled", "failure-a-2", 4, "second failure"],
          ["reminder.upcoming", "failure-a-3", 5, "third failure"],
        ] as const
      ).map(([templateKey, idempotencyKey, attempts, lastError]) =>
        seedNotif(ctx, {
          organizationId: orgA,
          status: "deadLetter",
          templateKey,
          idempotencyKey,
          attempts,
          lastError,
        }),
      ),
    );
    for (const [status, idempotencyKey] of [
      ["pending", "failure-a-pending"],
      ["sent", "failure-a-sent"],
      ["cancelled", "failure-a-cancelled"],
    ] as const) {
      await seedNotif(ctx, {
        organizationId: orgA,
        status,
        templateKey: "booking.created",
        idempotencyKey,
      });
    }
    for (const [idempotencyKey, lastError] of [
      ["failure-b-1", "other org failure"],
      ["failure-b-2", "other org failure 2"],
    ] as const) {
      await seedNotif(ctx, {
        organizationId: orgB,
        status: "deadLetter",
        templateKey: "booking.created",
        idempotencyKey,
        attempts: 5,
        lastError,
      });
    }

    const listFailures = (
      args: Parameters<typeof listNotificationFailureProjectionForOrg>[1],
    ) => ctx.t.run((c) => listNotificationFailureProjectionForOrg(c, args));

    const full = await listFailures({
      organizationId: orgA,
      limit: 100,
      recentLimit: 2,
      now: BASE_TIME,
    });
    expect(full.count).toBe(3);
    expect(full.items).toHaveLength(3);
    expect(full.recent).toHaveLength(2);
    expect(full.truncated).toBe(false);
    expect(full.items.map((e) => e.notificationId).sort()).toEqual(
      [...deadIds].sort(),
    );
    for (const entry of full.items) {
      expect(entry.channel).toBe("email");
      expect(entry.lastError).toMatch(/failure/);
      expect(typeof entry.createdAt).toBe("number");
      for (const secret of [
        "payload",
        "body",
        "idempotencyKey",
        "recipientProfileId",
      ]) {
        expect(secret in entry).toBe(false);
      }
    }

    const bounded = await listFailures({
      organizationId: orgA,
      limit: 2,
      recentLimit: 1,
    });
    expect(bounded).toMatchObject({
      count: 2,
      truncated: true,
      recent: [bounded.items[0]],
    });
    expect(bounded.items).toHaveLength(2);

    const defaultRecent = await listFailures({
      organizationId: orgA,
      limit: 2,
    });
    expect(defaultRecent.recent).toHaveLength(2);
    expect(defaultRecent).toMatchObject({ count: 2, truncated: true });

    const exact = await listFailures({
      organizationId: orgA,
      limit: 3,
      recentLimit: 3,
    });
    expect(exact).toMatchObject({ count: 3, truncated: false });
    expect(exact.recent).toHaveLength(3);

    const otherOrg = await listFailures({ organizationId: orgB, limit: 10 });
    expect(otherOrg.count).toBe(2);
    expect(otherOrg.items.every((e) => e.lastError?.startsWith("other"))).toBe(
      true,
    );

    for (const badLimit of [0, 201, 1.5, Number.NaN]) {
      await expect(
        listFailures({ organizationId: orgA, limit: badLimit }),
      ).rejects.toThrow(/limit must be an integer in \[1, 200\]/);
    }
    await expect(
      listFailures({ organizationId: orgA, limit: 2, recentLimit: 3 }),
    ).rejects.toThrow(/recentLimit must be an integer in \[1, 2\]/);
    await expect(
      listFailures({ organizationId: orgA, now: 1.5 }),
    ).rejects.toThrow(/now must be a safe-integer epoch-ms timestamp/);
  });

  test("notification status counts are bounded and org-scoped", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Notify Counts Org A");
    const orgB = await insertOrg(ctx, "Notify Counts Org B");

    let seq = 0;
    for (const [status, count] of [
      ["pending", 2],
      ["sent", 3],
      ["deadLetter", 1],
      ["cancelled", 4],
    ] as Array<[NotificationStatus, number]>) {
      for (let i = 0; i < count; i++) {
        await seedNotif(ctx, {
          organizationId: orgA,
          status,
          templateKey: "booking.created",
          idempotencyKey: `counts-a-${seq++}`,
          ...(status === "deadLetter" ? { lastError: "dead" } : {}),
        });
      }
    }
    for (const [status, idempotencyKey] of [
      ["sent", "counts-b-1"],
      ["pending", "counts-b-2"],
    ] as const) {
      await seedNotif(ctx, {
        organizationId: orgB,
        status,
        templateKey: "booking.created",
        idempotencyKey,
      });
    }

    const getCounts = (
      args: Parameters<typeof getNotificationStatusCountsForOrg>[1],
    ) => ctx.t.run((c) => getNotificationStatusCountsForOrg(c, args));

    expect(await getCounts({ organizationId: orgA })).toEqual({
      counts: { pending: 2, sent: 3, deadLetter: 1, cancelled: 4 },
      total: 10,
      truncated: false,
    });

    const truncated = await getCounts({ organizationId: orgA, limit: 4 });
    expect(truncated).toMatchObject({ total: 4, truncated: true });
    expect(Object.values(truncated.counts).reduce((sum, v) => sum + v, 0)).toBe(
      4,
    );
    expect(truncated.counts.pending).toBeLessThanOrEqual(2);
    expect(truncated.counts.sent).toBeLessThanOrEqual(3);
    expect(truncated.counts.deadLetter).toBeLessThanOrEqual(1);
    expect(truncated.counts.cancelled).toBeLessThanOrEqual(4);

    expect(await getCounts({ organizationId: orgB })).toEqual({
      counts: { pending: 1, sent: 1, deadLetter: 0, cancelled: 0 },
      total: 2,
      truncated: false,
    });

    const filteredList = await ctx.t.run((c) =>
      listNotificationsForOrg(c, {
        organizationId: orgA,
        status: "pending",
        limit: 10,
      }),
    );
    expect(filteredList).toHaveLength(2);
    expect(filteredList.every((row) => row.status === "pending")).toBe(true);

    for (const badLimit of [0, 2001, 2.5]) {
      await expect(
        getCounts({ organizationId: orgA, limit: badLimit }),
      ).rejects.toThrow(/limit must be an integer in \[1, 2000\]/);
    }
  });

  test("pending aggregate cancellation respects template filters, caps, org scope, and audits once", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Notify Cancel Org A");
    const orgB = await insertOrg(ctx, "Notify Cancel Org B");

    const [
      cancelCancelled,
      cancelStatusChanged,
      untouchedCreated,
      untouchedSent,
      untouchedOtherAgg,
      untouchedOtherOrg,
    ] = await Promise.all(
      (
        [
          [orgA, "pending", "booking.cancelled", "agg-1", "cancel-1"],
          [orgA, "pending", "booking.statusChanged", "agg-1", "cancel-2"],
          [orgA, "pending", "booking.created", "agg-1", "cancel-3"],
          [orgA, "sent", "booking.cancelled", "agg-1", "cancel-4"],
          [orgA, "pending", "booking.cancelled", "agg-2", "cancel-5"],
          [orgB, "pending", "booking.cancelled", "agg-1", "cancel-6"],
        ] as const
      ).map(
        ([organizationId, status, templateKey, aggregateId, idempotencyKey]) =>
          seedNotif(ctx, {
            organizationId,
            status,
            templateKey,
            aggregateType: "booking",
            aggregateId,
            idempotencyKey,
          }),
      ),
    );
    if (
      !cancelCancelled ||
      !cancelStatusChanged ||
      !untouchedCreated ||
      !untouchedSent ||
      !untouchedOtherAgg ||
      !untouchedOtherOrg
    ) {
      throw new Error("failed to seed notifications");
    }

    const cancelPending = (
      args: Parameters<typeof cancelPendingNotificationsForAggregate>[1],
    ) => ctx.t.run((c) => cancelPendingNotificationsForAggregate(c, args));

    expect(
      await cancelPending({
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-1",
        templateKeys: ["booking.cancelled", "booking.statusChanged"],
        reason: "  stale booking status  ",
      }),
    ).toBe(2);

    const rows = await ctx.t.run(async (c) => ({
      cancelCancelled: await c.db.get("notifications", cancelCancelled),
      cancelStatusChanged: await c.db.get("notifications", cancelStatusChanged),
      untouchedCreated: await c.db.get("notifications", untouchedCreated),
      untouchedSent: await c.db.get("notifications", untouchedSent),
      untouchedOtherAgg: await c.db.get("notifications", untouchedOtherAgg),
      untouchedOtherOrg: await c.db.get("notifications", untouchedOtherOrg),
    }));
    expect(rows.cancelCancelled).toMatchObject({
      status: "cancelled",
      lastError: "stale booking status",
    });
    expect(rows.cancelStatusChanged).toMatchObject({
      status: "cancelled",
      lastError: "stale booking status",
    });
    expect(rows.untouchedCreated?.status).toBe("pending");
    expect(rows.untouchedSent?.status).toBe("sent");
    expect(rows.untouchedSent?.lastError).toBeUndefined();
    expect(rows.untouchedOtherAgg?.status).toBe("pending");
    expect(rows.untouchedOtherOrg?.status).toBe("pending");
    const audits = await auditsOf(ctx);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      organizationId: orgA,
      action: "notifications.cancelledForAggregate",
      targetType: "notificationBatch",
      targetId: "agg-1",
      details: "cancelled=2 reason=stale booking status",
    });

    expect(
      await cancelPending({
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-1",
        templateKeys: ["booking.cancelled", "booking.statusChanged"],
        reason: "stale booking status",
      }),
    ).toBe(0);
    expect(await auditsOf(ctx)).toHaveLength(1);

    for (const key of ["overflow-1", "overflow-2", "overflow-3"]) {
      await seedNotif(ctx, {
        organizationId: orgA,
        status: "pending",
        templateKey: "booking.cancelled",
        aggregateType: "booking",
        aggregateId: "agg-overflow",
        idempotencyKey: key,
      });
    }
    await expect(
      cancelPending({
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-overflow",
        reason: "too many",
        limit: 2,
      }),
    ).rejects.toThrow(/Too many notifications for aggregate cancellation/);
    const overflowRows = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", orgA)
            .eq("aggregateType", "booking")
            .eq("aggregateId", "agg-overflow"),
        )
        .collect(),
    );
    expect(overflowRows.every((row) => row.status === "pending")).toBe(true);

    for (const [extra, pattern] of [
      [{ reason: "   " }, /reason must not be empty/],
      [
        { reason: "bad limit", limit: 501 },
        /limit must be an integer in \[1, 500\]/,
      ],
      [
        { reason: "bad template", templateKeys: [""] },
        /templateKeys entries must be non-empty strings/,
      ],
    ] as const) {
      await expect(
        cancelPending({
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-1",
          ...extra,
        }),
      ).rejects.toThrow(pattern);
    }
  });

  test("scheduled-only reminder cancellation leaves notifications alone, is bounded, and org-scoped", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Notify Reminder Cancel Org A");
    const orgB = await insertOrg(ctx, "Notify Reminder Cancel Org B");

    const [
      scheduledA1,
      scheduledA2,
      dispatched,
      otherAggregate,
      otherOrg,
      pendingNotification,
    ] = await Promise.all([
      seedReminder(ctx, {
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-1",
        status: "scheduled",
        idempotencyKey: "rem-cancel-1",
      }),
      seedReminder(ctx, {
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-1",
        status: "scheduled",
        idempotencyKey: "rem-cancel-2",
      }),
      seedReminder(ctx, {
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-1",
        status: "dispatched",
        idempotencyKey: "rem-cancel-3",
      }),
      seedReminder(ctx, {
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-2",
        status: "scheduled",
        idempotencyKey: "rem-cancel-4",
      }),
      seedReminder(ctx, {
        organizationId: orgB,
        aggregateType: "booking",
        aggregateId: "agg-1",
        status: "scheduled",
        idempotencyKey: "rem-cancel-5",
      }),
      seedNotif(ctx, {
        organizationId: orgA,
        status: "pending",
        templateKey: "payment.recorded",
        aggregateType: "booking",
        aggregateId: "agg-1",
        idempotencyKey: "rem-cancel-notif-pending",
      }),
    ]);

    const cancelReminders = (
      args: Parameters<typeof cancelScheduledRemindersForAggregate>[1],
    ) => ctx.t.run((c) => cancelScheduledRemindersForAggregate(c, args));

    expect(
      await cancelReminders({
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-1",
        reason: "  Booking status is terminal  ",
      }),
    ).toBe(2);

    const result = await ctx.t.run(async (c) => ({
      scheduledA1: await c.db.get("reminders", scheduledA1),
      scheduledA2: await c.db.get("reminders", scheduledA2),
      dispatched: await c.db.get("reminders", dispatched),
      otherAggregate: await c.db.get("reminders", otherAggregate),
      otherOrg: await c.db.get("reminders", otherOrg),
      pendingNotification: await c.db.get("notifications", pendingNotification),
    }));
    expect(result.scheduledA1).toMatchObject({
      status: "cancelled",
      lastError: "Booking status is terminal",
    });
    expect(result.scheduledA2).toMatchObject({
      status: "cancelled",
      lastError: "Booking status is terminal",
    });
    expect(result.dispatched?.status).toBe("dispatched");
    expect(result.otherAggregate?.status).toBe("scheduled");
    expect(result.otherOrg?.status).toBe("scheduled");
    expect(result.pendingNotification?.status).toBe("pending");
    const audits = await auditsOf(ctx);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      organizationId: orgA,
      action: "reminders.cancelledForAggregate",
      targetType: "reminderBatch",
      targetId: "agg-1",
      details: "cancelled=2 reason=Booking status is terminal",
    });

    for (const key of ["rem-overflow-1", "rem-overflow-2", "rem-overflow-3"]) {
      await seedReminder(ctx, {
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-overflow",
        status: "scheduled",
        idempotencyKey: key,
      });
    }
    await expect(
      cancelReminders({
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-overflow",
        reason: "too many",
        limit: 2,
      }),
    ).rejects.toThrow(/Too many reminders for aggregate cancellation/);
    const overflowRows = await ctx.t.run((c) =>
      c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", orgA)
            .eq("aggregateType", "booking")
            .eq("aggregateId", "agg-overflow"),
        )
        .collect(),
    );
    expect(overflowRows.every((row) => row.status === "scheduled")).toBe(true);

    for (const [extra, pattern] of [
      [{ reason: "   " }, /reason must not be empty/],
      [
        { reason: "bad limit", limit: 501 },
        /limit must be an integer in \[1, 500\]/,
      ],
    ] as const) {
      await expect(
        cancelReminders({
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-1",
          ...extra,
        }),
      ).rejects.toThrow(pattern);
    }
  });

  test("notify service barrel re-exports every notify submodule API", () => {
    for (const fn of [
      notifyService.sendAnnouncementForOrg,
      notifyService.processEmailEvent,
      notifyService.getPreferencesFor,
      notifyService.setNotificationPreferencesForUser,
      notifyService.enqueueNotification,
      notifyService.cancelNotificationsForAggregate,
      notifyService.cancelNotificationsForAggregateBatch,
      notifyService.cancelPendingNotificationsForAggregate,
      notifyService.deliverDueNotifications,
      notifyService.listNotificationsForOrg,
      notifyService.listMyNotificationsForOrg,
      notifyService.listNotificationDeliveriesForOrg,
      notifyService.listNotificationFailureProjectionForOrg,
      notifyService.getNotificationStatusCountsForOrg,
      notifyService.reconcileNotificationDeliveryProviderStatus,
      notifyService.reconcileNotificationProviderStatuses,
      notifyService.scheduleReminders,
      notifyService.cancelRemindersForAggregate,
      notifyService.cancelRemindersForAggregateBatch,
      notifyService.cancelScheduledRemindersForAggregate,
      notifyService.dispatchDueReminders,
      notifyService.listRemindersForOrg,
      notifyService.resolveTemplate,
      notifyService.getNotificationTemplateById,
      notifyService.upsertNotificationTemplateForOrg,
      notifyService.archiveNotificationTemplateForOrg,
      notifyService.listNotificationTemplatesForOrg,
      notifyService.getNotificationSettingsForOrg,
      notifyService.upsertNotificationSettingsForOrg,
      notifyService.buildNotificationEmailHtml,
      notifyService.normalizeRecipientEmail,
    ]) {
      expect(typeof fn).toBe("function");
    }
    expect(notifyService.DEFAULT_NOTIFICATION_SETTINGS).toEqual({
      quietHoursEnabled: false,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
    expect(notifyService.MAX_NOTIFICATION_STATUS_SCAN_ROWS).toBe(2000);
  });

  test("assertBoundedRows enforces caps and rejects non-positive limits", () => {
    const rows = [{ id: 1 }, { id: 2 }];
    expect(assertBoundedRows(rows, 2, "Fixture rows")).toBe(rows);
    expect(assertBoundedRows([], 1, "Fixture rows")).toEqual([]);
    const overflow = Array.from({ length: 4 }, (_, index) => ({ index }));
    expect(() => assertBoundedRows(overflow, 3, "Fixture rows")).toThrowError(
      ConvexError,
    );
    expect(() => assertBoundedRows(overflow, 3, "Fixture rows")).toThrow(
      /Fixture rows exceeds the maximum of 3 rows/,
    );
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => assertBoundedRows([], limit, "Fixture rows")).toThrow(
        /positive safe integer/,
      );
    }
  });

  test("processEmailEvent bounds provider-message delivery rows at 501", async () => {
    let requestedTable = "";
    let requestedIndex = "";
    let requestedTake = 0;
    const rows = Array.from({ length: 501 }, (_, index) => ({ index }));
    const fakeDb = {
      query(table: string) {
        requestedTable = table;
        return {
          withIndex(
            index: string,
            callback: (q: {
              eq(field: string, value: string): unknown;
            }) => unknown,
          ) {
            requestedIndex = index;
            callback({ eq: () => undefined });
            return {
              async take(limit: number) {
                requestedTake = limit;
                return rows.slice(0, limit);
              },
            };
          },
        };
      },
    };
    const ctx = { db: fakeDb } as unknown as Parameters<
      typeof processEmailEvent
    >[0];
    const args = {
      id: "email-provider-message-1",
      event: { type: "email.delivered", data: {} },
    } as unknown as Parameters<typeof processEmailEvent>[1];

    await expect(processEmailEvent(ctx, args)).rejects.toThrow(
      /Notification deliveries for provider message exceeds the maximum of 500 rows/,
    );
    expect(requestedTable).toBe("notificationDeliveries");
    expect(requestedIndex).toBe("by_provider_message");
    expect(requestedTake).toBe(501);
  });
});
