import type { EmailEvent, EmailId } from "@convex-dev/resend";
import { Webhook } from "standardwebhooks";
import { describe, expect, test } from "vitest";
import { api, components, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { flushScheduledFunctions, setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

// Runtime-constructed fake Svix/Resend test secret (avoids literal secret
// scanner hits for the shared `whsec_` prefix used by Stripe/Svix).
const VALID_WEBHOOK_SECRET = [
  "whsec",
  Buffer.from("test-webhook-secret-32-bytes").toString("base64"),
].join("_");

function emailId(value: string): EmailId {
  return value as EmailId;
}

async function withWebhookSecret<T>(
  secret: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = process.env.RESEND_WEBHOOK_SECRET;
  if (secret === undefined) {
    delete process.env.RESEND_WEBHOOK_SECRET;
  } else {
    process.env.RESEND_WEBHOOK_SECRET = secret;
  }
  try {
    return await fn();
  } finally {
    if (previous === undefined) {
      delete process.env.RESEND_WEBHOOK_SECRET;
    } else {
      process.env.RESEND_WEBHOOK_SECRET = previous;
    }
  }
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
      email_id: "re_provider_email",
      from: "Iskolab <notifications@fablab.harleyvan.com>",
      to: "delivered+maker@resend.dev",
      subject: "Test notification",
      ...extraData,
    },
  } as unknown as EmailEvent;
}

async function createFixture(ctx: Ctx) {
  return ctx.t.run(async (c) => {
    const organizationId = await c.db.insert("organizations", {
      name: "Resend Webhook Lab",
      slug: "resend-webhook-lab",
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
    const notificationId = await c.db.insert("notifications", {
      organizationId,
      recipientProfileId: ctx.makerId,
      channel: "email",
      templateKey: "booking.created",
      eventType: "booking.created",
      subject: "Test notification",
      body: "Test body",
      payload: JSON.stringify({}),
      status: "sent",
      idempotencyKey: "resend-webhook-fixture",
      fireAt: 1,
      nextAttemptAt: 1,
      attempts: 1,
      sentAt: 1,
    });
    return { organizationId, notificationId };
  });
}

async function addDelivery(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  notificationId: Id<"notifications">,
  providerMessageId: string,
  attempt = 1,
) {
  return ctx.t.run((c) =>
    c.db.insert("notificationDeliveries", {
      organizationId,
      notificationId,
      attempt,
      provider: "resend",
      status: "sent",
      providerMessageId,
    }),
  );
}

describe("Phase 7 Resend delivery-event webhook", () => {
  test("sent, delivered, and delivery_delayed update provider status without auditing", async () => {
    const ctx = await setupUsers();
    const { organizationId, notificationId } = await createFixture(ctx);

    const cases = [
      ["email.sent", "sent"],
      ["email.delivered", "delivered"],
      ["email.delivery_delayed", "delivery_delayed"],
    ] as const;

    for (const [eventType, expectedStatus] of cases) {
      const providerMessageId = `re_${expectedStatus}`;
      const deliveryId = await addDelivery(
        ctx,
        organizationId,
        notificationId,
        providerMessageId,
      );
      const before = Date.now();
      const result = await ctx.t.mutation(
        internal.notify.emailEvents.handleEmailEvent,
        {
          id: emailId(providerMessageId),
          event: makeEvent(eventType),
        },
      );
      const after = Date.now();

      expect(result).toEqual({
        updated: 1,
        providerStatus: expectedStatus,
      });
      const row = await ctx.t.run((c) =>
        c.db.get("notificationDeliveries", deliveryId),
      );
      expect(row).toMatchObject({
        status: "sent",
        providerMessageId,
        providerStatus: expectedStatus,
      });
      expect(row?.error).toBeUndefined();
      expect(row?.providerStatusUpdatedAt).toBeGreaterThanOrEqual(before);
      expect(row?.providerStatusUpdatedAt).toBeLessThanOrEqual(after);
    }

    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    expect(audits).toEqual([]);
  });

  test("engagement events are ignored and do not overwrite provider status", async () => {
    const ctx = await setupUsers();
    const { organizationId, notificationId } = await createFixture(ctx);

    const untouchedId = await addDelivery(
      ctx,
      organizationId,
      notificationId,
      "re_untouched",
    );
    const untouchedResult = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId("re_untouched"),
        event: makeEvent("email.opened", {
          open: {
            ipAddress: "127.0.0.1",
            timestamp: "2026-12-21T00:00:00.000Z",
            userAgent: "test-agent",
          },
        }),
      },
    );
    expect(untouchedResult).toEqual({ updated: 0, ignored: true });
    const untouched = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", untouchedId),
    );
    expect(untouched).toMatchObject({ status: "sent" });
    expect(untouched?.providerStatus).toBeUndefined();
    expect(untouched?.providerStatusUpdatedAt).toBeUndefined();

    const deliveredId = await addDelivery(
      ctx,
      organizationId,
      notificationId,
      "re_open_after_delivered",
    );
    await ctx.t.mutation(internal.notify.emailEvents.handleEmailEvent, {
      id: emailId("re_open_after_delivered"),
      event: makeEvent("email.delivered"),
    });
    const before = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", deliveredId),
    );
    expect(before?.providerStatus).toBe("delivered");

    const openedResult = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId("re_open_after_delivered"),
        event: makeEvent("email.opened", {
          open: {
            ipAddress: "127.0.0.1",
            timestamp: "2026-12-21T00:00:00.000Z",
            userAgent: "test-agent",
          },
        }),
      },
    );
    expect(openedResult).toEqual({ updated: 0, ignored: true });

    const clickedResult = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId("re_open_after_delivered"),
        event: makeEvent("email.clicked", {
          click: {
            ipAddress: "127.0.0.1",
            link: "https://example.test",
            timestamp: "2026-12-21T00:00:00.000Z",
            userAgent: "test-agent",
          },
        }),
      },
    );
    expect(clickedResult).toEqual({ updated: 0, ignored: true });

    const after = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", deliveredId),
    );
    expect(after?.providerStatus).toBe("delivered");
    expect(after?.providerStatusUpdatedAt).toBe(
      before?.providerStatusUpdatedAt,
    );
    expect(after?.status).toBe("sent");
    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    expect(audits).toEqual([]);
  });

  test("provider status is monotonic and terminal failures ignore later events", async () => {
    const ctx = await setupUsers();
    const { organizationId, notificationId } = await createFixture(ctx);
    const deliveryId = await addDelivery(
      ctx,
      organizationId,
      notificationId,
      "re_ordered",
    );
    const send = (type: string, extra: Record<string, unknown> = {}) =>
      ctx.t.mutation(internal.notify.emailEvents.handleEmailEvent, {
        id: emailId("re_ordered"),
        event: makeEvent(type, extra),
      });
    const bounceData = {
      bounce: {
        type: "permanent",
        message: "Mailbox does not exist",
        subType: "no_detail",
      },
    };

    expect(await send("email.delivered")).toEqual({
      updated: 1,
      providerStatus: "delivered",
    });
    // Out-of-order lower-rank events do not regress providerStatus.
    expect(await send("email.sent")).toEqual({
      updated: 0,
      providerStatus: "sent",
    });
    expect(await send("email.delivery_delayed")).toEqual({
      updated: 0,
      providerStatus: "delivery_delayed",
    });
    // Equal-rank replay is deduped.
    expect(await send("email.delivered")).toEqual({
      updated: 0,
      providerStatus: "delivered",
    });
    // Complaint upgrades delivered.
    expect(await send("email.complained")).toEqual({
      updated: 1,
      providerStatus: "complained",
    });
    expect(await send("email.delivered")).toEqual({
      updated: 0,
      providerStatus: "delivered",
    });
    expect(await send("email.complained")).toEqual({
      updated: 0,
      providerStatus: "complained",
    });
    const complained = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", deliveryId),
    );
    expect(complained).toMatchObject({
      status: "sent",
      providerStatus: "complained",
    });
    expect(complained?.error).toBeUndefined();

    // Bounce upgrades complaint and is terminal.
    expect(await send("email.bounced", bounceData)).toEqual({
      updated: 1,
      providerStatus: "bounced",
    });
    expect(await send("email.delivered")).toEqual({
      updated: 0,
      providerStatus: "delivered",
    });
    expect(await send("email.sent")).toEqual({
      updated: 0,
      providerStatus: "sent",
    });
    expect(await send("email.delivery_delayed")).toEqual({
      updated: 0,
      providerStatus: "delivery_delayed",
    });
    expect(await send("email.complained")).toEqual({
      updated: 0,
      providerStatus: "complained",
    });
    expect(
      await send("email.failed", { failed: { reason: "late failure" } }),
    ).toEqual({ updated: 0, providerStatus: "failed" });
    expect(await send("email.bounced", bounceData)).toEqual({
      updated: 0,
      providerStatus: "bounced",
    });

    const finalRow = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", deliveryId),
    );
    expect(finalRow).toMatchObject({
      status: "failed",
      error: "Email bounced",
      providerStatus: "bounced",
    });

    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    expect(audits).toHaveLength(2);
    expect(audits.map((audit) => audit.action).sort()).toEqual([
      "notification.emailBounced",
      "notification.emailComplained",
    ]);
    for (const audit of audits) {
      expect(audit.targetId).toBe(String(deliveryId));
      const expectedStatus =
        audit.action === "notification.emailBounced" ? "bounced" : "complained";
      expect(audit.details).toBe(`providerStatus=${expectedStatus}`);
      expect(audit.details).not.toMatch(/resend\.dev|Test notification/);
    }
  });

  test("multiple deliveries skip rows with a higher current rank", async () => {
    const ctx = await setupUsers();
    const { organizationId, notificationId } = await createFixture(ctx);
    const providerMessageId = "re_mixed_rank";
    const firstId = await addDelivery(
      ctx,
      organizationId,
      notificationId,
      providerMessageId,
      1,
    );
    const secondId = await addDelivery(
      ctx,
      organizationId,
      notificationId,
      providerMessageId,
      2,
    );
    await ctx.t.run((c) =>
      c.db.patch("notificationDeliveries", secondId, {
        providerStatus: "delivered",
        providerStatusUpdatedAt: 123,
      }),
    );

    const sentResult = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId(providerMessageId),
        event: makeEvent("email.sent"),
      },
    );
    expect(sentResult).toEqual({ updated: 1, providerStatus: "sent" });
    const first = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", firstId),
    );
    expect(first?.providerStatus).toBe("sent");
    const second = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", secondId),
    );
    expect(second).toMatchObject({
      providerStatus: "delivered",
      providerStatusUpdatedAt: 123,
    });

    const failedResult = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId(providerMessageId),
        event: makeEvent("email.failed", {
          failed: { reason: "Mailbox unavailable" },
        }),
      },
    );
    expect(failedResult).toEqual({ updated: 2, providerStatus: "failed" });
    const duplicateFailed = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId(providerMessageId),
        event: makeEvent("email.failed", {
          failed: { reason: "Mailbox unavailable" },
        }),
      },
    );
    expect(duplicateFailed).toEqual({
      updated: 0,
      providerStatus: "failed",
    });

    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    expect(audits).toHaveLength(2);
    expect(new Set(audits.map((audit) => audit.targetId))).toEqual(
      new Set([String(firstId), String(secondId)]),
    );
    expect(
      audits.every((audit) => audit.action === "notification.emailFailed"),
    ).toBe(true);
  });

  test("bounced, failed, and complained update deliveries and audit correctly", async () => {
    const ctx = await setupUsers();
    const { organizationId, notificationId } = await createFixture(ctx);

    const bouncedId = await addDelivery(
      ctx,
      organizationId,
      notificationId,
      "re_bounced",
    );
    const beforeBounce = Date.now();
    const bounceResult = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId("re_bounced"),
        event: makeEvent("email.bounced", {
          bounce: {
            type: "permanent",
            message: "Mailbox does not exist",
            subType: "no_detail",
          },
        }),
      },
    );
    const afterBounce = Date.now();
    expect(bounceResult).toEqual({
      updated: 1,
      providerStatus: "bounced",
    });
    const bounced = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", bouncedId),
    );
    expect(bounced).toMatchObject({
      status: "failed",
      error: "Email bounced",
      providerStatus: "bounced",
    });
    expect(bounced?.providerStatusUpdatedAt).toBeGreaterThanOrEqual(
      beforeBounce,
    );
    expect(bounced?.providerStatusUpdatedAt).toBeLessThanOrEqual(afterBounce);

    const failedId = await addDelivery(
      ctx,
      organizationId,
      notificationId,
      "re_failed",
      2,
    );
    const failedResult = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId("re_failed"),
        event: makeEvent("email.failed", {
          failed: { reason: "Mailbox unavailable" },
        }),
      },
    );
    expect(failedResult).toEqual({
      updated: 1,
      providerStatus: "failed",
    });
    const failed = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", failedId),
    );
    expect(failed).toMatchObject({
      status: "failed",
      error: "Mailbox unavailable",
      providerStatus: "failed",
    });
    expect(failed?.providerStatusUpdatedAt).toBeGreaterThan(0);

    const longFailedId = await addDelivery(
      ctx,
      organizationId,
      notificationId,
      "re_failed_long",
      3,
    );
    const longReason = "x".repeat(700);
    await ctx.t.mutation(internal.notify.emailEvents.handleEmailEvent, {
      id: emailId("re_failed_long"),
      event: makeEvent("email.failed", {
        failed: { reason: longReason },
      }),
    });
    const longFailed = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", longFailedId),
    );
    expect(longFailed?.error).toBe("x".repeat(500));

    const defaultFailedId = await addDelivery(
      ctx,
      organizationId,
      notificationId,
      "re_failed_default",
      4,
    );
    await ctx.t.mutation(internal.notify.emailEvents.handleEmailEvent, {
      id: emailId("re_failed_default"),
      event: makeEvent("email.failed", { failed: { reason: "   " } }),
    });
    const defaultFailed = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", defaultFailedId),
    );
    expect(defaultFailed).toMatchObject({
      status: "failed",
      error: "Email failed",
    });

    const complainedId = await addDelivery(
      ctx,
      organizationId,
      notificationId,
      "re_complained",
      5,
    );
    const complainedResult = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId("re_complained"),
        event: makeEvent("email.complained"),
      },
    );
    expect(complainedResult).toEqual({
      updated: 1,
      providerStatus: "complained",
    });
    const complained = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", complainedId),
    );
    expect(complained).toMatchObject({
      status: "sent",
      providerStatus: "complained",
    });
    expect(complained?.error).toBeUndefined();
    expect(complained?.providerStatusUpdatedAt).toBeGreaterThan(0);

    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    expect(audits).toHaveLength(5);
    const byTarget = new Map(audits.map((a) => [a.targetId, a]));
    expect(byTarget.get(String(bouncedId))).toMatchObject({
      organizationId,
      action: "notification.emailBounced",
      targetType: "notificationDelivery",
      targetId: String(bouncedId),
      details: "providerStatus=bounced",
    });
    expect(byTarget.get(String(failedId))).toMatchObject({
      organizationId,
      action: "notification.emailFailed",
      targetType: "notificationDelivery",
      targetId: String(failedId),
      details: "providerStatus=failed",
    });
    expect(byTarget.get(String(longFailedId))).toMatchObject({
      organizationId,
      action: "notification.emailFailed",
      targetType: "notificationDelivery",
      details: "providerStatus=failed",
    });
    expect(byTarget.get(String(defaultFailedId))).toMatchObject({
      organizationId,
      action: "notification.emailFailed",
      targetType: "notificationDelivery",
      details: "providerStatus=failed",
    });
    expect(byTarget.get(String(complainedId))).toMatchObject({
      organizationId,
      action: "notification.emailComplained",
      targetType: "notificationDelivery",
      targetId: String(complainedId),
      details: "providerStatus=complained",
    });
    for (const audit of audits) {
      expect(audit.details).not.toContain("resend.dev");
      expect(audit.details).not.toContain("Test notification");
    }
  });

  test("unknown providerMessageId updates nothing and writes no audit", async () => {
    const ctx = await setupUsers();
    const result = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId("re_missing"),
        event: makeEvent("email.bounced", {
          bounce: {
            type: "permanent",
            message: "Unknown recipient",
            subType: "no_detail",
          },
        }),
      },
    );
    expect(result).toEqual({ updated: 0, providerStatus: "bounced" });
    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    expect(audits).toEqual([]);
  });

  test("multiple deliveries with the same providerMessageId all update", async () => {
    const ctx = await setupUsers();
    const { organizationId, notificationId } = await createFixture(ctx);
    const providerMessageId = "re_shared";
    const firstId = await addDelivery(
      ctx,
      organizationId,
      notificationId,
      providerMessageId,
      1,
    );
    const secondId = await addDelivery(
      ctx,
      organizationId,
      notificationId,
      providerMessageId,
      2,
    );

    const result = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId(providerMessageId),
        event: makeEvent("email.bounced", {
          bounce: {
            type: "permanent",
            message: "Domain not found",
            subType: "no_detail",
          },
        }),
      },
    );
    expect(result).toEqual({ updated: 2, providerStatus: "bounced" });

    for (const deliveryId of [firstId, secondId]) {
      const row = await ctx.t.run((c) =>
        c.db.get("notificationDeliveries", deliveryId),
      );
      expect(row).toMatchObject({
        status: "failed",
        error: "Email bounced",
        providerStatus: "bounced",
        providerMessageId,
      });
      expect(row?.providerStatusUpdatedAt).toBeGreaterThan(0);
    }
    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    expect(audits).toHaveLength(2);
    expect(new Set(audits.map((a) => a.targetId))).toEqual(
      new Set([String(firstId), String(secondId)]),
    );
    for (const audit of audits) {
      expect(audit).toMatchObject({
        organizationId,
        action: "notification.emailBounced",
        targetType: "notificationDelivery",
        details: "providerStatus=bounced",
      });
    }
  });

  test("POST /resend-webhook returns generic 404 when unset and 413 for oversized content-length", async () => {
    const ctx = await setupUsers();
    await withWebhookSecret(undefined, async () => {
      const unconfigured = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(unconfigured.status).toBe(404);
      const unconfiguredText = await unconfigured.text();
      expect(unconfiguredText).toBe("Not found");
      expect(unconfiguredText).not.toMatch(/resend|webhook|secret/i);
    });

    await withWebhookSecret(VALID_WEBHOOK_SECRET, async () => {
      const tooLarge = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "262145",
        },
        body: "{}",
      });
      expect(tooLarge.status).toBe(413);
      expect(await tooLarge.text()).toBe("Payload too large");
    });
  });

  test("POST /resend-webhook returns generic 400 for bad signature with secret set after module load", async () => {
    const ctx = await setupUsers();
    await withWebhookSecret(VALID_WEBHOOK_SECRET, async () => {
      const bad = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": "msg_bad",
          "svix-timestamp": String(Math.floor(Date.now() / 1000)),
          "svix-signature": "v1,invalid",
        },
        body: "{}",
      });
      expect(bad.status).toBe(400);
      const badText = await bad.text();
      expect(badText).toBe("Invalid webhook request");
      expect(badText).not.toMatch(/svix|signature|secret|stack/i);
    });
  });

  test("POST /resend-webhook accepts validly signed event and onEmailEvent updates delivery", async () => {
    const ctx = await setupUsers();
    const { organizationId, notificationId } = await createFixture(ctx);

    // Make the fixture notification due so the queue worker enqueues a Resend
    // component email and records its providerMessageId on the delivery.
    await ctx.t.run((c) =>
      c.db.patch("notifications", notificationId, {
        status: "pending",
        attempts: 0,
        nextAttemptAt: 0,
        sentAt: undefined,
      }),
    );
    const delivered = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: Date.now() },
    );
    expect(delivered).toMatchObject({ processed: 1, sent: 1 });
    const delivery = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("notificationDeliveries")
        .withIndex("by_notification", (q) =>
          q.eq("notificationId", notificationId),
        )
        .collect();
      return rows.find((row) => row.providerMessageId !== undefined);
    });
    const providerMessageId = delivery?.providerMessageId;
    if (!delivery || !providerMessageId) {
      throw new Error("missing provider message id");
    }

    // Mark the component email as sent with a provider resendId so the
    // verified webhook finds it and invokes onEmailEvent.
    const resendId = "re_signed_webhook_1";
    await ctx.t.run((c) =>
      c.runMutation(components.resend.lib.updateManualEmail, {
        emailId: providerMessageId,
        status: "sent",
        resendId,
      }),
    );

    const raw = JSON.stringify(
      makeEvent("email.delivered", { email_id: resendId }),
    );
    const webhook = new Webhook(VALID_WEBHOOK_SECRET);
    const webhookId = "msg_signed_1";
    const timestamp = new Date();
    const signature = webhook.sign(webhookId, timestamp, raw);

    await withWebhookSecret(VALID_WEBHOOK_SECRET, async () => {
      const response = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": webhookId,
          "svix-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
          "svix-signature": signature,
        },
        body: raw,
      });
      expect(response.status).toBe(201);
    });

    await flushScheduledFunctions(ctx.t);

    const updated = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", delivery._id),
    );
    expect(updated).toMatchObject({
      providerStatus: "delivered",
      status: "sent",
    });
    expect(updated?.providerStatusUpdatedAt).toBeGreaterThan(0);

    // Staff-only DTO exposes provider status fields for the same org.
    const dto = await ctx.tMaker.query(
      api.notify.queue.listNotificationDeliveries,
      { organizationId, notificationId },
    );
    expect(dto).toHaveLength(1);
    expect(dto[0]).toMatchObject({
      providerMessageId,
      providerStatus: "delivered",
    });
    expect(dto[0]?.providerStatusUpdatedAt).toBeGreaterThan(0);

    await flushScheduledFunctions(ctx.t);
  });

  test("POST /resend-webhook caps actual streamed body regardless of content-length header", async () => {
    const ctx = await setupUsers();
    const oversized = "x".repeat(262_145);
    const scenarios: Array<{ label: string; init: RequestInit }> = [
      {
        label: "absent content-length",
        init: {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: oversized,
        },
      },
      {
        label: "malformed content-length",
        init: {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": "not-a-number",
          },
          body: oversized,
        },
      },
      {
        label: "negative content-length",
        init: {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": "-1",
          },
          body: oversized,
        },
      },
      {
        label: "understated content-length",
        init: {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": "1",
          },
          body: oversized,
        },
      },
      {
        label: "chunked stream",
        init: {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "transfer-encoding": "chunked",
          },
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(oversized));
              controller.close();
            },
          }),
          duplex: "half",
        } as RequestInit,
      },
    ];
    await withWebhookSecret(VALID_WEBHOOK_SECRET, async () => {
      for (const scenario of scenarios) {
        const response = await ctx.t.fetch("/resend-webhook", scenario.init);
        expect(response.status, scenario.label).toBe(413);
        expect(await response.text(), scenario.label).toBe("Payload too large");
      }
    });
  });

  test("POST /resend-webhook returns generic 500 for post-verification internal failures", async () => {
    const ctx = await setupUsers();
    const { organizationId, notificationId } = await createFixture(ctx);
    await ctx.t.run((c) =>
      c.db.patch("notifications", notificationId, {
        status: "pending",
        attempts: 0,
        nextAttemptAt: 0,
        sentAt: undefined,
      }),
    );
    const now = Date.now();
    const first = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now },
    );
    expect(first).toMatchObject({ sent: 1 });
    const secondNotificationId = await ctx.t.run((c) =>
      c.db.insert("notifications", {
        organizationId,
        recipientProfileId: ctx.makerId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        subject: "Second notification",
        body: "Second body",
        payload: JSON.stringify({
          bookingTitle: "Second",
          participantName: "Maker",
          totalCents: 100,
          kind: "event",
        }),
        status: "pending",
        idempotencyKey: "resend-internal-failure-second",
        fireAt: now,
        nextAttemptAt: now,
        attempts: 0,
      }),
    );
    const second = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: now + 1 },
    );
    expect(second).toMatchObject({ sent: 1 });
    const providerIds = await ctx.t.run(async (c) => {
      const deliveries: string[] = [];
      for (const id of [notificationId, secondNotificationId]) {
        const rows = await c.db
          .query("notificationDeliveries")
          .withIndex("by_notification", (q) => q.eq("notificationId", id))
          .collect();
        for (const row of rows) {
          if (row.providerMessageId) deliveries.push(row.providerMessageId);
        }
      }
      return deliveries;
    });
    expect(providerIds).toHaveLength(2);
    const duplicateResendId = "re_duplicate_internal_failure";
    for (const emailIdValue of providerIds) {
      await ctx.t.run((c) =>
        c.runMutation(components.resend.lib.updateManualEmail, {
          emailId: emailIdValue,
          status: "sent",
          resendId: duplicateResendId,
        }),
      );
    }
    const raw = JSON.stringify(
      makeEvent("email.delivered", { email_id: duplicateResendId }),
    );
    const webhook = new Webhook(VALID_WEBHOOK_SECRET);
    const webhookId = "msg_internal_failure";
    const timestamp = new Date();
    const signature = webhook.sign(webhookId, timestamp, raw);
    await withWebhookSecret(VALID_WEBHOOK_SECRET, async () => {
      const response = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": webhookId,
          "svix-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
          "svix-signature": signature,
        },
        body: raw,
      });
      expect(response.status).toBe(500);
      const text = await response.text();
      expect(text).toBe("Webhook processing failed");
      expect(text).not.toMatch(/stack|resend|svix|duplicate|unique/i);
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("POST /resend-webhook rejects bodyless requests, validly-signed malformed JSON, and stale Svix timestamps with 400", async () => {
    const ctx = await setupUsers();
    const webhook = new Webhook(VALID_WEBHOOK_SECRET);

    await withWebhookSecret(VALID_WEBHOOK_SECRET, async () => {
      const bodyless = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
      });
      expect(bodyless.status).toBe(400);
      expect(await bodyless.text()).toBe("Invalid webhook request");

      const badJson = "{not-json";
      const badJsonId = "msg_signed_bad_json";
      const nowDate = new Date();
      const badJsonSig = webhook.sign(badJsonId, nowDate, badJson);
      const badJsonRes = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": badJsonId,
          "svix-timestamp": String(Math.floor(nowDate.getTime() / 1000)),
          "svix-signature": badJsonSig,
        },
        body: badJson,
      });
      expect(badJsonRes.status).toBe(400);
      expect(await badJsonRes.text()).toBe("Invalid webhook request");

      const staleRaw = "{}";
      const staleId = "msg_stale_ts";
      const staleWhen = new Date(Date.now() - 10 * 60_000);
      const staleSig = webhook.sign(staleId, staleWhen, staleRaw);
      const staleRes = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": staleId,
          "svix-timestamp": String(Math.floor(staleWhen.getTime() / 1000)),
          "svix-signature": staleSig,
        },
        body: staleRaw,
      });
      expect(staleRes.status).toBe(400);
      expect(await staleRes.text()).toBe("Invalid webhook request");
    });
  });
});
