import { describe, expect, test } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { ResendComponentAdapter } from "../convex/lib/providers/resend";
import {
  reconcileNotificationDeliveryProviderStatus,
  reconcileProviderNotificationStatuses,
} from "../convex/notify/service";
import { insertNotification, insertOrg } from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
const BASE_TIME = 1_800_000_000_000;

const getDelivery = (ctx: Ctx, id: Id<"notificationDeliveries">) =>
  ctx.t.run((c) => c.db.get("notificationDeliveries", id));

const allAudits = (ctx: Ctx) =>
  ctx.t.run((c) => c.db.query("auditEvents").collect());

const addNotif = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  idempotencyKey: string,
  nextAttemptAt: number,
  status: "pending" | "sent" = "sent",
) =>
  insertNotification(ctx, {
    organizationId,
    status,
    idempotencyKey,
    fireAt: nextAttemptAt,
    nextAttemptAt,
    attempts: status === "sent" ? 1 : 0,
    ...(status === "sent" ? { sentAt: nextAttemptAt } : {}),
  });

const addDeliv = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  notificationId: Id<"notifications">,
  extra: Partial<{
    provider: string;
    status: "sent" | "failed";
    providerMessageId: string;
    providerStatus: string;
    providerStatusUpdatedAt: number;
  }> = {},
) =>
  ctx.t.run((c) =>
    c.db.insert("notificationDeliveries", {
      organizationId,
      notificationId,
      attempt: 1,
      provider: "resend",
      status: "sent",
      ...extra,
    }),
  );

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

function expectSweepPage(
  page: Awaited<ReturnType<typeof reconcileProviderNotificationStatuses>>,
  expected: {
    scanned: number;
    checked: number;
    updated: number;
    errors: number;
    hasMore: boolean;
  },
) {
  expect(page).toEqual({
    notificationsScanned: expected.scanned,
    checked: expected.checked,
    updated: expected.updated,
    errors: expected.errors,
    truncated: expected.hasMore,
    hasMore: expected.hasMore,
    nextCursor: expected.hasMore ? expect.any(String) : null,
  });
}

describe("notify provider-status reconciliation sweep", () => {
  test("bounded pages update non-terminal Resend deliveries, skip terminal/inApp/missing-id/pending rows, and expose cursor", async () => {
    const ctx = await setupUsers();
    const orgId = await insertOrg(ctx.t, "Notify Reconcile Cursor Org");
    const n1 = await addNotif(ctx, orgId, "reconcile-cursor-1", BASE_TIME);
    const n2 = await addNotif(ctx, orgId, "reconcile-cursor-2", BASE_TIME + 1);
    const n3 = await addNotif(ctx, orgId, "reconcile-cursor-3", BASE_TIME + 2);
    const nPending = await addNotif(
      ctx,
      orgId,
      "reconcile-cursor-pending",
      BASE_TIME + 3,
      "pending",
    );

    const d1 = await addDeliv(ctx, orgId, n1, {
      providerMessageId: "re_msg_1",
    });
    const dTerminal = await addDeliv(ctx, orgId, n2, {
      providerMessageId: "re_msg_terminal",
      status: "failed",
      providerStatus: "failed",
      providerStatusUpdatedAt: 10,
    });
    const d3 = await addDeliv(ctx, orgId, n3, {
      providerMessageId: "re_msg_3",
      providerStatus: "sent",
      providerStatusUpdatedAt: 5,
    });
    await addDeliv(ctx, orgId, n1, {
      provider: "inApp",
      providerMessageId: "inapp_1",
    });
    await addDeliv(ctx, orgId, n2);
    const dPending = await addDeliv(ctx, orgId, nPending, {
      providerMessageId: "re_msg_pending",
    });

    const { adapter, calls } = makeStatusAdapter(() => ({
      status: "delivered",
    }));
    const sweep = (now: number, cursor?: string | null) =>
      ctx.t.run((c) =>
        reconcileProviderNotificationStatuses(
          c,
          { now, limit: 2, ...(cursor ? { cursor } : {}) },
          { resend: adapter },
        ),
      );

    const p1 = await sweep(BASE_TIME + 1000);
    expectSweepPage(p1, {
      scanned: 2,
      checked: 1,
      updated: 1,
      errors: 0,
      hasMore: true,
    });
    expect(calls).toEqual(["re_msg_1"]);
    expect(await getDelivery(ctx, d1)).toMatchObject({
      providerStatus: "delivered",
      providerStatusUpdatedAt: BASE_TIME + 1000,
      status: "sent",
    });
    expect(await getDelivery(ctx, dTerminal)).toMatchObject({
      providerStatus: "failed",
      providerStatusUpdatedAt: 10,
    });
    const audits1 = await allAudits(ctx);
    expect(audits1).toHaveLength(1);
    expect(audits1[0]).toMatchObject({
      action: "notification.providerReconcileTruncated",
      targetType: "notificationBatch",
      targetId: "providerStatuses",
    });
    expect(audits1[0]?.organizationId).toBeUndefined();
    expect(audits1[0]?.details).toContain("truncated=true");

    const p2 = await sweep(BASE_TIME + 2000, p1.nextCursor);
    expectSweepPage(p2, {
      scanned: 2,
      checked: 1,
      updated: 1,
      errors: 0,
      hasMore: true,
    });
    expect(calls).toEqual(["re_msg_1", "re_msg_3"]);
    expect(await getDelivery(ctx, d3)).toMatchObject({
      providerStatus: "delivered",
      providerStatusUpdatedAt: BASE_TIME + 2000,
    });

    const p3 = await sweep(BASE_TIME + 3000, p2.nextCursor);
    expectSweepPage(p3, {
      scanned: 2,
      checked: 0,
      updated: 0,
      errors: 0,
      hasMore: false,
    });
    expect(calls).toEqual(["re_msg_1", "re_msg_3"]);
    expect((await getDelivery(ctx, dPending))?.providerStatus).toBeUndefined();
    expect(await allAudits(ctx)).toHaveLength(2);

    const { adapter: termAdapter, calls: termCalls } = makeStatusAdapter(
      () => ({
        status: "delivered",
      }),
    );
    expect(
      await ctx.t.run((c) =>
        reconcileNotificationDeliveryProviderStatus(
          c,
          { deliveryId: dTerminal, now: BASE_TIME + 3000 },
          { resend: termAdapter },
        ),
      ),
    ).toBeNull();
    expect(termCalls).toEqual([]);
    expect(await getDelivery(ctx, dTerminal)).toMatchObject({
      providerStatus: "failed",
      providerStatusUpdatedAt: 10,
    });

    for (const limit of [0, 201, 1.5]) {
      await expect(
        ctx.t.run((c) => reconcileProviderNotificationStatuses(c, { limit })),
      ).rejects.toThrow(/limit must be an integer in \[1, 200\]/);
    }
  });

  test("isolates per-delivery provider failures, continues the sweep, and bounds/redacts audit details", async () => {
    const ctx = await setupUsers();
    const orgId = await insertOrg(ctx.t, "Notify Reconcile Error Org");
    const secret = "super-secret-token-value";
    const msg = `Resend failed api_key=${secret} Bearer bearer-secret-123 sk-live-abcdef123456 ${"x".repeat(700)}`;

    const nFail = await addNotif(ctx, orgId, "reconcile-error-1", BASE_TIME);
    const nOk = await addNotif(ctx, orgId, "reconcile-error-2", BASE_TIME + 1);
    const dFail = await addDeliv(ctx, orgId, nFail, {
      providerMessageId: "re_msg_bad",
    });
    const dOk = await addDeliv(ctx, orgId, nOk, {
      providerMessageId: "re_msg_ok",
    });

    const { adapter, calls } = makeStatusAdapter((emailId) => {
      if (emailId === "re_msg_bad") throw new Error(msg);
      return { status: "delivered" };
    });

    expectSweepPage(
      await ctx.t.run((c) =>
        reconcileProviderNotificationStatuses(
          c,
          { now: BASE_TIME + 500, limit: 10 },
          { resend: adapter },
        ),
      ),
      { scanned: 2, checked: 2, updated: 1, errors: 1, hasMore: false },
    );
    expect(calls).toEqual(["re_msg_bad", "re_msg_ok"]);

    const failedRow = await getDelivery(ctx, dFail);
    expect(failedRow).toMatchObject({
      status: "sent",
      providerMessageId: "re_msg_bad",
    });
    expect(failedRow?.providerStatus).toBeUndefined();
    expect(await getDelivery(ctx, dOk)).toMatchObject({
      providerStatus: "delivered",
      providerStatusUpdatedAt: BASE_TIME + 500,
    });

    const audits = await allAudits(ctx);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      organizationId: orgId,
      action: "notification.providerReconcileFailed",
      targetType: "notificationDelivery",
      targetId: String(dFail),
    });
    expect(audits[0]?.details).toContain("[redacted]");
    expect(audits[0]?.details).not.toContain(secret);
    expect(audits[0]?.details).not.toContain("bearer-secret-123");
    expect(audits[0]?.details).not.toContain("sk-live-abcdef123456");
    expect(audits[0]?.details?.length).toBeLessThanOrEqual(500);
  });

  test("internal endpoint wrapper scans bounded pages and schedules cursor continuation", async () => {
    const ctx = await setupUsers();
    const orgId = await insertOrg(ctx.t, "Notify Reconcile Endpoint Org");
    for (let i = 0; i < 3; i++) {
      const nid = await addNotif(
        ctx,
        orgId,
        `reconcile-endpoint-${i}`,
        BASE_TIME + i,
      );
      await addDeliv(ctx, orgId, nid, {
        provider: "inApp",
        providerMessageId: `inapp-endpoint-${i}`,
      });
    }

    expectSweepPage(
      await ctx.t.mutation(internal.notify.queue.reconcileProviderStatuses, {
        now: BASE_TIME + 1000,
        limit: 1,
      }),
      { scanned: 1, checked: 0, updated: 0, errors: 0, hasMore: true },
    );
    await flushScheduledFunctions(ctx.t);
    expect(
      (await allAudits(ctx)).filter(
        (a) => a.action === "notification.providerReconcileTruncated",
      ),
    ).toHaveLength(2);
  });

  test("daily cron wires provider reconciliation off minute 0", async () => {
    const { default: crons } = await import("../convex/crons");
    expect(crons.isCrons).toBe(true);
    expect(
      crons.crons["reconcile notification provider statuses"],
    ).toMatchObject({
      name: "notify/queue:reconcileProviderStatuses",
      args: [{ limit: 100 }],
      schedule: { type: "daily", hourUTC: 5, minuteUTC: 5 },
    });
  });
});
