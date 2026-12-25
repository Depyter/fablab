import { describe, expect, test } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { ResendComponentAdapter } from "../convex/lib/providers/resend";
import {
  reconcileNotificationDeliveryProviderStatus,
  reconcileProviderNotificationStatuses,
} from "../convex/notify/service";
import { flushScheduledFunctions, setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
const BASE_TIME = 1_800_000_000_000;

async function insertOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  return await ctx.t.run((c) =>
    c.db.insert("organizations", {
      name,
      slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      timeZone: "UTC",
      currency: "USD",
      status: "active",
    }),
  );
}

async function insertNotification(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    status?: "pending" | "sent";
    idempotencyKey: string;
    nextAttemptAt: number;
  },
): Promise<Id<"notifications">> {
  const status = args.status ?? "sent";
  return await ctx.t.run((c) =>
    c.db.insert("notifications", {
      organizationId: args.organizationId,
      recipientProfileId: ctx.makerId,
      channel: "email",
      templateKey: "booking.created",
      eventType: "booking.created",
      subject: "Reconciliation fixture",
      body: "Body",
      payload: JSON.stringify({}),
      status,
      idempotencyKey: args.idempotencyKey,
      fireAt: args.nextAttemptAt,
      nextAttemptAt: args.nextAttemptAt,
      attempts: status === "sent" ? 1 : 0,
      ...(status === "sent" ? { sentAt: args.nextAttemptAt } : {}),
    }),
  );
}

async function insertDelivery(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    notificationId: Id<"notifications">;
    provider?: string;
    status?: "sent" | "failed";
    providerMessageId?: string;
    providerStatus?: string;
    providerStatusUpdatedAt?: number;
  },
): Promise<Id<"notificationDeliveries">> {
  return await ctx.t.run((c) =>
    c.db.insert("notificationDeliveries", {
      organizationId: args.organizationId,
      notificationId: args.notificationId,
      attempt: 1,
      provider: args.provider ?? "resend",
      status: args.status ?? "sent",
      ...(args.providerMessageId !== undefined
        ? { providerMessageId: args.providerMessageId }
        : {}),
      ...(args.providerStatus !== undefined
        ? { providerStatus: args.providerStatus }
        : {}),
      ...(args.providerStatusUpdatedAt !== undefined
        ? { providerStatusUpdatedAt: args.providerStatusUpdatedAt }
        : {}),
    }),
  );
}

function makeStatusAdapter(
  handler: (emailId: string) => unknown | Promise<unknown>,
): { adapter: ResendComponentAdapter; calls: string[] } {
  const calls: string[] = [];
  return {
    adapter: {
      sender: {
        sendEmail: async () => {
          throw new Error("sender must not be called by reconciliation");
        },
      },
      statusReader: {
        status: async (emailId) => {
          calls.push(emailId);
          return await handler(emailId);
        },
      },
    },
    calls,
  };
}

describe("notify provider-status reconciliation sweep", () => {
  test("bounded pages update non-terminal Resend deliveries, skip terminal/inApp/missing-id/pending rows, and expose cursor", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Notify Reconcile Cursor Org");

    const first = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "reconcile-cursor-1",
      nextAttemptAt: BASE_TIME,
    });
    const second = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "reconcile-cursor-2",
      nextAttemptAt: BASE_TIME + 1,
    });
    const third = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "reconcile-cursor-3",
      nextAttemptAt: BASE_TIME + 2,
    });
    const pending = await insertNotification(ctx, {
      organizationId,
      status: "pending",
      idempotencyKey: "reconcile-cursor-pending",
      nextAttemptAt: BASE_TIME + 3,
    });

    const firstDelivery = await insertDelivery(ctx, {
      organizationId,
      notificationId: first,
      providerMessageId: "re_msg_1",
    });
    const terminalDelivery = await insertDelivery(ctx, {
      organizationId,
      notificationId: second,
      providerMessageId: "re_msg_terminal",
      status: "failed",
      providerStatus: "failed",
      providerStatusUpdatedAt: 10,
    });
    const thirdDelivery = await insertDelivery(ctx, {
      organizationId,
      notificationId: third,
      providerMessageId: "re_msg_3",
      providerStatus: "sent",
      providerStatusUpdatedAt: 5,
    });
    await insertDelivery(ctx, {
      organizationId,
      notificationId: first,
      provider: "inApp",
      providerMessageId: "inapp_1",
    });
    await insertDelivery(ctx, {
      organizationId,
      notificationId: second,
    });
    const pendingDelivery = await insertDelivery(ctx, {
      organizationId,
      notificationId: pending,
      providerMessageId: "re_msg_pending",
    });

    const { adapter, calls } = makeStatusAdapter((emailId) => {
      if (emailId === "re_msg_1" || emailId === "re_msg_3") {
        return { status: "delivered" };
      }
      return { status: "delivered" };
    });

    const firstPage = await ctx.t.run((c) =>
      reconcileProviderNotificationStatuses(
        c,
        { now: BASE_TIME + 1000, limit: 2 },
        { resend: adapter },
      ),
    );
    expect(firstPage).toEqual({
      notificationsScanned: 2,
      checked: 1,
      updated: 1,
      errors: 0,
      truncated: true,
      hasMore: true,
      nextCursor: expect.any(String),
    });
    expect(calls).toEqual(["re_msg_1"]);

    const firstRow = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", firstDelivery),
    );
    expect(firstRow).toMatchObject({
      providerStatus: "delivered",
      providerStatusUpdatedAt: BASE_TIME + 1000,
      status: "sent",
    });
    const terminalRow = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", terminalDelivery),
    );
    expect(terminalRow).toMatchObject({
      providerStatus: "failed",
      providerStatusUpdatedAt: 10,
    });
    const auditsAfterFirst = await ctx.t.run((c) =>
      c.db.query("auditEvents").collect(),
    );
    expect(auditsAfterFirst).toHaveLength(1);
    expect(auditsAfterFirst[0]).toMatchObject({
      action: "notification.providerReconcileTruncated",
      targetType: "notificationBatch",
      targetId: "providerStatuses",
    });
    expect(auditsAfterFirst[0]?.organizationId).toBeUndefined();
    expect(auditsAfterFirst[0]?.details).toContain("truncated=true");

    const secondPage = await ctx.t.run((c) =>
      reconcileProviderNotificationStatuses(
        c,
        {
          now: BASE_TIME + 2000,
          limit: 2,
          cursor: firstPage.nextCursor,
        },
        { resend: adapter },
      ),
    );
    // Delivery-centric paging: page two scans the third delivery plus the
    // inApp delivery for the first notification (2 distinct notifications),
    // and the missing-id/pending deliveries remain for a third page.
    expect(secondPage).toEqual({
      notificationsScanned: 2,
      checked: 1,
      updated: 1,
      errors: 0,
      truncated: true,
      hasMore: true,
      nextCursor: expect.any(String),
    });
    expect(calls).toEqual(["re_msg_1", "re_msg_3"]);
    const thirdRow = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", thirdDelivery),
    );
    expect(thirdRow).toMatchObject({
      providerStatus: "delivered",
      providerStatusUpdatedAt: BASE_TIME + 2000,
    });

    const thirdPage = await ctx.t.run((c) =>
      reconcileProviderNotificationStatuses(
        c,
        {
          now: BASE_TIME + 3000,
          limit: 2,
          cursor: secondPage.nextCursor,
        },
        { resend: adapter },
      ),
    );
    expect(thirdPage).toEqual({
      notificationsScanned: 2,
      checked: 0,
      updated: 0,
      errors: 0,
      truncated: false,
      hasMore: false,
      nextCursor: null,
    });
    expect(calls).toEqual(["re_msg_1", "re_msg_3"]);
    const pendingRow = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", pendingDelivery),
    );
    expect(pendingRow?.providerStatus).toBeUndefined();
    expect(
      await ctx.t.run((c) => c.db.query("auditEvents").collect()),
    ).toHaveLength(2);

    // Terminal stored status must never regress even if the provider reports
    // a later success status when the single-delivery hook is called directly.
    const { adapter: terminalAdapter, calls: terminalCalls } =
      makeStatusAdapter(() => ({ status: "delivered" }));
    const terminalResult = await ctx.t.run((c) =>
      reconcileNotificationDeliveryProviderStatus(
        c,
        { deliveryId: terminalDelivery, now: BASE_TIME + 3000 },
        { resend: terminalAdapter },
      ),
    );
    expect(terminalResult?.updated).toBe(false);
    expect(terminalCalls).toEqual(["re_msg_terminal"]);
    expect(
      await ctx.t.run((c) =>
        c.db.get("notificationDeliveries", terminalDelivery),
      ),
    ).toMatchObject({
      providerStatus: "failed",
      providerStatusUpdatedAt: 10,
    });

    for (const badLimit of [0, 201, 1.5]) {
      await expect(
        ctx.t.run((c) =>
          reconcileProviderNotificationStatuses(c, { limit: badLimit }),
        ),
      ).rejects.toThrow(/limit must be an integer in \[1, 200\]/);
    }
  });

  test("isolates per-delivery provider failures, continues the sweep, and bounds/redacts audit details", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Notify Reconcile Error Org");
    const secret = "super-secret-token-value";
    const message = `Resend failed api_key=${secret} Bearer bearer-secret-123 sk-live-abcdef123456 ${"x".repeat(700)}`;

    const failingNotification = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "reconcile-error-1",
      nextAttemptAt: BASE_TIME,
    });
    const healthyNotification = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "reconcile-error-2",
      nextAttemptAt: BASE_TIME + 1,
    });
    const failingDelivery = await insertDelivery(ctx, {
      organizationId,
      notificationId: failingNotification,
      providerMessageId: "re_msg_bad",
    });
    const healthyDelivery = await insertDelivery(ctx, {
      organizationId,
      notificationId: healthyNotification,
      providerMessageId: "re_msg_ok",
    });

    const { adapter, calls } = makeStatusAdapter((emailId) => {
      if (emailId === "re_msg_bad") {
        throw new Error(message);
      }
      return { status: "delivered" };
    });

    const result = await ctx.t.run((c) =>
      reconcileProviderNotificationStatuses(
        c,
        { now: BASE_TIME + 500, limit: 10 },
        { resend: adapter },
      ),
    );
    expect(result).toEqual({
      notificationsScanned: 2,
      checked: 2,
      updated: 1,
      errors: 1,
      truncated: false,
      hasMore: false,
      nextCursor: null,
    });
    expect(calls).toEqual(["re_msg_bad", "re_msg_ok"]);

    expect(
      await ctx.t.run((c) =>
        c.db.get("notificationDeliveries", failingDelivery),
      ),
    ).toMatchObject({
      status: "sent",
      providerMessageId: "re_msg_bad",
    });
    expect(
      (
        await ctx.t.run((c) =>
          c.db.get("notificationDeliveries", failingDelivery),
        )
      )?.providerStatus,
    ).toBeUndefined();
    expect(
      await ctx.t.run((c) =>
        c.db.get("notificationDeliveries", healthyDelivery),
      ),
    ).toMatchObject({
      providerStatus: "delivered",
      providerStatusUpdatedAt: BASE_TIME + 500,
    });

    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    expect(audits).toHaveLength(1);
    const failureAudit = audits[0];
    expect(failureAudit).toMatchObject({
      organizationId,
      action: "notification.providerReconcileFailed",
      targetType: "notificationDelivery",
      targetId: String(failingDelivery),
    });
    expect(failureAudit?.details).toContain("[redacted]");
    expect(failureAudit?.details).not.toContain(secret);
    expect(failureAudit?.details).not.toContain("bearer-secret-123");
    expect(failureAudit?.details).not.toContain("sk-live-abcdef123456");
    expect(failureAudit?.details?.length).toBeLessThanOrEqual(500);
  });

  test("internal endpoint wrapper scans bounded pages and schedules cursor continuation", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(
      ctx,
      "Notify Reconcile Endpoint Org",
    );
    for (let index = 0; index < 3; index++) {
      const notificationId = await insertNotification(ctx, {
        organizationId,
        idempotencyKey: `reconcile-endpoint-${index}`,
        nextAttemptAt: BASE_TIME + index,
      });
      await insertDelivery(ctx, {
        organizationId,
        notificationId,
        provider: "inApp",
        providerMessageId: `inapp-endpoint-${index}`,
      });
    }

    const first = await ctx.t.mutation(
      internal.notify.queue.reconcileProviderStatuses,
      { now: BASE_TIME + 1000, limit: 1 },
    );
    expect(first).toEqual({
      notificationsScanned: 1,
      checked: 0,
      updated: 0,
      errors: 0,
      truncated: true,
      hasMore: true,
      nextCursor: expect.any(String),
    });

    await flushScheduledFunctions(ctx.t);
    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    // Pages one and two are truncated and schedule the next chunk; page three
    // completes the sweep without another truncation audit.
    expect(
      audits.filter(
        (audit) => audit.action === "notification.providerReconcileTruncated",
      ),
    ).toHaveLength(2);
  });

  test("daily cron wires provider reconciliation off minute 0", async () => {
    const { default: crons } = await import("../convex/crons");
    expect(crons.isCrons).toBe(true);
    const job = crons.crons["reconcile notification provider statuses"];
    expect(job).toMatchObject({
      name: "notify/queue:reconcileProviderStatuses",
      args: [{ limit: 100 }],
      schedule: { type: "daily", hourUTC: 5, minuteUTC: 5 },
    });
  });
});
