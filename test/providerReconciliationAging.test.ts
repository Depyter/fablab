import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import type { ResendComponentAdapter } from "../convex/lib/providers/resend";
import { reconcileProviderNotificationStatuses } from "../convex/notify/service";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
const DAY = 86_400_000;
const PARKED_AT = Number.MAX_SAFE_INTEGER;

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
    idempotencyKey: string;
    sentAt: number;
  },
): Promise<Id<"notifications">> {
  return await ctx.t.run((c) =>
    c.db.insert("notifications", {
      organizationId: args.organizationId,
      recipientProfileId: ctx.makerId,
      channel: "email",
      templateKey: "booking.created",
      eventType: "booking.created",
      subject: "Aging fixture",
      body: "Body",
      payload: JSON.stringify({}),
      status: "sent",
      idempotencyKey: args.idempotencyKey,
      fireAt: args.sentAt,
      nextAttemptAt: args.sentAt,
      attempts: 1,
      sentAt: args.sentAt,
    }),
  );
}

async function insertDelivery(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    notificationId: Id<"notifications">;
    providerMessageId: string;
    providerStatus?: string;
    providerStatusUpdatedAt?: number;
    nextProviderReconcileAt?: number;
    providerReconcileMisses?: number;
    providerReconcileDone?: boolean;
  },
): Promise<Id<"notificationDeliveries">> {
  return await ctx.t.run((c) =>
    c.db.insert("notificationDeliveries", {
      organizationId: args.organizationId,
      notificationId: args.notificationId,
      attempt: 1,
      provider: "resend",
      status: "sent",
      providerMessageId: args.providerMessageId,
      ...(args.providerStatus !== undefined
        ? { providerStatus: args.providerStatus }
        : {}),
      ...(args.providerStatusUpdatedAt !== undefined
        ? { providerStatusUpdatedAt: args.providerStatusUpdatedAt }
        : {}),
      ...(args.nextProviderReconcileAt !== undefined
        ? { nextProviderReconcileAt: args.nextProviderReconcileAt }
        : {}),
      ...(args.providerReconcileMisses !== undefined
        ? { providerReconcileMisses: args.providerReconcileMisses }
        : {}),
      ...(args.providerReconcileDone !== undefined
        ? { providerReconcileDone: args.providerReconcileDone }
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

async function getDelivery(ctx: Ctx, deliveryId: Id<"notificationDeliveries">) {
  return await ctx.t.run((c) => c.db.get("notificationDeliveries", deliveryId));
}

/** Floored creation time (convex-test timestamps can be fractional). */
async function creationTimeOf(
  ctx: Ctx,
  deliveryId: Id<"notificationDeliveries">,
): Promise<number> {
  const row = await getDelivery(ctx, deliveryId);
  if (!row) throw new Error("delivery missing");
  return Math.floor(row._creationTime);
}

async function sweep(
  ctx: Ctx,
  now: number,
  adapter: ResendComponentAdapter,
  args: { limit?: number; cursor?: string | null } = {},
) {
  return await ctx.t.run((c) =>
    reconcileProviderNotificationStatuses(
      c,
      { now, ...args },
      { resend: adapter },
    ),
  );
}

async function failureAudits(ctx: Ctx) {
  const rows = await ctx.t.run((c) => c.db.query("auditEvents").collect());
  return rows.filter(
    (row) => row.action === "notification.providerReconcileFailed",
  );
}

describe("provider reconciliation aging", () => {
  test("null provider record: bounded calls (<=3) with 1d/7d backoff, then done", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Aging Null Org");
    const notificationId = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "aging-null-1",
      sentAt: Date.now(),
    });
    const deliveryId = await insertDelivery(ctx, {
      organizationId,
      notificationId,
      providerMessageId: "re_null_1",
    });
    const created = await creationTimeOf(ctx, deliveryId);
    const { adapter, calls } = makeStatusAdapter(() => null);

    const day0 = await sweep(ctx, created, adapter, { limit: 10 });
    expect(day0).toMatchObject({ checked: 1, updated: 0, errors: 0 });
    expect(calls).toEqual(["re_null_1"]);
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerReconcileMisses: 1,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + DAY,
    });

    // Backed off: a same-day re-sweep must not call the provider again.
    expect(await sweep(ctx, created, adapter, { limit: 10 })).toMatchObject({
      checked: 0,
    });
    expect(calls).toHaveLength(1);

    expect(
      await sweep(ctx, created + DAY, adapter, { limit: 10 }),
    ).toMatchObject({
      checked: 1,
    });
    expect(calls).toHaveLength(2);
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerReconcileMisses: 2,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + DAY + 7 * DAY,
    });

    expect(
      await sweep(ctx, created + 2 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({ checked: 0 });
    expect(calls).toHaveLength(2);

    expect(
      await sweep(ctx, created + 8 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({
      checked: 1,
    });
    expect(calls).toHaveLength(3);
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerReconcileMisses: 3,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });

    // Done rows are never polled again, however far time advances.
    expect(
      await sweep(ctx, created + 38 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({ checked: 0 });
    expect(
      await sweep(ctx, created + 180 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({ checked: 0 });
    expect(calls).toHaveLength(3);
    expect(await failureAudits(ctx)).toHaveLength(0);
  });

  test("equal delivered status: misses/backoff accumulate, then done after the cutoff", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Aging Equal Org");
    const notificationId = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "aging-equal-1",
      sentAt: Date.now(),
    });
    const deliveryId = await insertDelivery(ctx, {
      organizationId,
      notificationId,
      providerMessageId: "re_equal_1",
      providerStatus: "delivered",
      providerStatusUpdatedAt: 123,
    });
    const created = await creationTimeOf(ctx, deliveryId);
    const { adapter, calls } = makeStatusAdapter(() => ({
      status: "delivered",
    }));

    expect(await sweep(ctx, created, adapter, { limit: 10 })).toMatchObject({
      checked: 1,
      updated: 0,
      errors: 0,
    });
    // Equal status is a miss: stored status/timestamp are untouched.
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerStatus: "delivered",
      providerStatusUpdatedAt: 123,
      providerReconcileMisses: 1,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + DAY,
    });

    expect(
      await sweep(ctx, created + DAY, adapter, { limit: 10 }),
    ).toMatchObject({
      checked: 1,
      updated: 0,
    });
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerReconcileMisses: 2,
      nextProviderReconcileAt: created + DAY + 7 * DAY,
    });

    expect(
      await sweep(ctx, created + 8 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({
      checked: 1,
      updated: 0,
    });
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerReconcileMisses: 3,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });
    expect(calls).toEqual(["re_equal_1", "re_equal_1", "re_equal_1"]);

    expect(
      await sweep(ctx, created + 100 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({ checked: 0 });
    expect(calls).toHaveLength(3);
  });

  test("erroring provider: bounded calls and at most first-failure + done-transition audits", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Aging Error Org");
    const notificationId = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "aging-error-1",
      sentAt: Date.now(),
    });
    const deliveryId = await insertDelivery(ctx, {
      organizationId,
      notificationId,
      providerMessageId: "re_error_1",
    });
    const created = await creationTimeOf(ctx, deliveryId);
    const { adapter, calls } = makeStatusAdapter(() => {
      throw new Error("provider down");
    });

    expect(await sweep(ctx, created, adapter, { limit: 10 })).toMatchObject({
      checked: 1,
      updated: 0,
      errors: 1,
    });
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerReconcileMisses: 1,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + DAY,
    });
    expect(await failureAudits(ctx)).toHaveLength(1);
    expect((await failureAudits(ctx))[0]?.details).toContain(
      "providerStatus reconciliation failed: provider down",
    );

    // Backed off: no call, no error, and crucially no fresh audit.
    expect(await sweep(ctx, created, adapter, { limit: 10 })).toMatchObject({
      checked: 0,
      errors: 0,
    });
    expect(calls).toHaveLength(1);
    expect(await failureAudits(ctx)).toHaveLength(1);

    expect(
      await sweep(ctx, created + DAY, adapter, { limit: 10 }),
    ).toMatchObject({
      checked: 1,
      errors: 1,
    });
    expect(calls).toHaveLength(2);
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerReconcileMisses: 2,
      nextProviderReconcileAt: created + DAY + 7 * DAY,
    });
    // Second consecutive failure is not a transition: still one audit.
    expect(await failureAudits(ctx)).toHaveLength(1);

    expect(
      await sweep(ctx, created + 8 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({
      checked: 1,
      errors: 1,
    });
    expect(calls).toHaveLength(3);
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerReconcileMisses: 3,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });
    // Done transition audits once; total stays bounded at 2.
    expect(await failureAudits(ctx)).toHaveLength(2);

    expect(
      await sweep(ctx, created + 90 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({ checked: 0, errors: 0 });
    expect(calls).toHaveLength(3);
    expect(await failureAudits(ctx)).toHaveLength(2);
  });

  test("advancing delivered -> complained still works before the cutoff and resets misses", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Aging Advance Org");
    const notificationId = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "aging-advance-1",
      sentAt: Date.now(),
    });
    const deliveryId = await insertDelivery(ctx, {
      organizationId,
      notificationId,
      providerMessageId: "re_advance_1",
      providerStatus: "sent",
      providerStatusUpdatedAt: 7,
    });
    const created = await creationTimeOf(ctx, deliveryId);
    let current: unknown = { status: "delivered" };
    const { adapter, calls } = makeStatusAdapter(() => current);

    expect(await sweep(ctx, created, adapter, { limit: 10 })).toMatchObject({
      checked: 1,
      updated: 1,
    });
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerStatus: "delivered",
      providerStatusUpdatedAt: created,
      providerReconcileMisses: 0,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + 7 * DAY,
    });

    // Non-terminal advance rechecks in 7 days, not sooner.
    expect(
      await sweep(ctx, created + DAY, adapter, { limit: 10 }),
    ).toMatchObject({ checked: 0 });
    expect(calls).toHaveLength(1);

    // The provider reports complaints as a flag on the raw status, which
    // normalization maps to the ranked "complained" status.
    current = { status: "delivered", complained: true };
    expect(
      await sweep(ctx, created + 7 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({
      checked: 1,
      updated: 1,
    });
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerStatus: "complained",
      providerStatusUpdatedAt: created + 7 * DAY,
      providerReconcileMisses: 0,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + 14 * DAY,
    });

    // After the advance, equal complained statuses age out in 1d/7d/done.
    expect(
      await sweep(ctx, created + 14 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({
      checked: 1,
      updated: 0,
    });
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerReconcileMisses: 1,
      nextProviderReconcileAt: created + 15 * DAY,
    });
    expect(
      await sweep(ctx, created + 15 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({
      checked: 1,
      updated: 0,
    });
    expect(
      await sweep(ctx, created + 22 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({
      checked: 1,
      updated: 0,
    });
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerStatus: "complained",
      providerReconcileMisses: 3,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });
    expect(
      await sweep(ctx, created + 60 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({ checked: 0 });
    expect(calls).toHaveLength(5);
  });

  test("advancing to a terminal status marks the row done immediately", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Aging Terminal Org");
    const notificationId = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "aging-terminal-1",
      sentAt: Date.now(),
    });
    const deliveryId = await insertDelivery(ctx, {
      organizationId,
      notificationId,
      providerMessageId: "re_terminal_1",
    });
    const created = await creationTimeOf(ctx, deliveryId);
    const { adapter, calls } = makeStatusAdapter(() => ({ status: "bounced" }));

    expect(await sweep(ctx, created, adapter, { limit: 10 })).toMatchObject({
      checked: 1,
      updated: 1,
    });
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      status: "failed",
      error: "Email bounced",
      providerStatus: "bounced",
      providerReconcileMisses: 0,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });
    expect(
      await sweep(ctx, created + 30 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({ checked: 0 });
    expect(calls).toEqual(["re_terminal_1"]);
  });

  test("age cutoff: a delivery older than 90d is done on its next miss even with misses left", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Aging Age Org");
    const notificationId = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "aging-age-1",
      sentAt: Date.now(),
    });
    const deliveryId = await insertDelivery(ctx, {
      organizationId,
      notificationId,
      providerMessageId: "re_age_1",
    });
    const created = await creationTimeOf(ctx, deliveryId);
    const { adapter, calls } = makeStatusAdapter(() => null);

    // Exactly 90d old: not yet over the cutoff, normal 1d backoff.
    expect(
      await sweep(ctx, created + 90 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({
      checked: 1,
    });
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerReconcileMisses: 1,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + 91 * DAY,
    });

    // Over 90d: this miss marks done despite misses (2) being below 3.
    expect(
      await sweep(ctx, created + 91 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({
      checked: 1,
    });
    expect(await getDelivery(ctx, deliveryId)).toMatchObject({
      providerReconcileMisses: 2,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });
    expect(
      await sweep(ctx, created + 200 * DAY, adapter, { limit: 10 }),
    ).toMatchObject({ checked: 0 });
    expect(calls).toHaveLength(2);
  });

  test("non-sent parent notifications age deliveries out of the due head so they cannot starve valid rows", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Aging Parent Org");
    const approxNow = Date.now();
    const pendingNotificationId = await ctx.t.run((c) =>
      c.db.insert("notifications", {
        organizationId,
        recipientProfileId: ctx.makerId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        subject: "Pending fixture",
        body: "Body",
        payload: JSON.stringify({}),
        status: "pending",
        idempotencyKey: "aging-non-sent-parent",
        fireAt: approxNow,
        nextAttemptAt: approxNow,
        attempts: 0,
      }),
    );
    const sentNotificationId = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "aging-sent-parent",
      sentAt: approxNow,
    });
    const nonSentDelivery = await insertDelivery(ctx, {
      organizationId,
      notificationId: pendingNotificationId,
      providerMessageId: "re_non_sent_parent",
      providerStatus: "sent",
      nextProviderReconcileAt: 1,
    });
    const validDelivery = await insertDelivery(ctx, {
      organizationId,
      notificationId: sentNotificationId,
      providerMessageId: "re_valid_parent",
      providerStatus: "sent",
      nextProviderReconcileAt: 2,
    });
    const created = await creationTimeOf(ctx, nonSentDelivery);
    const { adapter, calls } = makeStatusAdapter(() => ({
      status: "delivered",
    }));

    // Limit 1: the non-sent-parent delivery is at the due head. It is aged
    // (1d backoff) instead of polling the provider or blocking page two.
    const firstPage = await sweep(ctx, created, adapter, { limit: 1 });
    expect(firstPage).toMatchObject({
      checked: 0,
      updated: 0,
      errors: 0,
      hasMore: true,
    });
    expect(calls).toEqual([]);
    expect(await getDelivery(ctx, nonSentDelivery)).toMatchObject({
      providerReconcileMisses: 1,
      providerReconcileDone: false,
      nextProviderReconcileAt: created + DAY,
    });

    // Same sweep time: the backed-off non-sent row no longer occupies the due
    // head, so the valid sent-parent delivery is reached.
    const secondPage = await sweep(ctx, created, adapter, { limit: 1 });
    expect(secondPage).toMatchObject({
      checked: 1,
      updated: 1,
      errors: 0,
    });
    expect(calls).toEqual(["re_valid_parent"]);
    expect(await getDelivery(ctx, validDelivery)).toMatchObject({
      providerStatus: "delivered",
      providerReconcileMisses: 0,
    });
  });

  test("fresh rows are reached ahead of aged due rows and behind no done/future rows", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Aging Fresh Org");
    const approxNow = Date.now();

    const freshNotification = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "aging-fresh-1",
      sentAt: approxNow,
    });
    const agedDueNotification = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "aging-fresh-aged",
      sentAt: approxNow,
    });
    const futureNotification = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "aging-fresh-future",
      sentAt: approxNow,
    });
    const doneNotification = await insertNotification(ctx, {
      organizationId,
      idempotencyKey: "aging-fresh-done",
      sentAt: approxNow,
    });

    // Fresh: legacy undefined next (due, sorts first). Aged-due: numeric
    // past next with 2 misses. Future: backed off 30d. Done: parked.
    const freshDelivery = await insertDelivery(ctx, {
      organizationId,
      notificationId: freshNotification,
      providerMessageId: "re_fresh",
      providerStatus: "sent",
    });
    const agedDelivery = await insertDelivery(ctx, {
      organizationId,
      notificationId: agedDueNotification,
      providerMessageId: "re_aged_due",
      providerStatus: "delivered",
      providerReconcileMisses: 2,
      nextProviderReconcileAt: 1,
    });
    await insertDelivery(ctx, {
      organizationId,
      notificationId: futureNotification,
      providerMessageId: "re_future",
      providerStatus: "delivered",
      providerReconcileMisses: 1,
      nextProviderReconcileAt: approxNow + 30 * DAY,
    });
    await insertDelivery(ctx, {
      organizationId,
      notificationId: doneNotification,
      providerMessageId: "re_done",
      providerStatus: "delivered",
      providerReconcileMisses: 3,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });
    const created = await creationTimeOf(ctx, freshDelivery);
    const { adapter, calls } = makeStatusAdapter(() => ({
      status: "delivered",
    }));

    // Limit 1: the fresh (undefined-next) row is reached first, ahead of
    // the aged due row, and done/future rows consume no slots.
    const firstPage = await sweep(ctx, created, adapter, { limit: 1 });
    expect(firstPage).toMatchObject({
      notificationsScanned: 1,
      checked: 1,
      updated: 1,
      hasMore: true,
    });
    expect(calls).toEqual(["re_fresh"]);
    expect(await getDelivery(ctx, freshDelivery)).toMatchObject({
      providerStatus: "delivered",
      providerReconcileMisses: 0,
      nextProviderReconcileAt: created + 7 * DAY,
    });

    const secondPage = await sweep(ctx, created, adapter, {
      limit: 1,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage).toMatchObject({
      notificationsScanned: 1,
      checked: 1,
      updated: 0,
      hasMore: false,
      nextCursor: null,
    });
    expect(calls).toEqual(["re_fresh", "re_aged_due"]);
    // Aged row's third miss marks it done.
    expect(await getDelivery(ctx, agedDelivery)).toMatchObject({
      providerReconcileMisses: 3,
      providerReconcileDone: true,
      nextProviderReconcileAt: PARKED_AT,
    });

    // At +30d the future row and the fresh row (recheck at +7d) are due;
    // the done rows are still never called.
    const later = await sweep(ctx, created + 30 * DAY, adapter, { limit: 10 });
    expect(later).toMatchObject({ checked: 2, updated: 0, errors: 0 });
    expect(calls.slice(2)).toEqual(["re_fresh", "re_future"]);
    expect(calls).not.toContain("re_done");
  });
});
