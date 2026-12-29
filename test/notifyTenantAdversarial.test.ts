import type { EmailEvent, EmailId } from "@convex-dev/resend";
import { describe, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type {
  ResendComponentAdapter,
  ResendEmailMessage,
} from "../convex/lib/providers/resend";
import {
  buildResendProviderIdempotencyKey,
  cancelPendingNotificationsForAggregate,
  cancelScheduledRemindersForAggregate,
  deliverDueNotifications,
  dispatchDueReminders,
  enqueueNotification,
  formatReminderDispatchError,
  listRemindersForOrg,
  scheduleReminders,
  sendAnnouncementForOrg,
} from "../convex/notify/service";
import { idempotencyKey as buildSharedIdempotencyKey } from "../shared/notifications";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type NotificationStatus = Doc<"notifications">["status"];
type ReminderStatus = Doc<"reminders">["status"];

const BASE_TIME = 1_800_000_000_000;
// Runtime-constructed markers so literal secret scanners stay quiet while
// the sanitizer patterns (api_key=..., sk-... keys, emails) still match.
const SECRET = ["tenant", "secret", "marker", "123456"].join("-");
const SK_SECRET = ["sk", "proj-tenantsecret123456"].join("-");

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
      email_id: "re_tenant_adversarial",
      from: "Iskolab <notifications@fablab.harleyvan.com>",
      to: "victim@example.com",
      subject: "Test notification",
      ...extraData,
    },
  } as unknown as EmailEvent;
}

async function insertOrg(
  ctx: Ctx,
  name: string,
  slug: string,
): Promise<Id<"organizations">> {
  return await ctx.t.run((c) =>
    c.db.insert("organizations", {
      name,
      slug,
      timeZone: "UTC",
      currency: "PHP",
      status: "active",
    }),
  );
}

async function addMakerMembership(
  ctx: Ctx,
  organizationId: Id<"organizations">,
): Promise<void> {
  await ctx.t.run((c) =>
    c.db.insert("memberships", {
      organizationId,
      userProfileId: ctx.makerId,
      role: "member",
      status: "active",
    }),
  );
}

async function insertNotification(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    status: NotificationStatus;
    templateKey: string;
    aggregateType?: string;
    aggregateId?: string;
    idempotencyKey: string;
    now?: number;
  },
): Promise<Id<"notifications">> {
  const now = args.now ?? BASE_TIME;
  return await ctx.t.run((c) =>
    c.db.insert("notifications", {
      organizationId: args.organizationId,
      recipientProfileId: ctx.makerId,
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
      body: "Body line",
      payload: JSON.stringify({ bookingTitle: "Fixture" }),
      status: args.status,
      idempotencyKey: args.idempotencyKey,
      fireAt: now,
      nextAttemptAt: now,
      attempts: args.status === "pending" ? 0 : 1,
    }),
  );
}

/** Insert `count` rows in 100-row transactions (creation order = loop order). */
async function insertNotificationBatch(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    aggregateType: string;
    aggregateId: string;
    templateKey: string;
    status: NotificationStatus;
    prefix: string;
    count: number;
  },
): Promise<Array<Id<"notifications">>> {
  const ids: Array<Id<"notifications">> = [];
  for (let start = 0; start < args.count; start += 100) {
    const n = Math.min(100, args.count - start);
    const chunk = await ctx.t.run(async (c) => {
      const chunkIds: Array<Id<"notifications">> = [];
      for (let i = 0; i < n; i++) {
        chunkIds.push(
          await c.db.insert("notifications", {
            organizationId: args.organizationId,
            recipientProfileId: ctx.makerId,
            channel: "email",
            templateKey: args.templateKey,
            eventType: "outbox.event",
            aggregateType: args.aggregateType,
            aggregateId: args.aggregateId,
            subject: "Subject line",
            body: "Body line",
            payload: "{}",
            status: args.status,
            idempotencyKey: `${args.prefix}-${start + i}`,
            fireAt: BASE_TIME,
            nextAttemptAt: BASE_TIME,
            attempts: args.status === "pending" ? 0 : 1,
          }),
        );
      }
      return chunkIds;
    });
    ids.push(...chunk);
  }
  return ids;
}

async function insertReminderBatch(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    aggregateType: string;
    aggregateId: string;
    status: ReminderStatus;
    prefix: string;
    count: number;
  },
): Promise<Array<Id<"reminders">>> {
  const ids: Array<Id<"reminders">> = [];
  for (let start = 0; start < args.count; start += 100) {
    const n = Math.min(100, args.count - start);
    const chunk = await ctx.t.run(async (c) => {
      const chunkIds: Array<Id<"reminders">> = [];
      for (let i = 0; i < n; i++) {
        chunkIds.push(
          await c.db.insert("reminders", {
            organizationId: args.organizationId,
            recipientProfileId: ctx.makerId,
            aggregateType: args.aggregateType,
            aggregateId: args.aggregateId,
            reminderKey: "booking.upcoming",
            referenceTime: BASE_TIME + 3_600_000,
            offsetMinutesBefore: 60,
            fireAt: BASE_TIME - 60_000,
            channel: "email",
            status: args.status,
            idempotencyKey: `${args.prefix}-${start + i}`,
            context: JSON.stringify({ bookingTitle: "Fixture" }),
            attempts: args.status === "scheduled" ? 0 : 1,
          }),
        );
      }
      return chunkIds;
    });
    ids.push(...chunk);
  }
  return ids;
}

describe("notify tenant adversarial fixes", () => {
  test("resend provider idempotency key is tenant-namespaced and stable across retries", async () => {
    // Pure helper semantics: 32-hex shared hash over [resend, org, row, raw].
    const base = {
      organizationId: "org_a",
      notificationId: "notification_1",
      idempotencyKey: "shared-raw-key",
    };
    const keyA = buildResendProviderIdempotencyKey(base);
    expect(keyA).toMatch(/^[0-9a-f]{32}$/);
    expect(keyA).toBe(
      buildSharedIdempotencyKey([
        "resend",
        "org_a",
        "notification_1",
        "shared-raw-key",
      ]),
    );
    expect(keyA).toBe(buildResendProviderIdempotencyKey({ ...base }));
    expect(keyA).not.toBe("shared-raw-key");
    expect(
      buildResendProviderIdempotencyKey({
        ...base,
        organizationId: "org_b",
      }),
    ).not.toBe(keyA);
    expect(
      buildResendProviderIdempotencyKey({
        ...base,
        notificationId: "notification_2",
      }),
    ).not.toBe(keyA);
    expect(
      buildResendProviderIdempotencyKey({
        ...base,
        idempotencyKey: "other-raw-key",
      }),
    ).not.toBe(keyA);

    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Tenant Key Org A", "tenant-key-a");
    const orgB = await insertOrg(ctx, "Tenant Key Org B", "tenant-key-b");
    await addMakerMembership(ctx, orgA);
    await addMakerMembership(ctx, orgB);
    const now = BASE_TIME;
    const rawKey = "shared-raw-key";
    const notificationA = await insertNotification(ctx, {
      organizationId: orgA,
      status: "pending",
      templateKey: "booking.created",
      aggregateType: "booking",
      aggregateId: "agg-a",
      idempotencyKey: rawKey,
      now,
    });
    const notificationB = await insertNotification(ctx, {
      organizationId: orgB,
      status: "pending",
      templateKey: "booking.created",
      aggregateType: "booking",
      aggregateId: "agg-b",
      idempotencyKey: rawKey,
      now,
    });

    const captured: ResendEmailMessage[] = [];
    let failTransient = true;
    const adapter: ResendComponentAdapter = {
      sender: {
        sendEmail: async (message) => {
          captured.push(message);
          if (failTransient) {
            throw Object.assign(new Error("upstream timeout"), {
              status: 503,
            });
          }
          return `re_tenant_${captured.length}`;
        },
      },
      statusReader: { status: async () => null },
    };

    const first = await ctx.t.run((c) =>
      deliverDueNotifications(c, { now, limit: 10 }, { resend: adapter }),
    );
    expect(first).toMatchObject({ processed: 2, sent: 0, retried: 2 });
    expect(captured).toHaveLength(2);
    const firstKeys = captured.map((m) => m.idempotencyKey);
    // Same raw app key in two tenants must not collide at the provider.
    expect(firstKeys[0]).not.toBe(firstKeys[1]);
    expect(firstKeys).not.toContain(rawKey);
    expect(firstKeys[0]).toBe(
      buildResendProviderIdempotencyKey({
        organizationId: orgA,
        notificationId: notificationA,
        idempotencyKey: rawKey,
      }),
    );
    expect(firstKeys[1]).toBe(
      buildResendProviderIdempotencyKey({
        organizationId: orgB,
        notificationId: notificationB,
        idempotencyKey: rawKey,
      }),
    );
    for (const key of firstKeys) {
      expect(key).toMatch(/^[0-9a-f]{32}$/);
    }

    failTransient = false;
    const second = await ctx.t.run((c) =>
      deliverDueNotifications(
        c,
        { now: now + 30_000, limit: 10 },
        { resend: adapter },
      ),
    );
    expect(second).toMatchObject({ processed: 2, sent: 2, retried: 0 });
    expect(captured).toHaveLength(4);
    // Retries of the same notification rows reuse the exact provider key.
    expect(captured[2]?.idempotencyKey).toBe(firstKeys[0]);
    expect(captured[3]?.idempotencyKey).toBe(firstKeys[1]);

    const rows = await ctx.t.run(async (c) => ({
      a: await c.db.get("notifications", notificationA),
      b: await c.db.get("notifications", notificationB),
    }));
    expect(rows.a?.status).toBe("sent");
    expect(rows.b?.status).toBe("sent");
    // App-level dedup key stored on the row is unchanged.
    expect(rows.a?.idempotencyKey).toBe(rawKey);
    expect(rows.b?.idempotencyKey).toBe(rawKey);
  });

  test("email webhook providerMessageId spanning organizations fails closed; same-org attempts still update", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Webhook Org A", "webhook-org-a");
    const orgB = await insertOrg(ctx, "Webhook Org B", "webhook-org-b");
    const notificationA = await insertNotification(ctx, {
      organizationId: orgA,
      status: "sent",
      templateKey: "booking.created",
      idempotencyKey: "webhook-collision-a",
    });
    const notificationB = await insertNotification(ctx, {
      organizationId: orgB,
      status: "sent",
      templateKey: "booking.created",
      idempotencyKey: "webhook-collision-b",
    });
    const addDelivery = async (
      organizationId: Id<"organizations">,
      notificationId: Id<"notifications">,
      providerMessageId: string,
      attempt: number,
    ) =>
      ctx.t.run((c) =>
        c.db.insert("notificationDeliveries", {
          organizationId,
          notificationId,
          attempt,
          provider: "resend",
          status: "sent",
          providerMessageId,
        }),
      );

    const collisionId = "re_cross_org_collision";
    const deliveryA1 = await addDelivery(orgA, notificationA, collisionId, 1);
    const deliveryA2 = await addDelivery(orgA, notificationA, collisionId, 2);
    const deliveryB1 = await addDelivery(orgB, notificationB, collisionId, 1);

    const refused = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      { id: emailId(collisionId), event: makeEvent("email.delivered") },
    );
    expect(refused).toEqual({ updated: 0, providerStatus: "delivered" });

    const afterCollision = await ctx.t.run(async (c) => ({
      a1: await c.db.get("notificationDeliveries", deliveryA1),
      a2: await c.db.get("notificationDeliveries", deliveryA2),
      b1: await c.db.get("notificationDeliveries", deliveryB1),
      audits: await c.db.query("auditEvents").collect(),
    }));
    for (const row of [
      afterCollision.a1,
      afterCollision.a2,
      afterCollision.b1,
    ]) {
      expect(row?.status).toBe("sent");
      expect(row?.providerStatus).toBeUndefined();
      expect(row?.providerStatusUpdatedAt).toBeUndefined();
    }
    expect(afterCollision.audits).toHaveLength(1);
    const collisionAudit = afterCollision.audits[0];
    expect(collisionAudit).toMatchObject({
      action: "notification.emailProviderMessageCollision",
      targetType: "notificationDelivery",
      targetId: collisionId,
    });
    expect(collisionAudit?.organizationId).toBeUndefined();
    expect(collisionAudit?.details).toContain("providerStatus=delivered");
    expect(collisionAudit?.details).toContain("deliveries=3");
    expect(collisionAudit?.details).toContain("organizations=2");
    // No PII / cross-tenant identifiers in the audit details.
    expect(collisionAudit?.details).not.toContain("victim@example.com");
    expect(collisionAudit?.details).not.toContain(String(orgA));
    expect(collisionAudit?.details).not.toContain(String(orgB));
    expect(JSON.stringify(collisionAudit)).not.toContain(SECRET);

    // Same organization, multiple attempts: both advance (failed path also
    // audits per row with a sanitized, bounded error).
    const sameOrgId = "re_same_org_attempts";
    const sameA1 = await addDelivery(orgA, notificationA, sameOrgId, 1);
    const sameA2 = await addDelivery(orgA, notificationA, sameOrgId, 2);
    const failedReason = `Mailbox victim@example.com rejected api_key=${SECRET} ${"x".repeat(700)}`;
    const applied = await ctx.t.mutation(
      internal.notify.emailEvents.handleEmailEvent,
      {
        id: emailId(sameOrgId),
        event: makeEvent("email.failed", {
          failed: { reason: failedReason },
        }),
      },
    );
    expect(applied).toEqual({ updated: 2, providerStatus: "failed" });
    const afterSameOrg = await ctx.t.run(async (c) => ({
      s1: await c.db.get("notificationDeliveries", sameA1),
      s2: await c.db.get("notificationDeliveries", sameA2),
      audits: await c.db.query("auditEvents").collect(),
    }));
    for (const row of [afterSameOrg.s1, afterSameOrg.s2]) {
      expect(row?.status).toBe("failed");
      expect(row?.providerStatus).toBe("failed");
      expect(row?.error).not.toContain(SECRET);
      expect(row?.error).not.toContain("victim@example.com");
      expect((row?.error ?? "").length).toBeLessThanOrEqual(500);
    }
    // 1 collision audit + 1 failed audit per same-org row.
    expect(afterSameOrg.audits).toHaveLength(3);
    expect(
      afterSameOrg.audits.filter(
        (a) => a.action === "notification.emailProviderMessageCollision",
      ),
    ).toHaveLength(1);
  });

  test("formatReminderDispatchError redacts and bounds errors for storage, DTOs, audits, and logs", () => {
    const longSecret = `api_key=${SECRET} ${SK_SECRET} Bearer abc.def-123 victim@example.com ${"x".repeat(1_200)}\u0000\u0007`;
    const dead = formatReminderDispatchError(new Error(longSecret), 5);
    expect(dead.startsWith("failed after 5 attempts:")).toBe(true);
    expect(dead.length).toBeLessThanOrEqual(500);
    expect(dead).not.toContain(SECRET);
    expect(dead).not.toContain(SK_SECRET);
    expect(dead).not.toContain("abc.def-123");
    expect(dead).not.toContain("victim@example.com");
    expect([...dead].some((ch) => ch.charCodeAt(0) < 32)).toBe(false);

    const retryable = formatReminderDispatchError(longSecret, 1);
    expect(retryable.startsWith("failed after")).toBe(false);
    expect(retryable.length).toBeLessThanOrEqual(500);
    expect(retryable).not.toContain(SECRET);

    expect(
      formatReminderDispatchError(new Error("Mailbox unavailable"), 1),
    ).toBe("Mailbox unavailable");
    expect(formatReminderDispatchError("plain string failure", 2)).toBe(
      "plain string failure",
    );
  });

  test("reminder dispatch with poison template stores/logs only sanitized bounded errors", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(
      ctx,
      "Reminder Poison Lab",
      "reminder-poison-lab",
    );
    await addMakerMembership(ctx, organizationId);
    const now = BASE_TIME;

    // Direct DB insert bypasses template upsert validation: the subject
    // placeholder embeds a long secret-bearing malformed key, so rendering
    // throws an error message containing the secret/email/long filler.
    await ctx.t.run((c) =>
      c.db.insert("notificationTemplates", {
        organizationId,
        key: "reminder.upcoming",
        channel: "email",
        subjectTemplate: `{{api_key=${SECRET} ${SK_SECRET} victim@example.com ${"x".repeat(700)}}}`,
        bodyTemplate: "Body {{bookingTitle}}",
        status: "active",
        updatedBy: ctx.makerId,
      }),
    );
    const reminderId = await ctx.t.run((c) =>
      c.db.insert("reminders", {
        organizationId,
        recipientProfileId: ctx.makerId,
        aggregateType: "manual",
        aggregateId: "agg-1",
        reminderKey: "booking.upcoming",
        referenceTime: now + 3_600_000,
        offsetMinutesBefore: 60,
        fireAt: now - 1_000,
        channel: "email",
        status: "scheduled",
        idempotencyKey: "poison-reminder-1",
        context: JSON.stringify({
          bookingTitle: "Long poison title",
          participantName: "Maker",
          startsAt: "soon",
        }),
        attempts: 4,
        nextAttemptAt: now - 1_000,
      }),
    );

    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    let result: Awaited<ReturnType<typeof dispatchDueReminders>>;
    let logged = "";
    try {
      result = await ctx.t.run((c) =>
        dispatchDueReminders(c, { now, limit: 10 }),
      );
      logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    } finally {
      errorSpy.mockRestore();
    }
    expect(result).toEqual({
      dispatched: 0,
      notificationsCreated: 0,
      failed: 1,
      cancelled: 0,
    });

    const stored = await ctx.t.run((c) => c.db.get("reminders", reminderId));
    expect(stored).toMatchObject({ status: "failed", attempts: 5 });
    expect(stored?.lastError).toBeDefined();
    expect(stored?.lastError?.startsWith("failed after 5 attempts:")).toBe(
      true,
    );
    expect((stored?.lastError ?? "").length).toBeLessThanOrEqual(500);
    expect(stored?.lastError).not.toContain(SECRET);
    expect(stored?.lastError).not.toContain(SK_SECRET);
    expect(stored?.lastError).not.toContain("victim@example.com");

    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      organizationId,
      action: "reminder.failed",
      targetType: "reminder",
      targetId: reminderId,
    });
    expect(audits[0]?.details).toBe(stored?.lastError);
    expect(JSON.stringify(audits)).not.toContain(SECRET);
    expect(JSON.stringify(audits)).not.toContain("victim@example.com");

    // console.error only ever receives the formatted (sanitized) string.
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain(SK_SECRET);
    expect(logged).not.toContain("victim@example.com");
    expect(logged).toContain("failed after 5 attempts:");

    const listed = await ctx.t.run((c) =>
      listRemindersForOrg(c, { organizationId, limit: 10 }),
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.lastError).toBe(stored?.lastError);
    expect((listed[0]?.lastError ?? "").length).toBeLessThanOrEqual(500);

    // Legacy oversized/secret-bearing stored errors are redacted in the DTO.
    const legacyId = await ctx.t.run((c) =>
      c.db.insert("reminders", {
        organizationId,
        recipientProfileId: ctx.makerId,
        aggregateType: "manual",
        aggregateId: "agg-legacy",
        reminderKey: "booking.upcoming",
        referenceTime: now + 3_600_000,
        offsetMinutesBefore: 60,
        fireAt: now - 1_000,
        channel: "email",
        status: "failed",
        idempotencyKey: "legacy-reminder-secret",
        context: "{}",
        attempts: 5,
        lastError: `api_key=${SECRET} victim@example.com ${"y".repeat(900)}`,
      }),
    );
    const listedLegacy = await ctx.t.run((c) =>
      listRemindersForOrg(c, { organizationId, limit: 10 }),
    );
    const legacyEntry = listedLegacy.find((r) => r._id === legacyId);
    expect(legacyEntry?.lastError).not.toBeNull();
    expect((legacyEntry?.lastError ?? "").length).toBeLessThanOrEqual(500);
    expect(legacyEntry?.lastError).not.toContain(SECRET);
    expect(legacyEntry?.lastError).not.toContain("victim@example.com");
  });

  test("pending notification aggregate cancellation ignores >500 historical rows", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Cancel Hist Org A", "cancel-hist-a");
    await insertNotificationBatch(ctx, {
      organizationId: orgA,
      aggregateType: "booking",
      aggregateId: "agg-hist",
      templateKey: "booking.cancelled",
      status: "sent",
      prefix: "hist-sent",
      count: 251,
    });
    await insertNotificationBatch(ctx, {
      organizationId: orgA,
      aggregateType: "booking",
      aggregateId: "agg-hist",
      templateKey: "booking.cancelled",
      status: "cancelled",
      prefix: "hist-cancelled",
      count: 251,
    });
    // The single cancellable row sits after 502 historical rows in index order.
    const pendingId = await insertNotification(ctx, {
      organizationId: orgA,
      status: "pending",
      templateKey: "booking.cancelled",
      aggregateType: "booking",
      aggregateId: "agg-hist",
      idempotencyKey: "hist-pending-1",
    });
    const nonMatchingPendingId = await insertNotification(ctx, {
      organizationId: orgA,
      status: "pending",
      templateKey: "booking.created",
      aggregateType: "booking",
      aggregateId: "agg-hist",
      idempotencyKey: "hist-pending-nonmatching",
    });

    const cancelled = await ctx.t.run((c) =>
      cancelPendingNotificationsForAggregate(c, {
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-hist",
        templateKeys: ["booking.cancelled"],
        reason: "  stale booking status  ",
      }),
    );
    expect(cancelled).toBe(1);

    const after = await ctx.t.run(async (c) => ({
      pending: await c.db.get("notifications", pendingId),
      nonMatching: await c.db.get("notifications", nonMatchingPendingId),
      rows: await c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", orgA)
            .eq("aggregateType", "booking")
            .eq("aggregateId", "agg-hist"),
        )
        .collect(),
      audits: await c.db.query("auditEvents").collect(),
    }));
    expect(after.pending).toMatchObject({
      status: "cancelled",
      lastError: "stale booking status",
    });
    expect(after.nonMatching?.status).toBe("pending");
    expect(after.rows.filter((r) => r.status === "sent")).toHaveLength(251);
    expect(after.rows.filter((r) => r.status === "cancelled")).toHaveLength(
      252,
    );
    expect(after.audits).toHaveLength(1);
    expect(after.audits[0]).toMatchObject({
      organizationId: orgA,
      action: "notifications.cancelledForAggregate",
      targetType: "notificationBatch",
      targetId: "agg-hist",
      details: "cancelled=1 reason=stale booking status",
    });
  });

  test("pending notification aggregate cancellation throws before writing only when cancellable exceeds cap", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Cancel Overflow Org", "cancel-overflow");
    await insertNotificationBatch(ctx, {
      organizationId: orgA,
      aggregateType: "booking",
      aggregateId: "agg-overflow",
      templateKey: "booking.cancelled",
      status: "pending",
      prefix: "overflow-pending",
      count: 501,
    });

    await expect(
      ctx.t.run((c) =>
        cancelPendingNotificationsForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-overflow",
          reason: "too many",
        }),
      ),
    ).rejects.toThrow(/Too many notifications for aggregate cancellation/);

    const after = await ctx.t.run(async (c) => ({
      rows: await c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", orgA)
            .eq("aggregateType", "booking")
            .eq("aggregateId", "agg-overflow"),
        )
        .collect(),
      audits: await c.db.query("auditEvents").collect(),
    }));
    expect(after.rows).toHaveLength(501);
    expect(after.rows.every((r) => r.status === "pending")).toBe(true);
    expect(after.audits).toHaveLength(0);
  });

  test("corrupt reminder aggregate ids fail closed by cancelling without dispatching", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(
      ctx,
      "Reminder Corrupt Aggregate Lab",
      "reminder-corrupt-aggregate-lab",
    );
    await addMakerMembership(ctx, organizationId);
    const reminderIds = await ctx.t.run(async (c) => {
      const ids: Array<Id<"reminders">> = [];
      for (const [index, aggregateType] of [
        "booking",
        "occurrence",
      ].entries()) {
        ids.push(
          await c.db.insert("reminders", {
            organizationId,
            recipientProfileId: ctx.makerId,
            aggregateType,
            aggregateId: "not-a-valid-convex-id",
            reminderKey: "booking.upcoming",
            referenceTime: BASE_TIME + 3_600_000,
            offsetMinutesBefore: 60,
            fireAt: BASE_TIME - 60_000,
            channel: "email",
            status: "scheduled",
            idempotencyKey: `corrupt-aggregate-${index}`,
            context: JSON.stringify({ bookingTitle: "Fixture" }),
            attempts: 0,
            nextAttemptAt: BASE_TIME - 60_000,
          }),
        );
      }
      return ids;
    });

    const result = await ctx.t.run((c) =>
      dispatchDueReminders(c, { now: BASE_TIME, limit: 10 }),
    );
    expect(result).toEqual({
      dispatched: 0,
      notificationsCreated: 0,
      failed: 0,
      cancelled: 2,
    });
    const rows = await ctx.t.run((c) =>
      Promise.all(reminderIds.map((id) => c.db.get("reminders", id))),
    );
    for (const row of rows) {
      expect(row).toMatchObject({
        status: "cancelled",
        lastError: "Reminder aggregate id is invalid",
      });
      expect(row?.dispatchedAt).toBeUndefined();
    }
    expect(
      await ctx.t.run((c) => c.db.query("notifications").collect()),
    ).toEqual([]);
    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    expect(
      audits.filter(
        (row) =>
          row.action === "reminder.cancelled" &&
          row.details === "Reminder aggregate id is invalid",
      ),
    ).toHaveLength(2);
  });

  test("scheduled reminder aggregate cancellation ignores >500 historical rows", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Rem Cancel Hist Org", "rem-cancel-hist");
    await insertReminderBatch(ctx, {
      organizationId: orgA,
      aggregateType: "booking",
      aggregateId: "agg-hist",
      status: "dispatched",
      prefix: "hist-dispatched",
      count: 251,
    });
    await insertReminderBatch(ctx, {
      organizationId: orgA,
      aggregateType: "booking",
      aggregateId: "agg-hist",
      status: "cancelled",
      prefix: "hist-rem-cancelled",
      count: 251,
    });
    const scheduledId = await ctx.t.run((c) =>
      c.db.insert("reminders", {
        organizationId: orgA,
        recipientProfileId: ctx.makerId,
        aggregateType: "booking",
        aggregateId: "agg-hist",
        reminderKey: "booking.upcoming",
        referenceTime: BASE_TIME,
        offsetMinutesBefore: 60,
        fireAt: BASE_TIME - 60_000,
        channel: "email",
        status: "scheduled",
        idempotencyKey: "hist-rem-scheduled-1",
        context: "{}",
        attempts: 0,
      }),
    );

    const cancelled = await ctx.t.run((c) =>
      cancelScheduledRemindersForAggregate(c, {
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-hist",
        reason: "  Booking status is terminal  ",
      }),
    );
    expect(cancelled).toBe(1);

    const after = await ctx.t.run(async (c) => ({
      scheduled: await c.db.get("reminders", scheduledId),
      rows: await c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", orgA)
            .eq("aggregateType", "booking")
            .eq("aggregateId", "agg-hist"),
        )
        .collect(),
      audits: await c.db.query("auditEvents").collect(),
    }));
    expect(after.scheduled).toMatchObject({
      status: "cancelled",
      lastError: "Booking status is terminal",
    });
    expect(after.rows.filter((r) => r.status === "dispatched")).toHaveLength(
      251,
    );
    expect(after.rows.filter((r) => r.status === "cancelled")).toHaveLength(
      252,
    );
    expect(after.audits).toHaveLength(1);
    expect(after.audits[0]).toMatchObject({
      organizationId: orgA,
      action: "reminders.cancelledForAggregate",
      targetType: "reminderBatch",
      targetId: "agg-hist",
      details: "cancelled=1 reason=Booking status is terminal",
    });
  });

  test("scheduled reminder aggregate cancellation throws before writing only when cancellable exceeds cap", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(
      ctx,
      "Rem Overflow Org",
      "rem-cancel-overflow",
    );
    await insertReminderBatch(ctx, {
      organizationId: orgA,
      aggregateType: "booking",
      aggregateId: "agg-overflow",
      status: "scheduled",
      prefix: "overflow-rem-scheduled",
      count: 501,
    });

    await expect(
      ctx.t.run((c) =>
        cancelScheduledRemindersForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-overflow",
          reason: "too many",
        }),
      ),
    ).rejects.toThrow(/Too many reminders for aggregate cancellation/);

    const after = await ctx.t.run(async (c) => ({
      rows: await c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", orgA)
            .eq("aggregateType", "booking")
            .eq("aggregateId", "agg-overflow"),
        )
        .collect(),
      audits: await c.db.query("auditEvents").collect(),
    }));
    expect(after.rows).toHaveLength(501);
    expect(after.rows.every((r) => r.status === "scheduled")).toBe(true);
    expect(after.audits).toHaveLength(0);
  });

  test("dispatchDueReminders cancels deleted-organization reminders immediately without retrying", async () => {
    const ctx = await setupUsers();
    const orgId = await insertOrg(ctx, "Deleted Org", "deleted-org-reminder");
    await addMakerMembership(ctx, orgId);
    const now = BASE_TIME;
    const reminderId = await ctx.t.run(async (c) => {
      const id = await c.db.insert("reminders", {
        organizationId: orgId,
        recipientProfileId: ctx.makerId,
        aggregateType: "booking",
        aggregateId: "deleted-org-booking",
        reminderKey: "booking.upcoming",
        referenceTime: now + 3_600_000,
        offsetMinutesBefore: 60,
        fireAt: now - 1_000,
        channel: "email",
        status: "scheduled",
        idempotencyKey: "deleted-org-rem-1",
        context: JSON.stringify({ bookingTitle: "Deleted Org Booking" }),
        attempts: 0,
        nextAttemptAt: now - 1_000,
      });
      await c.db.delete("organizations", orgId);
      return id;
    });

    const result = await ctx.t.run((c) =>
      dispatchDueReminders(c, { now, limit: 10 }),
    );
    expect(result).toEqual({
      dispatched: 0,
      notificationsCreated: 0,
      failed: 0,
      cancelled: 1,
    });

    const stored = await ctx.t.run((c) => c.db.get("reminders", reminderId));
    expect(stored).toMatchObject({
      status: "cancelled",
      lastError: "organization_not_found",
      attempts: 0,
    });
  });

  test("event-driven scheduler wake-ups coalesce for enqueue, retry, reminders, and announcements", async () => {
    const ctx = await setupUsers();
    const orgId = await insertOrg(ctx, "Schedule Org", "schedule-org");
    await addMakerMembership(ctx, orgId);
    const now = BASE_TIME;

    // Helper: capture runAt / runAfter calls without needing real timers.
    const makeSchedulerSpy = () => {
      const runAt: Array<{ ts: number; fn: unknown }> = [];
      const runAfter: Array<{ delay: number; fn: unknown }> = [];
      const scheduler = {
        runAt: async (ts: number, fn: unknown) => {
          runAt.push({ ts, fn });
          return "sched_at" as Id<"_scheduled_functions">;
        },
        runAfter: async (delay: number, fn: unknown) => {
          runAfter.push({ delay, fn });
          return "sched_after" as Id<"_scheduled_functions">;
        },
        cancel: async () => undefined,
      } as unknown as Parameters<typeof enqueueNotification>[0]["scheduler"];
      return { scheduler, runAt, runAfter };
    };

    // 1. enqueueNotification schedules once with >= 1s floor; dedup and skipSchedule do not schedule.
    const enqueueSpy = makeSchedulerSpy();
    await ctx.t.run(async (c) => {
      const withSpy = { ...c, scheduler: enqueueSpy.scheduler };
      const first = await enqueueNotification(withSpy, {
        organizationId: orgId,
        recipientProfileId: ctx.makerId,
        channel: "inApp",
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: {
          bookingTitle: "Wake Test",
          participantName: "Maker",
          totalCents: 0,
        },
        idempotencyKey: "wake-enqueue-1",
        now,
      });
      expect(first.deduplicated).toBe(false);
      const dup = await enqueueNotification(withSpy, {
        organizationId: orgId,
        recipientProfileId: ctx.makerId,
        channel: "inApp",
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: {
          bookingTitle: "Wake Test",
          participantName: "Maker",
          totalCents: 0,
        },
        idempotencyKey: "wake-enqueue-1",
        now,
      });
      expect(dup.deduplicated).toBe(true);
      await enqueueNotification(withSpy, {
        organizationId: orgId,
        recipientProfileId: ctx.makerId,
        channel: "inApp",
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: {
          bookingTitle: "Wake Test",
          participantName: "Maker",
          totalCents: 0,
        },
        idempotencyKey: "wake-enqueue-skip",
        now,
        skipSchedule: true,
      });
    });
    expect(enqueueSpy.runAt).toHaveLength(1);
    expect(enqueueSpy.runAt[0]?.ts).toBe(now + 1_000);

    // 2. deliverDueNotifications coalesces multiple retries into a single wake-up.
    await insertNotification(ctx, {
      organizationId: orgId,
      status: "pending",
      templateKey: "booking.created",
      idempotencyKey: "wake-retry-1",
      now: now - 1_000,
    });
    await insertNotification(ctx, {
      organizationId: orgId,
      status: "pending",
      templateKey: "booking.created",
      idempotencyKey: "wake-retry-2",
      now: now - 1_000,
    });
    const retrySpy = makeSchedulerSpy();
    const failingAdapter: ResendComponentAdapter = {
      sender: {
        sendEmail: async () => {
          throw Object.assign(new Error("upstream 503"), { status: 503 });
        },
      },
      statusReader: { status: async () => null },
    };
    const retryResult = await ctx.t.run((c) =>
      deliverDueNotifications(
        { ...c, scheduler: retrySpy.scheduler },
        { now, limit: 10 },
        { resend: failingAdapter },
      ),
    );
    expect(retryResult.retried).toBe(2);
    expect(retrySpy.runAt).toHaveLength(1);
    expect(retrySpy.runAt[0]?.ts).toBe(now + 30_000);

    // 3. sendAnnouncementForOrg schedules ONE wake-up for multiple recipients.
    const secondProfileId = await ctx.t.run(async (c) => {
      const profileId = await c.db.insert("userProfile", {
        userId: "wake-announce-user-2",
        name: "Second Member",
        email: "second@example.com",
        privileges: [],
        accountStatus: "active",
      });
      await c.db.insert("memberships", {
        organizationId: orgId,
        userProfileId: profileId,
        role: "member",
        status: "active",
      });
      return profileId;
    });
    const occurrenceId = await ctx.t.run(async (c) => {
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: orgId,
        name: "Announcement Wake Event",
        slug: "announcement-wake-event",
        description: "Test",
        timeZone: "UTC",
        durationMinutes: 60,
        capacity: 10,
        visibility: "public",
        status: "active",
      });
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId: orgId,
        eventTypeId,
        firstStartTime: now + 86_400_000,
        firstEndTime: now + 90_000_000,
        status: "active",
      });
      const occId = await c.db.insert("occurrences", {
        organizationId: orgId,
        eventSeriesId,
        eventTypeId,
        startsAt: now + 86_400_000,
        endsAt: now + 90_000_000,
        status: "scheduled",
        capacity: 10,
        registeredCount: 2,
        resourceIds: [],
        materialIds: [],
      });
      await c.db.insert("registrations", {
        organizationId: orgId,
        occurrenceId: occId,
        eventTypeId,
        participantProfileId: ctx.makerId,
        status: "registered",
      });
      await c.db.insert("registrations", {
        organizationId: orgId,
        occurrenceId: occId,
        eventTypeId,
        participantProfileId: secondProfileId,
        status: "registered",
      });
      return occId;
    });
    const announceSpy = makeSchedulerSpy();
    const beforeAnnounce = Date.now();
    const announceResult = await ctx.t.run((c) =>
      sendAnnouncementForOrg(
        { ...c, scheduler: announceSpy.scheduler },
        {
          organizationId: orgId,
          occurrenceId,
          actorProfileId: ctx.makerId,
          title: "Heads up",
          message: "Room moved",
        },
      ),
    );
    expect(announceResult.recipientCount).toBe(2);
    expect(announceSpy.runAt).toHaveLength(1);
    expect(announceSpy.runAt[0]?.ts).toBeGreaterThanOrEqual(
      beforeAnnounce + 1_000,
    );

    // 4. scheduleReminders wakes per distinct clamped fireAt; dispatchDueReminders coalesces retries.
    await ctx.t.run((c) =>
      c.db.insert("notificationSettings", {
        organizationId: orgId,
        quietHoursEnabled: false,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
        reminderOffsetsMinutes: [60, 1440],
      }),
    );
    const schedRemSpy = makeSchedulerSpy();
    const refTime = now + 2 * 86_400_000;
    const schedResult = await ctx.t.run((c) =>
      scheduleReminders(
        { ...c, scheduler: schedRemSpy.scheduler },
        {
          organizationId: orgId,
          recipientProfileId: ctx.makerId,
          aggregateType: "custom",
          aggregateId: "agg-wake-1",
          reminderKey: "custom.upcoming",
          referenceTime: refTime,
          context: { title: "Wake" },
          now,
        },
      ),
    );
    expect(schedResult.scheduled).toBe(2);
    expect(schedRemSpy.runAt.map((call) => call.ts).sort()).toEqual([
      refTime - 1440 * 60_000,
      refTime - 60 * 60_000,
    ]);

    await ctx.t.run(async (c) => {
      for (const suffix of ["a", "b"]) {
        await c.db.insert("reminders", {
          organizationId: orgId,
          recipientProfileId: ctx.makerId,
          aggregateType: "custom",
          aggregateId: `bad-${suffix}`,
          reminderKey: "custom.upcoming",
          referenceTime: now + 3_600_000,
          offsetMinutesBefore: 60,
          fireAt: now - 1_000,
          channel: "email",
          status: "scheduled",
          idempotencyKey: `wake-bad-rem-${suffix}`,
          context: "not-json",
          attempts: 0,
          nextAttemptAt: now - 1_000,
        });
      }
    });
    const remRetrySpy = makeSchedulerSpy();
    const remRetryResult = await ctx.t.run((c) =>
      dispatchDueReminders(
        { ...c, scheduler: remRetrySpy.scheduler },
        { now, limit: 10 },
      ),
    );
    expect(remRetryResult.failed).toBe(2);
    expect(remRetrySpy.runAt).toHaveLength(1);
    expect(remRetrySpy.runAt[0]?.ts).toBe(now + 30_000);
  });
});
