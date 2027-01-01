import type { EmailEvent, EmailId } from "@convex-dev/resend";
import { describe, expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Doc, Id, TableNames } from "../convex/_generated/dataModel";
import { idempotencyKey as buildSharedIdempotencyKey } from "../convex/lib/notifications";
import {
  buildResendProviderIdempotencyKey,
  cancelNotificationsForAggregate,
  cancelPendingNotificationsForAggregate,
  cancelRemindersForAggregate,
  cancelScheduledRemindersForAggregate,
  enqueueNotification,
  fireReminder,
  formatReminderDispatchError,
  listRemindersForOrg,
  sanitizeFailure,
  scheduleReminders,
  sendAnnouncementForOrg,
  sendScheduledNotification,
} from "../convex/notify/service";
import {
  applyQuietHoursZoned,
  wallPartsAt,
  wallTimeToEpoch,
} from "../shared/zonedTime";
import {
  addMember,
  createExtraUser,
  insertEventType,
  insertNotification,
  insertOrg,
} from "./fixtures";
import {
  flushScheduledFunctions,
  setupUsers,
  type TestSetup,
  withFakeClock,
} from "./helper";
import { withEnv } from "./testEnv";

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
    const send = (org: OrgId, key: string) =>
      ctx.t.run((c) =>
        enqueueNotification(c, {
          organizationId: org,
          recipientProfileId: ctx.makerId,
          channel: "email",
          templateKey: "booking.created",
          eventType: "booking.created",
          payload: {
            bookingTitle: "Tenant key",
            participantName: "Maker",
            totalCents: 0,
            kind: "service_job",
          },
          idempotencyKey: key,
          now,
        }),
      );
    const notifA = await send(orgA, rawKey);
    const notifB = await send(orgB, rawKey);
    expect(notifA.deduplicated).toBe(false);
    expect(notifB.deduplicated).toBe(false);
    expect(notifA.notificationId).not.toBe(notifB.notificationId);

    const deliveriesFor = (id: Id<"notifications">) =>
      ctx.t.run((c) =>
        c.db
          .query("notificationDeliveries")
          .withIndex("by_notification", (q) => q.eq("notificationId", id))
          .first(),
      );
    const [delA, delB] = await Promise.all([
      deliveriesFor(notifA.notificationId),
      deliveriesFor(notifB.notificationId),
    ]);
    expect(delA).toMatchObject({ provider: "resend", status: "sent" });
    expect(delB).toMatchObject({ provider: "resend", status: "sent" });
    expect(delA?.providerMessageId).toBeTruthy();
    expect(delB?.providerMessageId).toBeTruthy();
    // Distinct provider emails prove the tenant-namespaced idempotency keys
    // did not collide at the component even though the raw key is identical.
    expect(delA?.providerMessageId).not.toBe(delB?.providerMessageId);
    for (const id of [notifA.notificationId, notifB.notificationId]) {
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
    let result: Awaited<ReturnType<typeof fireReminder>>;
    let logged = "";
    try {
      result = await ctx.t.run((c) =>
        fireReminder(c, { reminderId: remId, now }),
      );
      logged = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    } finally {
      errorSpy.mockRestore();
    }
    expect(result).toEqual({ status: "failed" });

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

  test("pending notification aggregate cancellation bounds non-matching pending scans with template filters", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Cancel Filter Org", "cancel-filter-org");
    await nBatch(ctx, orgA, "agg-filtered", "pending", "filtered-pending", 501);
    await expect(
      ctx.t.run((c) =>
        cancelPendingNotificationsForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-filtered",
          templateKeys: ["booking.created"],
          reason: "filtered overflow",
        }),
      ),
    ).rejects.toThrow(/Too many notifications for aggregate cancellation/);
    const rows = await nAgg(ctx, orgA, "agg-filtered");
    expect(rows).toHaveLength(501);
    expect(rows.every((r) => r.status === "pending")).toBe(true);
    expect(await aud(ctx)).toHaveLength(0);
  });

  test("notification failure sanitizer redacts configured Resend secrets", async () => {
    const apiKey = "re_custom_resend_key_marker_123456";
    const webhookSecret = "resend_webhook_secret_marker_abcdef";
    await withEnv(
      { RESEND_API_KEY: apiKey, RESEND_WEBHOOK_SECRET: webhookSecret },
      () => {
        const message = sanitizeFailure(
          new Error(`upstream echoed ${apiKey} and ${webhookSecret}`),
        );
        expect(message).not.toContain(apiKey);
        expect(message).not.toContain(webhookSecret);
        expect(message).toContain("[redacted]");
      },
    );
  });

  test("aggregate cancellation batches beyond 200 rows and >5000 notifications via scheduler continuations", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(
      ctx,
      "Batched Cancel Org",
      "batched-cancel-org",
    );
    await rBatch(ctx, orgA, "agg-batched", "scheduled", "batched-rem", 250);
    await nBatch(ctx, orgA, "agg-batched", "pending", "batched-notif", 5_001);
    const firstBatch = await ctx.t.run((c) =>
      cancelRemindersForAggregate(c, {
        organizationId: orgA,
        aggregateType: "booking",
        aggregateId: "agg-batched",
        reason: "Bulk cancelled",
      }),
    );
    expect(firstBatch).toBe(200);
    expect(
      (await rAgg(ctx, orgA, "agg-batched")).filter(
        (row) => row.status === "cancelled",
      ),
    ).toHaveLength(200);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await flushScheduledFunctions(ctx.t);
      const pendingJobs = await ctx.t.run(async (c) =>
        (await c.db.system.query("_scheduled_functions").collect()).some(
          (job) => (job.state as { kind?: string }).kind === "pending",
        ),
      );
      if (!pendingJobs) break;
    }
    const reminders = await rAgg(ctx, orgA, "agg-batched");
    expect(reminders).toHaveLength(250);
    expect(reminders.every((row) => row.status === "cancelled")).toBe(true);
    const notifications = await nAgg(ctx, orgA, "agg-batched");
    expect(notifications).toHaveLength(5_001);
    expect(notifications.every((row) => row.status === "cancelled")).toBe(true);
  }, 60_000);

  test("aggregate cancellation scans >100 reminders and notifications in one mutation", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Bulk Cancel Org", "bulk-cancel-org");
    await rBatch(ctx, orgA, "agg-bulk", "scheduled", "bulk-rem", 150);
    await nBatch(ctx, orgA, "agg-bulk", "pending", "bulk-notif", 150);
    expect(
      await ctx.t.run((c) =>
        cancelRemindersForAggregate(c, {
          organizationId: orgA,
          aggregateType: "booking",
          aggregateId: "agg-bulk",
          reason: "Bulk cancelled",
        }),
      ),
    ).toBe(150);
    const reminders = await rAgg(ctx, orgA, "agg-bulk");
    expect(reminders).toHaveLength(150);
    expect(reminders.every((row) => row.status === "cancelled")).toBe(true);
    const notifications = await nAgg(ctx, orgA, "agg-bulk");
    expect(notifications).toHaveLength(150);
    expect(notifications.every((row) => row.status === "cancelled")).toBe(true);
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
    const results = await ctx.t.run((c) =>
      Promise.all(
        reminderIds.map((reminderId) =>
          fireReminder(c, { reminderId, now: BASE_TIME }),
        ),
      ),
    );
    expect(results).toEqual([{ status: "cancelled" }, { status: "cancelled" }]);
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

  test("fireReminder cancels deleted-organization reminders immediately without retrying", async () => {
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
      await ctx.t.run((c) => fireReminder(c, { reminderId: remId, now })),
    ).toEqual({ status: "cancelled" });
    expect(await doc(ctx, "reminders", remId)).toMatchObject({
      status: "cancelled",
      lastError: "organization_not_found",
      attempts: 0,
    });
  });

  test("scheduled notifications, announcements, and reminders use native runAt/cancel jobs", async () => {
    const ctx = await setupUsers();
    const orgId = await mkOrg(ctx, "Schedule Org", "schedule-org");
    const wrapScheduler = (c: MutCtx) => {
      const runAt: Array<{ ts: number; jobId: Id<"_scheduled_functions"> }> =
        [];
      const cancelled: Array<Id<"_scheduled_functions">> = [];
      const scheduler = {
        runAt: async (
          ts: number,
          fn: Parameters<MutCtx["scheduler"]["runAt"]>[1],
          args: Parameters<MutCtx["scheduler"]["runAt"]>[2],
        ) => {
          const jobId = await c.scheduler.runAt(ts, fn, args);
          runAt.push({ ts, jobId });
          return jobId;
        },
        runAfter: (
          delay: number,
          fn: Parameters<MutCtx["scheduler"]["runAfter"]>[1],
          args: Parameters<MutCtx["scheduler"]["runAfter"]>[2],
        ) => c.scheduler.runAfter(delay, fn, args),
        cancel: async (jobId: Id<"_scheduled_functions">) => {
          cancelled.push(jobId);
          await c.scheduler.cancel(jobId);
        },
      } as unknown as MutCtx["scheduler"];
      return { scheduler, runAt, cancelled };
    };

    const day = wallPartsAt(BASE_TIME, "Asia/Manila");
    const quietAt = wallTimeToEpoch(
      {
        year: day.year,
        month: day.month,
        day: day.day,
        hour: 23,
        minute: 30,
        second: 0,
      },
      "Asia/Manila",
      { onGap: "shift-forward" },
    ).epochMs;
    const quietEnd = applyQuietHoursZoned(quietAt, {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 7 * 60,
      timeZone: "Asia/Manila",
    });
    await withFakeClock(quietAt, async () => {
      // Direct in-app delivery happens inline with no scheduler wake.
      const linked = await ctx.t.run(async (c) => {
        const wrapped = wrapScheduler(c);
        const enqueued = await enqueueNotification(
          { ...c, scheduler: wrapped.scheduler } as MutCtx,
          {
            organizationId: orgId,
            recipientProfileId: ctx.makerId,
            channel: "inApp",
            templateKey: "booking.created",
            eventType: "booking.created",
            payload: {
              bookingTitle: "Immediate",
              participantName: "Maker",
              totalCents: 0,
              kind: "service_job",
            },
            idempotencyKey: "wake-immediate-1",
            now: BASE_TIME,
          },
        );
        return {
          notificationId: enqueued.notificationId,
          scheduled: wrapped.runAt,
        };
      });
      expect(linked.scheduled).toEqual([]);
      expect(
        (await doc(ctx, "notifications", linked.notificationId))?.status,
      ).toBe("sent");

      // Quiet-hours deferral stores one native scheduled job per notification.
      await ctx.t.run((c) =>
        c.db.insert("notificationSettings", {
          organizationId: orgId,
          quietHoursEnabled: true,
          quietHoursStartMinute: 22 * 60,
          quietHoursEndMinute: 7 * 60,
          reminderOffsetsMinutes: [60],
        }),
      );
      const deferred = await ctx.t.run(async (c) => {
        const wrapped = wrapScheduler(c);
        const enqueued = await enqueueNotification(
          { ...c, scheduler: wrapped.scheduler } as MutCtx,
          {
            organizationId: orgId,
            recipientProfileId: ctx.makerId,
            channel: "inApp",
            templateKey: "booking.created",
            eventType: "booking.created",
            aggregateType: "booking",
            aggregateId: "agg-quiet-wake",
            payload: {
              bookingTitle: "Deferred",
              participantName: "Maker",
              totalCents: 0,
              kind: "service_job",
            },
            idempotencyKey: "wake-deferred-1",
            now: quietAt,
          },
        );
        const row = await c.db.get("notifications", enqueued.notificationId);
        return {
          notificationId: enqueued.notificationId,
          scheduled: wrapped.runAt,
          row,
        };
      });
      expect(deferred.scheduled).toHaveLength(1);
      expect(deferred.scheduled[0]?.ts).toBe(quietEnd);
      expect(deferred.row).toMatchObject({
        status: "pending",
        fireAt: quietEnd,
        nextAttemptAt: quietEnd,
        scheduledFunctionId: deferred.scheduled[0]?.jobId,
      });

      // Early delivery reschedule cancels the previous job before replacing it.
      const rescheduled = await ctx.t.run(async (c) => {
        const wrapped = wrapScheduler(c);
        const result = await sendScheduledNotification(
          { ...c, scheduler: wrapped.scheduler } as MutCtx,
          { notificationId: deferred.notificationId, now: quietAt + 1000 },
        );
        const row = await c.db.get("notifications", deferred.notificationId);
        return {
          result,
          row,
          runAt: wrapped.runAt,
          cancelled: wrapped.cancelled,
        };
      });
      expect(rescheduled.result).toEqual({ status: "scheduled" });
      expect(rescheduled.cancelled).toEqual([deferred.scheduled[0]?.jobId]);
      expect(rescheduled.runAt).toHaveLength(1);
      expect(rescheduled.runAt[0]?.ts).toBe(quietEnd);
      expect(rescheduled.row).toMatchObject({
        status: "pending",
        scheduledFunctionId: rescheduled.runAt[0]?.jobId,
      });

      // Aggregate cancellation cancels the native scheduled job.
      const cancelledNotifications = await ctx.t.run(async (c) => {
        const wrapped = wrapScheduler(c);
        const count = await cancelNotificationsForAggregate(
          { ...c, scheduler: wrapped.scheduler } as MutCtx,
          {
            organizationId: orgId,
            aggregateType: "booking",
            aggregateId: "agg-quiet-wake",
            reason: "cancelled",
          },
        );
        return { count, cancelled: wrapped.cancelled };
      });
      expect(cancelledNotifications.count).toBe(1);
      expect(cancelledNotifications.cancelled).toEqual([
        rescheduled.runAt[0]?.jobId,
      ]);
      const cancelledNotification = await doc(
        ctx,
        "notifications",
        deferred.notificationId,
      );
      expect(cancelledNotification?.status).toBe("cancelled");
      expect(cancelledNotification?.scheduledFunctionId).toBeUndefined();

      // Announcements defer per recipient under quiet hours.
      const secondProfileId = (
        await createExtraUser(
          ctx,
          "wake-announce-user-2",
          "Second Member",
          "delivered+second@resend.dev",
        )
      ).id;
      await addMember(ctx, orgId, secondProfileId);
      const eventTypeId = await insertEventType(ctx.t, {
        organizationId: orgId,
        name: "Announcement Wake Event",
        slug: "announcement-wake-event",
        description: "Test",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 10,
        visibility: "public",
        status: "active",
      });
      const occId = await ctx.t.run(async (c) => {
        const eventSeriesId = await c.db.insert("eventSeries", {
          organizationId: orgId,
          eventTypeId,
          firstStartTime: quietAt + 2 * 86_400_000,
          firstEndTime: quietAt + 2 * 86_400_000 + 3_600_000,
          status: "active",
        });
        const id = await c.db.insert("occurrences", {
          organizationId: orgId,
          eventSeriesId,
          eventTypeId,
          startsAt: quietAt + 2 * 86_400_000,
          endsAt: quietAt + 2 * 86_400_000 + 3_600_000,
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
      const announce = await ctx.t.run(async (c) => {
        const wrapped = wrapScheduler(c);
        const result = await sendAnnouncementForOrg(
          { ...c, scheduler: wrapped.scheduler } as MutCtx,
          {
            organizationId: orgId,
            occurrenceId: occId,
            actorProfileId: ctx.makerId,
            title: "Heads up",
            message: "Room moved",
          },
        );
        return { result, runAt: wrapped.runAt };
      });
      expect(announce.result.recipientCount).toBe(2);
      expect(announce.runAt.map((call) => call.ts)).toEqual([
        quietEnd,
        quietEnd,
      ]);

      // Reminder scheduling stores one native job per reminder at exact fireAt.
      await ctx.t.run(async (c) => {
        const row = await c.db
          .query("notificationSettings")
          .withIndex("by_org", (q) => q.eq("organizationId", orgId))
          .first();
        if (!row) throw new Error("notification settings missing");
        await c.db.patch("notificationSettings", row._id, {
          quietHoursEnabled: false,
          reminderOffsetsMinutes: [60, 1440],
        });
      });
      const remRef = quietAt + 3 * 86_400_000;
      const scheduledReminders = await ctx.t.run(async (c) => {
        const wrapped = wrapScheduler(c);
        const result = await scheduleReminders(
          { ...c, scheduler: wrapped.scheduler } as MutCtx,
          {
            organizationId: orgId,
            recipientProfileId: ctx.makerId,
            aggregateType: "booking",
            aggregateId: "agg-wake-rem",
            reminderKey: "booking.upcoming",
            referenceTime: remRef,
            context: { bookingTitle: "Wake", participantName: "Maker" },
            now: quietAt,
          },
        );
        const rows = await c.db
          .query("reminders")
          .withIndex("by_aggregate", (q) =>
            q
              .eq("organizationId", orgId)
              .eq("aggregateType", "booking")
              .eq("aggregateId", "agg-wake-rem"),
          )
          .collect();
        return { result, runAt: wrapped.runAt, rows };
      });
      expect(scheduledReminders.result.scheduled).toBe(2);
      expect(
        scheduledReminders.runAt.map((call) => call.ts).sort((a, b) => a - b),
      ).toEqual([remRef - 1440 * 60_000, remRef - 60 * 60_000]);
      for (const row of scheduledReminders.rows) {
        expect(row.scheduledFunctionId).toBeDefined();
        expect(
          scheduledReminders.runAt.some(
            (call) => call.jobId === row.scheduledFunctionId,
          ),
        ).toBe(true);
      }

      // Aggregate reminder cancellation cancels every stored native job.
      const cancelledReminders = await ctx.t.run(async (c) => {
        const wrapped = wrapScheduler(c);
        const count = await cancelRemindersForAggregate(
          { ...c, scheduler: wrapped.scheduler } as MutCtx,
          {
            organizationId: orgId,
            aggregateType: "booking",
            aggregateId: "agg-wake-rem",
            reason: "Booking cancelled",
          },
        );
        return { count, cancelled: wrapped.cancelled };
      });
      expect(cancelledReminders.count).toBe(2);
      expect(
        cancelledReminders.cancelled.sort((a, b) =>
          String(a).localeCompare(String(b)),
        ),
      ).toEqual(
        scheduledReminders.runAt
          .map((call) => call.jobId)
          .sort((a, b) => String(a).localeCompare(String(b))),
      );

      // Malformed reminder contexts schedule a native backoff retry job.
      const malformed = await ctx.t.run(async (c) => {
        const reminderId = await mkRem(c, orgId, ctx.makerId, {
          aggregateType: "custom",
          aggregateId: "bad-rem",
          reminderKey: "custom.upcoming",
          referenceTime: quietAt + 86_400_000,
          offsetMinutesBefore: 60,
          fireAt: quietAt,
          idempotencyKey: "wake-bad-rem-1",
          context: "not-json",
          attempts: 0,
          nextAttemptAt: quietAt,
        });
        const wrapped = wrapScheduler(c);
        const result = await fireReminder(
          { ...c, scheduler: wrapped.scheduler } as MutCtx,
          { reminderId, now: quietAt },
        );
        return {
          reminderId,
          result,
          runAt: wrapped.runAt,
        };
      });
      expect(malformed.result).toEqual({ status: "failed" });
      expect(malformed.runAt).toHaveLength(1);
      expect(malformed.runAt[0]?.ts).toBe(quietAt + 30_000);
      expect(await doc(ctx, "reminders", malformed.reminderId)).toMatchObject({
        status: "scheduled",
        attempts: 1,
        scheduledFunctionId: malformed.runAt[0]?.jobId,
      });
    });
  });
});
