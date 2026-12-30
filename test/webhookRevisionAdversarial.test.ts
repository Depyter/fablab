import { afterEach, describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { setWebhookDeliveryFetchForTests } from "../convex/webhooks/service/delivery";
import { enqueueWebhookDeliveriesForEvent } from "../convex/webhooks/service/endpoints";
import {
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
} from "../shared/webhook";
import { addMember, insertOrg } from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
const SECRET = "revision-secret-0123456789abcdef";
const URL_V1 = "https://example.org/revision-v1";
const URL_V2 = "https://example.org/revision-v2";
interface CapturedFetch {
  url: string;
  body: string;
  headers: Headers;
}
const seedPending = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  endpointId: Id<"webhookEndpoints">,
  prefix: string,
  count: number,
  now: number,
  revision?: number,
) =>
  ctx.t.run(async (c) => {
    for (let i = 0; i < count; i++) {
      await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId,
        eventId: `${prefix}${i}`,
        eventType: "booking.created",
        payload: JSON.stringify({ ok: true, index: i }),
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
        ...(revision !== undefined ? { revision } : {}),
      });
    }
  });
async function setupRev(
  ctx: Ctx,
  name: string,
  prefix: string,
  count: number,
  now: number,
  revision?: number,
) {
  const org = await insertOrg(ctx, name);
  await addMember(ctx, org, ctx.makerId, "owner");
  const { endpointId: ep } = await ctx.tMaker.mutation(
    api.webhooks.endpoints.createWebhookEndpoint,
    {
      organizationId: org,
      url: URL_V1,
      events: ["booking.created"],
      secret: SECRET,
    },
  );
  await seedPending(ctx, org, ep, prefix, count, now, revision);
  return { org, ep };
}
const deliveryRows = (ctx: Ctx, ep: Id<"webhookEndpoints">) =>
  ctx.t.run((c) =>
    c.db
      .query("webhookDeliveries")
      .withIndex("by_endpoint", (q) => q.eq("endpointId", ep))
      .collect(),
  );
const endpointRow = (ctx: Ctx, ep: Id<"webhookEndpoints">) =>
  ctx.t.run((c) => c.db.get("webhookEndpoints", ep));
const updateEndpoint = (
  ctx: Ctx,
  org: Id<"organizations">,
  ep: Id<"webhookEndpoints">,
  patch: { url?: string; active?: boolean },
) =>
  ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
    organizationId: org,
    endpointId: ep,
    ...patch,
  });
const enqueueEvent = (
  ctx: Ctx,
  org: Id<"organizations">,
  eventId: string,
  payload: unknown,
  now: number,
) =>
  ctx.t.run((c) =>
    enqueueWebhookDeliveriesForEvent(c, {
      organizationId: org,
      eventId,
      eventType: "booking.created",
      payload: JSON.stringify(payload),
      now,
    }),
  );
const dispatchDue = (ctx: Ctx, now: number, limit = 10) =>
  ctx.t.action(internal.webhooks.delivery.dispatchDueWebhookDeliveries, {
    limit,
    now,
  });
function installFetchCapture(): CapturedFetch[] {
  const calls: CapturedFetch[] = [];
  setWebhookDeliveryFetchForTests(async (input, init) => {
    calls.push({
      url: String(input),
      body: init?.body === undefined ? "" : String(init.body),
      headers: new Headers(init?.headers),
    });
    return new Response(null, { status: 204 });
  });
  return calls;
}
afterEach(() => setWebhookDeliveryFetchForTests(null));
describe("webhook endpoint revision adversarial interleavings", () => {
  test("(a) update -> enqueue new -> flush continuation: old rows gone, new row survives and delivers to the new URL", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 10_000_000;
    const { org, ep } = await setupRev(
      ctx,
      "Revision Flush Lab",
      "old-",
      150,
      now,
      0,
    );
    const enqueue = (eventId: string, payload: unknown, at = now) =>
      enqueueEvent(ctx, org, eventId, payload, at);
    await updateEndpoint(ctx, org, ep, { url: URL_V2 });
    expect((await endpointRow(ctx, ep))?.revision).toBe(1);
    expect(await deliveryRows(ctx, ep)).toHaveLength(50);
    expect(await enqueue("post-update-1", { fresh: true })).toBe(1);
    const newRow = (await deliveryRows(ctx, ep)).find(
      (r) => r.eventId === "post-update-1",
    );
    expect(newRow).toMatchObject({ status: "pending", revision: 1 });
    await flushScheduledFunctions(ctx.t);
    const afterFlush = await deliveryRows(ctx, ep);
    expect(afterFlush).toHaveLength(1);
    expect(afterFlush[0]).toMatchObject({
      _id: newRow?._id,
      status: "pending",
    });
    const calls = installFetchCapture();
    expect(await dispatchDue(ctx, now + 60_000)).toMatchObject({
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
    const sig = calls[0]?.headers.get(WEBHOOK_SIGNATURE_HEADER);
    expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    if (!sig) throw new Error("missing signature header");
    expect(
      verifyWebhookSignature(SECRET, sig, body, {
        nowSeconds: Number(/^t=(\d+),/.exec(sig)?.[1]),
      }),
    ).toBe(true);
    expect((await deliveryRows(ctx, ep))[0]?.status).toBe("delivered");
  });
  test("(b) update -> dispatch before continuation flush: no old row POSTs to the new URL, only new rows deliver", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 20_000_000;
    const { org, ep } = await setupRev(
      ctx,
      "Revision Dispatch Lab",
      "old-",
      150,
      now,
      0,
    );
    const enqueue = (eventId: string, payload: unknown) =>
      enqueueEvent(ctx, org, eventId, payload, now);
    await updateEndpoint(ctx, org, ep, { url: URL_V2 });
    expect(await deliveryRows(ctx, ep)).toHaveLength(50);
    for (let i = 0; i < 3; i++) {
      expect(await enqueue(`new-${i}`, { fresh: i })).toBe(1);
    }
    expect(await deliveryRows(ctx, ep)).toHaveLength(53);
    const calls = installFetchCapture();
    expect(await dispatchDue(ctx, now + 60_000)).toMatchObject({
      processed: 3,
      delivered: 3,
      failed: 0,
      cancelled: 50,
    });
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.url).toBe(URL_V2);
      expect((JSON.parse(call.body) as { eventId: string }).eventId).toMatch(
        /^new-\d$/,
      );
    }
    const afterDispatch = await deliveryRows(ctx, ep);
    expect(afterDispatch).toHaveLength(3);
    expect(afterDispatch.every((r) => r.status === "delivered")).toBe(true);
    expect(afterDispatch.some((r) => r.eventId.startsWith("old-"))).toBe(false);
    await flushScheduledFunctions(ctx.t);
    const afterFlush = await deliveryRows(ctx, ep);
    expect(afterFlush).toHaveLength(3);
    expect(afterFlush.every((r) => r.status === "delivered")).toBe(true);
  });
  test("(c) deactivate -> reactivate: pre-deactivation rows never execute, post-reactivation rows deliver", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 30_000_000;
    const { org, ep } = await setupRev(
      ctx,
      "Revision Reactivate Lab",
      "pre-",
      250,
      now,
      0,
    );
    await updateEndpoint(ctx, org, ep, { active: false });
    expect((await endpointRow(ctx, ep))?.revision).toBe(1);
    expect(await deliveryRows(ctx, ep)).toHaveLength(150);
    await updateEndpoint(ctx, org, ep, { active: true });
    expect((await endpointRow(ctx, ep))?.revision).toBe(2);
    expect(await deliveryRows(ctx, ep)).toHaveLength(50);
    const calls = installFetchCapture();
    expect(await dispatchDue(ctx, now + 60_000)).toMatchObject({
      processed: 0,
      delivered: 0,
      cancelled: 50,
    });
    expect(calls).toHaveLength(0);
    expect(await deliveryRows(ctx, ep)).toHaveLength(0);
    expect(
      await enqueueEvent(
        ctx,
        org,
        "post-reactivate-1",
        { fresh: true },
        now + 120_000,
      ),
    ).toBe(1);
    expect((await deliveryRows(ctx, ep))[0]?.revision).toBe(2);
    expect(await dispatchDue(ctx, now + 120_000)).toMatchObject({
      processed: 1,
      delivered: 1,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL_V1);
    await flushScheduledFunctions(ctx.t);
    const afterFlush = await deliveryRows(ctx, ep);
    expect(afterFlush).toHaveLength(1);
    expect(afterFlush[0]?.status).toBe("delivered");
  });
  test("(d) legacy undefined-revision rows deliver pre-bump and are stale after the first update (claim and authorize)", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 40_000_000;
    const now2 = now + 60_000;
    const { org, ep } = await setupRev(
      ctx,
      "Revision Legacy Lab",
      "legacy-before-",
      1,
      now,
    );
    const calls = installFetchCapture();
    expect(await dispatchDue(ctx, now, 5)).toMatchObject({
      processed: 1,
      delivered: 1,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL_V1);
    calls.length = 0;
    await seedPending(ctx, org, ep, "legacy-old-", 150, now2);
    await updateEndpoint(ctx, org, ep, { url: URL_V2 });
    expect((await endpointRow(ctx, ep))?.revision).toBe(1);
    const remaining = (await deliveryRows(ctx, ep)).filter((r) =>
      r.eventId.startsWith("legacy-old-"),
    );
    expect(remaining).toHaveLength(50);
    expect(remaining.every((r) => r.revision === undefined)).toBe(true);
    expect(await dispatchDue(ctx, now2)).toMatchObject({
      processed: 0,
      delivered: 0,
      cancelled: 50,
    });
    expect(calls).toHaveLength(0);
    expect(
      (await deliveryRows(ctx, ep)).some((r) =>
        r.eventId.startsWith("legacy-old-"),
      ),
    ).toBe(false);
    for (const revision of [undefined, 0] as const) {
      const deliveryId = await ctx.t.run((c) =>
        c.db.insert("webhookDeliveries", {
          organizationId: org,
          endpointId: ep,
          eventId: `legacy-auth-${String(revision)}`,
          eventType: "booking.created",
          payload: JSON.stringify({ ok: true }),
          status: "pending",
          attempts: 0,
          nextAttemptAt: now2,
          leaseUntil: 424242,
          ...(revision !== undefined ? { revision } : {}),
        }),
      );
      const authorized = await ctx.t.mutation(
        internal.webhooks.delivery.authorizeWebhookDelivery,
        {
          deliveryId,
          endpointId: ep,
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
