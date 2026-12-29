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
} from "../convex/notify/service";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const MAX_ERROR_LENGTH = 500;

function emailId(value: string): EmailId {
  return value as EmailId;
}

function makeEvent(
  type: string,
  extraData: Record<string, unknown> = {},
): EmailEvent {
  return {
    type,
    created_at: "2026-12-21T00:00:00.000Z",
    data: {
      created_at: "2026-12-21T00:00:00.000Z",
      email_id: "re_review_fixes",
      from: "Iskolab <notifications@fablab.harleyvan.com>",
      to: "delivered+maker@resend.dev",
      subject: "Review fixture",
      ...extraData,
    },
  } as unknown as EmailEvent;
}

async function setupFixture(ctx: Ctx): Promise<Id<"organizations">> {
  return await ctx.t.run(async (c) => {
    const organizationId = await c.db.insert("organizations", {
      name: "Notify Review Fixes Lab",
      slug: "notify-review-fixes-lab",
      timeZone: "UTC",
      currency: "USD",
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

async function insertPendingEmail(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  now: number,
  idempotencyKey: string,
): Promise<Id<"notifications">> {
  return await ctx.t.run((c) =>
    c.db.insert("notifications", {
      organizationId,
      recipientProfileId: ctx.makerId,
      channel: "email",
      templateKey: "booking.created",
      eventType: "booking.created",
      subject: "Subject",
      body: "Body",
      payload: "{}",
      status: "pending",
      idempotencyKey,
      fireAt: now,
      nextAttemptAt: now,
      attempts: 0,
    }),
  );
}

function failingAdapter(error: unknown): {
  adapter: ResendComponentAdapter;
  calls: () => number;
} {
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
    },
    calls: () => calls,
  };
}

describe("Notify review fixes", () => {
  test("permanent Resend errors dead-letter immediately, never retry, and bound persisted/DTO errors", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupFixture(ctx);
    const now = Date.now() + 60_000;
    const notificationId = await insertPendingEmail(
      ctx,
      organizationId,
      now,
      "notify-review-permanent",
    );
    const { adapter, calls } = failingAdapter(
      Object.assign(new Error(`Bad request: ${"x".repeat(1_500)}`), {
        status: 400,
      }),
    );

    const result = await ctx.t.run((c) =>
      deliverDueNotifications(c, { now, limit: 10 }, { resend: adapter }),
    );
    expect(result).toMatchObject({
      processed: 1,
      sent: 0,
      retried: 0,
      deadLettered: 1,
    });
    expect(calls()).toBe(1);

    const notification = await ctx.t.run((c) =>
      c.db.get("notifications", notificationId),
    );
    expect(notification).toMatchObject({
      status: "deadLetter",
      attempts: 1,
      nextAttemptAt: now,
    });
    expect(notification?.lastError).toMatch(
      /^dead-lettered after 1 attempts: Bad request:/,
    );
    expect(notification?.lastError?.length).toBeLessThanOrEqual(
      MAX_ERROR_LENGTH,
    );

    const delivery = await ctx.t.run((c) =>
      c.db
        .query("notificationDeliveries")
        .withIndex("by_notification", (q) =>
          q.eq("notificationId", notificationId),
        )
        .first(),
    );
    expect(delivery).toMatchObject({
      attempt: 1,
      provider: "resend",
      status: "failed",
      error: `Bad request: ${"x".repeat(1_500)}`.slice(0, MAX_ERROR_LENGTH),
    });
    expect(delivery?.error?.length).toBe(MAX_ERROR_LENGTH);
    expect(delivery?.providerMessageId).toBeUndefined();

    // Legacy/oversized stored values are also bounded in every staff DTO.
    const oversizedNotification = "N".repeat(900);
    const oversizedDelivery = "D".repeat(900);
    await ctx.t.run(async (c) => {
      await c.db.patch("notifications", notificationId, {
        lastError: oversizedNotification,
      });
      if (!delivery) throw new Error("missing delivery");
      await c.db.patch("notificationDeliveries", delivery._id, {
        error: oversizedDelivery,
      });
    });
    const listed = await ctx.t.run((c) =>
      listNotificationsForOrg(c, { organizationId, limit: 10 }),
    );
    expect(listed[0]?.lastError).toHaveLength(MAX_ERROR_LENGTH);
    expect(listed[0]?.lastError).toBe(oversizedNotification.slice(0, 500));

    const projection = await ctx.t.run((c) =>
      listNotificationFailureProjectionForOrg(c, {
        organizationId,
        limit: 10,
      }),
    );
    expect(projection.items[0]?.lastError).toHaveLength(MAX_ERROR_LENGTH);
    expect(projection.items[0]?.lastError).toBe(
      oversizedNotification.slice(0, 500),
    );

    const deliveries = await ctx.t.run((c) =>
      listNotificationDeliveriesForOrg(c, {
        organizationId,
        notificationId,
      }),
    );
    expect(deliveries[0]?.error).toHaveLength(MAX_ERROR_LENGTH);
    expect(deliveries[0]?.error).toBe(oversizedDelivery.slice(0, 500));
  });

  test("missing or invalid recipient emails dead-letter immediately without calling Resend", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupFixture(ctx);
    const now = Date.now() + 60_000;
    const insertRecipient = async (userId: string, email: string) =>
      await ctx.t.run(async (c) => {
        const profileId = await c.db.insert("userProfile", {
          userId,
          name: userId,
          email,
          privileges: [],
          accountStatus: "active",
        });
        await c.db.insert("memberships", {
          organizationId,
          userProfileId: profileId,
          role: "member",
          status: "active",
        });
        return profileId;
      });
    const blankProfileId = await insertRecipient("notify-blank-email", "");
    const invalidProfileId = await insertRecipient(
      "notify-invalid-email",
      "not-an-email",
    );
    const notificationIds = await ctx.t.run(async (c) => {
      const ids: Array<Id<"notifications">> = [];
      for (const [index, recipientProfileId] of [
        blankProfileId,
        invalidProfileId,
      ].entries()) {
        ids.push(
          await c.db.insert("notifications", {
            organizationId,
            recipientProfileId,
            channel: "email",
            templateKey: "booking.created",
            eventType: "booking.created",
            subject: "Subject",
            body: "Body",
            payload: "{}",
            status: "pending",
            idempotencyKey: `notify-review-local-invalid-${index}`,
            fireAt: now,
            nextAttemptAt: now,
            attempts: 0,
          }),
        );
      }
      return ids;
    });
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

    const result = await ctx.t.run((c) =>
      deliverDueNotifications(c, { now, limit: 10 }, { resend: adapter }),
    );
    expect(result).toMatchObject({
      processed: 2,
      sent: 0,
      retried: 0,
      deadLettered: 2,
    });
    expect(providerCalls).toBe(0);
    const rows = await ctx.t.run((c) =>
      Promise.all(notificationIds.map((id) => c.db.get("notifications", id))),
    );
    expect(rows[0]).toMatchObject({
      status: "deadLetter",
      attempts: 1,
    });
    expect(rows[0]?.lastError).toMatch(
      /^dead-lettered after 1 attempts: Recipient email is missing/,
    );
    expect(rows[1]).toMatchObject({
      status: "deadLetter",
      attempts: 1,
    });
    expect(rows[1]?.lastError).toMatch(
      /^dead-lettered after 1 attempts: Recipient email is invalid/,
    );
  });

  test("transient Resend errors still retry with bounded stored errors", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupFixture(ctx);
    const now = Date.now() + 60_000;
    const notificationId = await insertPendingEmail(
      ctx,
      organizationId,
      now,
      "notify-review-transient",
    );
    const longMessage = `upstream timeout ${"y".repeat(1_500)}`;
    const { adapter, calls } = failingAdapter(
      Object.assign(new Error(longMessage), { status: 503 }),
    );

    const result = await ctx.t.run((c) =>
      deliverDueNotifications(c, { now, limit: 10 }, { resend: adapter }),
    );
    expect(result).toMatchObject({
      processed: 1,
      sent: 0,
      retried: 1,
      deadLettered: 0,
    });
    expect(calls()).toBe(1);

    const notification = await ctx.t.run((c) =>
      c.db.get("notifications", notificationId),
    );
    expect(notification).toMatchObject({
      status: "pending",
      attempts: 1,
      nextAttemptAt: now + 30_000,
    });
    expect(notification?.lastError).toBe(longMessage.slice(0, 500));
    expect(notification?.lastError?.length).toBeLessThanOrEqual(
      MAX_ERROR_LENGTH,
    );

    const delivery = await ctx.t.run((c) =>
      c.db
        .query("notificationDeliveries")
        .withIndex("by_notification", (q) =>
          q.eq("notificationId", notificationId),
        )
        .first(),
    );
    expect(delivery).toMatchObject({
      attempt: 1,
      status: "failed",
      error: longMessage.slice(0, 500),
    });
  });

  test("cancelled and unknown stored provider statuses are terminal/fail-closed for webhook events", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupFixture(ctx);
    const notificationId = await insertPendingEmail(
      ctx,
      organizationId,
      Date.now(),
      "notify-review-webhook-rank",
    );
    const cancelledMessageId = "re_review_cancelled";
    const unknownMessageId = "re_review_unknown";
    const { cancelledId, unknownId } = await ctx.t.run(async (c) => ({
      cancelledId: await c.db.insert("notificationDeliveries", {
        organizationId,
        notificationId,
        attempt: 1,
        provider: "resend",
        status: "failed",
        providerMessageId: cancelledMessageId,
        providerStatus: "cancelled",
        providerStatusUpdatedAt: 10,
      }),
      unknownId: await c.db.insert("notificationDeliveries", {
        organizationId,
        notificationId,
        attempt: 2,
        provider: "resend",
        status: "sent",
        providerMessageId: unknownMessageId,
        providerStatus: "mystery_status",
        providerStatusUpdatedAt: 10,
      }),
    }));

    const delivered = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId(cancelledMessageId),
        event: makeEvent("email.delivered"),
      },
    );
    expect(delivered).toEqual({ updated: 0, providerStatus: "delivered" });

    const failed = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId(cancelledMessageId),
        event: makeEvent("email.failed", {
          failed: { reason: "late provider failure" },
        }),
      },
    );
    expect(failed).toEqual({ updated: 0, providerStatus: "failed" });

    const unknown = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId(unknownMessageId),
        event: makeEvent("email.delivered"),
      },
    );
    expect(unknown).toEqual({ updated: 0, providerStatus: "delivered" });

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
    const invalid = await sendResendMessage(
      {
        sendEmail: async (message) => {
          messages.push(message);
          return "email_1";
        },
      },
      {
        from: "",
        to: "delivered+maker@resend.dev",
        subject: "Subject",
      },
    ).catch((error: unknown) => error);
    expect(invalid).toBeInstanceOf(PermanentProviderError);
    expect(messages).toEqual([]);

    const permanent = await sendResendMessage(
      {
        sendEmail: async () => {
          throw Object.assign(new Error("bad request"), { status: 400 });
        },
      },
      {
        from: "Iskolab <notifications@fablab.harleyvan.com>",
        to: "delivered+maker@resend.dev",
        subject: "Subject",
      },
    ).catch((error: unknown) => error);
    expect(permanent).toBeInstanceOf(PermanentProviderError);

    const transient = await sendResendMessage(
      {
        sendEmail: async () => {
          throw Object.assign(new Error("upstream unavailable"), {
            status: 503,
          });
        },
      },
      {
        from: "Iskolab <notifications@fablab.harleyvan.com>",
        to: "delivered+maker@resend.dev",
        subject: "Subject",
      },
    ).catch((error: unknown) => error);
    expect(transient).toBeInstanceOf(TransientProviderError);
  });
});
