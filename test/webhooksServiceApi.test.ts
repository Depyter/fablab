import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import {
  claimDueWebhookDeliveries,
  enqueueWebhookDeliveriesForEvent,
  getWebhookDeliveryFailureProjection,
  isFailedWebhookDelivery,
  listActiveWebhookEndpointsForOrg,
  sanitizeWebhookEventPayload,
  WEBHOOK_DELIVERY_CONFIG,
} from "../convex/webhooks/service";
import { insertOrg } from "./fixtures";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type OrgId = Id<"organizations">;
type EpId = Id<"webhookEndpoints">;
type DeliveryStatus = "pending" | "delivered" | "failed" | "deadLetter";
const addEndpoint = (
  ctx: Ctx,
  org: OrgId,
  url: string,
  events: string[],
  active = true,
) =>
  ctx.t.run((c) =>
    c.db.insert("webhookEndpoints", {
      organizationId: org,
      url,
      secret: "whsec_service_api_test_0123456789abcdef",
      active,
      events,
    }),
  );
const addDelivery = (
  ctx: Ctx,
  org: OrgId,
  ep: EpId,
  event: string,
  status: DeliveryStatus,
  x: { attempts?: number; lastError?: string } = {},
) =>
  ctx.t.run((c) =>
    c.db.insert("webhookDeliveries", {
      organizationId: org,
      endpointId: ep,
      eventId: event,
      eventType: "booking.created",
      payload: JSON.stringify({ ok: true }),
      status,
      attempts: x.attempts ?? 1,
      nextAttemptAt: 0,
      ...(x.lastError !== undefined ? { lastError: x.lastError } : {}),
    }),
  );
const deliveriesForOrg = (ctx: Ctx, org: OrgId) =>
  ctx.t.run((c) =>
    c.db
      .query("webhookDeliveries")
      .withIndex("by_org", (q) => q.eq("organizationId", org))
      .collect(),
  );
describe("webhooks service API", () => {
  test("failed delivery read helpers are org-scoped, bounded, and report truncation", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Webhooks API Org A");
    const orgB = await insertOrg(ctx, "Webhooks API Org B");
    const endpointA = await addEndpoint(ctx, orgA, "https://example.org/a", [
      "*",
    ]);
    const endpointB = await addEndpoint(ctx, orgB, "https://example.org/b", [
      "*",
    ]);
    const deliver = (
      event: string,
      status: DeliveryStatus,
      x: { attempts?: number; lastError?: string } = {},
    ) => addDelivery(ctx, orgA, endpointA, event, status, x);
    const projection = (
      org: OrgId,
      x: { scanLimit?: number; recentLimit?: number } = {},
    ) =>
      ctx.t.run((c) =>
        getWebhookDeliveryFailureProjection(c, { organizationId: org, ...x }),
      );
    const failedNoError = await deliver("evt-failed-no-error", "failed", {
      attempts: 2,
    });
    const deadWithError = await deliver("evt-dead", "deadLetter", {
      attempts: 5,
      lastError: "dead hook",
    });
    const failedWithError = await deliver("evt-failed-error", "failed", {
      attempts: 3,
      lastError: "timeout",
    });
    await deliver("evt-delivered", "delivered");
    await deliver("evt-pending", "pending");
    const orgBFailure = await addDelivery(
      ctx,
      orgB,
      endpointB,
      "evt-other-org",
      "failed",
      { lastError: "other" },
    );
    const result = await projection(orgA);
    expect(result).toMatchObject({
      count: 3,
      scanned: 5,
      truncated: false,
      recentTruncated: false,
      byStatus: { failed: 2, deadLetter: 1 },
    });
    expect(result.recent).toHaveLength(3);
    expect(result.recent.map((r) => r.deliveryId)).toEqual(
      expect.arrayContaining([failedNoError, deadWithError, failedWithError]),
    );
    expect(result.recent.map((r) => r.deliveryId)).not.toContain(orgBFailure);
    expect(result.recent.find((r) => r.deliveryId === failedNoError)).toEqual({
      deliveryId: failedNoError,
      eventId: "evt-failed-no-error",
      eventType: "booking.created",
      status: "failed",
      attempts: 2,
      lastError: null,
      createdAt: expect.any(Number),
    });
    expect(
      result.recent.find((r) => r.deliveryId === deadWithError),
    ).toMatchObject({
      status: "deadLetter",
      attempts: 5,
      lastError: "dead hook",
    });
    for (const row of result.recent) {
      for (const field of ["payload", "secret", "url"] as const) {
        expect(row).not.toHaveProperty(field);
      }
    }
    const orgC = await insertOrg(ctx, "Webhooks API Org C");
    const endpointC = await addEndpoint(ctx, orgC, "https://example.org/c", [
      "*",
    ]);
    for (let i = 0; i < 5; i += 1) {
      await addDelivery(
        ctx,
        orgC,
        endpointC,
        `evt-c-${i}`,
        i % 2 === 0 ? "failed" : "deadLetter",
        { lastError: `error-${i}` },
      );
    }
    const capped = await projection(orgC, { scanLimit: 2, recentLimit: 1 });
    expect(capped).toMatchObject({
      count: 2,
      scanned: 2,
      truncated: true,
      recentTruncated: true,
    });
    expect(capped.recent).toHaveLength(1);
    expect(capped.byStatus.failed + capped.byStatus.deadLetter).toBe(2);
    for (const [status, expected] of [
      ["failed", true],
      ["deadLetter", true],
      ["delivered", false],
      ["pending", false],
    ] as const) {
      expect(isFailedWebhookDelivery({ status })).toBe(expected);
    }
    for (const [field, badValues] of [
      ["scanLimit", [0, -1, 1.5, 201, Number.NaN]],
      ["recentLimit", [0, -1, 1.5, 201, Number.POSITIVE_INFINITY]],
    ] as const) {
      for (const value of badValues) {
        await expect(
          projection(
            orgC,
            field === "scanLimit"
              ? { scanLimit: value }
              : { recentLimit: value },
          ),
        ).rejects.toThrow(
          new RegExp(`${field} must be an integer in \\[1, 200\\]`),
        );
      }
    }
  });
  test("outbox fanout is org-scoped, sanitizes payloads, and dedupes replays", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Webhooks Fanout Org A");
    const orgB = await insertOrg(ctx, "Webhooks Fanout Org B");
    const add = (url: string, events: string[], active = true) =>
      addEndpoint(ctx, orgA, url, events, active);
    const wildcard = await add("https://example.org/wildcard", ["*"]);
    const specific = await add("https://example.org/specific", [
      "occurrence.cancelled",
    ]);
    const unrelated = await add("https://example.org/unrelated", [
      "booking.created",
    ]);
    await add("https://example.org/inactive", ["*"], false);
    await addEndpoint(ctx, orgB, "https://example.org/other-org", ["*"]);
    const activeEndpoints = await ctx.t.run((c) =>
      listActiveWebhookEndpointsForOrg(c, orgA),
    );
    expect(activeEndpoints.map((e) => e._id).sort()).toEqual(
      [wildcard, specific, unrelated].sort(),
    );
    for (const active of activeEndpoints) {
      expect(active).not.toHaveProperty("secret");
      expect(active).not.toHaveProperty("url");
    }
    const rawPayload = JSON.stringify({
      occurrenceId: "occ-1",
      eventTypeId: "event-type-1",
      actorProfileId: "actor-1",
      notifyProfileIds: ["profile-1", "profile-2"],
    });
    const sanitize = (eventType: string, payload: string) =>
      sanitizeWebhookEventPayload(eventType, payload);
    const once = sanitize("occurrence.cancelled", rawPayload);
    expect(once).toBe(
      JSON.stringify({
        occurrenceId: "occ-1",
        eventTypeId: "event-type-1",
        actorProfileId: "actor-1",
      }),
    );
    expect(sanitize("occurrence.cancelled", once)).toBe(once);
    expect(sanitize("booking.created", rawPayload)).toBe(rawPayload);
    expect(sanitize("occurrence.cancelled", "{")).toBe("{");
    expect(sanitize("occurrence.cancelled", "[]")).toBe("[]");
    const now = Date.now() + 5_000_000;
    const enqueueArgs = {
      organizationId: orgA,
      eventId: "evt-fanout-1",
      eventType: "occurrence.cancelled",
      payload: rawPayload,
      now,
    };
    const enqueue = () =>
      ctx.t.run((c) => enqueueWebhookDeliveriesForEvent(c, enqueueArgs));
    expect(await enqueue()).toBe(2);
    const deliveries = await deliveriesForOrg(ctx, orgA);
    expect(deliveries).toHaveLength(2);
    expect(deliveries.map((d) => d.endpointId).sort()).toEqual(
      [wildcard, specific].sort(),
    );
    for (const delivery of deliveries) {
      expect(delivery).toMatchObject({
        organizationId: orgA,
        eventId: "evt-fanout-1",
        eventType: "occurrence.cancelled",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
      });
      const payload = JSON.parse(delivery.payload) as Record<string, unknown>;
      expect(payload).not.toHaveProperty("notifyProfileIds");
      expect(payload).toMatchObject({
        occurrenceId: "occ-1",
        eventTypeId: "event-type-1",
        actorProfileId: "actor-1",
      });
    }
    expect(await deliveriesForOrg(ctx, orgB)).toEqual([]);
    expect(await enqueue()).toBe(0);
    expect(await deliveriesForOrg(ctx, orgA)).toHaveLength(2);
    const claimed = await ctx.t.run((c) =>
      claimDueWebhookDeliveries(c, { limit: 2, now }),
    );
    expect(claimed.deliveries).toHaveLength(2);
    expect(claimed.deliveries[0]?.leaseUntil).toBe(
      now + WEBHOOK_DELIVERY_CONFIG.minClaimLeaseMs,
    );
    expect(claimed.endpoints).toHaveLength(2);
    await expect(
      ctx.t.run((c) =>
        enqueueWebhookDeliveriesForEvent(c, {
          ...enqueueArgs,
          eventId: "evt-fanout-invalid-now",
          now: 1.5,
        }),
      ),
    ).rejects.toThrow(/now must be an epoch-ms safe integer/);
  });
});
