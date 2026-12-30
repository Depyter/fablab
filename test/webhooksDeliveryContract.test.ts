import { afterEach, describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  authorizeWebhookDelivery,
  cancelWebhookDelivery,
  claimDueWebhookDeliveries,
  dispatchDueWebhookDeliveries,
  recordWebhookDeliveryResult,
  setWebhookDeliveryFetchForTests,
  WEBHOOK_DELIVERY_CONFIG,
} from "../convex/webhooks/service/delivery";
import {
  verifyWebhookSignature,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from "../shared/webhook";
import { auditActions, createOrg } from "./fixtures";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type FetchImpl = NonNullable<
  Parameters<typeof setWebhookDeliveryFetchForTests>[0]
>;
const SECRET = "w1ab-contract-secret-0123456789abcdef";
const URL = "https://example.org/w1ab-hook";
const setup = async (ctx: Ctx, name: string, url = URL) => {
  const org = await createOrg(ctx, name);
  const { endpointId: ep } = await ctx.tMaker.mutation(
    api.webhooks.endpoints.createWebhookEndpoint,
    { organizationId: org, url, events: ["booking.created"], secret: SECRET },
  );
  return { org, ep };
};
const seed = (
  ctx: Ctx,
  org: Id<"organizations">,
  ep: Id<"webhookEndpoints">,
  event: string,
  at: number,
  extra: { payload?: string; leaseUntil?: number } = {},
) =>
  ctx.t.run((c) =>
    c.db.insert("webhookDeliveries", {
      organizationId: org,
      endpointId: ep,
      eventId: event,
      eventType: "booking.created",
      payload: extra.payload ?? JSON.stringify({ ok: true }),
      status: "pending",
      attempts: 0,
      nextAttemptAt: at,
      ...(extra.leaseUntil !== undefined
        ? { leaseUntil: extra.leaseUntil }
        : {}),
    }),
  );
const getRow = (ctx: Ctx, id: Id<"webhookDeliveries">) =>
  ctx.t.run((c) => c.db.get("webhookDeliveries", id));
const claim = (ctx: Ctx, now: number, limit = 5) =>
  ctx.t.run((c) => claimDueWebhookDeliveries(c, { limit, now }));
const authorize = (
  ctx: Ctx,
  deliveryId: Id<"webhookDeliveries">,
  endpointId: Id<"webhookEndpoints">,
  leaseToken: number,
) =>
  ctx.t.run((c) =>
    authorizeWebhookDelivery(c, {
      deliveryId,
      endpointId,
      eventType: "booking.created",
      snapshotUrl: URL,
      snapshotSecret: SECRET,
      leaseToken,
    }),
  );
afterEach(() => setWebhookDeliveryFetchForTests(null));
describe("webhooks delivery service contract", () => {
  test("cross-domain helpers claim, authorize, record backoff, and cancel directly", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 1_000_000;
    const { org, ep } = await setup(ctx, "W1ab Service Contract Org");
    const id = await seed(ctx, org, ep, "w1ab-evt-1", now);
    const claimed = await claim(ctx, now, 1);
    expect(claimed.deliveries).toHaveLength(1);
    const lease = claimed.deliveries[0]?.leaseUntil;
    if (lease === undefined) throw new Error("claimed delivery missing");
    expect(claimed.deliveries[0]?._id).toBe(id);
    expect(lease).toBe(now + WEBHOOK_DELIVERY_CONFIG.minClaimLeaseMs);
    expect(claimed.cancelled).toBe(0);
    expect(claimed.endpoints).toEqual([
      {
        _id: ep,
        organizationId: org,
        url: URL,
        secret: SECRET,
        active: true,
        events: ["booking.created"],
      },
    ]);
    expect(await authorize(ctx, id, ep, lease)).toEqual({
      proceed: true,
      cancelled: false,
      stale: false,
    });
    const recordedAt = now + 1000;
    expect(
      await ctx.t.run((c) =>
        recordWebhookDeliveryResult(c, {
          deliveryId: id,
          success: false,
          statusCode: 503,
          error: "upstream unavailable",
          now: recordedAt,
          leaseToken: lease,
        }),
      ),
    ).toEqual({
      attempt: 1,
      status: "failed",
      deadLettered: false,
      finalized: false,
      stale: false,
    });
    const stored = await getRow(ctx, id);
    expect(stored).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "upstream unavailable",
      nextAttemptAt: recordedAt + 30_000,
    });
    expect(stored?.leaseUntil).toBeUndefined();
    const cancel = (leaseToken: number) =>
      ctx.t.run((c) =>
        cancelWebhookDelivery(c, {
          deliveryId: id,
          leaseToken,
          reason: "  operator cancelled  ",
        }),
      );
    expect(await cancel(lease)).toEqual({ cancelled: false });
    // Re-claim after backoff expiry and cancel with the active lease token.
    const reclaimed = await claim(ctx, recordedAt + 30_000, 1);
    const failedLease = reclaimed.deliveries[0]?.leaseUntil;
    if (failedLease === undefined)
      throw new Error("reclaimed delivery missing");
    expect(reclaimed.deliveries[0]?._id).toBe(id);
    expect(await cancel(failedLease)).toEqual({ cancelled: true });
    expect(await getRow(ctx, id)).toBeNull();
    const audits = await auditActions(ctx, org);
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
  test("dispatch re-validates endpoint URL at send time and skips fetch for blocked private literals", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 2_000_000;
    const { org, ep } = await setup(
      ctx,
      "W1ab URL Defense-in-Depth Org",
      "https://webhook.example.com/w1ab",
    );
    // Simulate a legacy/corrupted private URL stored in DB.
    await ctx.t.run((c) =>
      c.db.patch("webhookEndpoints", ep, {
        url: "https://127.0.0.1/internal",
      }),
    );
    const id = await seed(ctx, org, ep, "w1ab-url-blocked-evt", now);
    let fetchCalls = 0;
    setWebhookDeliveryFetchForTests(async () => {
      fetchCalls++;
      return new Response("should not send", { status: 200 });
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
    expect(fetchCalls).toBe(0);
    const row = await getRow(ctx, id);
    expect(row).toMatchObject({ status: "failed", attempts: 1 });
    expect(row?.lastError).toMatch(/Invalid webhook URL/);
  });
  test("dispatch sends signed envelope with manual redirects and sanitizes transport errors", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 3_000_000;
    const endpointUrl = "https://webhook.example.com/w1ab-success";
    const { org, ep } = await setup(
      ctx,
      "W1ab Egress Success Org",
      endpointUrl,
    );
    const run = async (
      event: string,
      at: number,
      fetchImpl: FetchImpl,
      payload?: string,
    ) => {
      const id = await seed(ctx, org, ep, event, at, { payload });
      setWebhookDeliveryFetchForTests(fetchImpl);
      const result = await ctx.t.action(
        internal.webhooks.delivery.dispatchDueWebhookDeliveries,
        { limit: 5, now: at },
      );
      return { id, result, row: await getRow(ctx, id) };
    };
    let captured: { url: string; init: RequestInit | undefined } | undefined;
    const success = await run(
      "w1ab-egress-success",
      now,
      async (input, init) => {
        captured = { url: String(input), init };
        return new Response(null, { status: 204 });
      },
    );
    expect(success.result).toMatchObject({
      processed: 1,
      delivered: 1,
      failed: 0,
      deadLettered: 0,
      cancelled: 0,
    });
    expect(success.row).toMatchObject({ status: "delivered", attempts: 1 });
    expect(captured, "fetch must be invoked once").toBeDefined();
    if (!captured) throw new Error("Missing captured webhook request");
    const { url, init } = captured;
    expect(url).toBe(endpointUrl);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    expect(init?.body).toBe(
      JSON.stringify({
        eventType: "booking.created",
        eventId: "w1ab-egress-success",
        deliveryId: success.id,
        data: { ok: true },
      }),
    );
    const body = String(init?.body);
    const headers = new Headers(init?.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get(WEBHOOK_EVENT_HEADER)).toBe("booking.created");
    expect(headers.get(WEBHOOK_EVENT_ID_HEADER)).toBe("w1ab-egress-success");
    expect(headers.get(WEBHOOK_DELIVERY_HEADER)).toBe(success.id);
    const sig = headers.get(WEBHOOK_SIGNATURE_HEADER);
    expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    if (!sig) throw new Error("Missing webhook signature header");
    const match = /^t=(\d+),v1=[0-9a-f]{64}$/.exec(sig);
    if (!match) throw new Error("Malformed webhook signature header");
    const timestamp = Number(match[1]);
    expect(Number.isSafeInteger(timestamp)).toBe(true);
    expect(
      Math.abs(timestamp - Math.floor(now / 1000)),
      "signature timestamp tracks the injected dispatch clock",
    ).toBeLessThanOrEqual(5);
    expect(
      verifyWebhookSignature(SECRET, sig, body, { nowSeconds: timestamp }),
      "signature verifies with the endpoint secret",
    ).toBe(true);
    expect(
      verifyWebhookSignature("wrong-secret-0123456789abcdef", sig, body, {
        nowSeconds: timestamp,
      }),
      "signature rejects a wrong secret",
    ).toBe(false);
    expect(
      verifyWebhookSignature(SECRET, sig, `${body} `, {
        nowSeconds: timestamp,
      }),
      "signature rejects a tampered body",
    ).toBe(false);
    // 3xx redirects are rejected without following.
    const redirect = await run(
      "w1ab-redirect-evt",
      now + 10_000,
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://127.0.0.1/secret" },
        }),
    );
    expect(redirect.result).toMatchObject({
      processed: 1,
      delivered: 0,
      failed: 1,
    });
    expect(redirect.row?.lastError).toBe("Redirect not allowed (HTTP 302)");
    // Thrown errors carrying tokens/emails are sanitized before persistence.
    const secretErr = await run(
      "w1ab-secret-err-evt",
      now + 20_000,
      async () => {
        throw new Error(
          "connect failed Authorization: Basic dXNlcjpwYXNz token=TOPSECRET123 https://user:pass@hooks.example.com/wh?key=QUERYSECRET999 for admin@example.com",
        );
      },
    );
    const errError = secretErr.row?.lastError ?? "";
    expect(errError).toContain("Authorization: [redacted]");
    expect(errError).toContain("token=[redacted]");
    expect(errError).toContain("https://hooks.example.com/wh");
    for (const secret of [
      "dXNlcjpwYXNz",
      "TOPSECRET123",
      "QUERYSECRET999",
      "user:pass",
      "admin@example.com",
    ]) {
      expect(errError).not.toContain(secret);
    }
    // Malformed JSON delivery payload never leaks raw payload content.
    const badPayload = await run(
      "w1ab-bad-json-evt",
      now + 30_000,
      async () => new Response(null, { status: 204 }),
      "secret=PAYLOAD_SECRET_999 victim@example.com \u0007 broken",
    );
    expect(badPayload.row?.lastError).toBe(
      "Invalid delivery payload: malformed JSON",
    );
    // Non-string object throws use the clean fallback; empty-message
    // DOMException preserves its error name.
    const objThrow = await run("w1ab-obj-throw-evt", now + 40_000, () =>
      Promise.reject({ toString: () => "RAW_INTERNAL_DETAIL" }),
    );
    expect(objThrow.row?.lastError).toBe("Webhook delivery failed");
    const domErr = await run("w1ab-dom-err-evt", now + 50_000, async () => {
      throw new DOMException("", "TimeoutError");
    });
    expect(domErr.row?.lastError).toBe("TimeoutError");
  });
  test("T06-03 regression: HTTP 200 with response.ok=false is recorded failed and retried", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 3_200_000;
    const { org, ep } = await setup(
      ctx,
      "W1ab Response Ok Contract Org",
      "https://webhook.example.com/w1ab-ok-false",
    );
    const id = await seed(ctx, org, ep, "w1ab-ok-false-evt", now);
    setWebhookDeliveryFetchForTests(
      async () => ({ status: 200, ok: false }) as Response,
    );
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
    expect(await getRow(ctx, id)).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "HTTP 200",
      nextAttemptAt: now + 30_000,
    });
    const actions = (await auditActions(ctx, org)).map((row) => row.action);
    expect(actions).toContain("webhookDelivery.failed");
    expect(actions).not.toContain("webhookDelivery.delivered");
  });
  test("dispatch hard-times-out non-cooperative fetch hangs and aborts signal", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 3_500_000;
    const { org, ep } = await setup(
      ctx,
      "W1ab Timeout Org",
      "https://webhook.example.com/w1ab-hang",
    );
    const id = await seed(ctx, org, ep, "w1ab-hang-evt", now);
    let aborted = false;
    const result = await ctx.t.action((actionCtx) =>
      dispatchDueWebhookDeliveries(
        actionCtx,
        { limit: 5, now },
        {
          timeoutMs: 15,
          fetchImpl: (_input, init) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
            });
            return new Promise<Response>(() => undefined);
          },
        },
      ),
    );
    expect(result).toMatchObject({ processed: 1, delivered: 0, failed: 1 });
    expect(aborted).toBe(true);
    expect((await getRow(ctx, id))?.lastError).toMatch(/timed out after 15ms/);
  });
  test("cancelWebhookDelivery clamps blank and overlong reasons and rejects missing or mismatched lease tokens", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 5_000_000;
    const { org, ep } = await setup(ctx, "Cancel Reason Clamping Org");
    const cancel = (
      deliveryId: Id<"webhookDeliveries">,
      leaseToken: number,
      reason: string,
    ) =>
      ctx.t.mutation(internal.webhooks.delivery.cancelWebhookDelivery, {
        deliveryId,
        leaseToken,
        reason,
      });
    const missing = await seed(ctx, org, ep, "cancel-missing", now);
    await ctx.t.run((c) => c.db.delete("webhookDeliveries", missing));
    const mismatch = await seed(ctx, org, ep, "cancel-mismatch", now, {
      leaseUntil: 8100,
    });
    const blank = await seed(ctx, org, ep, "cancel-blank", now, {
      leaseUntil: 8200,
    });
    const long = await seed(ctx, org, ep, "cancel-long", now, {
      leaseUntil: 8300,
    });
    for (const [id, leaseToken, reason, cancelled] of [
      [missing, 1, "missing", false],
      [mismatch, 8199, "mismatch", false],
      [blank, 8200, "   ", true],
      [long, 8300, "r".repeat(400), true],
    ] as const) {
      expect(await cancel(id, leaseToken, reason)).toEqual({ cancelled });
    }
    const audits = await auditActions(ctx, org);
    const details = (targetId: Id<"webhookDeliveries">) =>
      audits.find(
        (a) =>
          a.action === "webhookDelivery.cancelled" && a.targetId === targetId,
      )?.details;
    expect(details(blank)).toBe("booking.created Cancelled");
    expect(details(long)).toBe(`booking.created ${"r".repeat(300)}`);
  });
  test("claim and authorize cancel archived-org and missing-org deliveries with exact reasons and audits", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 2_000_000;
    const modes = ["archived", "missing"] as const;
    const reason = (mode: (typeof modes)[number]) =>
      mode === "archived" ? "Organization archived" : "Organization not found";
    const breakOrg = (
      organizationId: Id<"organizations">,
      mode: (typeof modes)[number],
    ) =>
      ctx.t.run((c) =>
        mode === "archived"
          ? c.db.patch("organizations", organizationId, { status: "archived" })
          : c.db.delete("organizations", organizationId),
      );
    // 1. Claim cancels archived-org delivery.
    for (const mode of modes) {
      const { org, ep } = await setup(
        ctx,
        `${mode === "archived" ? "Archived" : "Missing"} Claim Org`,
      );
      const id = await seed(ctx, org, ep, `${mode}-claim`, now);
      await breakOrg(org, mode);
      expect(await claim(ctx, now)).toEqual({
        deliveries: [],
        endpoints: [],
        cancelled: 1,
      });
      expect(await getRow(ctx, id)).toBeNull();
      const audits = await auditActions(ctx, org);
      expect(
        audits.find(
          (row) =>
            row.action === "webhookDelivery.cancelled" && row.targetId === id,
        )?.details,
      ).toBe(`booking.created ${reason(mode)}`);
    }
    // 2. Authorize cancels archived-org and missing-org deliveries after claim.
    for (const mode of modes) {
      const { org, ep } = await setup(ctx, `Authorize ${mode} Org`);
      const id = await seed(ctx, org, ep, `auth-${mode}`, now);
      const claimed = await claim(ctx, now);
      const lease = claimed.deliveries[0]?.leaseUntil;
      if (lease === undefined) throw new Error("claimed delivery missing");
      await breakOrg(org, mode);
      expect(await authorize(ctx, id, ep, lease)).toEqual({
        proceed: false,
        cancelled: true,
        stale: false,
        reason: reason(mode),
      });
      expect(await getRow(ctx, id)).toBeNull();
    }
  });
});
