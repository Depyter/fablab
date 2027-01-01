import { afterEach, describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { setWebhookDeliveryFetchForTests } from "../convex/webhooks/service/delivery";
import { enqueueWebhookDeliveriesForEvent } from "../convex/webhooks/service/endpoints";
import { verifyWebhookSignature } from "../convex/webhooks/service/signing";
import { WEBHOOK_SIGNATURE_HEADER } from "../shared/webhook";
import { addMember, auditActions, insertOrg } from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { runWebhookJob } from "./webhookHelper";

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
  test("(a) update -> enqueue new -> cleanup continuation flush: old rows gone, new row delivers to new URL", async () => {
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
    if (!newRow) throw new Error("missing new delivery row");
    const calls = installFetchCapture();
    await runWebhookJob(ctx, newRow._id);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL_V2);
    const body = calls[0]?.body ?? "";
    expect(JSON.parse(body)).toMatchObject({
      eventType: "booking.created",
      eventId: "post-update-1",
      deliveryId: newRow._id,
      data: { fresh: true },
    });
    const sig = calls[0]?.headers.get(WEBHOOK_SIGNATURE_HEADER);
    expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    if (!sig) throw new Error("missing signature header");
    await expect(
      verifyWebhookSignature(SECRET, sig, body, {
        nowSeconds: Number(/^t=(\d+),/.exec(sig)?.[1]),
      }),
    ).resolves.toBe(true);
    expect((await deliveryRows(ctx, ep))[0]?.status).toBe("delivered");
  });

  test("(b) update -> new rows deliver to new URL while old rows are deleted, never posted", async () => {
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
    const newRows = (await deliveryRows(ctx, ep)).filter((r) =>
      r.eventId.startsWith("new-"),
    );
    for (const row of newRows) {
      await runWebhookJob(ctx, row._id);
    }
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.url).toBe(URL_V2);
      expect((JSON.parse(call.body) as { eventId: string }).eventId).toMatch(
        /^new-\d$/,
      );
    }
    await flushScheduledFunctions(ctx.t);
    const afterFlush = await deliveryRows(ctx, ep);
    expect(afterFlush).toHaveLength(3);
    expect(afterFlush.every((r) => r.status === "delivered")).toBe(true);
    expect(afterFlush.some((r) => r.eventId.startsWith("old-"))).toBe(false);
  });

  test("(c) deactivate -> reactivate: pre-deactivation rows deleted, post-reactivation row delivers", async () => {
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
    await flushScheduledFunctions(ctx.t);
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
    const row = (await deliveryRows(ctx, ep))[0];
    expect(row?.revision).toBe(2);
    if (!row) throw new Error("missing new delivery row");
    const calls = installFetchCapture();
    await runWebhookJob(ctx, row._id);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL_V1);
    expect((await deliveryRows(ctx, ep))[0]?.status).toBe("delivered");
  });

  test("(d) legacy undefined-revision rows deliver pre-bump and cancel stale after the first update", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 40_000_000;
    const { org, ep } = await setupRev(
      ctx,
      "Revision Legacy Lab",
      "legacy-before-",
      1,
      now,
    );
    const calls = installFetchCapture();
    const existingRows = await deliveryRows(ctx, ep);
    const firstRow = existingRows[0];
    if (!firstRow) throw new Error("missing legacy delivery row");
    await runWebhookJob(ctx, firstRow._id);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(URL_V1);
    expect((await deliveryRows(ctx, ep))[0]?.status).toBe("delivered");
    calls.length = 0;
    await seedPending(ctx, org, ep, "legacy-old-", 150, now);
    await updateEndpoint(ctx, org, ep, { url: URL_V2 });
    expect((await endpointRow(ctx, ep))?.revision).toBe(1);
    const remaining = (await deliveryRows(ctx, ep)).filter((r) =>
      r.eventId.startsWith("legacy-old-"),
    );
    expect(remaining).toHaveLength(50);
    expect(remaining.every((r) => r.revision === undefined)).toBe(true);
    await flushScheduledFunctions(ctx.t);
    expect(
      (await deliveryRows(ctx, ep)).some((r) =>
        r.eventId.startsWith("legacy-old-"),
      ),
    ).toBe(false);
    expect(calls).toHaveLength(0);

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
          nextAttemptAt: now,
          ...(revision !== undefined ? { revision } : {}),
        }),
      );
      await runWebhookJob(ctx, deliveryId);
      expect(
        await ctx.t.run((c) => c.db.get("webhookDeliveries", deliveryId)),
      ).toBeNull();
      const audit = (await auditActions(ctx.t, org)).find(
        (row) =>
          row.action === "webhookDelivery.cancelled" &&
          row.targetId === deliveryId,
      );
      expect(audit?.details).toContain("stale-revision");
    }
    expect(calls).toHaveLength(0);
  });
});
