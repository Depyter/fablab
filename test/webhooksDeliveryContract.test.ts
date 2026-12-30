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
import { setupUsers } from "./helper";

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
    leaseUntil?: number;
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
      ...(args.leaseUntil !== undefined ? { leaseUntil: args.leaseUntil } : {}),
    }),
  );
}

afterEach(() => {
  setWebhookDeliveryFetchForTests(null);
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

  test("dispatch re-validates endpoint URL at send time and skips fetch for blocked private literals", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 2_000_000;
    const { organizationId, endpointId } = await setupWebhookFixture(
      ctx,
      "W1ab URL Defense-in-Depth Org",
      "https://webhook.example.com/w1ab",
    );
    // Simulate a legacy/corrupted private URL stored in DB: dispatch must fail
    // closed via validateWebhookUrl before invoking fetch.
    await ctx.t.run((c) =>
      c.db.patch("webhookEndpoints", endpointId, {
        url: "https://127.0.0.1/internal",
      }),
    );
    const deliveryId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "w1ab-url-blocked-evt",
      nextAttemptAt: now,
    });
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
    const row = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", deliveryId),
    );
    expect(row).toMatchObject({ status: "failed", attempts: 1 });
    expect(row?.lastError).toMatch(/Invalid webhook URL/);
  });

  test("dispatch sends signed envelope with manual redirects and sanitizes transport errors", async () => {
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
    let captured: { url: string; init: RequestInit | undefined } | undefined;
    setWebhookDeliveryFetchForTests(async (input, init) => {
      captured = { url: String(input), init };
      return new Response(null, { status: 204 });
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

    // 3xx redirects are rejected without following, and thrown errors carrying
    // tokens/emails are sanitized before persistence and audit.
    const redirectDeliveryId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "w1ab-redirect-evt",
      nextAttemptAt: now + 10_000,
    });
    setWebhookDeliveryFetchForTests(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://127.0.0.1/secret" },
        }),
    );
    const redirectResult = await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 5, now: now + 10_000 },
    );
    expect(redirectResult).toMatchObject({
      processed: 1,
      delivered: 0,
      failed: 1,
    });
    const redirectRow = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", redirectDeliveryId),
    );
    expect(redirectRow?.lastError).toBe("Redirect not allowed (HTTP 302)");

    const secretErrDeliveryId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "w1ab-secret-err-evt",
      nextAttemptAt: now + 20_000,
    });
    setWebhookDeliveryFetchForTests(async () => {
      throw new Error(
        "connect failed Authorization: Basic dXNlcjpwYXNz token=TOPSECRET123 https://user:pass@hooks.example.com/wh?key=QUERYSECRET999 for admin@example.com",
      );
    });
    await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 5, now: now + 20_000 },
    );
    const errRow = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", secretErrDeliveryId),
    );
    expect(errRow?.lastError).toContain("Authorization: [redacted]");
    expect(errRow?.lastError).toContain("token=[redacted]");
    expect(errRow?.lastError).toContain("https://hooks.example.com/wh");
    expect(errRow?.lastError).not.toContain("dXNlcjpwYXNz");
    expect(errRow?.lastError).not.toContain("TOPSECRET123");
    expect(errRow?.lastError).not.toContain("QUERYSECRET999");
    expect(errRow?.lastError).not.toContain("user:pass");
    expect(errRow?.lastError).not.toContain("admin@example.com");

    // Malformed JSON delivery payload never leaks raw payload content.
    const badPayloadId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "w1ab-bad-json-evt",
      nextAttemptAt: now + 30_000,
      payload: "secret=PAYLOAD_SECRET_999 victim@example.com \u0007 broken",
    });
    await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 5, now: now + 30_000 },
    );
    const badPayloadRow = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", badPayloadId),
    );
    expect(badPayloadRow?.lastError).toBe(
      "Invalid delivery payload: malformed JSON",
    );

    // Non-string object throws use the clean fallback (never "[object Object]"),
    // and empty-message DOMException preserves its error name ("TimeoutError").
    const objThrowId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "w1ab-obj-throw-evt",
      nextAttemptAt: now + 40_000,
    });
    setWebhookDeliveryFetchForTests(() =>
      Promise.reject({ toString: () => "RAW_INTERNAL_DETAIL" }),
    );
    await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 5, now: now + 40_000 },
    );
    const objThrowRow = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", objThrowId),
    );
    expect(objThrowRow?.lastError).toBe("Webhook delivery failed");

    const domErrId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "w1ab-dom-err-evt",
      nextAttemptAt: now + 50_000,
    });
    setWebhookDeliveryFetchForTests(async () => {
      throw new DOMException("", "TimeoutError");
    });
    await ctx.t.action(
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      { limit: 5, now: now + 50_000 },
    );
    const domErrRow = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", domErrId),
    );
    expect(domErrRow?.lastError).toBe("TimeoutError");
  });

  test("dispatch hard-times-out non-cooperative fetch hangs and aborts signal", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 3_500_000;
    const { organizationId, endpointId } = await setupWebhookFixture(
      ctx,
      "W1ab Timeout Org",
      "https://webhook.example.com/w1ab-hang",
    );
    const hangId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "w1ab-hang-evt",
      nextAttemptAt: now,
    });
    let hangSignalAborted = false;
    const hangResult = await ctx.t.action((actionCtx) =>
      dispatchDueWebhookDeliveries(
        actionCtx,
        { limit: 5, now },
        {
          timeoutMs: 15,
          fetchImpl: (_input, init) => {
            init?.signal?.addEventListener("abort", () => {
              hangSignalAborted = true;
            });
            return new Promise<Response>(() => undefined);
          },
        },
      ),
    );
    expect(hangResult).toMatchObject({ processed: 1, delivered: 0, failed: 1 });
    expect(hangSignalAborted).toBe(true);
    const hangRow = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", hangId),
    );
    expect(hangRow?.lastError).toMatch(/timed out after 15ms/);
  });

  test("cancelWebhookDelivery clamps blank and overlong reasons and rejects missing or mismatched lease tokens", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 5_000_000;
    const { organizationId, endpointId } = await setupWebhookFixture(
      ctx,
      "Cancel Reason Clamping Org",
    );

    const missingDeliveryId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "cancel-missing",
      nextAttemptAt: now,
    });
    await ctx.t.run((c) => c.db.delete("webhookDeliveries", missingDeliveryId));

    expect(
      await ctx.t.mutation(internal.webhooks.delivery.cancelWebhookDelivery, {
        deliveryId: missingDeliveryId,
        leaseToken: 1,
        reason: "missing",
      }),
    ).toEqual({ cancelled: false });

    const mismatchId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "cancel-mismatch",
      nextAttemptAt: now,
      leaseUntil: 8100,
    });
    expect(
      await ctx.t.mutation(internal.webhooks.delivery.cancelWebhookDelivery, {
        deliveryId: mismatchId,
        leaseToken: 8199,
        reason: "mismatch",
      }),
    ).toEqual({ cancelled: false });

    const blankReasonId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "cancel-blank",
      nextAttemptAt: now,
      leaseUntil: 8200,
    });
    expect(
      await ctx.t.mutation(internal.webhooks.delivery.cancelWebhookDelivery, {
        deliveryId: blankReasonId,
        leaseToken: 8200,
        reason: "   ",
      }),
    ).toEqual({ cancelled: true });

    const longReasonId = await seedDelivery(ctx, {
      organizationId,
      endpointId,
      eventId: "cancel-long",
      nextAttemptAt: now,
      leaseUntil: 8300,
    });
    expect(
      await ctx.t.mutation(internal.webhooks.delivery.cancelWebhookDelivery, {
        deliveryId: longReasonId,
        leaseToken: 8300,
        reason: "r".repeat(400),
      }),
    ).toEqual({ cancelled: true });

    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    expect(
      audits.find(
        (a) =>
          a.action === "webhookDelivery.cancelled" &&
          a.targetId === blankReasonId,
      )?.details,
    ).toBe("booking.created Cancelled");
    expect(
      audits.find(
        (a) =>
          a.action === "webhookDelivery.cancelled" &&
          a.targetId === longReasonId,
      )?.details,
    ).toBe(`booking.created ${"r".repeat(300)}`);
  });

  test("claim and authorize cancel archived-org and missing-org deliveries with exact reasons and audits", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 2_000_000;

    // 1. Claim cancels archived-org delivery.
    const archivedOrgFixture = await setupWebhookFixture(
      ctx,
      "Archived Claim Org",
    );
    const archivedClaimDelivery = await seedDelivery(ctx, {
      organizationId: archivedOrgFixture.organizationId,
      endpointId: archivedOrgFixture.endpointId,
      eventId: "archived-claim",
      nextAttemptAt: now,
    });
    await ctx.t.run((c) =>
      c.db.patch("organizations", archivedOrgFixture.organizationId, {
        status: "archived",
      }),
    );
    expect(
      await ctx.t.run((c) => claimDueWebhookDeliveries(c, { limit: 5, now })),
    ).toEqual({ deliveries: [], endpoints: [], cancelled: 1 });
    expect(
      await ctx.t.run((c) =>
        c.db.get("webhookDeliveries", archivedClaimDelivery),
      ),
    ).toBeNull();
    const archivedAudits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) =>
          q.eq("organizationId", archivedOrgFixture.organizationId),
        )
        .collect(),
    );
    expect(
      archivedAudits.find(
        (row) =>
          row.action === "webhookDelivery.cancelled" &&
          row.targetId === archivedClaimDelivery,
      )?.details,
    ).toBe("booking.created Organization archived");

    // 2. Claim cancels missing-org delivery.
    const missingOrgFixture = await setupWebhookFixture(
      ctx,
      "Missing Claim Org",
    );
    const missingClaimDelivery = await seedDelivery(ctx, {
      organizationId: missingOrgFixture.organizationId,
      endpointId: missingOrgFixture.endpointId,
      eventId: "missing-claim",
      nextAttemptAt: now,
    });
    await ctx.t.run((c) =>
      c.db.delete("organizations", missingOrgFixture.organizationId),
    );
    expect(
      await ctx.t.run((c) => claimDueWebhookDeliveries(c, { limit: 5, now })),
    ).toEqual({ deliveries: [], endpoints: [], cancelled: 1 });
    const missingAudits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) =>
          q.eq("organizationId", missingOrgFixture.organizationId),
        )
        .collect(),
    );
    expect(
      missingAudits.find(
        (row) =>
          row.action === "webhookDelivery.cancelled" &&
          row.targetId === missingClaimDelivery,
      )?.details,
    ).toBe("booking.created Organization not found");

    // 3. Authorize cancels archived-org and missing-org deliveries after claim.
    for (const mode of ["archived", "missing"] as const) {
      const f = await setupWebhookFixture(ctx, `Authorize ${mode} Org`);
      const deliveryId = await seedDelivery(ctx, {
        organizationId: f.organizationId,
        endpointId: f.endpointId,
        eventId: `auth-${mode}`,
        nextAttemptAt: now,
      });
      const claimed = await ctx.t.run((c) =>
        claimDueWebhookDeliveries(c, { limit: 5, now }),
      );
      const lease = claimed.deliveries[0]?.leaseUntil;
      if (lease === undefined) throw new Error("claimed delivery missing");
      if (mode === "archived") {
        await ctx.t.run((c) =>
          c.db.patch("organizations", f.organizationId, { status: "archived" }),
        );
      } else {
        await ctx.t.run((c) => c.db.delete("organizations", f.organizationId));
      }
      const expectedReason =
        mode === "archived"
          ? "Organization archived"
          : "Organization not found";
      expect(
        await ctx.t.run((c) =>
          authorizeWebhookDelivery(c, {
            deliveryId,
            endpointId: f.endpointId,
            eventType: "booking.created",
            snapshotUrl: "https://example.org/w1ab-hook",
            snapshotSecret: SECRET,
            leaseToken: lease,
          }),
        ),
      ).toEqual({
        proceed: false,
        cancelled: true,
        stale: false,
        reason: expectedReason,
      });
      expect(
        await ctx.t.run((c) => c.db.get("webhookDeliveries", deliveryId)),
      ).toBeNull();
    }
  });
});
