import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type { ResendComponentAdapter } from "../convex/lib/providers/resend";
import { reconcileProviderNotificationStatuses } from "../convex/notify/service";
import { DAY_MS, insertNotification, insertOrg } from "./fixtures";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
const PARKED_AT = Number.MAX_SAFE_INTEGER;
type DeliveryArgs = {
  organizationId: Id<"organizations">;
  notificationId: Id<"notifications">;
  providerMessageId: string;
  providerStatus?: string;
  providerStatusUpdatedAt?: number;
  nextProviderReconcileAt?: number;
  providerReconcileMisses?: number;
  providerReconcileDone?: boolean;
};

const insertSent = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  idempotencyKey: string,
  sentAt = Date.now(),
) =>
  insertNotification(ctx, {
    organizationId,
    idempotencyKey,
    status: "sent",
    subject: "Aging fixture",
    fireAt: sentAt,
    sentAt,
  });

const insertDelivery = (ctx: Ctx, args: DeliveryArgs) =>
  ctx.t.run((c) =>
    c.db.insert("notificationDeliveries", {
      attempt: 1,
      provider: "resend",
      status: "sent",
      ...args,
    }),
  );

const getDelivery = (ctx: Ctx, id: Id<"notificationDeliveries">) =>
  ctx.t.run((c) => c.db.get("notificationDeliveries", id));

async function creationTimeOf(ctx: Ctx, id: Id<"notificationDeliveries">) {
  const row = await getDelivery(ctx, id);
  if (!row) throw new Error("delivery missing");
  return Math.floor(row._creationTime);
}

async function setupAging(
  ctx: Ctx,
  orgName: string,
  key: string,
  delivery: Omit<DeliveryArgs, "organizationId" | "notificationId">,
) {
  const organizationId = await insertOrg(ctx, orgName);
  const notificationId = await insertSent(ctx, organizationId, key);
  const deliveryId = await insertDelivery(ctx, {
    organizationId,
    notificationId,
    ...delivery,
  });
  return {
    organizationId,
    deliveryId,
    created: await creationTimeOf(ctx, deliveryId),
  };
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

const sweep = (
  ctx: Ctx,
  now: number,
  adapter: ResendComponentAdapter,
  args: { limit?: number; cursor?: string | null } = {},
) =>
  ctx.t.run((c) =>
    reconcileProviderNotificationStatuses(
      c,
      { now, limit: 10, ...args },
      { resend: adapter },
    ),
  );

const expectSweep = async (
  ctx: Ctx,
  now: number,
  adapter: ResendComponentAdapter,
  expected: Record<string, unknown>,
  args: { limit?: number; cursor?: string | null } = {},
) => {
  const res = await sweep(ctx, now, adapter, args);
  expect(res).toMatchObject(expected);
  return res;
};

const expectState = async (
  ctx: Ctx,
  deliveryId: Id<"notificationDeliveries">,
  expected: Partial<Doc<"notificationDeliveries">>,
) => expect(await getDelivery(ctx, deliveryId)).toMatchObject(expected);

const failureAudits = async (ctx: Ctx) =>
  (await ctx.t.run((c) => c.db.query("auditEvents").collect())).filter(
    (row) => row.action === "notification.providerReconcileFailed",
  );

describe("provider reconciliation aging", () => {
  test("null provider record: bounded calls (<=3) with 1d/7d backoff, then done", async () => {
    const ctx = await setupUsers();
    const { deliveryId, created } = await setupAging(
      ctx,
      "Aging Null Org",
      "aging-null-1",
      {
        providerMessageId: "re_null_1",
      },
    );
    const { adapter, calls } = makeStatusAdapter(() => null);

    await expectSweep(ctx, created, adapter, {
      checked: 1,
      updated: 0,
      errors: 0,
    });
    expect(calls).toEqual(["re_null_1"]);
    await expectState(ctx, deliveryId, {
      providerReconcileMisses: 1,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + DAY_MS,
    });

    await expectSweep(ctx, created, adapter, { checked: 0 });
    expect(calls).toHaveLength(1);

    await expectSweep(ctx, created + DAY_MS, adapter, { checked: 1 });
    expect(calls).toHaveLength(2);
    await expectState(ctx, deliveryId, {
      providerReconcileMisses: 2,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + 8 * DAY_MS,
    });

    await expectSweep(ctx, created + 2 * DAY_MS, adapter, { checked: 0 });
    expect(calls).toHaveLength(2);

    await expectSweep(ctx, created + 8 * DAY_MS, adapter, { checked: 1 });
    expect(calls).toHaveLength(3);
    await expectState(ctx, deliveryId, {
      providerReconcileMisses: 3,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });

    for (const d of [38, 180]) {
      await expectSweep(ctx, created + d * DAY_MS, adapter, { checked: 0 });
    }
    expect(calls).toHaveLength(3);
    expect(await failureAudits(ctx)).toHaveLength(0);
  });

  test("equal delivered status: misses/backoff accumulate, then done after the cutoff", async () => {
    const ctx = await setupUsers();
    const { deliveryId, created } = await setupAging(
      ctx,
      "Aging Equal Org",
      "aging-equal-1",
      {
        providerMessageId: "re_equal_1",
        providerStatus: "delivered",
        providerStatusUpdatedAt: 123,
      },
    );
    const { adapter, calls } = makeStatusAdapter(() => ({
      status: "delivered",
    }));

    await expectSweep(ctx, created, adapter, {
      checked: 1,
      updated: 0,
      errors: 0,
    });
    await expectState(ctx, deliveryId, {
      providerStatus: "delivered",
      providerStatusUpdatedAt: 123,
      providerReconcileMisses: 1,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + DAY_MS,
    });

    await expectSweep(ctx, created + DAY_MS, adapter, {
      checked: 1,
      updated: 0,
    });
    await expectState(ctx, deliveryId, {
      providerReconcileMisses: 2,
      nextProviderReconcileAt: created + 8 * DAY_MS,
    });

    await expectSweep(ctx, created + 8 * DAY_MS, adapter, {
      checked: 1,
      updated: 0,
    });
    await expectState(ctx, deliveryId, {
      providerReconcileMisses: 3,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });
    expect(calls).toEqual(["re_equal_1", "re_equal_1", "re_equal_1"]);

    await expectSweep(ctx, created + 100 * DAY_MS, adapter, { checked: 0 });
    expect(calls).toHaveLength(3);
  });

  test("erroring provider: bounded calls and at most first-failure + done-transition audits", async () => {
    const ctx = await setupUsers();
    const { deliveryId, created } = await setupAging(
      ctx,
      "Aging Error Org",
      "aging-error-1",
      {
        providerMessageId: "re_error_1",
      },
    );
    const { adapter, calls } = makeStatusAdapter(() => {
      throw new Error("provider down");
    });

    await expectSweep(ctx, created, adapter, {
      checked: 1,
      updated: 0,
      errors: 1,
    });
    await expectState(ctx, deliveryId, {
      providerReconcileMisses: 1,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + DAY_MS,
    });
    const audits = await failureAudits(ctx);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toContain(
      "providerStatus reconciliation failed: provider down",
    );

    await expectSweep(ctx, created, adapter, { checked: 0, errors: 0 });
    expect(calls).toHaveLength(1);
    expect(await failureAudits(ctx)).toHaveLength(1);

    await expectSweep(ctx, created + DAY_MS, adapter, {
      checked: 1,
      errors: 1,
    });
    expect(calls).toHaveLength(2);
    await expectState(ctx, deliveryId, {
      providerReconcileMisses: 2,
      nextProviderReconcileAt: created + 8 * DAY_MS,
    });
    expect(await failureAudits(ctx)).toHaveLength(1);

    await expectSweep(ctx, created + 8 * DAY_MS, adapter, {
      checked: 1,
      errors: 1,
    });
    expect(calls).toHaveLength(3);
    await expectState(ctx, deliveryId, {
      providerReconcileMisses: 3,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });
    expect(await failureAudits(ctx)).toHaveLength(2);

    await expectSweep(ctx, created + 90 * DAY_MS, adapter, {
      checked: 0,
      errors: 0,
    });
    expect(calls).toHaveLength(3);
    expect(await failureAudits(ctx)).toHaveLength(2);
  });

  test("advancing delivered -> complained still works before the cutoff and resets misses", async () => {
    const ctx = await setupUsers();
    const { deliveryId, created } = await setupAging(
      ctx,
      "Aging Advance Org",
      "aging-advance-1",
      {
        providerMessageId: "re_advance_1",
        providerStatus: "sent",
        providerStatusUpdatedAt: 7,
      },
    );
    let current: unknown = { status: "delivered" };
    const { adapter, calls } = makeStatusAdapter(() => current);

    await expectSweep(ctx, created, adapter, { checked: 1, updated: 1 });
    await expectState(ctx, deliveryId, {
      providerStatus: "delivered",
      providerStatusUpdatedAt: created,
      providerReconcileMisses: 0,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + 7 * DAY_MS,
    });

    await expectSweep(ctx, created + DAY_MS, adapter, { checked: 0 });
    expect(calls).toHaveLength(1);

    current = { status: "delivered", complained: true };
    await expectSweep(ctx, created + 7 * DAY_MS, adapter, {
      checked: 1,
      updated: 1,
    });
    await expectState(ctx, deliveryId, {
      providerStatus: "complained",
      providerStatusUpdatedAt: created + 7 * DAY_MS,
      providerReconcileMisses: 0,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + 14 * DAY_MS,
    });

    await expectSweep(ctx, created + 14 * DAY_MS, adapter, {
      checked: 1,
      updated: 0,
    });
    await expectState(ctx, deliveryId, {
      providerReconcileMisses: 1,
      nextProviderReconcileAt: created + 15 * DAY_MS,
    });
    await expectSweep(ctx, created + 15 * DAY_MS, adapter, {
      checked: 1,
      updated: 0,
    });
    await expectSweep(ctx, created + 22 * DAY_MS, adapter, {
      checked: 1,
      updated: 0,
    });
    await expectState(ctx, deliveryId, {
      providerStatus: "complained",
      providerReconcileMisses: 3,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });
    await expectSweep(ctx, created + 60 * DAY_MS, adapter, { checked: 0 });
    expect(calls).toHaveLength(5);
  });

  test("advancing to a terminal status marks the row done immediately", async () => {
    const ctx = await setupUsers();
    const { deliveryId, created } = await setupAging(
      ctx,
      "Aging Terminal Org",
      "aging-terminal-1",
      {
        providerMessageId: "re_terminal_1",
      },
    );
    const { adapter, calls } = makeStatusAdapter(() => ({ status: "bounced" }));

    await expectSweep(ctx, created, adapter, { checked: 1, updated: 1 });
    await expectState(ctx, deliveryId, {
      status: "failed",
      error: "Email bounced",
      providerStatus: "bounced",
      providerReconcileMisses: 0,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });
    await expectSweep(ctx, created + 30 * DAY_MS, adapter, { checked: 0 });
    expect(calls).toEqual(["re_terminal_1"]);
  });

  test("age cutoff: a delivery older than 90d is done on its next miss even with misses left", async () => {
    const ctx = await setupUsers();
    const { deliveryId, created } = await setupAging(
      ctx,
      "Aging Age Org",
      "aging-age-1",
      {
        providerMessageId: "re_age_1",
      },
    );
    const { adapter, calls } = makeStatusAdapter(() => null);

    await expectSweep(ctx, created + 90 * DAY_MS, adapter, { checked: 1 });
    await expectState(ctx, deliveryId, {
      providerReconcileMisses: 1,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + 91 * DAY_MS,
    });

    await expectSweep(ctx, created + 91 * DAY_MS, adapter, { checked: 1 });
    await expectState(ctx, deliveryId, {
      providerReconcileMisses: 2,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });
    await expectSweep(ctx, created + 200 * DAY_MS, adapter, { checked: 0 });
    expect(calls).toHaveLength(2);
  });

  test("non-sent parent notifications age deliveries out of the due head so they cannot starve valid rows", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Aging Parent Org");
    const approxNow = Date.now();
    const pendingId = await insertNotification(ctx, {
      organizationId,
      subject: "Pending fixture",
      idempotencyKey: "aging-non-sent-parent",
      fireAt: approxNow,
    });
    const sentId = await insertSent(
      ctx,
      organizationId,
      "aging-sent-parent",
      approxNow,
    );
    const nonSent = await insertDelivery(ctx, {
      organizationId,
      notificationId: pendingId,
      providerMessageId: "re_non_sent_parent",
      providerStatus: "sent",
      nextProviderReconcileAt: 1,
    });
    const valid = await insertDelivery(ctx, {
      organizationId,
      notificationId: sentId,
      providerMessageId: "re_valid_parent",
      providerStatus: "sent",
      nextProviderReconcileAt: 2,
    });
    const created = await creationTimeOf(ctx, nonSent);
    const { adapter, calls } = makeStatusAdapter(() => ({
      status: "delivered",
    }));

    await expectSweep(
      ctx,
      created,
      adapter,
      { checked: 0, updated: 0, errors: 0, hasMore: true },
      { limit: 1 },
    );
    expect(calls).toEqual([]);
    await expectState(ctx, nonSent, {
      providerReconcileMisses: 1,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + DAY_MS,
    });

    await expectSweep(
      ctx,
      created,
      adapter,
      { checked: 1, updated: 1, errors: 0 },
      { limit: 1 },
    );
    expect(calls).toEqual(["re_valid_parent"]);
    await expectState(ctx, valid, {
      providerStatus: "delivered",
      providerReconcileMisses: 0,
    });
  });

  test("fresh rows are reached ahead of aged due rows and behind no done/future rows", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Aging Fresh Org");
    const approxNow = Date.now();
    const seed = async (
      key: string,
      delivery: Omit<DeliveryArgs, "organizationId" | "notificationId">,
    ) => {
      const notificationId = await insertSent(
        ctx,
        organizationId,
        key,
        approxNow,
      );
      return await insertDelivery(ctx, {
        organizationId,
        notificationId,
        ...delivery,
      });
    };

    const fresh = await seed("aging-fresh-1", {
      providerMessageId: "re_fresh",
      providerStatus: "sent",
    });
    const aged = await seed("aging-fresh-aged", {
      providerMessageId: "re_aged_due",
      providerStatus: "delivered",
      providerReconcileMisses: 2,
      nextProviderReconcileAt: 1,
    });
    await seed("aging-fresh-future", {
      providerMessageId: "re_future",
      providerStatus: "delivered",
      providerReconcileMisses: 1,
      nextProviderReconcileAt: approxNow + 30 * DAY_MS,
    });
    await seed("aging-fresh-done", {
      providerMessageId: "re_done",
      providerStatus: "delivered",
      providerReconcileMisses: 3,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });

    const created = await creationTimeOf(ctx, fresh);
    const { adapter, calls } = makeStatusAdapter(() => ({
      status: "delivered",
    }));

    const firstPage = await expectSweep(
      ctx,
      created,
      adapter,
      { notificationsScanned: 1, checked: 1, updated: 1, hasMore: true },
      { limit: 1 },
    );
    expect(calls).toEqual(["re_fresh"]);
    await expectState(ctx, fresh, {
      providerStatus: "delivered",
      providerReconcileMisses: 0,
      nextProviderReconcileAt: created + 7 * DAY_MS,
    });

    await expectSweep(
      ctx,
      created,
      adapter,
      {
        notificationsScanned: 1,
        checked: 1,
        updated: 0,
        hasMore: false,
        nextCursor: null,
      },
      { limit: 1, cursor: firstPage.nextCursor },
    );
    expect(calls).toEqual(["re_fresh", "re_aged_due"]);
    await expectState(ctx, aged, {
      providerReconcileMisses: 3,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });

    await expectSweep(ctx, created + 30 * DAY_MS, adapter, {
      checked: 2,
      updated: 0,
      errors: 0,
    });
    expect(calls.slice(2)).toEqual(["re_fresh", "re_future"]);
    expect(calls).not.toContain("re_done");
  });
});
