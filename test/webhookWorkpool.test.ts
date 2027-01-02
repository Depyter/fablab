import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import {
  setWebhookDeliveryFetchForTests,
  setWebhookDeliveryTimeoutForTests,
} from "../convex/webhooks/service/delivery";
import { enqueueWebhookDeliveriesForEvent } from "../convex/webhooks/service/endpoints";
import { webhookWorkpool } from "../convex/webhooks/service/webhookWorkpool";
import { createOrg } from "./fixtures";
import { setupUsers } from "./helper";

const SECRET = "workpool-secret-0123456789abcdef";
const URL = "https://example.org/workpool-hook";

afterEach(() => {
  webhookWorkpool.options.maxParallelism = 0;
  setWebhookDeliveryFetchForTests(null);
  setWebhookDeliveryTimeoutForTests(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function setupEnqueuedDelivery(orgName: string) {
  const ctx = await setupUsers();
  const org = await createOrg(ctx, orgName);
  const { endpointId } = await ctx.tMaker.mutation(
    api.webhooks.endpoints.createWebhookEndpoint,
    {
      organizationId: org,
      url: URL,
      events: ["booking.created"],
      secret: SECRET,
    },
  );
  webhookWorkpool.options.maxParallelism = 5;
  await ctx.t.run((c) =>
    enqueueWebhookDeliveriesForEvent(c, {
      organizationId: org,
      eventId: `${orgName}-evt`,
      eventType: "booking.created",
      payload: JSON.stringify({ ok: true }),
      now: Date.now(),
    }),
  );
  const delivery = await ctx.t.run((c) =>
    c.db
      .query("webhookDeliveries")
      .withIndex("by_endpoint", (q) => q.eq("endpointId", endpointId))
      .first(),
  );
  if (!delivery) throw new Error("missing delivery row");
  return { ctx, org, endpointId, deliveryId: delivery._id };
}

describe("webhook Workpool integration", () => {
  test("enqueued delivery runs through Workpool and completes delivered", async () => {
    const { ctx, deliveryId } =
      await setupEnqueuedDelivery("Webhook Pool Clean");
    let calls = 0;
    setWebhookDeliveryFetchForTests(async () => {
      calls++;
      return new Response(null, { status: 204 });
    });
    vi.useFakeTimers();
    await ctx.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls).toBe(1);
    expect(
      await ctx.t.run((c) => c.db.get("webhookDeliveries", deliveryId)),
    ).toMatchObject({ status: "delivered", attempts: 1 });
  });

  test("deterministic local failures stop after one Workpool attempt", async () => {
    const cases: Array<{
      name: string;
      errorPattern: RegExp;
      patch: (
        setup: Awaited<ReturnType<typeof setupEnqueuedDelivery>>,
      ) => Promise<void>;
    }> = [
      {
        name: "Webhook Pool Local URL",
        errorPattern: /Invalid webhook URL/,
        patch: async (setup) => {
          await setup.ctx.t.run((c) =>
            c.db.patch("webhookEndpoints", setup.endpointId, {
              url: "https://127.0.0.1/internal",
            }),
          );
        },
      },
      {
        name: "Webhook Pool Local Payload",
        errorPattern: /Invalid delivery payload: malformed JSON/,
        patch: async (setup) => {
          await setup.ctx.t.run((c) =>
            c.db.patch("webhookDeliveries", setup.deliveryId, {
              payload: "not-json",
            }),
          );
        },
      },
      {
        name: "Webhook Pool Local Signing",
        errorPattern: /Unable to sign webhook payload/,
        patch: async (setup) => {
          await setup.ctx.t.run((c) =>
            c.db.patch("webhookEndpoints", setup.endpointId, { secret: "" }),
          );
        },
      },
    ];

    for (const entry of cases) {
      const setup = await setupEnqueuedDelivery(entry.name);
      await entry.patch(setup);
      let fetchCalls = 0;
      setWebhookDeliveryFetchForTests(async () => {
        fetchCalls++;
        return new Response(null, { status: 204 });
      });
      vi.useFakeTimers();
      await setup.ctx.t.finishAllScheduledFunctions(vi.runAllTimers);
      vi.useRealTimers();
      expect(fetchCalls, entry.name).toBe(0);
      const row = await setup.ctx.t.run((c) =>
        c.db.get("webhookDeliveries", setup.deliveryId),
      );
      expect(row, entry.name).toMatchObject({
        status: "deadLetter",
        attempts: 1,
      });
      expect(row?.lastError, entry.name).toMatch(
        /dead-lettered after 1 attempts: /,
      );
      expect(row?.lastError, entry.name).toMatch(entry.errorPattern);
    }
  });

  test("3xx redirects dead-letter after one attempt without retries", async () => {
    const { ctx, deliveryId } = await setupEnqueuedDelivery(
      "Webhook Pool Redirect",
    );
    let calls = 0;
    setWebhookDeliveryFetchForTests(async () => {
      calls++;
      return new Response(null, {
        status: 302,
        headers: { location: "https://127.0.0.1/secret" },
      });
    });
    vi.useFakeTimers();
    await ctx.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls).toBe(1);
    expect(
      await ctx.t.run((c) => c.db.get("webhookDeliveries", deliveryId)),
    ).toMatchObject({
      status: "deadLetter",
      attempts: 1,
      lastError:
        "dead-lettered after 1 attempts: Redirect not allowed (HTTP 302)",
    });
  });

  test("transient 503 retries through Workpool and succeeds; permanent 400 stops immediately", async () => {
    const transient = await setupEnqueuedDelivery("Webhook Pool Retry");
    let transientCalls = 0;
    setWebhookDeliveryFetchForTests(async () => {
      transientCalls++;
      return new Response(null, {
        status: transientCalls < 3 ? 503 : 204,
      });
    });
    vi.useFakeTimers();
    await transient.ctx.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(transientCalls).toBe(3);
    expect(
      await transient.ctx.t.run((c) =>
        c.db.get("webhookDeliveries", transient.deliveryId),
      ),
    ).toMatchObject({ status: "delivered", attempts: 3 });

    const permanent = await setupEnqueuedDelivery("Webhook Pool Permanent");
    let permanentCalls = 0;
    setWebhookDeliveryFetchForTests(async () => {
      permanentCalls++;
      return new Response("bad", { status: 400 });
    });
    await permanent.ctx.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(permanentCalls).toBe(1);
    expect(
      await permanent.ctx.t.run((c) =>
        c.db.get("webhookDeliveries", permanent.deliveryId),
      ),
    ).toMatchObject({
      status: "deadLetter",
      attempts: 1,
      lastError: "dead-lettered after 1 attempts: HTTP 400",
    });
  });
});
