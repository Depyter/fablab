import type { EmailEvent, EmailId } from "@convex-dev/resend";
import { describe, expect, test } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  PermanentProviderError,
  TransientProviderError,
} from "../convex/lib/providers/errors";
import type { ResendComponentAdapter } from "../convex/lib/providers/resend";
import { sendResendMessage } from "../convex/notify/resend";
import {
  deliverDueNotifications,
  listNotificationDeliveriesForOrg,
  listNotificationFailureProjectionForOrg,
  listNotificationsForOrg,
  processEmailEvent,
} from "../convex/notify/service";
import {
  addMember,
  createExtraUser,
  insertNotification,
  insertOrg,
  type TestSetup,
} from "./fixtures";
import { setupUsers } from "./helper";

type Ctx = TestSetup;
const MAX_ERR = 500;
const BASE_EVENT_DATA = {
  created_at: "2026-12-21T00:00:00.000Z",
  email_id: "re_review_fixes",
  from: "Iskolab <notifications@fablab.harleyvan.com>",
  to: "delivered+maker@resend.dev",
  subject: "Review fixture",
};

const makeEvent = (
  type: "email.delivered" | "email.failed",
  failedReason?: string,
): EmailEvent =>
  type === "email.failed"
    ? {
        type,
        created_at: BASE_EVENT_DATA.created_at,
        data: {
          ...BASE_EVENT_DATA,
          failed: { reason: failedReason ?? "failed" },
        },
      }
    : { type, created_at: BASE_EVENT_DATA.created_at, data: BASE_EVENT_DATA };

async function setupFixture(ctx: Ctx): Promise<Id<"organizations">> {
  const organizationId = await insertOrg(ctx.t, {
    name: "Notify Review Fixes Lab",
    slug: "notify-review-fixes-lab",
  });
  await addMember(ctx, organizationId, ctx.makerId, "owner");
  return organizationId;
}

const insertPendingEmail = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  now: number,
  idempotencyKey: string,
  recipientProfileId = ctx.makerId,
) =>
  insertNotification(ctx, {
    organizationId,
    recipientProfileId,
    idempotencyKey,
    fireAt: now,
  });

const firstDelivery = (ctx: Ctx, notificationId: Id<"notifications">) =>
  ctx.t.run((c) =>
    c.db
      .query("notificationDeliveries")
      .withIndex("by_notification", (q) =>
        q.eq("notificationId", notificationId),
      )
      .first(),
  );

const deliverDue = (ctx: Ctx, now: number, resend: ResendComponentAdapter) =>
  ctx.t.run((c) => deliverDueNotifications(c, { now, limit: 10 }, { resend }));

function failingAdapter(error: unknown) {
  let calls = 0;
  return {
    adapter: {
      sender: {
        sendEmail: async () => {
          calls++;
          throw error;
        },
      },
      statusReader: { status: async () => null },
    } satisfies ResendComponentAdapter,
    calls: () => calls,
  };
}

describe("Notify review fixes", () => {
  test("permanent Resend errors dead-letter immediately, never retry, and bound persisted/DTO errors", async () => {
    const ctx = await setupUsers();
    const orgId = await setupFixture(ctx);
    const now = Date.now() + 60_000;
    const notifId = await insertPendingEmail(
      ctx,
      orgId,
      now,
      "notify-review-permanent",
    );
    const msg = `Bad request: ${"x".repeat(1_500)}`;
    const { adapter, calls } = failingAdapter(
      Object.assign(new Error(msg), { status: 400 }),
    );

    expect(await deliverDue(ctx, now, adapter)).toMatchObject({
      processed: 1,
      sent: 0,
      retried: 0,
      deadLettered: 1,
    });
    expect(calls()).toBe(1);

    const notification = await ctx.t.run((c) =>
      c.db.get("notifications", notifId),
    );
    expect(notification).toMatchObject({
      status: "deadLetter",
      attempts: 1,
      nextAttemptAt: now,
    });
    expect(notification?.lastError).toMatch(
      /^dead-lettered after 1 attempts: Bad request:/,
    );
    expect(notification?.lastError?.length).toBeLessThanOrEqual(MAX_ERR);

    const delivery = await firstDelivery(ctx, notifId);
    expect(delivery).toMatchObject({
      attempt: 1,
      provider: "resend",
      status: "failed",
      error: msg.slice(0, MAX_ERR),
    });
    expect(delivery?.error?.length).toBe(MAX_ERR);
    expect(delivery?.providerMessageId).toBeUndefined();

    const oversizedN = "N".repeat(900);
    const oversizedD = "D".repeat(900);
    await ctx.t.run(async (c) => {
      await c.db.patch("notifications", notifId, { lastError: oversizedN });
      if (!delivery) throw new Error("missing delivery");
      await c.db.patch("notificationDeliveries", delivery._id, {
        error: oversizedD,
      });
    });

    const listed = await ctx.t.run((c) =>
      listNotificationsForOrg(c, { organizationId: orgId, limit: 10 }),
    );
    expect(listed[0]?.lastError).toHaveLength(MAX_ERR);
    expect(listed[0]?.lastError).toBe(oversizedN.slice(0, 500));

    const proj = await ctx.t.run((c) =>
      listNotificationFailureProjectionForOrg(c, {
        organizationId: orgId,
        limit: 10,
      }),
    );
    expect(proj.items[0]?.lastError).toHaveLength(MAX_ERR);
    expect(proj.items[0]?.lastError).toBe(oversizedN.slice(0, 500));

    const deliveries = await ctx.t.run((c) =>
      listNotificationDeliveriesForOrg(c, {
        organizationId: orgId,
        notificationId: notifId,
      }),
    );
    expect(deliveries[0]?.error).toHaveLength(MAX_ERR);
    expect(deliveries[0]?.error).toBe(oversizedD.slice(0, 500));
  });

  test("missing or invalid recipient emails dead-letter immediately without calling Resend", async () => {
    const ctx = await setupUsers();
    const orgId = await setupFixture(ctx);
    const now = Date.now() + 60_000;
    const notifIds = await Promise.all(
      (
        [
          ["notify-blank-email", ""],
          ["notify-invalid-email", "not-an-email"],
        ] as const
      ).map(async ([userId, email], idx) => {
        const user = await createExtraUser(ctx, userId, userId, email);
        await addMember(ctx, orgId, user.id, "member");
        return insertPendingEmail(
          ctx,
          orgId,
          now,
          `notify-review-local-invalid-${idx}`,
          user.id,
        );
      }),
    );
    let providerCalls = 0;
    const adapter: ResendComponentAdapter = {
      sender: {
        sendEmail: async () => {
          providerCalls++;
          return "re_should_not_send";
        },
      },
      statusReader: { status: async () => null },
    };

    expect(await deliverDue(ctx, now, adapter)).toMatchObject({
      processed: 2,
      sent: 0,
      retried: 0,
      deadLettered: 2,
    });
    expect(providerCalls).toBe(0);
    const rows = await ctx.t.run((c) =>
      Promise.all(notifIds.map((id) => c.db.get("notifications", id))),
    );
    expect(rows[0]).toMatchObject({ status: "deadLetter", attempts: 1 });
    expect(rows[0]?.lastError).toMatch(
      /^dead-lettered after 1 attempts: Recipient email is missing/,
    );
    expect(rows[1]).toMatchObject({ status: "deadLetter", attempts: 1 });
    expect(rows[1]?.lastError).toMatch(
      /^dead-lettered after 1 attempts: Recipient email is invalid/,
    );
  });

  test("transient Resend errors still retry with bounded stored errors", async () => {
    const ctx = await setupUsers();
    const orgId = await setupFixture(ctx);
    const now = Date.now() + 60_000;
    const notifId = await insertPendingEmail(
      ctx,
      orgId,
      now,
      "notify-review-transient",
    );
    const longMsg = `upstream timeout ${"y".repeat(1_500)}`;
    const { adapter, calls } = failingAdapter(
      Object.assign(new Error(longMsg), { status: 503 }),
    );

    expect(await deliverDue(ctx, now, adapter)).toMatchObject({
      processed: 1,
      sent: 0,
      retried: 1,
      deadLettered: 0,
    });
    expect(calls()).toBe(1);

    const notification = await ctx.t.run((c) =>
      c.db.get("notifications", notifId),
    );
    expect(notification).toMatchObject({
      status: "pending",
      attempts: 1,
      nextAttemptAt: now + 30_000,
      lastError: longMsg.slice(0, 500),
    });
    expect(notification?.lastError?.length).toBeLessThanOrEqual(MAX_ERR);
    expect(await firstDelivery(ctx, notifId)).toMatchObject({
      attempt: 1,
      status: "failed",
      error: longMsg.slice(0, 500),
    });
  });

  test("cancelled and unknown stored provider statuses are terminal/fail-closed for webhook events", async () => {
    const ctx = await setupUsers();
    const orgId = await setupFixture(ctx);
    const notificationId = await insertPendingEmail(
      ctx,
      orgId,
      Date.now(),
      "notify-review-webhook-rank",
    );
    const cancelledMsg = "re_review_cancelled" as EmailId;
    const unknownMsg = "re_review_unknown" as EmailId;
    const { cancelledId, unknownId } = await ctx.t.run(async (c) => ({
      cancelledId: await c.db.insert("notificationDeliveries", {
        organizationId: orgId,
        notificationId,
        attempt: 1,
        provider: "resend",
        status: "failed",
        providerMessageId: cancelledMsg,
        providerStatus: "cancelled",
        providerStatusUpdatedAt: 10,
      }),
      unknownId: await c.db.insert("notificationDeliveries", {
        organizationId: orgId,
        notificationId,
        attempt: 2,
        provider: "resend",
        status: "sent",
        providerMessageId: unknownMsg,
        providerStatus: "mystery_status",
        providerStatusUpdatedAt: 10,
      }),
    }));

    const sendEvt = (id: EmailId, event: EmailEvent) =>
      ctx.t.mutation(internal.notify.emailEvents.handleEmailEvent, {
        id,
        event,
      });

    expect(await sendEvt(cancelledMsg, makeEvent("email.delivered"))).toEqual({
      updated: 0,
      providerStatus: "delivered",
    });
    expect(
      await sendEvt(
        cancelledMsg,
        makeEvent("email.failed", "late provider failure"),
      ),
    ).toEqual({ updated: 0, providerStatus: "failed" });
    expect(await sendEvt(unknownMsg, makeEvent("email.delivered"))).toEqual({
      updated: 0,
      providerStatus: "delivered",
    });

    const rows = await ctx.t.run(async (c) => ({
      cancelled: await c.db.get("notificationDeliveries", cancelledId),
      unknown: await c.db.get("notificationDeliveries", unknownId),
    }));
    expect(rows.cancelled).toMatchObject({
      status: "failed",
      providerStatus: "cancelled",
      providerStatusUpdatedAt: 10,
    });
    expect(rows.cancelled?.error).toBeUndefined();
    expect(rows.unknown).toMatchObject({
      status: "sent",
      providerStatus: "mystery_status",
      providerStatusUpdatedAt: 10,
    });
    expect(await ctx.t.run((c) => c.db.query("auditEvents").collect())).toEqual(
      [],
    );
  });

  test("mutation-safe Resend send helper validates messages and classifies errors like the adapter", async () => {
    const messages: unknown[] = [];
    const message = {
      from: "Iskolab <notifications@fablab.harleyvan.com>",
      to: "delivered+maker@resend.dev",
      subject: "Subject",
    };
    const invalid = await sendResendMessage(
      {
        sendEmail: async (sent) => {
          messages.push(sent);
          return "email_1";
        },
      },
      { ...message, from: "" },
    ).catch((err: unknown) => err);
    expect(invalid).toBeInstanceOf(PermanentProviderError);
    expect(messages).toEqual([]);

    for (const [status, Expected, msg] of [
      [400, PermanentProviderError, "bad request"],
      [503, TransientProviderError, "upstream unavailable"],
    ] as const) {
      const err = await sendResendMessage(
        {
          sendEmail: async () => {
            throw Object.assign(new Error(msg), { status });
          },
        },
        message,
      ).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(Expected);
    }
  });

  test("T06-01 regression: unreferenced non-scalar reminder context keys still dispatch", async () => {
    const ctx = await setupUsers();
    const orgId = await setupFixture(ctx);
    const now = Date.now() + 60_000;
    await ctx.t.run(async (c) => {
      await c.db.insert("notificationTemplates", {
        organizationId: orgId,
        key: "reminder.upcoming",
        channel: "email",
        subjectTemplate: "Reminder: {{bookingTitle}}",
        bodyTemplate: "Hello {{participantName}}: {{bookingTitle}}",
        status: "active",
        updatedBy: ctx.makerId,
      });
      await c.db.insert("reminders", {
        organizationId: orgId,
        recipientProfileId: ctx.makerId,
        aggregateType: "review",
        aggregateId: "legacy-non-scalar-context",
        reminderKey: "booking.upcoming",
        referenceTime: now + 3_600_000,
        offsetMinutesBefore: 60,
        fireAt: now,
        channel: "email",
        status: "scheduled",
        idempotencyKey: "notify-review-unreferenced-context",
        context: JSON.stringify({
          bookingTitle: "Trip",
          participantName: "Maker",
          meta: { source: "legacy" },
          tags: ["legacy", "row"],
        }),
        attempts: 0,
        nextAttemptAt: now,
      });
    });

    const result = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now },
    );
    expect(result).toMatchObject({
      dispatched: 1,
      notificationsCreated: 1,
      failed: 0,
      cancelled: 0,
    });
    const reminder = await ctx.t.run((c) =>
      c.db
        .query("reminders")
        .withIndex("by_org_created", (q) => q.eq("organizationId", orgId))
        .first(),
    );
    expect(reminder).toMatchObject({
      status: "dispatched",
      attempts: 0,
    });
    const notification = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_created", (q) => q.eq("organizationId", orgId))
        .first(),
    );
    expect(notification).toMatchObject({
      subject: "Reminder: Trip",
      body: "Hello Maker: Trip",
    });
    const auditActions = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .collect()
        .then((rows) => rows.map((row) => row.action)),
    );
    expect(auditActions).toEqual(["reminder.dispatched"]);
  });

  test("T06-02 regression: prototype-key event types are ignored without writes", async () => {
    const ctx = await setupUsers();
    const orgId = await setupFixture(ctx);
    const notificationId = await insertPendingEmail(
      ctx,
      orgId,
      Date.now(),
      "notify-review-prototype-event",
    );
    const providerMessageId = "re_review_prototype_guard" as EmailId;
    const deliveryId = await ctx.t.run((c) =>
      c.db.insert("notificationDeliveries", {
        organizationId: orgId,
        notificationId,
        attempt: 1,
        provider: "resend",
        status: "sent",
        providerMessageId,
        providerStatus: "sent",
      }),
    );

    for (const type of ["toString", "constructor", "__proto__"]) {
      const result = await ctx.t.run((c) =>
        processEmailEvent(c, {
          id: providerMessageId,
          event: { type } as never,
        }),
      );
      expect(result).toEqual({ updated: 0, ignored: true });
    }

    expect(
      await ctx.t.run((c) => c.db.get("notificationDeliveries", deliveryId)),
    ).toMatchObject({
      status: "sent",
      providerStatus: "sent",
    });
    expect(
      (await ctx.t.run((c) => c.db.get("notificationDeliveries", deliveryId)))
        ?.providerStatusUpdatedAt,
    ).toBeUndefined();
    expect(await ctx.t.run((c) => c.db.query("auditEvents").collect())).toEqual(
      [],
    );
  });
});
