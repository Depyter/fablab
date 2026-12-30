import type { EmailEvent, EmailId } from "@convex-dev/resend";
import { describe, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Doc, Id, TableNames } from "../convex/_generated/dataModel";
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
import {
  addMember,
  createExtraUser,
  insertEventType,
  insertNotification,
  insertOrg,
} from "./fixtures";
import { setupUsers, type TestSetup } from "./helper";

type NotifStatus = Doc<"notifications">["status"];
type RemStatus = Doc<"reminders">["status"];
type MutCtx = Parameters<typeof enqueueNotification>[0];
type OrgId = Id<"organizations">;

const BASE_TIME = 1_800_000_000_000;
const SECRET = ["tenant", "secret", "marker", "123456"].join("-");
const SK_SECRET = ["sk", "proj-tenantsecret123456"].join("-");

const doc = <T extends TableNames>(ctx: TestSetup, table: T, id: Id<T>) =>
  ctx.t.run((c) => c.db.get(table, id));
const aud = (ctx: TestSetup) =>
  ctx.t.run((c) => c.db.query("auditEvents").collect());
const mkOrg = async (ctx: TestSetup, name: string, slug: string) => {
  const org = await insertOrg(ctx, name, slug);
  await addMember(ctx, org, ctx.makerId);
  return org;
};

const mkEvent = (
  type: string,
  extraData: Record<string, unknown> = {},
): EmailEvent =>
  ({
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
  }) as unknown as EmailEvent;

const mkNotif = (
  ctx: TestSetup,
  org: OrgId,
  status: NotifStatus,
  templateKey: string,
  idempotencyKey: string,
  extra: { aggregateType?: string; aggregateId?: string; now?: number } = {},
) =>
  insertNotification(ctx, {
    organizationId: org,
    status,
    templateKey,
    eventType: "outbox.event",
    aggregateType: extra.aggregateType,
    aggregateId: extra.aggregateId,
    subject: "Subject line",
    body: "Body line",
    payload: JSON.stringify({ bookingTitle: "Fixture" }),
    idempotencyKey,
    fireAt: extra.now ?? BASE_TIME,
  });

const mkRem = (
  c: MutCtx,
  org: OrgId,
  recipientProfileId: Id<"userProfile">,
  overrides: Partial<Omit<Doc<"reminders">, "_id" | "_creationTime">> & {
    idempotencyKey: string;
  },
) =>
  c.db.insert("reminders", {
    organizationId: org,
    recipientProfileId,
    aggregateType: "manual",
    aggregateId: "agg-1",
    reminderKey: "booking.upcoming",
    referenceTime: BASE_TIME + 3_600_000,
    offsetMinutesBefore: 60,
    fireAt: BASE_TIME - 60_000,
    channel: "email",
    status: "scheduled",
    context: JSON.stringify({ bookingTitle: "Fixture" }),
    attempts: 0,
    ...overrides,
  });

async function batch<T>(
  ctx: TestSetup,
  count: number,
  insertOne: (c: MutCtx, index: number) => Promise<T>,
) {
  const ids: T[] = [];
  for (let start = 0; start < count; start += 100) {
    const end = Math.min(count, start + 100);
    const chunk = await ctx.t.run(async (c) => {
      const out: T[] = [];
      for (let i = start; i < end; i++) out.push(await insertOne(c, i));
      return out;
    });
    ids.push(...chunk);
  }
  return ids;
}

const nBatch = (
  ctx: TestSetup,
  org: OrgId,
  aggregateId: string,
  status: NotifStatus,
  prefix: string,
  count: number,
) =>
  batch(ctx, count, (c, i) =>
    c.db.insert("notifications", {
      organizationId: org,
      recipientProfileId: ctx.makerId,
      channel: "email",
      templateKey: "booking.cancelled",
      eventType: "outbox.event",
      aggregateType: "booking",
      aggregateId,
      subject: "Subject line",
      body: "Body line",
      payload: "{}",
      status,
      idempotencyKey: `${prefix}-${i}`,
      fireAt: BASE_TIME,
      nextAttemptAt: BASE_TIME,
      attempts: status === "pending" ? 0 : 1,
    }),
  );

const rBatch = (
  ctx: TestSetup,
  org: OrgId,
  aggregateId: string,
  status: RemStatus,
  prefix: string,
  count: number,
) =>
  batch(ctx, count, (c, i) =>
    mkRem(c, org, ctx.makerId, {
      aggregateType: "booking",
      aggregateId,
      status,
      idempotencyKey: `${prefix}-${i}`,
      attempts: status === "scheduled" ? 0 : 1,
    }),
  );

const nAgg = (ctx: TestSetup, org: OrgId, aggregateId: string) =>
  ctx.t.run((c) =>
    c.db
      .query("notifications")
      .withIndex("by_org_aggregate", (q) =>
        q
          .eq("organizationId", org)
          .eq("aggregateType", "booking")
          .eq("aggregateId", aggregateId),
      )
      .collect(),
  );

const rAgg = (ctx: TestSetup, org: OrgId, aggregateId: string) =>
  ctx.t.run((c) =>
    c.db
      .query("reminders")
      .withIndex("by_aggregate", (q) =>
        q
          .eq("organizationId", org)
          .eq("aggregateType", "booking")
          .eq("aggregateId", aggregateId),
      )
      .collect(),
  );

describe("notify tenant adversarial fixes", () => {
  test("resend provider idempotency key is tenant-namespaced and stable across retries", async () => {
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
    for (const diff of [
      { organizationId: "org_b" },
      { notificationId: "notification_2" },
      { idempotencyKey: "other-raw-key" },
    ]) {
      expect(buildResendProviderIdempotencyKey({ ...base, ...diff })).not.toBe(
        keyA,
      );
    }

    const ctx = await setupUsers();
    const orgA = await mkOrg(ctx, "Tenant Key Org A", "tenant-key-a");
    const orgB = await mkOrg(ctx, "Tenant Key Org B", "tenant-key-b");
    const now = BASE_TIME;
    const rawKey = "shared-raw-key";
    const pendingFor = (org: OrgId, aggregateId: string) =>
      mkNotif(ctx, org, "pending", "booking.created", rawKey, {
        aggregateType: "booking",
        aggregateId,
        now,
      });
    const notifA = await pendingFor(orgA, "agg-a");
    const notifB = await pendingFor(orgB, "agg-b");
    const keyFor = (
      organizationId: OrgId,
      notificationId: Id<"notifications">,
    ) =>
      buildResendProviderIdempotencyKey({
        organizationId,
        notificationId,
        idempotencyKey: rawKey,
      });

    const captured: ResendEmailMessage[] = [];
    let failTransient = true;
    const adapter: ResendComponentAdapter = {
      sender: {
        sendEmail: async (msg) => {
          captured.push(msg);
          if (failTransient)
            throw Object.assign(new Error("upstream timeout"), { status: 503 });
          return `re_tenant_${captured.length}`;
        },
      },
      statusReader: { status: async () => null },
    };

    expect(
      await ctx.t.run((c) =>
        deliverDueNotifications(c, { now, limit: 10 }, { resend: adapter }),
      ),
    ).toMatchObject({ processed: 2, sent: 0, retried: 2 });
    expect(captured).toHaveLength(2);
    const firstKeys = captured.map((m) => m.idempotencyKey);
    expect(firstKeys[0]).not.toBe(firstKeys[1]);
    expect(firstKeys).not.toContain(rawKey);
    expect(firstKeys[0]).toBe(keyFor(orgA, notifA));
    expect(firstKeys[1]).toBe(keyFor(orgB, notifB));
    for (const key of firstKeys) expect(key).toMatch(/^[0-9a-f]{32}$/);

    failTransient = false;
    expect(
      await ctx.t.run((c) =>
        deliverDueNotifications(
          c,
          { now: now + 30_000, limit: 10 },
          { resend: adapter },
        ),
      ),
    ).toMatchObject({ processed: 2, sent: 2, retried: 0 });
    expect(captured).toHaveLength(4);
    expect(captured[2]?.idempotencyKey).toBe(firstKeys[0]);
    expect(captured[3]?.idempotencyKey).toBe(firstKeys[1]);
    for (const id of [notifA, notifB]) {
      const row = await doc(ctx, "notifications", id);
      expect(row?.status).toBe("sent");
      expect(row?.idempotencyKey).toBe(rawKey);
    }
  });

  test("email webhook providerMessageId spanning organizations fails closed; same-org attempts still update", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Webhook Org A", "webhook-org-a");
    const orgB = await insertOrg(ctx, "Webhook Org B", "webhook-org-b");
    const notifA = await mkNotif(
      ctx,
      orgA,
      "sent",
      "booking.created",
      "webhook-collision-a",
    );
    const notifB = await mkNotif(
      ctx,
      orgB,
      "sent",
      "booking.created",
      "webhook-collision-b",
    );
    const addDeliv = (
      org: OrgId,
      notificationId: Id<"notifications">,
      providerMessageId: string,
      attempt: number,
    ) =>
      ctx.t.run((c) =>
        c.db.insert("notificationDeliveries", {
          organizationId: org,
          notificationId,
          attempt,
          provider: "resend",
          status: "sent",
          providerMessageId,
        }),
      );
    const sendEvt = (
      id: string,
      type: string,
      extra?: Record<string, unknown>,
    ) =>
      ctx.t.mutation(internal.notify.emailEvents.handleEmailEvent, {
        id: id as EmailId,
        event: mkEvent(type, extra),
      });

    const collisionId = "re_cross_org_collision";
    const dA1 = await addDeliv(orgA, notifA, collisionId, 1);
    const dA2 = await addDeliv(orgA, notifA, collisionId, 2);
    const dB1 = await addDeliv(orgB, notifB, collisionId, 1);

    expect(await sendEvt(collisionId, "email.delivered")).toEqual({
      updated: 0,
      providerStatus: "delivered",
    });
    for (const id of [dA1, dA2, dB1]) {
      const row = await doc(ctx, "notificationDeliveries", id);
      expect(row?.status).toBe("sent");
      expect(row?.providerStatus).toBeUndefined();
      expect(row?.providerStatusUpdatedAt).toBeUndefined();
    }
    const audits = await aud(ctx);
    expect(audits).toHaveLength(1);
    const cAudit = audits[0];
    expect(cAudit).toMatchObject({
      action: "notification.emailProviderMessageCollision",
      targetType: "notificationDelivery",
      targetId: collisionId,
    });
    expect(cAudit?.organizationId).toBeUndefined();
    for (const part of [
      "providerStatus=delivered",
      "deliveries=3",
      "organizations=2",
    ]) {
      expect(cAudit?.details).toContain(part);
    }
    for (const leak of ["victim@example.com", String(orgA), String(orgB)]) {
      expect(cAudit?.details).not.toContain(leak);
    }
    expect(JSON.stringify(cAudit)).not.toContain(SECRET);

    const sameOrgId = "re_same_org_attempts";
    const sA1 = await addDeliv(orgA, notifA, sameOrgId, 1);
    const sA2 = await addDeliv(orgA, notifA, sameOrgId, 2);
    const failedReason = `Mailbox victim@example.com rejected api_key=${SECRET} ${"x".repeat(700)}`;
    expect(
      await sendEvt(sameOrgId, "email.failed", {
        failed: { reason: failedReason },
      }),
    ).toEqual({ updated: 2, providerStatus: "failed" });
    for (const id of [sA1, sA2]) {
      const row = await doc(ctx, "notificationDeliveries", id);
      expect(row?.status).toBe("failed");
      expect(row?.providerStatus).toBe("failed");
      expect(row?.error).not.toContain(SECRET);
      expect(row?.error).not.toContain("victim@example.com");
      expect((row?.error ?? "").length).toBeLessThanOrEqual(500);
    }
    const allAuditRows = await aud(ctx);
    expect(allAuditRows).toHaveLength(3);
    expect(
      allAuditRows.filter(
        (a) => a.action === "notification.emailProviderMessageCollision",
      ),
    ).toHaveLength(1);
  });

  test("formatReminderDispatchError redacts and bounds errors for storage, DTOs, audits, and logs", () => {
    const longSecret = `api_key=${SECRET} ${SK_SECRET} Bearer abc.def-123 victim@example.com ${"x".repeat(1_200)}\u0000\u0007`;
    const dead = formatReminderDispatchError(new Error(longSecret), 5);
    expect(dead.startsWith("failed after 5 attempts:")).toBe(true);
    expect(dead.length).toBeLessThanOrEqual(500);
    for (const leak of [
      SECRET,
      SK_SECRET,
      "abc.def-123",
      "victim@example.com",
    ]) {
      expect(dead).not.toContain(leak);
    }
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
    const org = await mkOrg(ctx, "Reminder Poison Lab", "reminder-poison-lab");
    const now = BASE_TIME;
    await ctx.t.run((c) =>
      c.db.insert("notificationTemplates", {
        organizationId: org,
        key: "reminder.upcoming",
        channel: "email",
        subjectTemplate: `{{api_key=${SECRET} ${SK_SECRET} victim@example.com ${"x".repeat(700)}}}`,
        bodyTemplate: "Body {{bookingTitle}}",
        status: "active",
        updatedBy: ctx.makerId,
      }),
    );
    const remId = await ctx.t.run((c) =>
      mkRem(c, org, ctx.makerId, {
        fireAt: now - 1_000,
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

    const stored = await doc(ctx, "reminders", remId);
    expect(stored).toMatchObject({ status: "failed", attempts: 5 });
    expect(stored?.lastError?.startsWith("failed after 5 attempts:")).toBe(
      true,
    );
    expect((stored?.lastError ?? "").length).toBeLessThanOrEqual(500);
    for (const leak of [SECRET, SK_SECRET, "victim@example.com"]) {
      expect(stored?.lastError).not.toContain(leak);
      expect(logged).not.toContain(leak);
    }
    expect(logged).toContain("failed after 5 attempts:");

    const audits = await aud(ctx);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      organizationId: org,
      action: "reminder.failed",
      targetType: "reminder",
      targetId: remId,
      details: stored?.lastError,
    });
    expect(JSON.stringify(audits)).not.toContain(SECRET);
    expect(JSON.stringify(audits)).not.toContain("victim@example.com");

    const listed = await ctx.t.run((c) =>
      listRemindersForOrg(c, { organizationId: org, limit: 10 }),
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.lastError).toBe(stored?.lastError);
    expect((listed[0]?.lastError ?? "").length).toBeLessThanOrEqual(500);

    const legacyId = await ctx.t.run((c) =>
      mkRem(c, org, ctx.makerId, {
        aggregateId: "agg-legacy",
        fireAt: now - 1_000,
        status: "failed",
        idempotencyKey: "legacy-reminder-secret",
        context: "{}",
        attempts: 5,
        lastError: `api_key=${SECRET} victim@example.com ${"y".repeat(900)}`,
      }),
    );
    const legacyEntry = (
      await ctx.t.run((c) =>
        listRemindersForOrg(c, { organizationId: org, limit: 10 }),
      )
    ).find((r) => r._id === legacyId);
    expect(legacyEntry?.lastError).not.toBeNull();
    expect((legacyEntry?.lastError ?? "").length).toBeLessThanOrEqual(500);
    expect(legacyEntry?.lastError).not.toContain(SECRET);
    expect(legacyEntry?.lastError).not.toContain("victim@example.com");
  });

  test("pending notification aggregate cancellation ignores >500 historical rows", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Cancel Hist Org A", "cancel-hist-a");
    await nBatch(ctx, orgA, "agg-hist", "sent", "hist-sent", 251);
    await nBatch(ctx, orgA, "agg-hist", "cancelled", "hist-cancelled", 251);
    const pendingId = await mkNotif(
      ctx,
      orgA,
      "pending",
      "booking.cancelled",
      "hist-pending-1",
      { aggregateType: "booking", aggregateId: "agg-hist" },
    );
    const nonMatchingId = await mkNotif(
      ctx,
      orgA,
      "pending",
      "booking.created",
      "hist-pending-nonmatching",
      { aggregateType: "booking", aggregateId: "agg-hist" },
    );
    expect(
      await ctx.t.run((c) =>
        cancelPendingNotificationsForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-hist",
          templateKeys: ["booking.cancelled"],
          reason: "  stale booking status  ",
        }),
      ),
    ).toBe(1);
    expect(await doc(ctx, "notifications", pendingId)).toMatchObject({
      status: "cancelled",
      lastError: "stale booking status",
    });
    expect((await doc(ctx, "notifications", nonMatchingId))?.status).toBe(
      "pending",
    );
    const rows = await nAgg(ctx, orgA, "agg-hist");
    expect(rows.filter((r) => r.status === "sent")).toHaveLength(251);
    expect(rows.filter((r) => r.status === "cancelled")).toHaveLength(252);
    const audits = await aud(ctx);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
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
    await nBatch(ctx, orgA, "agg-overflow", "pending", "overflow-pending", 501);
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
    const rows = await nAgg(ctx, orgA, "agg-overflow");
    expect(rows).toHaveLength(501);
    expect(rows.every((r) => r.status === "pending")).toBe(true);
    expect(await aud(ctx)).toHaveLength(0);
  });

  test("corrupt reminder aggregate ids fail closed by cancelling without dispatching", async () => {
    const ctx = await setupUsers();
    const org = await mkOrg(
      ctx,
      "Reminder Corrupt Aggregate Lab",
      "reminder-corrupt-aggregate-lab",
    );
    const reminderIds = await ctx.t.run((c) =>
      Promise.all(
        ["booking", "occurrence"].map((aggregateType, i) =>
          mkRem(c, org, ctx.makerId, {
            aggregateType,
            aggregateId: "not-a-valid-convex-id",
            idempotencyKey: `corrupt-aggregate-${i}`,
            nextAttemptAt: BASE_TIME - 60_000,
          }),
        ),
      ),
    );
    expect(
      await ctx.t.run((c) =>
        dispatchDueReminders(c, { now: BASE_TIME, limit: 10 }),
      ),
    ).toEqual({
      dispatched: 0,
      notificationsCreated: 0,
      failed: 0,
      cancelled: 2,
    });
    for (const id of reminderIds) {
      const row = await doc(ctx, "reminders", id);
      expect(row).toMatchObject({
        status: "cancelled",
        lastError: "Reminder aggregate id is invalid",
      });
      expect(row?.dispatchedAt).toBeUndefined();
    }
    expect(
      await ctx.t.run((c) => c.db.query("notifications").collect()),
    ).toEqual([]);
    expect(
      (await aud(ctx)).filter(
        (r) =>
          r.action === "reminder.cancelled" &&
          r.details === "Reminder aggregate id is invalid",
      ),
    ).toHaveLength(2);
  });

  test("scheduled reminder aggregate cancellation ignores >500 historical rows", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Rem Cancel Hist Org", "rem-cancel-hist");
    await rBatch(ctx, orgA, "agg-hist", "dispatched", "hist-dispatched", 251);
    await rBatch(ctx, orgA, "agg-hist", "cancelled", "hist-rem-cancelled", 251);
    const scheduledId = await ctx.t.run((c) =>
      mkRem(c, orgA, ctx.makerId, {
        aggregateType: "booking",
        aggregateId: "agg-hist",
        referenceTime: BASE_TIME,
        idempotencyKey: "hist-rem-scheduled-1",
        context: "{}",
      }),
    );
    expect(
      await ctx.t.run((c) =>
        cancelScheduledRemindersForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-hist",
          reason: "  Booking status is terminal  ",
        }),
      ),
    ).toBe(1);
    expect(await doc(ctx, "reminders", scheduledId)).toMatchObject({
      status: "cancelled",
      lastError: "Booking status is terminal",
    });
    const rows = await rAgg(ctx, orgA, "agg-hist");
    expect(rows.filter((r) => r.status === "dispatched")).toHaveLength(251);
    expect(rows.filter((r) => r.status === "cancelled")).toHaveLength(252);
    const audits = await aud(ctx);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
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
    await rBatch(
      ctx,
      orgA,
      "agg-overflow",
      "scheduled",
      "overflow-rem-scheduled",
      501,
    );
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
    const rows = await rAgg(ctx, orgA, "agg-overflow");
    expect(rows).toHaveLength(501);
    expect(rows.every((r) => r.status === "scheduled")).toBe(true);
    expect(await aud(ctx)).toHaveLength(0);
  });

  test("dispatchDueReminders cancels deleted-organization reminders immediately without retrying", async () => {
    const ctx = await setupUsers();
    const orgId = await mkOrg(ctx, "Deleted Org", "deleted-org-reminder");
    const now = BASE_TIME;
    const remId = await ctx.t.run(async (c) => {
      const id = await mkRem(c, orgId, ctx.makerId, {
        aggregateType: "booking",
        aggregateId: "deleted-org-booking",
        fireAt: now - 1_000,
        idempotencyKey: "deleted-org-rem-1",
        context: JSON.stringify({ bookingTitle: "Deleted Org Booking" }),
        nextAttemptAt: now - 1_000,
      });
      await c.db.delete("organizations", orgId);
      return id;
    });
    expect(
      await ctx.t.run((c) => dispatchDueReminders(c, { now, limit: 10 })),
    ).toEqual({
      dispatched: 0,
      notificationsCreated: 0,
      failed: 0,
      cancelled: 1,
    });
    expect(await doc(ctx, "reminders", remId)).toMatchObject({
      status: "cancelled",
      lastError: "organization_not_found",
      attempts: 0,
    });
  });

  test("event-driven scheduler wake-ups coalesce for enqueue, retry, reminders, and announcements", async () => {
    const ctx = await setupUsers();
    const orgId = await mkOrg(ctx, "Schedule Org", "schedule-org");
    const now = BASE_TIME;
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
      } as unknown as MutCtx["scheduler"];
      return { scheduler, runAt, runAfter };
    };

    const enqueueSpy = makeSchedulerSpy();
    await ctx.t.run(async (c) => {
      const withSpy = { ...c, scheduler: enqueueSpy.scheduler };
      const base = {
        organizationId: orgId,
        recipientProfileId: ctx.makerId,
        channel: "inApp" as const,
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: {
          bookingTitle: "Wake Test",
          participantName: "Maker",
          totalCents: 0,
        },
        now,
      };
      expect(
        (
          await enqueueNotification(withSpy, {
            ...base,
            idempotencyKey: "wake-enqueue-1",
          })
        ).deduplicated,
      ).toBe(false);
      expect(
        (
          await enqueueNotification(withSpy, {
            ...base,
            idempotencyKey: "wake-enqueue-1",
          })
        ).deduplicated,
      ).toBe(true);
      await enqueueNotification(withSpy, {
        ...base,
        idempotencyKey: "wake-enqueue-skip",
        skipSchedule: true,
      });
    });
    expect(enqueueSpy.runAt).toHaveLength(1);
    expect(enqueueSpy.runAt[0]?.ts).toBe(now + 1_000);

    for (const k of ["wake-retry-1", "wake-retry-2"]) {
      await mkNotif(ctx, orgId, "pending", "booking.created", k, {
        now: now - 1_000,
      });
    }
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

    const secondProfileId = (
      await createExtraUser(
        ctx,
        "wake-announce-user-2",
        "Second Member",
        "second@example.com",
      )
    ).id;
    await addMember(ctx, orgId, secondProfileId);
    const eventTypeId = await insertEventType(ctx.t, {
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
    const occId = await ctx.t.run(async (c) => {
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId: orgId,
        eventTypeId,
        firstStartTime: now + 86_400_000,
        firstEndTime: now + 90_000_000,
        status: "active",
      });
      const id = await c.db.insert("occurrences", {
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
      for (const participantProfileId of [ctx.makerId, secondProfileId]) {
        await c.db.insert("registrations", {
          organizationId: orgId,
          occurrenceId: id,
          eventTypeId,
          participantProfileId,
          status: "registered",
        });
      }
      return id;
    });
    const announceSpy = makeSchedulerSpy();
    const beforeAnnounce = Date.now();
    const announceResult = await ctx.t.run((c) =>
      sendAnnouncementForOrg(
        { ...c, scheduler: announceSpy.scheduler },
        {
          organizationId: orgId,
          occurrenceId: occId,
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
      for (const s of ["a", "b"]) {
        await mkRem(c, orgId, ctx.makerId, {
          aggregateType: "custom",
          aggregateId: `bad-${s}`,
          reminderKey: "custom.upcoming",
          fireAt: now - 1_000,
          idempotencyKey: `wake-bad-rem-${s}`,
          context: "not-json",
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
