import { afterEach, describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { setWebhookDeliveryEgressForTests } from "../convex/webhooks/service/delivery";
import { enqueueWebhookDeliveriesForEvent } from "../convex/webhooks/service/endpoints";
import {
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
} from "../shared/webhook";
import {
  flushScheduledFunctions,
  installDeterministicWebhookEgressForTests,
  setupUsers,
} from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const SECRET = "revision-secret-0123456789abcdef";
const URL_V1 = "https://example.org/revision-v1";
const URL_V2 = "https://example.org/revision-v2";

interface CapturedFetch {
  url: string;
  body: string;
  headers: Headers;
}

async function createFixture(
  ctx: Ctx,
  name: string,
): Promise<{
  organizationId: Id<"organizations">;
  endpointId: Id<"webhookEndpoints">;
}> {
  const organizationId = await ctx.t.run(async (c) => {
    const orgId = await c.db.insert("organizations", {
      name,
      slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    });
    await c.db.insert("memberships", {
      organizationId: orgId,
      userProfileId: ctx.makerId,
      role: "owner",
      status: "active",
    });
    return orgId;
  });
  const endpoint = await ctx.tMaker.mutation(
    api.webhooks.endpoints.createWebhookEndpoint,
    {
      organizationId,
      url: URL_V1,
      events: ["booking.created"],
      secret: SECRET,
    },
  );
  return { organizationId, endpointId: endpoint.endpointId };
}

async function seedPending(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    endpointId: Id<"webhookEndpoints">;
    prefix: string;
    count: number;
    now: number;
    // Omit entirely to seed legacy rows with no revision field.
    revision?: number;
  },
): Promise<Array<Id<"webhookDeliveries">>> {
  return await ctx.t.run(async (c) => {
    const ids: Array<Id<"webhookDeliveries">> = [];
    for (let i = 0; i < args.count; i++) {
      ids.push(
        await c.db.insert("webhookDeliveries", {
          organizationId: args.organizationId,
          endpointId: args.endpointId,
          eventId: `${args.prefix}${i}`,
          eventType: "booking.created",
          payload: JSON.stringify({ ok: true, index: i }),
          status: "pending",
          attempts: 0,
          nextAttemptAt: args.now,
          ...(args.revision !== undefined ? { revision: args.revision } : {}),
        }),
      );
    }
    return ids;
  });
}

async function deliveryRows(
  ctx: Ctx,
  endpointId: Id<"webhookEndpoints">,
): Promise<Array<Doc<"webhookDeliveries">>> {
  return await ctx.t.run((c) =>
    c.db
      .query("webhookDeliveries")
      .withIndex("by_endpoint", (q) => q.eq("endpointId", endpointId))
      .collect(),
  );
}

async function endpointRow(
  ctx: Ctx,
  endpointId: Id<"webhookEndpoints">,
): Promise<Doc<"webhookEndpoints"> | null> {
  return await ctx.t.run((c) => c.db.get("webhookEndpoints", endpointId));
}

function installFetchCapture(): CapturedFetch[] {
  const calls: CapturedFetch[] = [];
  setWebhookDeliveryEgressForTests({
    resolver: {
      resolve: async () => ["93.184.216.34"],
    },
    fetchImpl: async (input, init) => {
      calls.push({
        url: String(input),
        body: init?.body === undefined ? "" : String(init.body),
        headers: new Headers(init?.headers),
      });
      return new Response(null, { status: 204 });
    },
  });
  return calls;
}

afterEach(() => {
  installDeterministicWebhookEgressForTests();
});

describe("webhook endpoint revision adversarial interleavings", () => {
  test("(a) update -> enqueue new -> flush continuation: old rows gone, new row survives and delivers to the new URL", async () => {
    const ctx = await setupUsers();
    const { organizationId, endpointId } = await createFixture(
      ctx,
      "Revision Flush Lab",
    );
    const now = Date.now() + 10_000_000;
    await seedPending(ctx, {
      organizationId,
      endpointId,
      prefix: "old-",
      count: 150,
      now,
      revision: 0,
    });

    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId,
      url: URL_V2,
    });
    // Stepwise: the inline batch removed 100, the continuation is still
    // scheduled (not flushed), and the revision bumped exactly once.
    expect((await endpointRow(ctx, endpointId))?.revision).toBe(1);
    expect((await deliveryRows(ctx, endpointId)).length).toBe(50);

    const enqueued = await ctx.t.run((c) =>
      enqueueWebhookDeliveriesForEvent(c, {
        organizationId,
        eventId: "post-update-1",
        eventType: "booking.created",
        payload: JSON.stringify({ fresh: true }),
        now,
      }),
    );
    expect(enqueued).toBe(1);
    const beforeFlush = await deliveryRows(ctx, endpointId);
    const newRow = beforeFlush.find((row) => row.eventId === "post-update-1");
    expect(newRow?.status).toBe("pending");
    expect(newRow?.revision).toBe(1);

    await flushScheduledFunctions(ctx.t);

    const afterFlush = await deliveryRows(ctx, endpointId);
    expect(afterFlush).toHaveLength(1);
    expect(afterFlush[0]?._id).toBe(newRow?._id);
    expect(afterFlush[0]?.status).toBe("pending");

    const calls = installFetchCapture();
    const result = await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 10, now: now + 60_000 },
    );
    expect(result).toMatchObject({
      processed: 1,
      delivered: 1,
      failed: 0,
      cancelled: 0,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL_V2);
    const body = calls[0]?.body ?? "";
    expect(JSON.parse(body)).toMatchObject({
      eventType: "booking.created",
      eventId: "post-update-1",
      deliveryId: newRow?._id,
      data: { fresh: true },
    });
    const signatureHeader = calls[0]?.headers.get(WEBHOOK_SIGNATURE_HEADER);
    expect(signatureHeader).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    if (!signatureHeader) throw new Error("missing signature header");
    const timestamp = Number(/^t=(\d+),/.exec(signatureHeader)?.[1]);
    expect(
      verifyWebhookSignature(SECRET, signatureHeader, body, {
        nowSeconds: timestamp,
      }),
    ).toBe(true);
    expect((await deliveryRows(ctx, endpointId))[0]?.status).toBe("delivered");
  });

  test("(b) update -> dispatch before continuation flush: no old row POSTs to the new URL, only new rows deliver", async () => {
    const ctx = await setupUsers();
    const { organizationId, endpointId } = await createFixture(
      ctx,
      "Revision Dispatch Lab",
    );
    const now = Date.now() + 20_000_000;
    await seedPending(ctx, {
      organizationId,
      endpointId,
      prefix: "old-",
      count: 150,
      now,
      revision: 0,
    });

    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId,
      url: URL_V2,
    });
    expect((await deliveryRows(ctx, endpointId)).length).toBe(50);

    for (let i = 0; i < 3; i++) {
      const enqueued = await ctx.t.run((c) =>
        enqueueWebhookDeliveriesForEvent(c, {
          organizationId,
          eventId: `new-${i}`,
          eventType: "booking.created",
          payload: JSON.stringify({ fresh: i }),
          now,
        }),
      );
      expect(enqueued).toBe(1);
    }
    expect((await deliveryRows(ctx, endpointId)).length).toBe(53);

    // Dispatch runs BEFORE the scheduled cleanup continuation flushes.
    const calls = installFetchCapture();
    const result = await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 10, now: now + 60_000 },
    );
    expect(result).toMatchObject({
      processed: 3,
      delivered: 3,
      failed: 0,
      cancelled: 50,
    });
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.url).toBe(URL_V2);
      const envelope = JSON.parse(call.body) as { eventId: string };
      expect(envelope.eventId).toMatch(/^new-\d$/);
    }
    const afterDispatch = await deliveryRows(ctx, endpointId);
    expect(afterDispatch).toHaveLength(3);
    expect(afterDispatch.every((row) => row.status === "delivered")).toBe(true);
    expect(afterDispatch.some((row) => row.eventId.startsWith("old-"))).toBe(
      false,
    );

    // The pending continuation now flushes: the delivered current-revision
    // rows are untouched.
    await flushScheduledFunctions(ctx.t);
    const afterFlush = await deliveryRows(ctx, endpointId);
    expect(afterFlush).toHaveLength(3);
    expect(afterFlush.every((row) => row.status === "delivered")).toBe(true);
  });

  test("(c) deactivate -> reactivate: pre-deactivation rows never execute, post-reactivation rows deliver", async () => {
    const ctx = await setupUsers();
    const { organizationId, endpointId } = await createFixture(
      ctx,
      "Revision Reactivate Lab",
    );
    const now = Date.now() + 30_000_000;
    await seedPending(ctx, {
      organizationId,
      endpointId,
      prefix: "pre-",
      count: 250,
      now,
      revision: 0,
    });

    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId,
      active: false,
    });
    expect((await endpointRow(ctx, endpointId))?.revision).toBe(1);
    // Inline batch removed 100; 150 pre-deactivation rows remain queued.
    expect((await deliveryRows(ctx, endpointId)).length).toBe(150);

    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId,
      active: true,
    });
    expect((await endpointRow(ctx, endpointId))?.revision).toBe(2);
    // Reactivation's inline batch removed another 100; 50 stale rows remain
    // because both scheduled continuations are still unflushed.
    expect((await deliveryRows(ctx, endpointId)).length).toBe(50);

    const calls = installFetchCapture();
    const staleDispatch = await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 10, now: now + 60_000 },
    );
    expect(staleDispatch).toMatchObject({
      processed: 0,
      delivered: 0,
      cancelled: 50,
    });
    expect(calls).toHaveLength(0);
    expect((await deliveryRows(ctx, endpointId)).length).toBe(0);

    const enqueued = await ctx.t.run((c) =>
      enqueueWebhookDeliveriesForEvent(c, {
        organizationId,
        eventId: "post-reactivate-1",
        eventType: "booking.created",
        payload: JSON.stringify({ fresh: true }),
        now: now + 120_000,
      }),
    );
    expect(enqueued).toBe(1);
    const freshRow = (await deliveryRows(ctx, endpointId))[0];
    expect(freshRow?.revision).toBe(2);

    const freshDispatch = await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 10, now: now + 120_000 },
    );
    expect(freshDispatch).toMatchObject({ processed: 1, delivered: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL_V1);

    await flushScheduledFunctions(ctx.t);
    const afterFlush = await deliveryRows(ctx, endpointId);
    expect(afterFlush).toHaveLength(1);
    expect(afterFlush[0]?.status).toBe("delivered");
  });

  test("(d) legacy undefined-revision rows deliver pre-bump and are stale after the first update (claim and authorize)", async () => {
    const ctx = await setupUsers();
    const { organizationId, endpointId } = await createFixture(
      ctx,
      "Revision Legacy Lab",
    );
    const now = Date.now() + 40_000_000;
    const now2 = now + 60_000;

    // Pre-bump, a legacy row (no revision field) matches endpoint revision 0
    // and delivers normally.
    await seedPending(ctx, {
      organizationId,
      endpointId,
      prefix: "legacy-before-",
      count: 1,
      now,
    });
    const calls = installFetchCapture();
    const before = await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 5, now },
    );
    expect(before).toMatchObject({ processed: 1, delivered: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL_V1);
    calls.length = 0;

    // 150 legacy rows, then the first delivery-affecting update bumps the
    // endpoint to revision 1. Inline cleanup removes 100; 50 legacy rows
    // remain until the continuation flushes — dispatch must cancel them as
    // stale without POSTing anything to the new URL.
    await seedPending(ctx, {
      organizationId,
      endpointId,
      prefix: "legacy-old-",
      count: 150,
      now: now2,
    });
    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId,
      url: URL_V2,
    });
    expect((await endpointRow(ctx, endpointId))?.revision).toBe(1);
    const remainingLegacy = (await deliveryRows(ctx, endpointId)).filter(
      (row) => row.eventId.startsWith("legacy-old-"),
    );
    expect(remainingLegacy).toHaveLength(50);
    expect(remainingLegacy.every((row) => row.revision === undefined)).toBe(
      true,
    );

    const after = await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 10, now: now2 },
    );
    expect(after).toMatchObject({
      processed: 0,
      delivered: 0,
      cancelled: 50,
    });
    expect(calls).toHaveLength(0);
    expect(
      (await deliveryRows(ctx, endpointId)).some((row) =>
        row.eventId.startsWith("legacy-old-"),
      ),
    ).toBe(false);

    // Authorize also rejects a surviving legacy row (and an explicit
    // revision-0 row) even when the snapshot matches the current endpoint.
    for (const revision of [undefined, 0] as const) {
      const deliveryId = await ctx.t.run(async (c) => {
        const id = await c.db.insert("webhookDeliveries", {
          organizationId,
          endpointId,
          eventId: `legacy-auth-${String(revision)}`,
          eventType: "booking.created",
          payload: JSON.stringify({ ok: true }),
          status: "pending",
          attempts: 0,
          nextAttemptAt: now2,
          leaseUntil: 424242,
          ...(revision !== undefined ? { revision } : {}),
        });
        return id;
      });
      const authorized = await ctx.t.mutation(
        internal.webhooks.delivery.authorizeWebhookDelivery,
        {
          deliveryId,
          endpointId,
          eventType: "booking.created",
          snapshotUrl: URL_V2,
          snapshotSecret: SECRET,
          leaseToken: 424242,
        },
      );
      expect(authorized).toMatchObject({
        proceed: false,
        cancelled: true,
        stale: false,
      });
      expect(authorized.reason).toContain("stale-revision");
      expect(
        await ctx.t.run((c) => c.db.get("webhookDeliveries", deliveryId)),
      ).toBeNull();
    }
  });
});
