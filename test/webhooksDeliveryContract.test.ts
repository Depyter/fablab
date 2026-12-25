import { afterEach, describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  createDohResolver,
  type HostResolver,
} from "../convex/lib/providers/egress";
import {
  authorizeWebhookDelivery,
  cancelWebhookDelivery,
  claimDueWebhookDeliveries,
  recordWebhookDeliveryResult,
  setWebhookDeliveryEgressForTests,
  WEBHOOK_DELIVERY_CONFIG,
} from "../convex/webhooks/service/delivery";
import {
  verifyWebhookSignature,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from "../shared/webhook";
import {
  installDeterministicWebhookEgressForTests,
  setupUsers,
} from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const SECRET = "w1ab-contract-secret-0123456789abcdef";

async function setupWebhookFixture(
  ctx: Ctx,
  name: string,
  url = "https://example.org/w1ab-hook",
): Promise<{
  organizationId: Id<"organizations">;
  endpointId: Id<"webhookEndpoints">;
}> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  const organizationId = created.organizationId as Id<"organizations">;
  const endpoint = await ctx.tMaker.mutation(
    api.webhooks.endpoints.createWebhookEndpoint,
    {
      organizationId,
      url,
      events: ["booking.created"],
      secret: SECRET,
    },
  );
  return { organizationId, endpointId: endpoint.endpointId };
}

async function seedDelivery(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    endpointId: Id<"webhookEndpoints">;
    eventId: string;
    nextAttemptAt: number;
    payload?: string;
  },
): Promise<Id<"webhookDeliveries">> {
  return await ctx.t.run((c) =>
    c.db.insert("webhookDeliveries", {
      organizationId: args.organizationId,
      endpointId: args.endpointId,
      eventId: args.eventId,
      eventType: "booking.created",
      payload: args.payload ?? JSON.stringify({ ok: true }),
      status: "pending",
      attempts: 0,
      nextAttemptAt: args.nextAttemptAt,
    }),
  );
}

afterEach(() => {
  installDeterministicWebhookEgressForTests();
});

describe("webhooks delivery service contract", () => {
  test("cross-domain helpers claim, authorize, record backoff, and cancel directly", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 1_000_000;
    const { organizationId, endpointId } = await setupWebhookFixture(
      ctx,
      "W1ab Service Contract Org",
    );
    const deliveryId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "w1ab-evt-1",
      nextAttemptAt: now,
    });

    const claimed = await ctx.t.run((c) =>
      claimDueWebhookDeliveries(c, { limit: 1, now }),
    );
    expect(claimed.deliveries).toHaveLength(1);
    const claimedDelivery = claimed.deliveries[0];
    if (!claimedDelivery) throw new Error("claimed delivery missing");
    expect(claimedDelivery._id).toBe(deliveryId);
    expect(claimedDelivery.leaseUntil).toBe(
      now + WEBHOOK_DELIVERY_CONFIG.minClaimLeaseMs,
    );
    expect(claimed.cancelled).toBe(0);
    expect(claimed.endpoints).toEqual([
      {
        _id: endpointId,
        organizationId,
        url: "https://example.org/w1ab-hook",
        secret: SECRET,
        active: true,
        events: ["booking.created"],
      },
    ]);

    const authorized = await ctx.t.run((c) =>
      authorizeWebhookDelivery(c, {
        deliveryId,
        endpointId,
        eventType: "booking.created",
        snapshotUrl: "https://example.org/w1ab-hook",
        snapshotSecret: SECRET,
        leaseToken: claimedDelivery.leaseUntil,
      }),
    );
    expect(authorized).toEqual({
      proceed: true,
      cancelled: false,
      stale: false,
    });

    const recordedAt = now + 1000;
    const recorded = await ctx.t.run((c) =>
      recordWebhookDeliveryResult(c, {
        deliveryId,
        success: false,
        statusCode: 503,
        error: "upstream unavailable",
        now: recordedAt,
        leaseToken: claimedDelivery.leaseUntil,
      }),
    );
    expect(recorded).toEqual({
      attempt: 1,
      status: "failed",
      deadLettered: false,
      finalized: false,
      stale: false,
    });
    const stored = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", deliveryId),
    );
    expect(stored).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "upstream unavailable",
      nextAttemptAt: recordedAt + 30_000,
    });
    expect(stored?.leaseUntil).toBeUndefined();

    const cancellation = await ctx.t.run((c) =>
      cancelWebhookDelivery(c, {
        deliveryId,
        leaseToken: claimedDelivery.leaseUntil,
        reason: "  operator cancelled  ",
      }),
    );
    expect(cancellation).toEqual({ cancelled: false });
    // Re-claim after backoff expiry and cancel with the active lease token.
    const reclaimed = await ctx.t.run((c) =>
      claimDueWebhookDeliveries(c, {
        limit: 1,
        now: recordedAt + 30_000,
      }),
    );
    const failedRow = reclaimed.deliveries[0];
    if (!failedRow) throw new Error("reclaimed delivery missing");
    expect(failedRow._id).toBe(deliveryId);
    const cancelled = await ctx.t.run((c) =>
      cancelWebhookDelivery(c, {
        deliveryId,
        leaseToken: failedRow.leaseUntil,
        reason: "  operator cancelled  ",
      }),
    );
    expect(cancelled).toEqual({ cancelled: true });
    expect(
      await ctx.t.run((c) => c.db.get("webhookDeliveries", deliveryId)),
    ).toBeNull();
    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    expect(audits.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        "webhookDelivery.failed",
        "webhookDelivery.cancelled",
      ]),
    );
    expect(
      audits.find((row) => row.action === "webhookDelivery.cancelled")?.details,
    ).toBe("booking.created operator cancelled");
  });

  test("dispatch runs URL/DNS egress gate at send time and blocks private resolved addresses", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 2_000_000;
    const { organizationId, endpointId } = await setupWebhookFixture(
      ctx,
      "W1ab Egress Contract Org",
      "https://webhook.example.com/w1ab",
    );
    const deliveryId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "w1ab-egress-evt",
      nextAttemptAt: now,
    });
    const resolvedHosts: string[] = [];
    let fetchCalls = 0;
    const blockedResolver: HostResolver = {
      resolve: async (hostname) => {
        resolvedHosts.push(hostname);
        return ["93.184.216.34", "10.0.0.5"];
      },
    };
    setWebhookDeliveryEgressForTests({
      resolver: blockedResolver,
      fetchImpl: async () => {
        fetchCalls++;
        return new Response("should not send", { status: 200 });
      },
    });

    const result = await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 5, now },
    );
    expect(result).toMatchObject({
      processed: 1,
      delivered: 0,
      failed: 1,
      deadLettered: 0,
      cancelled: 0,
    });
    expect(resolvedHosts).toEqual(["webhook.example.com"]);
    expect(fetchCalls).toBe(0);
    const row = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", deliveryId),
    );
    expect(row).toMatchObject({ status: "failed", attempts: 1 });
    expect(row?.lastError).toMatch(/blocked/);
  });

  test("dispatch uses injected resolver for public addresses and sends the signed envelope", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 3_000_000;
    const endpointUrl = "https://webhook.example.com/w1ab-success";
    const { organizationId, endpointId } = await setupWebhookFixture(
      ctx,
      "W1ab Egress Success Org",
      endpointUrl,
    );
    const deliveryId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "w1ab-egress-success",
      nextAttemptAt: now,
    });
    const resolvedHosts: string[] = [];
    let captured: { url: string; init: RequestInit | undefined } | undefined;
    setWebhookDeliveryEgressForTests({
      resolver: {
        resolve: async (hostname) => {
          resolvedHosts.push(hostname);
          return ["93.184.216.34"];
        },
      },
      fetchImpl: async (input, init) => {
        captured = { url: String(input), init };
        return new Response(null, { status: 204 });
      },
    });

    const result = await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 5, now },
    );
    expect(result).toMatchObject({
      processed: 1,
      delivered: 1,
      failed: 0,
      deadLettered: 0,
      cancelled: 0,
    });
    expect(resolvedHosts).toEqual(["webhook.example.com"]);
    expect(
      await ctx.t.run((c) => c.db.get("webhookDeliveries", deliveryId)),
    ).toMatchObject({ status: "delivered", attempts: 1 });

    expect(captured, "fetch must be invoked once").toBeDefined();
    if (!captured) throw new Error("Missing captured webhook request");
    const { url, init } = captured;
    expect(url).toBe(endpointUrl);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    const expectedBody = JSON.stringify({
      eventType: "booking.created",
      eventId: "w1ab-egress-success",
      deliveryId,
      data: { ok: true },
    });
    expect(init?.body).toBe(expectedBody);
    const body = String(init?.body);
    const headers = new Headers(init?.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get(WEBHOOK_EVENT_HEADER)).toBe("booking.created");
    expect(headers.get(WEBHOOK_EVENT_ID_HEADER)).toBe("w1ab-egress-success");
    expect(headers.get(WEBHOOK_DELIVERY_HEADER)).toBe(deliveryId);
    const signatureHeader = headers.get(WEBHOOK_SIGNATURE_HEADER);
    expect(signatureHeader).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    if (!signatureHeader) throw new Error("Missing webhook signature header");
    const signatureMatch = /^t=(\d+),v1=[0-9a-f]{64}$/.exec(signatureHeader);
    if (!signatureMatch) throw new Error("Malformed webhook signature header");
    const timestamp = Number(signatureMatch[1]);
    expect(Number.isSafeInteger(timestamp)).toBe(true);
    expect(
      Math.abs(timestamp - Math.floor(now / 1000)),
      "signature timestamp tracks the injected dispatch clock",
    ).toBeLessThanOrEqual(5);
    expect(
      verifyWebhookSignature(SECRET, signatureHeader, body, {
        nowSeconds: timestamp,
      }),
      "signature verifies with the endpoint secret",
    ).toBe(true);
    expect(
      verifyWebhookSignature(
        "wrong-secret-0123456789abcdef",
        signatureHeader,
        body,
        { nowSeconds: timestamp },
      ),
      "signature rejects a wrong secret",
    ).toBe(false);
    expect(
      verifyWebhookSignature(SECRET, signatureHeader, `${body} `, {
        nowSeconds: timestamp,
      }),
      "signature rejects a tampered body",
    ).toBe(false);
  });

  test("dispatch with a DoH resolver blocks private answers and skips target fetch", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 4_000_000;
    const { organizationId, endpointId } = await setupWebhookFixture(
      ctx,
      "W1ab DoH Blocked Org",
      "https://webhook.example.com/w1ab-doh-blocked",
    );
    const deliveryId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "w1ab-doh-blocked-evt",
      nextAttemptAt: now,
    });
    let dohCalls = 0;
    let targetFetchCalls = 0;
    const dohResolver = createDohResolver({
      fetchImpl: async (input) => {
        dohCalls++;
        const type = new URL(String(input)).searchParams.get("type");
        return new Response(
          JSON.stringify({
            Status: 0,
            Answer:
              type === "A"
                ? [
                    {
                      name: "webhook.example.com",
                      type: 1,
                      data: "192.168.1.10",
                    },
                  ]
                : [],
          }),
          { status: 200 },
        );
      },
    });
    setWebhookDeliveryEgressForTests({
      resolver: dohResolver,
      fetchImpl: async () => {
        targetFetchCalls++;
        return new Response("should not send", { status: 200 });
      },
    });

    const result = await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 5, now },
    );
    expect(result).toMatchObject({
      processed: 1,
      delivered: 0,
      failed: 1,
      deadLettered: 0,
      cancelled: 0,
    });
    expect(dohCalls).toBe(2);
    expect(targetFetchCalls).toBe(0);
    const row = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", deliveryId),
    );
    expect(row).toMatchObject({ status: "failed", attempts: 1 });
    expect(row?.lastError).toMatch(/blocked/);
  });

  test("dispatch fails closed without target fetch when DoH resolution fails", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 5_000_000;
    const { organizationId, endpointId } = await setupWebhookFixture(
      ctx,
      "W1ab DoH Failure Org",
      "https://webhook.example.com/w1ab-doh-failure",
    );
    const deliveryId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "w1ab-doh-failure-evt",
      nextAttemptAt: now,
    });
    let dohCalls = 0;
    let targetFetchCalls = 0;
    const dohResolver = createDohResolver({
      fetchImpl: async () => {
        dohCalls++;
        throw new Error("doh network unavailable");
      },
    });
    setWebhookDeliveryEgressForTests({
      resolver: dohResolver,
      fetchImpl: async () => {
        targetFetchCalls++;
        return new Response("should not send", { status: 200 });
      },
    });

    const result = await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 5, now },
    );
    expect(result).toMatchObject({
      processed: 1,
      delivered: 0,
      failed: 1,
      deadLettered: 0,
      cancelled: 0,
    });
    expect(dohCalls).toBeGreaterThan(0);
    expect(targetFetchCalls).toBe(0);
    const row = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", deliveryId),
    );
    expect(row).toMatchObject({ status: "failed", attempts: 1 });
    expect(row?.lastError).toMatch(/doh network unavailable/);
  });
});
