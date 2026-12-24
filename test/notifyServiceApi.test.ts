import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
import * as notifyService from "../convex/notify/service";
import {
  cancelPendingNotificationsForAggregate,
  cancelScheduledRemindersForAggregate,
  countNotificationsByOrgStatus,
  getNotificationStatusCountsForOrg,
  listNotificationFailureProjectionForOrg,
  listNotificationsForOrg,
  listStuckSentNotificationsForOrg,
} from "../convex/notify/service";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type NotificationStatus = Doc<"notifications">["status"];
type ReminderStatus = Doc<"reminders">["status"];

const BASE_TIME = 1_800_000_000_000;

async function insertOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  return await ctx.t.run((c) =>
    c.db.insert("organizations", {
      name,
      slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    }),
  );
}

async function insertNotification(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    recipientProfileId?: Id<"userProfile">;
    status: NotificationStatus;
    templateKey: string;
    aggregateType?: string;
    aggregateId?: string;
    idempotencyKey: string;
    attempts?: number;
    lastError?: string;
    sentAt?: number;
  },
): Promise<Id<"notifications">> {
  return await ctx.t.run((c) =>
    c.db.insert("notifications", {
      organizationId: args.organizationId,
      recipientProfileId: args.recipientProfileId ?? ctx.harleyId,
      channel: "email",
      templateKey: args.templateKey,
      eventType: "outbox.event",
      ...(args.aggregateType !== undefined
        ? { aggregateType: args.aggregateType }
        : {}),
      ...(args.aggregateId !== undefined
        ? { aggregateId: args.aggregateId }
        : {}),
      subject: "Subject line",
      body: "<p>Secret body</p>",
      payload: JSON.stringify({ bookingTitle: "Secret payload" }),
      status: args.status,
      idempotencyKey: args.idempotencyKey,
      fireAt: BASE_TIME,
      nextAttemptAt: BASE_TIME,
      attempts: args.attempts ?? (args.status === "pending" ? 0 : 1),
      ...(args.lastError !== undefined ? { lastError: args.lastError } : {}),
      ...(args.sentAt !== undefined ? { sentAt: args.sentAt } : {}),
    }),
  );
}

async function insertReminder(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    aggregateType: string;
    aggregateId: string;
    status: ReminderStatus;
    idempotencyKey: string;
    lastError?: string;
  },
): Promise<Id<"reminders">> {
  return await ctx.t.run((c) =>
    c.db.insert("reminders", {
      organizationId: args.organizationId,
      recipientProfileId: ctx.harleyId,
      aggregateType: args.aggregateType,
      aggregateId: args.aggregateId,
      reminderKey: "booking.upcoming",
      referenceTime: BASE_TIME,
      offsetMinutesBefore: 60,
      fireAt: BASE_TIME - 60_000,
      channel: "email",
      status: args.status,
      idempotencyKey: args.idempotencyKey,
      context: JSON.stringify({ bookingTitle: "Reminder" }),
      attempts: 0,
      ...(args.lastError !== undefined ? { lastError: args.lastError } : {}),
    }),
  );
}

describe("notify service API additions", () => {
  test("dead-letter failure projection is org-scoped, bounded, truncated, and privacy-safe", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Notify Failure Org A");
    const orgB = await insertOrg(ctx, "Notify Failure Org B");

    const deadIds = [
      await insertNotification(ctx, {
        organizationId: orgA,
        status: "deadLetter",
        templateKey: "booking.created",
        idempotencyKey: "failure-a-1",
        attempts: 5,
        lastError: "first failure",
      }),
      await insertNotification(ctx, {
        organizationId: orgA,
        status: "deadLetter",
        templateKey: "booking.cancelled",
        idempotencyKey: "failure-a-2",
        attempts: 4,
        lastError: "second failure",
      }),
      await insertNotification(ctx, {
        organizationId: orgA,
        status: "deadLetter",
        templateKey: "reminder.upcoming",
        idempotencyKey: "failure-a-3",
        attempts: 5,
        lastError: "third failure",
      }),
    ];
    await insertNotification(ctx, {
      organizationId: orgA,
      status: "pending",
      templateKey: "booking.created",
      idempotencyKey: "failure-a-pending",
    });
    await insertNotification(ctx, {
      organizationId: orgA,
      status: "sent",
      templateKey: "booking.created",
      idempotencyKey: "failure-a-sent",
    });
    await insertNotification(ctx, {
      organizationId: orgA,
      status: "cancelled",
      templateKey: "booking.created",
      idempotencyKey: "failure-a-cancelled",
    });
    await insertNotification(ctx, {
      organizationId: orgB,
      status: "deadLetter",
      templateKey: "booking.created",
      idempotencyKey: "failure-b-1",
      attempts: 5,
      lastError: "other org failure",
    });
    await insertNotification(ctx, {
      organizationId: orgB,
      status: "deadLetter",
      templateKey: "booking.created",
      idempotencyKey: "failure-b-2",
      attempts: 5,
      lastError: "other org failure 2",
    });

    const full = await ctx.t.run((c) =>
      listNotificationFailureProjectionForOrg(c, {
        organizationId: orgA,
        limit: 100,
        recentLimit: 2,
        now: BASE_TIME,
      }),
    );
    expect(full.count).toBe(3);
    expect(full.items).toHaveLength(3);
    expect(full.recent).toHaveLength(2);
    expect(full.truncated).toBe(false);
    expect(full.items.map((entry) => entry.notificationId).sort()).toEqual(
      [...deadIds].sort(),
    );
    for (const entry of full.items) {
      expect(entry.channel).toBe("email");
      expect(entry.lastError).toMatch(/failure/);
      expect(typeof entry.createdAt).toBe("number");
      expect("payload" in entry).toBe(false);
      expect("body" in entry).toBe(false);
      expect("idempotencyKey" in entry).toBe(false);
      expect("recipientProfileId" in entry).toBe(false);
    }

    const bounded = await ctx.t.run((c) =>
      listNotificationFailureProjectionForOrg(c, {
        organizationId: orgA,
        limit: 2,
        recentLimit: 1,
      }),
    );
    expect(bounded.count).toBe(2);
    expect(bounded.items).toHaveLength(2);
    expect(bounded.recent).toEqual([bounded.items[0]]);
    expect(bounded.truncated).toBe(true);

    const defaultRecent = await ctx.t.run((c) =>
      listNotificationFailureProjectionForOrg(c, {
        organizationId: orgA,
        limit: 2,
      }),
    );
    expect(defaultRecent.recent).toHaveLength(2);
    expect(defaultRecent.count).toBe(2);
    expect(defaultRecent.truncated).toBe(true);

    const exact = await ctx.t.run((c) =>
      listNotificationFailureProjectionForOrg(c, {
        organizationId: orgA,
        limit: 3,
        recentLimit: 3,
      }),
    );
    expect(exact.count).toBe(3);
    expect(exact.recent).toHaveLength(3);
    expect(exact.truncated).toBe(false);

    const otherOrg = await ctx.t.run((c) =>
      listNotificationFailureProjectionForOrg(c, {
        organizationId: orgB,
        limit: 10,
      }),
    );
    expect(otherOrg.count).toBe(2);
    expect(
      otherOrg.items.every((entry) => entry.lastError?.startsWith("other")),
    ).toBe(true);

    for (const badLimit of [0, 201, 1.5, Number.NaN]) {
      await expect(
        ctx.t.run((c) =>
          listNotificationFailureProjectionForOrg(c, {
            organizationId: orgA,
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer in \[1, 200\]/);
    }
    await expect(
      ctx.t.run((c) =>
        listNotificationFailureProjectionForOrg(c, {
          organizationId: orgA,
          limit: 2,
          recentLimit: 3,
        }),
      ),
    ).rejects.toThrow(/recentLimit must be an integer in \[1, 2\]/);
    await expect(
      ctx.t.run((c) =>
        listNotificationFailureProjectionForOrg(c, {
          organizationId: orgA,
          now: 1.5,
        }),
      ),
    ).rejects.toThrow(/now must be an epoch-ms safe integer/);
  });

  test("notification status counts are bounded, org-scoped, and expose the alias", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Notify Counts Org A");
    const orgB = await insertOrg(ctx, "Notify Counts Org B");

    const fixture: Array<[NotificationStatus, number]> = [
      ["pending", 2],
      ["sent", 3],
      ["deadLetter", 1],
      ["cancelled", 4],
    ];
    let seq = 0;
    for (const [status, count] of fixture) {
      for (let i = 0; i < count; i++) {
        await insertNotification(ctx, {
          organizationId: orgA,
          status,
          templateKey: "booking.created",
          idempotencyKey: `counts-a-${seq++}`,
          ...(status === "deadLetter" ? { lastError: "dead" } : {}),
        });
      }
    }
    await insertNotification(ctx, {
      organizationId: orgB,
      status: "sent",
      templateKey: "booking.created",
      idempotencyKey: "counts-b-1",
    });
    await insertNotification(ctx, {
      organizationId: orgB,
      status: "pending",
      templateKey: "booking.created",
      idempotencyKey: "counts-b-2",
    });

    const full = await ctx.t.run((c) =>
      getNotificationStatusCountsForOrg(c, { organizationId: orgA }),
    );
    expect(full).toEqual({
      counts: { pending: 2, sent: 3, deadLetter: 1, cancelled: 4 },
      total: 10,
      truncated: false,
    });
    const alias = await ctx.t.run((c) =>
      countNotificationsByOrgStatus(c, {
        organizationId: orgA,
        limit: 2000,
      }),
    );
    expect(alias).toEqual(full);

    const truncated = await ctx.t.run((c) =>
      getNotificationStatusCountsForOrg(c, {
        organizationId: orgA,
        limit: 4,
      }),
    );
    expect(truncated.total).toBe(4);
    expect(truncated.truncated).toBe(true);
    expect(
      Object.values(truncated.counts).reduce((sum, value) => sum + value, 0),
    ).toBe(4);
    expect(truncated.counts.pending).toBeLessThanOrEqual(2);
    expect(truncated.counts.sent).toBeLessThanOrEqual(3);
    expect(truncated.counts.deadLetter).toBeLessThanOrEqual(1);
    expect(truncated.counts.cancelled).toBeLessThanOrEqual(4);

    const otherOrg = await ctx.t.run((c) =>
      getNotificationStatusCountsForOrg(c, { organizationId: orgB }),
    );
    expect(otherOrg).toEqual({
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
        ctx.t.run((c) =>
          getNotificationStatusCountsForOrg(c, {
            organizationId: orgA,
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer in \[1, 2000\]/);
    }
  });

  test("stuck sent notification listing is org-scoped, bounded, and supports sentBefore", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Notify Sent Org A");
    const orgB = await insertOrg(ctx, "Notify Sent Org B");

    const olderSent = await insertNotification(ctx, {
      organizationId: orgA,
      status: "sent",
      templateKey: "booking.created",
      idempotencyKey: "sent-a-1",
      sentAt: BASE_TIME - 2000,
    });
    const newerSent = await insertNotification(ctx, {
      organizationId: orgA,
      status: "sent",
      templateKey: "booking.cancelled",
      idempotencyKey: "sent-a-2",
      sentAt: BASE_TIME - 1000,
    });
    await insertNotification(ctx, {
      organizationId: orgA,
      status: "pending",
      templateKey: "booking.created",
      idempotencyKey: "sent-a-pending",
    });
    await insertNotification(ctx, {
      organizationId: orgA,
      status: "deadLetter",
      templateKey: "booking.created",
      idempotencyKey: "sent-a-dead",
    });
    await insertNotification(ctx, {
      organizationId: orgB,
      status: "sent",
      templateKey: "booking.created",
      idempotencyKey: "sent-b-1",
      sentAt: BASE_TIME - 2000,
    });

    const full = await ctx.t.run((c) =>
      listStuckSentNotificationsForOrg(c, {
        organizationId: orgA,
        limit: 100,
      }),
    );
    expect(full.count).toBe(2);
    expect(full.truncated).toBe(false);
    expect(full.entries.map((entry) => entry.notificationId).sort()).toEqual(
      [olderSent, newerSent].sort(),
    );
    for (const entry of full.entries) {
      expect(entry.channel).toBe("email");
      expect(typeof entry.sentAt).toBe("number");
      expect(typeof entry.createdAt).toBe("number");
      expect("payload" in entry).toBe(false);
      expect("body" in entry).toBe(false);
      expect("idempotencyKey" in entry).toBe(false);
    }

    const bounded = await ctx.t.run((c) =>
      listStuckSentNotificationsForOrg(c, {
        organizationId: orgA,
        limit: 1,
      }),
    );
    expect(bounded.count).toBe(1);
    expect(bounded.entries).toHaveLength(1);
    expect(bounded.truncated).toBe(true);

    const before = await ctx.t.run((c) =>
      listStuckSentNotificationsForOrg(c, {
        organizationId: orgA,
        limit: 10,
        sentBefore: BASE_TIME - 2000,
      }),
    );
    expect(before.count).toBe(1);
    expect(before.entries[0]?.notificationId).toBe(olderSent);
    expect(before.truncated).toBe(false);

    const otherOrg = await ctx.t.run((c) =>
      listStuckSentNotificationsForOrg(c, {
        organizationId: orgB,
        limit: 10,
      }),
    );
    expect(otherOrg.count).toBe(1);
    expect(otherOrg.entries[0]?.templateKey).toBe("booking.created");

    for (const badLimit of [0, 201, 1.5]) {
      await expect(
        ctx.t.run((c) =>
          listStuckSentNotificationsForOrg(c, {
            organizationId: orgA,
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer in \[1, 200\]/);
    }
    await expect(
      ctx.t.run((c) =>
        listStuckSentNotificationsForOrg(c, {
          organizationId: orgA,
          sentBefore: Number.NaN,
        }),
      ),
    ).rejects.toThrow(/sentBefore must be an epoch-ms safe integer/);
  });

  test("pending aggregate cancellation respects template filters, caps, org scope, and audits once", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Notify Cancel Org A");
    const orgB = await insertOrg(ctx, "Notify Cancel Org B");

    const cancelCancelled = await insertNotification(ctx, {
      organizationId: orgA,
      status: "pending",
      templateKey: "booking.cancelled",
      aggregateType: "booking",
      aggregateId: "agg-1",
      idempotencyKey: "cancel-1",
    });
    const cancelStatusChanged = await insertNotification(ctx, {
      organizationId: orgA,
      status: "pending",
      templateKey: "booking.statusChanged",
      aggregateType: "booking",
      aggregateId: "agg-1",
      idempotencyKey: "cancel-2",
    });
    const untouchedCreated = await insertNotification(ctx, {
      organizationId: orgA,
      status: "pending",
      templateKey: "booking.created",
      aggregateType: "booking",
      aggregateId: "agg-1",
      idempotencyKey: "cancel-3",
    });
    const untouchedSent = await insertNotification(ctx, {
      organizationId: orgA,
      status: "sent",
      templateKey: "booking.cancelled",
      aggregateType: "booking",
      aggregateId: "agg-1",
      idempotencyKey: "cancel-4",
    });
    const untouchedOtherAggregate = await insertNotification(ctx, {
      organizationId: orgA,
      status: "pending",
      templateKey: "booking.cancelled",
      aggregateType: "booking",
      aggregateId: "agg-2",
      idempotencyKey: "cancel-5",
    });
    const untouchedOtherOrg = await insertNotification(ctx, {
      organizationId: orgB,
      status: "pending",
      templateKey: "booking.cancelled",
      aggregateType: "booking",
      aggregateId: "agg-1",
      idempotencyKey: "cancel-6",
    });

    const cancelled = await ctx.t.run((c) =>
      cancelPendingNotificationsForAggregate(c, {
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-1",
        templateKeys: ["booking.cancelled", "booking.statusChanged"],
        reason: "  stale booking status  ",
      }),
    );
    expect(cancelled).toBe(2);

    const rows = await ctx.t.run(async (c) => ({
      cancelCancelled: await c.db.get("notifications", cancelCancelled),
      cancelStatusChanged: await c.db.get("notifications", cancelStatusChanged),
      untouchedCreated: await c.db.get("notifications", untouchedCreated),
      untouchedSent: await c.db.get("notifications", untouchedSent),
      untouchedOtherAggregate: await c.db.get(
        "notifications",
        untouchedOtherAggregate,
      ),
      untouchedOtherOrg: await c.db.get("notifications", untouchedOtherOrg),
      audits: await c.db.query("auditEvents").collect(),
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
    expect(rows.untouchedOtherAggregate?.status).toBe("pending");
    expect(rows.untouchedOtherOrg?.status).toBe("pending");
    expect(rows.audits).toHaveLength(1);
    expect(rows.audits[0]).toMatchObject({
      organizationId: orgA,
      action: "notifications.cancelledForAggregate",
      targetType: "notificationBatch",
      targetId: "agg-1",
      details: "cancelled=2 reason=stale booking status",
    });

    const again = await ctx.t.run((c) =>
      cancelPendingNotificationsForAggregate(c, {
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-1",
        templateKeys: ["booking.cancelled", "booking.statusChanged"],
        reason: "stale booking status",
      }),
    );
    expect(again).toBe(0);
    expect(
      await ctx.t.run((c) => c.db.query("auditEvents").collect()),
    ).toHaveLength(1);

    for (const [aggId, key] of [
      ["agg-overflow", "overflow-1"],
      ["agg-overflow", "overflow-2"],
      ["agg-overflow", "overflow-3"],
    ] as const) {
      await insertNotification(ctx, {
        organizationId: orgA,
        status: "pending",
        templateKey: "booking.cancelled",
        aggregateType: "booking",
        aggregateId: aggId,
        idempotencyKey: key,
      });
    }
    await expect(
      ctx.t.run((c) =>
        cancelPendingNotificationsForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-overflow",
          reason: "too many",
          limit: 2,
        }),
      ),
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

    await expect(
      ctx.t.run((c) =>
        cancelPendingNotificationsForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-1",
          reason: "   ",
        }),
      ),
    ).rejects.toThrow(/reason must not be empty/);
    await expect(
      ctx.t.run((c) =>
        cancelPendingNotificationsForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-1",
          reason: "bad limit",
          limit: 501,
        }),
      ),
    ).rejects.toThrow(/limit must be an integer in \[1, 500\]/);
    await expect(
      ctx.t.run((c) =>
        cancelPendingNotificationsForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-1",
          reason: "bad template",
          templateKeys: [""],
        }),
      ),
    ).rejects.toThrow(/templateKeys entries must be non-empty strings/);
  });

  test("scheduled-only reminder cancellation leaves notifications alone, is bounded, and org-scoped", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Notify Reminder Cancel Org A");
    const orgB = await insertOrg(ctx, "Notify Reminder Cancel Org B");

    const scheduledA1 = await insertReminder(ctx, {
      organizationId: orgA,
      aggregateType: "booking",
      aggregateId: "agg-1",
      status: "scheduled",
      idempotencyKey: "rem-cancel-1",
    });
    const scheduledA2 = await insertReminder(ctx, {
      organizationId: orgA,
      aggregateType: "booking",
      aggregateId: "agg-1",
      status: "scheduled",
      idempotencyKey: "rem-cancel-2",
    });
    const dispatched = await insertReminder(ctx, {
      organizationId: orgA,
      aggregateType: "booking",
      aggregateId: "agg-1",
      status: "dispatched",
      idempotencyKey: "rem-cancel-3",
    });
    const otherAggregate = await insertReminder(ctx, {
      organizationId: orgA,
      aggregateType: "booking",
      aggregateId: "agg-2",
      status: "scheduled",
      idempotencyKey: "rem-cancel-4",
    });
    const otherOrg = await insertReminder(ctx, {
      organizationId: orgB,
      aggregateType: "booking",
      aggregateId: "agg-1",
      status: "scheduled",
      idempotencyKey: "rem-cancel-5",
    });
    const pendingNotification = await insertNotification(ctx, {
      organizationId: orgA,
      status: "pending",
      templateKey: "payment.recorded",
      aggregateType: "booking",
      aggregateId: "agg-1",
      idempotencyKey: "rem-cancel-notif-pending",
    });

    const cancelled = await ctx.t.run((c) =>
      cancelScheduledRemindersForAggregate(c, {
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-1",
        reason: "  Booking status is terminal  ",
      }),
    );
    expect(cancelled).toBe(2);

    const result = await ctx.t.run(async (c) => ({
      scheduledA1: await c.db.get("reminders", scheduledA1),
      scheduledA2: await c.db.get("reminders", scheduledA2),
      dispatched: await c.db.get("reminders", dispatched),
      otherAggregate: await c.db.get("reminders", otherAggregate),
      otherOrg: await c.db.get("reminders", otherOrg),
      pendingNotification: await c.db.get("notifications", pendingNotification),
      audits: await c.db.query("auditEvents").collect(),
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
    expect(result.audits).toHaveLength(1);
    expect(result.audits[0]).toMatchObject({
      organizationId: orgA,
      action: "reminders.cancelledForAggregate",
      targetType: "reminderBatch",
      targetId: "agg-1",
      details: "cancelled=2 reason=Booking status is terminal",
    });

    for (const key of ["rem-overflow-1", "rem-overflow-2", "rem-overflow-3"]) {
      await insertReminder(ctx, {
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-overflow",
        status: "scheduled",
        idempotencyKey: key,
      });
    }
    await expect(
      ctx.t.run((c) =>
        cancelScheduledRemindersForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-overflow",
          reason: "too many",
          limit: 2,
        }),
      ),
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

    await expect(
      ctx.t.run((c) =>
        cancelScheduledRemindersForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-1",
          reason: "   ",
        }),
      ),
    ).rejects.toThrow(/reason must not be empty/);
    await expect(
      ctx.t.run((c) =>
        cancelScheduledRemindersForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-1",
          reason: "bad limit",
          limit: 501,
        }),
      ),
    ).rejects.toThrow(/limit must be an integer in \[1, 500\]/);
  });

  test("notify service barrel re-exports every notify submodule API", () => {
    expect(typeof notifyService.sendAnnouncementForOrg).toBe("function");
    expect(typeof notifyService.processEmailEvent).toBe("function");
    expect(typeof notifyService.getPreferencesFor).toBe("function");
    expect(typeof notifyService.setNotificationPreferencesForUser).toBe(
      "function",
    );
    expect(typeof notifyService.enqueueNotification).toBe("function");
    expect(typeof notifyService.cancelNotificationsForAggregate).toBe(
      "function",
    );
    expect(typeof notifyService.cancelNotificationsForAggregateBatch).toBe(
      "function",
    );
    expect(typeof notifyService.cancelPendingNotificationsForAggregate).toBe(
      "function",
    );
    expect(typeof notifyService.deliverDueNotifications).toBe("function");
    expect(typeof notifyService.listNotificationsForOrg).toBe("function");
    expect(typeof notifyService.listMyNotificationsForOrg).toBe("function");
    expect(typeof notifyService.listNotificationDeliveriesForOrg).toBe(
      "function",
    );
    expect(typeof notifyService.listNotificationFailureProjectionForOrg).toBe(
      "function",
    );
    expect(typeof notifyService.getNotificationStatusCountsForOrg).toBe(
      "function",
    );
    expect(typeof notifyService.countNotificationsByOrgStatus).toBe("function");
    expect(typeof notifyService.listStuckSentNotificationsForOrg).toBe(
      "function",
    );
    expect(
      typeof notifyService.reconcileNotificationDeliveryProviderStatus,
    ).toBe("function");
    expect(typeof notifyService.reconcileNotificationProviderStatuses).toBe(
      "function",
    );
    expect(typeof notifyService.scheduleReminders).toBe("function");
    expect(typeof notifyService.cancelRemindersForAggregate).toBe("function");
    expect(typeof notifyService.cancelRemindersForAggregateBatch).toBe(
      "function",
    );
    expect(typeof notifyService.cancelScheduledRemindersForAggregate).toBe(
      "function",
    );
    expect(typeof notifyService.dispatchDueReminders).toBe("function");
    expect(typeof notifyService.listRemindersForOrg).toBe("function");
    expect(typeof notifyService.resolveTemplate).toBe("function");
    expect(typeof notifyService.getNotificationTemplateById).toBe("function");
    expect(typeof notifyService.upsertNotificationTemplateForOrg).toBe(
      "function",
    );
    expect(typeof notifyService.archiveNotificationTemplateForOrg).toBe(
      "function",
    );
    expect(typeof notifyService.listNotificationTemplatesForOrg).toBe(
      "function",
    );
    expect(typeof notifyService.getNotificationSettingsForOrg).toBe("function");
    expect(typeof notifyService.upsertNotificationSettingsForOrg).toBe(
      "function",
    );
    expect(notifyService.DEFAULT_NOTIFICATION_SETTINGS).toEqual({
      quietHoursEnabled: false,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
    expect(notifyService.MAX_NOTIFICATION_STATUS_SCAN_ROWS).toBe(2000);
    expect(typeof notifyService.buildNotificationEmailHtml).toBe("function");
    expect(typeof notifyService.normalizeRecipientEmail).toBe("function");
  });
});
