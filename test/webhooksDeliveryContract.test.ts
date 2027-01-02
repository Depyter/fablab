import { afterEach, describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  setWebhookDeliveryFetchForTests,
  setWebhookDeliveryTimeoutForTests,
} from "../convex/webhooks/service/delivery";
import { verifyWebhookSignature } from "../convex/webhooks/service/signing";
import {
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from "../shared/webhook";
import { auditActions, createOrg } from "./fixtures";
import { setupUsers } from "./helper";
import { runWebhookAttempt, runWebhookJob } from "./webhookHelper";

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
  extra: { payload?: string; revision?: number } = {},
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
      ...(extra.revision !== undefined ? { revision: extra.revision } : {}),
    }),
  );
const getRow = (ctx: Ctx, id: Id<"webhookDeliveries">) =>
  ctx.t.run((c) => c.db.get("webhookDeliveries", id));

afterEach(() => {
  setWebhookDeliveryFetchForTests(null);
  setWebhookDeliveryTimeoutForTests(null);
});

describe("webhooks delivery service contract", () => {
  test("delivers signed envelope with manual redirects and verifies HMAC", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 3_000_000;
    const endpointUrl = "https://webhook.example.com/w1ab-success";
    const { org, ep } = await setup(
      ctx,
      "W1ab Egress Success Org",
      endpointUrl,
    );
    const id = await seed(ctx, org, ep, "w1ab-egress-success", now, {
      revision: 0,
    });
    let captured: { url: string; init: RequestInit | undefined } | undefined;
    setWebhookDeliveryFetchForTests(async (input, init) => {
      captured = { url: String(input), init };
      return new Response(null, { status: 204 });
    });

    await expect(runWebhookJob(ctx, id)).resolves.toMatchObject({
      kind: "success",
      returnValue: { kind: "delivered", statusCode: 204 },
    });
    expect(await getRow(ctx, id)).toMatchObject({
      status: "delivered",
      attempts: 1,
    });
    expect(captured, "fetch must be invoked once").toBeDefined();
    if (!captured) throw new Error("Missing captured webhook request");
    const { url, init } = captured;
    expect(url).toBe(endpointUrl);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.body).toBe(
      JSON.stringify({
        eventType: "booking.created",
        eventId: "w1ab-egress-success",
        deliveryId: id,
        data: { ok: true },
      }),
    );
    const body = String(init?.body);
    const headers = new Headers(init?.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get(WEBHOOK_EVENT_HEADER)).toBe("booking.created");
    expect(headers.get(WEBHOOK_EVENT_ID_HEADER)).toBe("w1ab-egress-success");
    expect(headers.get(WEBHOOK_DELIVERY_HEADER)).toBe(id);
    const sig = headers.get(WEBHOOK_SIGNATURE_HEADER);
    expect(sig).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    if (!sig) throw new Error("Missing webhook signature header");
    const timestamp = Number(/^t=(\d+),v1=/.exec(sig)?.[1]);
    expect(Number.isSafeInteger(timestamp)).toBe(true);
    expect(
      Math.abs(timestamp - Math.floor(Date.now() / 1000)),
    ).toBeLessThanOrEqual(5);
    await expect(
      verifyWebhookSignature(SECRET, sig, body, { nowSeconds: timestamp }),
    ).resolves.toBe(true);
    await expect(
      verifyWebhookSignature("wrong-secret-0123456789abcdef", sig, body, {
        nowSeconds: timestamp,
      }),
    ).resolves.toBe(false);
    await expect(
      verifyWebhookSignature(SECRET, sig, `${body} `, {
        nowSeconds: timestamp,
      }),
    ).resolves.toBe(false);
    const audits = await auditActions(ctx.t, org);
    expect(
      audits.some(
        (row) =>
          row.action === "webhookDelivery.delivered" && row.targetId === id,
      ),
    ).toBe(true);
  });

  test("revalidates endpoint URL at send time and skips fetch for blocked private literals", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 2_000_000;
    const { org, ep } = await setup(
      ctx,
      "W1ab URL Defense-in-Depth Org",
      "https://webhook.example.com/w1ab",
    );
    await ctx.t.run((c) =>
      c.db.patch("webhookEndpoints", ep, {
        url: "https://127.0.0.1/internal",
      }),
    );
    const id = await seed(ctx, org, ep, "w1ab-url-blocked-evt", now, {
      revision: 0,
    });
    let fetchCalls = 0;
    setWebhookDeliveryFetchForTests(async () => {
      fetchCalls++;
      return new Response("should not send", { status: 200 });
    });
    const result = await runWebhookAttempt(ctx, id);
    expect(result).toMatchObject({
      kind: "failed",
      error: expect.stringMatching(/Invalid webhook URL/),
    });
    expect(fetchCalls).toBe(0);
    expect(await getRow(ctx, id)).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: expect.stringMatching(/Invalid webhook URL/),
    });
  });

  test("4xx terminal failure dead-letters without retry, transient failures can recover", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 3_500_000;
    const { org, ep } = await setup(ctx, "W1ab Permanent vs Transient Org");
    const permanentId = await seed(ctx, org, ep, "w1ab-400", now, {
      revision: 0,
    });
    setWebhookDeliveryFetchForTests(
      async () => new Response("bad request", { status: 400 }),
    );
    await expect(runWebhookJob(ctx, permanentId)).resolves.toMatchObject({
      kind: "failed",
      error: "HTTP 400",
    });
    expect(await getRow(ctx, permanentId)).toMatchObject({
      status: "deadLetter",
      attempts: 1,
      lastError: "dead-lettered after 1 attempts: HTTP 400",
    });
    const permanentAudits = (await auditActions(ctx.t, org)).map(
      (row) => row.action,
    );
    expect(permanentAudits).toContain("webhookDelivery.failed");
    expect(permanentAudits).toContain("webhookDelivery.deadLettered");

    const transientId = await seed(ctx, org, ep, "w1ab-503", now, {
      revision: 0,
    });
    setWebhookDeliveryFetchForTests(
      async () => new Response("busy", { status: 503 }),
    );
    await expect(runWebhookAttempt(ctx, transientId)).resolves.toEqual({
      kind: "failed",
      error: "HTTP 503",
    });
    expect(await getRow(ctx, transientId)).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "HTTP 503",
    });
    expect(
      (await auditActions(ctx.t, org)).filter(
        (row) =>
          row.action === "webhookDelivery.deadLettered" &&
          row.targetId === transientId,
      ),
    ).toHaveLength(0);

    setWebhookDeliveryFetchForTests(
      async () => new Response(null, { status: 204 }),
    );
    await runWebhookJob(ctx, transientId);
    expect(await getRow(ctx, transientId)).toMatchObject({
      status: "delivered",
      attempts: 2,
    });
    expect((await getRow(ctx, transientId))?.lastError).toBeUndefined();
  });

  test("HTTP 200 with response.ok=false is failed and retried", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 3_200_000;
    const { org, ep } = await setup(
      ctx,
      "W1ab Response Ok Contract Org",
      "https://webhook.example.com/w1ab-ok-false",
    );
    const id = await seed(ctx, org, ep, "w1ab-ok-false-evt", now, {
      revision: 0,
    });
    setWebhookDeliveryFetchForTests(
      async () => ({ status: 200, ok: false }) as Response,
    );
    await runWebhookAttempt(ctx, id);
    expect(await getRow(ctx, id)).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "HTTP 200",
    });
    const actions = (await auditActions(ctx.t, org)).map((row) => row.action);
    expect(actions).toContain("webhookDelivery.failed");
    expect(actions).not.toContain("webhookDelivery.delivered");
  });

  test("sanitizes transport errors, rejects redirects, and handles malformed payloads", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 5_000_000;
    const { org, ep } = await setup(
      ctx,
      "W1ab Error Hygiene Org",
      "https://webhook.example.com/w1ab-errors",
    );
    const run = async (
      event: string,
      fetchImpl: FetchImpl,
      payload?: string,
    ) => {
      const id = await seed(ctx, org, ep, event, now, {
        revision: 0,
        ...(payload !== undefined ? { payload } : {}),
      });
      setWebhookDeliveryFetchForTests(fetchImpl);
      const result = await runWebhookAttempt(ctx, id);
      return { id, result, row: await getRow(ctx, id) };
    };

    const redirect = await run(
      "w1ab-redirect-evt",
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://127.0.0.1/secret" },
        }),
    );
    expect(redirect.result).toEqual({
      kind: "failed",
      error: "Redirect not allowed (HTTP 302)",
    });
    expect(redirect.row).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "Redirect not allowed (HTTP 302)",
    });

    const secretErr = await run("w1ab-secret-err-evt", async () => {
      throw new Error(
        "connect failed Authorization: Basic dXNlcjpwYXNz token=TOPSECRET123 https://user:pass@hooks.example.com/wh?key=QUERYSECRET999 for admin@example.com",
      );
    });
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

    const endpointSecretErr = await run(
      "w1ab-endpoint-secret-evt",
      async () => {
        throw new Error(`upstream rejected ${SECRET} unexpectedly`);
      },
    );
    const endpointSecretError = endpointSecretErr.row?.lastError ?? "";
    expect(endpointSecretError).not.toContain(SECRET);
    expect(endpointSecretError).toContain("[redacted]");
    const leakedAudits = (await auditActions(ctx.t, org)).filter(
      (row) => row.targetId === endpointSecretErr.id,
    );
    expect(leakedAudits.length).toBeGreaterThan(0);
    for (const audit of leakedAudits) {
      expect(String(audit.details ?? "")).not.toContain(SECRET);
    }

    const badPayload = await run(
      "w1ab-bad-json-evt",
      async () => new Response(null, { status: 204 }),
      "secret=PAYLOAD_SECRET_999 victim@example.com \u0007 broken",
    );
    expect(badPayload.row?.lastError).toBe(
      "Invalid delivery payload: malformed JSON",
    );

    const objThrow = await run("w1ab-obj-throw-evt", () =>
      Promise.reject({ toString: () => "RAW_INTERNAL_DETAIL" }),
    );
    expect(objThrow.row?.lastError).toBe("Webhook delivery failed");

    const domErr = await run("w1ab-dom-err-evt", async () => {
      throw new DOMException("", "TimeoutError");
    });
    expect(domErr.row?.lastError).toBe("TimeoutError");
  });

  test("hard-times-out non-cooperative fetch and aborts the native timeout signal", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 6_000_000;
    const { org, ep } = await setup(
      ctx,
      "W1ab Timeout Org",
      "https://webhook.example.com/w1ab-hang",
    );
    const id = await seed(ctx, org, ep, "w1ab-hang-evt", now, {
      revision: 0,
    });
    let aborted = false;
    setWebhookDeliveryTimeoutForTests(15);
    setWebhookDeliveryFetchForTests((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "TimeoutError"));
        });
      });
    });
    await runWebhookAttempt(ctx, id);
    expect(aborted).toBe(true);
    expect((await getRow(ctx, id))?.lastError).toMatch(/timed out after 15ms/);
  });

  test("stale endpoint revision returns structured cancelled result without transport", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 2_500_000;
    const { org, ep } = await setup(ctx, "W1ab Structured Stale Revision Org");
    const id = await seed(ctx, org, ep, "structured-stale-revision-evt", now, {
      revision: 0,
    });
    await ctx.t.run((c) => c.db.patch("webhookEndpoints", ep, { revision: 3 }));
    let fetchCalls = 0;
    setWebhookDeliveryFetchForTests(async () => {
      fetchCalls++;
      return new Response(null, { status: 204 });
    });
    const result = await runWebhookAttempt(ctx, id);
    expect(result).toEqual({
      kind: "success",
      returnValue: {
        kind: "cancelled",
        reason: expect.stringContaining("stale-revision"),
      },
    });
    expect(fetchCalls).toBe(0);
    expect(await getRow(ctx, id)).toMatchObject({
      status: "pending",
      attempts: 0,
    });
  });

  test("transport failure containing stale-revision dead-letters instead of cancelling", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 2_600_000;
    const { org, ep } = await setup(ctx, "W1ab Stale Revision Transport Org");
    const id = await seed(ctx, org, ep, "stale-revision-transport-evt", now, {
      revision: 0,
    });
    setWebhookDeliveryFetchForTests(async () => {
      throw new Error("DNS lookup failed for stale-revision.example.test");
    });
    const result = await runWebhookJob(ctx, id);
    expect(result).toMatchObject({
      kind: "failed",
      error: expect.stringContaining("stale-revision"),
    });
    const row = await getRow(ctx, id);
    expect(row).not.toBeNull();
    expect(row).toMatchObject({
      status: "deadLetter",
      attempts: 1,
    });
    expect(row?.lastError).toContain(
      "dead-lettered after 1 attempts: DNS lookup failed for stale-revision",
    );
    const audits = await auditActions(ctx.t, org);
    expect(
      audits.some(
        (row) =>
          row.action === "webhookDelivery.deadLettered" && row.targetId === id,
      ),
    ).toBe(true);
    expect(
      audits.some(
        (row) =>
          row.action === "webhookDelivery.cancelled" && row.targetId === id,
      ),
    ).toBe(false);
  });

  test("canceled Workpool completion dead-letters the pending delivery with audit", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 2_700_000;
    const { org, ep } = await setup(ctx, "W1ab Canceled Completion Org");
    const id = await seed(ctx, org, ep, "canceled-completion-evt", now, {
      revision: 0,
    });
    await ctx.t.mutation(internal.webhooks.delivery.onWebhookDeliveryComplete, {
      workId: "test-work" as never,
      context: { deliveryId: id },
      result: { kind: "canceled" },
    });
    expect(await getRow(ctx, id)).toMatchObject({
      status: "deadLetter",
      attempts: 1,
      lastError:
        "dead-lettered after 1 attempts: Webhook delivery job canceled",
    });
    const audits = await auditActions(ctx.t, org);
    expect(
      audits.some(
        (row) =>
          row.action === "webhookDelivery.deadLettered" &&
          row.targetId === id &&
          row.details?.includes("Webhook delivery job canceled"),
      ),
    ).toBe(true);
    expect(
      audits.some(
        (row) =>
          row.action === "webhookDelivery.cancelled" && row.targetId === id,
      ),
    ).toBe(false);
  });

  test("inactive, archived, missing, unsubscribed, and stale-revision rows are cancelled with audits", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 2_000_000;
    const expectCancelled = async (
      label: string,
      setupRow: (
        org: Id<"organizations">,
        ep: Id<"webhookEndpoints">,
      ) => Promise<Id<"webhookDeliveries">>,
      expectedReason: string | RegExp,
    ) => {
      const { org, ep } = await setup(ctx, `${label} Org`);
      const id = await setupRow(org, ep);
      await runWebhookJob(ctx, id);
      expect(await getRow(ctx, id), label).toBeNull();
      const cancelled = (await auditActions(ctx.t, org)).find(
        (row) =>
          row.action === "webhookDelivery.cancelled" && row.targetId === id,
      );
      if (typeof expectedReason === "string") {
        expect(cancelled?.details, label).toBe(
          `booking.created ${expectedReason}`,
        );
      } else {
        expect(cancelled?.details, label).toMatch(expectedReason);
      }
    };

    await expectCancelled(
      "Inactive Endpoint",
      async (org, ep) => {
        await ctx.t.run((c) =>
          c.db.patch("webhookEndpoints", ep, { active: false }),
        );
        return await seed(ctx, org, ep, "inactive-evt", now, { revision: 0 });
      },
      "Webhook endpoint is inactive",
    );

    await expectCancelled(
      "Unsubscribed Endpoint",
      async (org, ep) => {
        await ctx.t.run((c) =>
          c.db.patch("webhookEndpoints", ep, { events: ["payment.recorded"] }),
        );
        return await seed(ctx, org, ep, "unsubscribed-evt", now, {
          revision: 0,
        });
      },
      "Webhook endpoint is not subscribed to this event",
    );

    const archived = await setup(ctx, "Archived Org");
    await ctx.t.run((c) =>
      c.db.patch("organizations", archived.org, { status: "archived" }),
    );
    const archivedId = await seed(
      ctx,
      archived.org,
      archived.ep,
      "archived-evt",
      now,
      { revision: 0 },
    );
    await runWebhookJob(ctx, archivedId);
    expect(await getRow(ctx, archivedId)).toBeNull();
    expect(
      (await auditActions(ctx.t, archived.org)).find(
        (row) =>
          row.action === "webhookDelivery.cancelled" &&
          row.targetId === archivedId,
      )?.details,
    ).toBe("booking.created Organization archived");

    const missingOrg = await setup(ctx, "Missing Org");
    await ctx.t.run((c) => c.db.delete("organizations", missingOrg.org));
    const missingOrgId = await seed(
      ctx,
      missingOrg.org,
      missingOrg.ep,
      "missing-org-evt",
      now,
      { revision: 0 },
    );
    await runWebhookJob(ctx, missingOrgId);
    expect(await getRow(ctx, missingOrgId)).toBeNull();
    expect(
      (await auditActions(ctx.t, missingOrg.org)).find(
        (row) =>
          row.action === "webhookDelivery.cancelled" &&
          row.targetId === missingOrgId,
      )?.details,
    ).toBe("booking.created Organization not found");

    await expectCancelled(
      "Stale Revision",
      async (org, ep) => {
        const id = await seed(ctx, org, ep, "stale-revision-evt", now, {
          revision: 0,
        });
        await ctx.t.run((c) =>
          c.db.patch("webhookEndpoints", ep, { revision: 3 }),
        );
        return id;
      },
      /stale-revision/,
    );
  });
});
