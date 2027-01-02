import type { EmailEvent, EmailId } from "@convex-dev/resend";
import { Webhook } from "standardwebhooks";
import { describe, expect, test } from "vitest";
import { components, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  addMember,
  insertNotification,
  insertOrg,
  type TestSetup,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { withEnv } from "./testEnv";

// Runtime-constructed fake Svix/Resend test secret (avoids literal secret scanner hits).
const VALID_WEBHOOK_SECRET = [
  "whsec",
  Buffer.from("test-webhook-secret-32-bytes").toString("base64"),
].join("_");

const withSecret = <T>(secret: string | undefined, fn: () => Promise<T>) =>
  withEnv({ RESEND_WEBHOOK_SECRET: secret }, fn);

const makeEvent = (type: string, extra: Record<string, unknown> = {}) =>
  ({
    type,
    created_at: "2026-12-21T00:00:00.000Z",
    data: {
      created_at: "2026-12-21T00:00:00.000Z",
      email_id: "re_provider_email",
      from: "Iskolab <notifications@fablab.harleyvan.com>",
      to: "delivered+maker@resend.dev",
      subject: "Test notification",
      ...extra,
    },
  }) as unknown as EmailEvent;

const bouncePayload = (message: string) => ({
  bounce: { type: "permanent", message, subType: "no_detail" },
});

async function createFixture(ctx: TestSetup) {
  const orgId = await insertOrg(
    ctx,
    "Resend Webhook Lab",
    "resend-webhook-lab",
  );
  await addMember(ctx, orgId, ctx.makerId, "owner");
  const notifId = await insertNotification(ctx, {
    organizationId: orgId,
    status: "sent",
    idempotencyKey: "resend-webhook-fixture",
    subject: "Test notification",
    body: "Test body",
    fireAt: 1,
    nextAttemptAt: 1,
    attempts: 1,
    sentAt: 1,
  });
  return { orgId, notifId };
}

const addSentNotif = async (
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  providerMessageId: string,
  suffix = "1",
) => {
  const id = await insertNotification(ctx, {
    organizationId,
    status: "sent",
    idempotencyKey: `resend-webhook-${providerMessageId}-${suffix}`,
    subject: "Test notification",
    body: "Test body",
    fireAt: 1,
    attempts: 1,
    sentAt: 1,
  });
  await ctx.t.run((c) =>
    c.db.patch("notifications", id, { providerMessageId }),
  );
  return id;
};

const sendEv = (
  ctx: TestSetup,
  id: string,
  type: string,
  extra?: Record<string, unknown>,
) =>
  ctx.t.mutation(internal.notify.mutations.handleEmailEvent, {
    id: id as EmailId,
    event: makeEvent(type, extra),
  });

const getNotif = (ctx: TestSetup, id: Id<"notifications">) =>
  ctx.t.run((c) => c.db.get("notifications", id));

const allAudits = (ctx: TestSetup) =>
  ctx.t.run((c) => c.db.query("auditEvents").collect());

const resetPending = (ctx: TestSetup, id: Id<"notifications">) =>
  ctx.t.run((c) =>
    c.db.patch("notifications", id, {
      status: "pending",
      attempts: 0,
      sentAt: undefined,
      providerMessageId: undefined,
      providerStatus: undefined,
      providerStatusUpdatedAt: undefined,
    }),
  );

const markSent = (ctx: TestSetup, emailIdValue: string, resendId: string) =>
  ctx.t.run((c) =>
    c.runMutation(components.resend.lib.updateManualEmail, {
      emailId: emailIdValue,
      status: "sent",
      resendId,
    }),
  );

const signedHeaders = (id: string, body: string, when = new Date()) => ({
  "content-type": "application/json",
  "svix-id": id,
  "svix-timestamp": String(Math.floor(when.getTime() / 1000)),
  "svix-signature": new Webhook(VALID_WEBHOOK_SECRET).sign(id, when, body),
});

const postHook = (ctx: TestSetup, init: RequestInit) =>
  ctx.t.fetch("/resend-webhook", { method: "POST", ...init });

describe("Phase 7 Resend delivery-event webhook", () => {
  test("sent, delivered, and delivery_delayed update provider status without auditing", async () => {
    const ctx = await setupUsers();
    const { orgId } = await createFixture(ctx);

    for (const [eventType, expectedStatus] of [
      ["email.sent", "sent"],
      ["email.delivered", "delivered"],
      ["email.delivery_delayed", "delivery_delayed"],
    ] as const) {
      const msgId = `re_${expectedStatus}`;
      const rowId = await addSentNotif(ctx, orgId, msgId);
      const before = await ctx.t.run(async () => Date.now());
      const result = await sendEv(ctx, msgId, eventType);
      const after = await ctx.t.run(async () => Date.now());

      expect(result).toEqual({ updated: 1, providerStatus: expectedStatus });
      const row = await getNotif(ctx, rowId);
      expect(row).toMatchObject({
        status: "sent",
        providerMessageId: msgId,
        providerStatus: expectedStatus,
      });
      expect(row?.lastError).toBeUndefined();
      expect(row?.providerStatusUpdatedAt).toBeGreaterThanOrEqual(before);
      expect(row?.providerStatusUpdatedAt).toBeLessThanOrEqual(after);
    }

    expect(await allAudits(ctx)).toEqual([]);
  });

  test("engagement events are ignored and do not overwrite provider status", async () => {
    const ctx = await setupUsers();
    const { orgId } = await createFixture(ctx);
    const openPayload = {
      open: {
        ipAddress: "127.0.0.1",
        timestamp: "2026-12-21T00:00:00.000Z",
        userAgent: "test-agent",
      },
    };

    const untouchedId = await addSentNotif(ctx, orgId, "re_untouched");
    expect(
      await sendEv(ctx, "re_untouched", "email.opened", openPayload),
    ).toEqual({
      updated: 0,
      ignored: true,
    });
    const untouched = await getNotif(ctx, untouchedId);
    expect(untouched).toMatchObject({ status: "sent" });
    expect(untouched?.providerStatus).toBeUndefined();
    expect(untouched?.providerStatusUpdatedAt).toBeUndefined();

    const deliveredId = await addSentNotif(
      ctx,
      orgId,
      "re_open_after_delivered",
    );
    await sendEv(ctx, "re_open_after_delivered", "email.delivered");
    const before = await getNotif(ctx, deliveredId);
    expect(before?.providerStatus).toBe("delivered");

    expect(
      await sendEv(ctx, "re_open_after_delivered", "email.opened", openPayload),
    ).toEqual({ updated: 0, ignored: true });
    expect(
      await sendEv(ctx, "re_open_after_delivered", "email.clicked", {
        click: {
          ipAddress: "127.0.0.1",
          link: "https://example.test",
          timestamp: "2026-12-21T00:00:00.000Z",
          userAgent: "test-agent",
        },
      }),
    ).toEqual({ updated: 0, ignored: true });

    expect(await getNotif(ctx, deliveredId)).toMatchObject({
      providerStatus: "delivered",
      providerStatusUpdatedAt: before?.providerStatusUpdatedAt,
      status: "sent",
    });
    expect(await allAudits(ctx)).toEqual([]);
  });

  test("provider status is monotonic and terminal failures ignore later events", async () => {
    const ctx = await setupUsers();
    const { orgId } = await createFixture(ctx);
    const rowId = await addSentNotif(ctx, orgId, "re_ordered");
    const send = (type: string, extra?: Record<string, unknown>) =>
      sendEv(ctx, "re_ordered", type, extra);
    const bounce = bouncePayload("Mailbox does not exist");

    expect(await send("email.delivered")).toEqual({
      updated: 1,
      providerStatus: "delivered",
    });
    for (const [type, providerStatus] of [
      ["email.sent", "sent"],
      ["email.delivery_delayed", "delivery_delayed"],
      ["email.delivered", "delivered"],
    ] as const) {
      expect(await send(type)).toEqual({ updated: 0, providerStatus });
    }

    expect(await send("email.complained")).toEqual({
      updated: 1,
      providerStatus: "complained",
    });
    for (const [type, providerStatus] of [
      ["email.delivered", "delivered"],
      ["email.complained", "complained"],
    ] as const) {
      expect(await send(type)).toEqual({ updated: 0, providerStatus });
    }
    const complained = await getNotif(ctx, rowId);
    expect(complained).toMatchObject({
      status: "sent",
      providerStatus: "complained",
    });
    expect(complained?.lastError).toBeUndefined();

    expect(await send("email.bounced", bounce)).toEqual({
      updated: 1,
      providerStatus: "bounced",
    });
    for (const [type, providerStatus, extra] of [
      ["email.delivered", "delivered", undefined],
      ["email.sent", "sent", undefined],
      ["email.delivery_delayed", "delivery_delayed", undefined],
      ["email.complained", "complained", undefined],
      ["email.failed", "failed", { failed: { reason: "late failure" } }],
      ["email.bounced", "bounced", bounce],
    ] as const) {
      expect(await send(type, extra)).toEqual({ updated: 0, providerStatus });
    }

    expect(await getNotif(ctx, rowId)).toMatchObject({
      status: "sent",
      lastError: "Email bounced",
      providerStatus: "bounced",
    });

    const audits = await allAudits(ctx);
    expect(audits).toHaveLength(2);
    expect(audits.map((a) => a.action).sort()).toEqual([
      "notification.emailBounced",
      "notification.emailComplained",
    ]);
    for (const audit of audits) {
      expect(audit.targetId).toBe(String(rowId));
      const expected =
        audit.action === "notification.emailBounced" ? "bounced" : "complained";
      expect(audit.details).toBe(`providerStatus=${expected}`);
      expect(audit.details).not.toMatch(/resend\.dev|Test notification/);
    }
  });

  test("multiple notifications skip rows with a higher current rank", async () => {
    const ctx = await setupUsers();
    const { orgId } = await createFixture(ctx);
    const msgId = "re_mixed_rank";
    const firstId = await addSentNotif(ctx, orgId, msgId, "1");
    const secondId = await addSentNotif(ctx, orgId, msgId, "2");
    await ctx.t.run((c) =>
      c.db.patch("notifications", secondId, {
        providerStatus: "delivered",
        providerStatusUpdatedAt: 123,
      }),
    );

    expect(await sendEv(ctx, msgId, "email.sent")).toEqual({
      updated: 1,
      providerStatus: "sent",
    });
    expect((await getNotif(ctx, firstId))?.providerStatus).toBe("sent");
    expect(await getNotif(ctx, secondId)).toMatchObject({
      providerStatus: "delivered",
      providerStatusUpdatedAt: 123,
    });

    const failExtra = { failed: { reason: "Mailbox unavailable" } };
    expect(await sendEv(ctx, msgId, "email.failed", failExtra)).toEqual({
      updated: 2,
      providerStatus: "failed",
    });
    expect(await sendEv(ctx, msgId, "email.failed", failExtra)).toEqual({
      updated: 0,
      providerStatus: "failed",
    });

    const audits = await allAudits(ctx);
    expect(audits).toHaveLength(2);
    expect(new Set(audits.map((a) => a.targetId))).toEqual(
      new Set([String(firstId), String(secondId)]),
    );
    expect(audits.every((a) => a.action === "notification.emailFailed")).toBe(
      true,
    );
  });

  test("bounced, failed, and complained update notifications and audit correctly", async () => {
    const ctx = await setupUsers();
    const { orgId } = await createFixture(ctx);

    const bouncedId = await addSentNotif(ctx, orgId, "re_bounced");
    const beforeBounce = await ctx.t.run(async () => Date.now());
    expect(
      await sendEv(
        ctx,
        "re_bounced",
        "email.bounced",
        bouncePayload("Mailbox does not exist"),
      ),
    ).toEqual({ updated: 1, providerStatus: "bounced" });
    const afterBounce = await ctx.t.run(async () => Date.now());
    const bounced = await getNotif(ctx, bouncedId);
    expect(bounced).toMatchObject({
      status: "sent",
      lastError: "Email bounced",
      providerStatus: "bounced",
    });
    expect(bounced?.providerStatusUpdatedAt).toBeGreaterThanOrEqual(
      beforeBounce,
    );
    expect(bounced?.providerStatusUpdatedAt).toBeLessThanOrEqual(afterBounce);

    const failedId = await addSentNotif(ctx, orgId, "re_failed", "2");
    expect(
      await sendEv(ctx, "re_failed", "email.failed", {
        failed: { reason: "Mailbox unavailable" },
      }),
    ).toEqual({ updated: 1, providerStatus: "failed" });
    const failed = await getNotif(ctx, failedId);
    expect(failed).toMatchObject({
      status: "sent",
      lastError: "Mailbox unavailable",
      providerStatus: "failed",
    });
    expect(failed?.providerStatusUpdatedAt).toBeGreaterThan(0);

    const longId = await addSentNotif(ctx, orgId, "re_failed_long", "3");
    await sendEv(ctx, "re_failed_long", "email.failed", {
      failed: { reason: "x".repeat(700) },
    });
    expect((await getNotif(ctx, longId))?.lastError).toBe("x".repeat(500));

    const defId = await addSentNotif(ctx, orgId, "re_failed_default", "4");
    await sendEv(ctx, "re_failed_default", "email.failed", {
      failed: { reason: "   " },
    });
    expect(await getNotif(ctx, defId)).toMatchObject({
      status: "sent",
      lastError: "Email failed",
    });

    const complainedId = await addSentNotif(ctx, orgId, "re_complained", "5");
    expect(await sendEv(ctx, "re_complained", "email.complained")).toEqual({
      updated: 1,
      providerStatus: "complained",
    });
    const complained = await getNotif(ctx, complainedId);
    expect(complained).toMatchObject({
      status: "sent",
      providerStatus: "complained",
    });
    expect(complained?.lastError).toBeUndefined();
    expect(complained?.providerStatusUpdatedAt).toBeGreaterThan(0);

    const audits = await allAudits(ctx);
    expect(audits).toHaveLength(5);
    const byTarget = new Map(audits.map((a) => [a.targetId, a]));
    for (const [id, action, status] of [
      [bouncedId, "notification.emailBounced", "bounced"],
      [failedId, "notification.emailFailed", "failed"],
      [longId, "notification.emailFailed", "failed"],
      [defId, "notification.emailFailed", "failed"],
      [complainedId, "notification.emailComplained", "complained"],
    ] as const) {
      expect(byTarget.get(String(id))).toMatchObject({
        organizationId: orgId,
        action,
        targetType: "notification",
        targetId: String(id),
        details: `providerStatus=${status}`,
      });
    }
    for (const audit of audits) {
      expect(audit.details).not.toContain("resend.dev");
      expect(audit.details).not.toContain("Test notification");
    }
  });

  test("unknown providerMessageId updates nothing and writes no audit", async () => {
    const ctx = await setupUsers();
    expect(
      await sendEv(
        ctx,
        "re_missing",
        "email.bounced",
        bouncePayload("Unknown recipient"),
      ),
    ).toEqual({ updated: 0, providerStatus: "bounced" });
    expect(await allAudits(ctx)).toEqual([]);
  });

  test("multiple notifications with the same providerMessageId all update", async () => {
    const ctx = await setupUsers();
    const { orgId } = await createFixture(ctx);
    const msgId = "re_shared";
    const firstId = await addSentNotif(ctx, orgId, msgId, "1");
    const secondId = await addSentNotif(ctx, orgId, msgId, "2");

    expect(
      await sendEv(
        ctx,
        msgId,
        "email.bounced",
        bouncePayload("Domain not found"),
      ),
    ).toEqual({ updated: 2, providerStatus: "bounced" });

    for (const id of [firstId, secondId]) {
      const row = await getNotif(ctx, id);
      expect(row).toMatchObject({
        status: "sent",
        lastError: "Email bounced",
        providerStatus: "bounced",
        providerMessageId: msgId,
      });
      expect(row?.providerStatusUpdatedAt).toBeGreaterThan(0);
    }
    const audits = await allAudits(ctx);
    expect(audits).toHaveLength(2);
    expect(new Set(audits.map((a) => a.targetId))).toEqual(
      new Set([String(firstId), String(secondId)]),
    );
    for (const audit of audits) {
      expect(audit).toMatchObject({
        organizationId: orgId,
        action: "notification.emailBounced",
        targetType: "notification",
        details: "providerStatus=bounced",
      });
    }
  });

  test("POST /resend-webhook returns generic 404 when unset and 413 for oversized content-length", async () => {
    const ctx = await setupUsers();
    await withSecret(undefined, async () => {
      const res = await postHook(ctx, {
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(404);
      const text = await res.text();
      expect(text).toBe("Not found");
      expect(text).not.toMatch(/resend|webhook|secret/i);
    });

    await withSecret(VALID_WEBHOOK_SECRET, async () => {
      const tooLarge = await postHook(ctx, {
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
    await withSecret(VALID_WEBHOOK_SECRET, async () => {
      const bad = await postHook(ctx, {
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

  test("POST /resend-webhook accepts validly signed event and onEmailEvent updates notification", async () => {
    const ctx = await setupUsers();
    const { notifId } = await createFixture(ctx);

    await resetPending(ctx, notifId);
    expect(
      await ctx.t.mutation(
        internal.notify.mutations.sendScheduledNotification,
        {
          notificationId: notifId,
          now: Date.now(),
        },
      ),
    ).toEqual({ status: "sent" });
    const sent = await getNotif(ctx, notifId);
    const msgId = sent?.providerMessageId;
    if (!msgId) throw new Error("missing provider message id");

    const resendId = "re_signed_webhook_1";
    await markSent(ctx, msgId, resendId);

    const raw = JSON.stringify(
      makeEvent("email.delivered", { email_id: resendId }),
    );
    await withSecret(VALID_WEBHOOK_SECRET, async () => {
      const res = await postHook(ctx, {
        headers: signedHeaders("msg_signed_1", raw),
        body: raw,
      });
      expect(res.status).toBe(201);
    });

    await flushScheduledFunctions(ctx.t);
    const updated = await getNotif(ctx, notifId);
    expect(updated).toMatchObject({
      providerMessageId: msgId,
      providerStatus: "delivered",
      status: "sent",
    });
    expect(updated?.providerStatusUpdatedAt).toBeGreaterThan(0);

    await flushScheduledFunctions(ctx.t);
  });

  test("POST /resend-webhook caps actual streamed body regardless of content-length header", async () => {
    const ctx = await setupUsers();
    const oversized = "x".repeat(262_145);
    const hdrs = (extra: Record<string, string> = {}) => ({
      "content-type": "application/json",
      ...extra,
    });
    const scenarios: Array<[string, RequestInit]> = [
      ["absent content-length", { headers: hdrs(), body: oversized }],
      [
        "malformed content-length",
        {
          headers: hdrs({ "content-length": "not-a-number" }),
          body: oversized,
        },
      ],
      [
        "negative content-length",
        { headers: hdrs({ "content-length": "-1" }), body: oversized },
      ],
      [
        "understated content-length",
        { headers: hdrs({ "content-length": "1" }), body: oversized },
      ],
      [
        "chunked stream",
        {
          headers: hdrs({ "transfer-encoding": "chunked" }),
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(oversized));
              controller.close();
            },
          }),
          duplex: "half",
        } as RequestInit,
      ],
    ];
    await withSecret(VALID_WEBHOOK_SECRET, async () => {
      for (const [label, init] of scenarios) {
        const res = await postHook(ctx, init);
        expect(res.status, label).toBe(413);
        expect(await res.text(), label).toBe("Payload too large");
      }
    });
  });

  test("POST /resend-webhook returns generic 500 for post-verification internal failures", async () => {
    const ctx = await setupUsers();
    const { orgId, notifId } = await createFixture(ctx);
    await resetPending(ctx, notifId);
    const now = Date.now();
    expect(
      await ctx.t.mutation(
        internal.notify.mutations.sendScheduledNotification,
        {
          notificationId: notifId,
          now,
        },
      ),
    ).toEqual({ status: "sent" });
    const secondId = await insertNotification(ctx, {
      organizationId: orgId,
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
    });
    expect(
      await ctx.t.mutation(
        internal.notify.mutations.sendScheduledNotification,
        {
          notificationId: secondId,
          now: now + 1,
        },
      ),
    ).toEqual({ status: "sent" });

    const providerIds = (
      await Promise.all([getNotif(ctx, notifId), getNotif(ctx, secondId)])
    )
      .map((r) => r?.providerMessageId)
      .filter((id): id is string => id !== undefined);
    expect(providerIds).toHaveLength(2);

    const duplicateResendId = "re_duplicate_internal_failure";
    for (const id of providerIds) await markSent(ctx, id, duplicateResendId);
    const raw = JSON.stringify(
      makeEvent("email.delivered", { email_id: duplicateResendId }),
    );
    await withSecret(VALID_WEBHOOK_SECRET, async () => {
      const res = await postHook(ctx, {
        headers: signedHeaders("msg_internal_failure", raw),
        body: raw,
      });
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).toBe("Webhook processing failed");
      expect(text).not.toMatch(/stack|resend|svix|duplicate|unique/i);
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("POST /resend-webhook rejects bodyless requests, validly-signed malformed JSON, and stale Svix timestamps with 400", async () => {
    const ctx = await setupUsers();
    await withSecret(VALID_WEBHOOK_SECRET, async () => {
      for (const [label, headers, body] of [
        ["bodyless", { "content-type": "application/json" }, undefined],
        [
          "malformed json",
          signedHeaders("msg_signed_bad_json", "{not-json"),
          "{not-json",
        ],
        [
          "stale ts",
          signedHeaders(
            "msg_stale_ts",
            "{}",
            new Date(Date.now() - 10 * 60_000),
          ),
          "{}",
        ],
      ] as const) {
        const res = await postHook(ctx, {
          headers,
          ...(body !== undefined ? { body } : {}),
        });
        expect(res.status, label).toBe(400);
        expect(await res.text(), label).toBe("Invalid webhook request");
      }
    });
  });
});
