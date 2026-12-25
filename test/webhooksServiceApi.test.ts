import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import {
  claimDueWebhookDeliveries,
  countWebhookDeliveriesByOrgStatus,
  enqueueWebhookDeliveriesForEvent,
  getWebhookDeliveryFailureProjection,
  isFailedWebhookDelivery,
  listActiveWebhookEndpointsForOrg,
  listFailedWebhookDeliveriesForOrg,
  sanitizeWebhookEventPayload,
  WEBHOOK_DELIVERY_CONFIG,
} from "../convex/webhooks/service";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function insertOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return await ctx.t.run((c) =>
    c.db.insert("organizations", {
      name,
      slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    }),
  );
}

async function insertEndpoint(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    url: string;
    active: boolean;
    events: string[];
  },
): Promise<Id<"webhookEndpoints">> {
  return await ctx.t.run((c) =>
    c.db.insert("webhookEndpoints", {
      organizationId: args.organizationId,
      url: args.url,
      secret: "whsec_service_api_test_0123456789abcdef",
      active: args.active,
      events: args.events,
    }),
  );
}

async function insertDelivery(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    endpointId: Id<"webhookEndpoints">;
    eventId: string;
    eventType?: string;
    status: "pending" | "delivered" | "failed" | "deadLetter";
    attempts?: number;
    lastError?: string;
    nextAttemptAt?: number;
    payload?: string;
  },
): Promise<Id<"webhookDeliveries">> {
  return await ctx.t.run((c) =>
    c.db.insert("webhookDeliveries", {
      organizationId: args.organizationId,
      endpointId: args.endpointId,
      eventId: args.eventId,
      eventType: args.eventType ?? "booking.created",
      payload: args.payload ?? JSON.stringify({ ok: true }),
      status: args.status,
      attempts: args.attempts ?? 1,
      nextAttemptAt: args.nextAttemptAt ?? 0,
      ...(args.lastError !== undefined ? { lastError: args.lastError } : {}),
    }),
  );
}

describe("webhooks service API", () => {
  test("failed delivery read helpers are org-scoped, bounded, and report truncation", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Webhooks API Org A");
    const orgB = await insertOrg(ctx, "Webhooks API Org B");
    const endpointA = await insertEndpoint(ctx, {
      organizationId: orgA,
      url: "https://example.org/a",
      active: true,
      events: ["*"],
    });
    const endpointB = await insertEndpoint(ctx, {
      organizationId: orgB,
      url: "https://example.org/b",
      active: true,
      events: ["*"],
    });
    const failedNoError = await insertDelivery(ctx, {
      organizationId: orgA,
      endpointId: endpointA,
      eventId: "evt-failed-no-error",
      status: "failed",
      attempts: 2,
    });
    const deadWithError = await insertDelivery(ctx, {
      organizationId: orgA,
      endpointId: endpointA,
      eventId: "evt-dead",
      status: "deadLetter",
      attempts: 5,
      lastError: "dead hook",
    });
    const failedWithError = await insertDelivery(ctx, {
      organizationId: orgA,
      endpointId: endpointA,
      eventId: "evt-failed-error",
      status: "failed",
      attempts: 3,
      lastError: "timeout",
    });
    await insertDelivery(ctx, {
      organizationId: orgA,
      endpointId: endpointA,
      eventId: "evt-delivered",
      status: "delivered",
    });
    await insertDelivery(ctx, {
      organizationId: orgA,
      endpointId: endpointA,
      eventId: "evt-pending",
      status: "pending",
    });
    const orgBFailure = await insertDelivery(ctx, {
      organizationId: orgB,
      endpointId: endpointB,
      eventId: "evt-other-org",
      status: "failed",
      lastError: "other",
    });

    const projection = await ctx.t.run((c) =>
      getWebhookDeliveryFailureProjection(c, { organizationId: orgA }),
    );
    expect(projection.count).toBe(3);
    expect(projection.scanned).toBe(5);
    expect(projection.truncated).toBe(false);
    expect(projection.recentTruncated).toBe(false);
    expect(projection.byStatus).toEqual({ failed: 2, deadLetter: 1 });
    expect(projection.recent).toHaveLength(3);
    expect(projection.recent.map((row) => row.deliveryId)).toEqual(
      expect.arrayContaining([failedNoError, deadWithError, failedWithError]),
    );
    expect(projection.recent.map((row) => row.deliveryId)).not.toContain(
      orgBFailure,
    );
    expect(
      projection.recent.find((row) => row.deliveryId === failedNoError),
    ).toEqual({
      deliveryId: failedNoError,
      eventId: "evt-failed-no-error",
      eventType: "booking.created",
      status: "failed",
      attempts: 2,
      lastError: null,
      createdAt: expect.any(Number),
    });
    expect(
      projection.recent.find((row) => row.deliveryId === deadWithError),
    ).toMatchObject({
      status: "deadLetter",
      attempts: 5,
      lastError: "dead hook",
    });
    for (const row of projection.recent) {
      expect(row).not.toHaveProperty("payload");
      expect(row).not.toHaveProperty("secret");
      expect(row).not.toHaveProperty("url");
    }

    const counts = await ctx.t.run((c) =>
      countWebhookDeliveriesByOrgStatus(c, { organizationId: orgA }),
    );
    expect(counts).toEqual({
      total: 5,
      pending: 1,
      delivered: 1,
      failed: 2,
      deadLetter: 1,
      scanned: 5,
      truncated: false,
    });
    const orgBCounts = await ctx.t.run((c) =>
      countWebhookDeliveriesByOrgStatus(c, { organizationId: orgB }),
    );
    expect(orgBCounts).toEqual({
      total: 1,
      pending: 0,
      delivered: 0,
      failed: 1,
      deadLetter: 0,
      scanned: 1,
      truncated: false,
    });

    // Truncation semantics on a dedicated org: five failures total.
    const orgC = await insertOrg(ctx, "Webhooks API Org C");
    const endpointC = await insertEndpoint(ctx, {
      organizationId: orgC,
      url: "https://example.org/c",
      active: true,
      events: ["*"],
    });
    const failuresC: Array<Id<"webhookDeliveries">> = [];
    for (let i = 0; i < 5; i += 1) {
      failuresC.push(
        await insertDelivery(ctx, {
          organizationId: orgC,
          endpointId: endpointC,
          eventId: `evt-c-${i}`,
          status: i % 2 === 0 ? "failed" : "deadLetter",
          lastError: `error-${i}`,
        }),
      );
    }

    const cappedProjection = await ctx.t.run((c) =>
      getWebhookDeliveryFailureProjection(c, {
        organizationId: orgC,
        scanLimit: 2,
        recentLimit: 1,
      }),
    );
    expect(cappedProjection).toMatchObject({
      count: 2,
      scanned: 2,
      truncated: true,
      recentTruncated: true,
    });
    expect(cappedProjection.recent).toHaveLength(1);
    expect(
      cappedProjection.byStatus.failed + cappedProjection.byStatus.deadLetter,
    ).toBe(2);

    const boundedList = await ctx.t.run((c) =>
      listFailedWebhookDeliveriesForOrg(c, {
        organizationId: orgC,
        limit: 1,
        scanLimit: 2,
      }),
    );
    expect(boundedList.deliveries).toHaveLength(1);
    expect(boundedList.count).toBe(2);
    expect(boundedList.scanned).toBe(2);
    expect(boundedList.scanTruncated).toBe(true);
    expect(boundedList.truncated).toBe(true);

    const listCappedByLimit = await ctx.t.run((c) =>
      listFailedWebhookDeliveriesForOrg(c, {
        organizationId: orgC,
        limit: 2,
        scanLimit: 200,
      }),
    );
    expect(listCappedByLimit.deliveries).toHaveLength(2);
    expect(listCappedByLimit.count).toBe(5);
    expect(listCappedByLimit.scanned).toBe(5);
    expect(listCappedByLimit.scanTruncated).toBe(false);
    expect(listCappedByLimit.truncated).toBe(true);
    expect(listCappedByLimit.byStatus).toEqual({ failed: 3, deadLetter: 2 });

    const fullList = await ctx.t.run((c) =>
      listFailedWebhookDeliveriesForOrg(c, { organizationId: orgC }),
    );
    expect(fullList.deliveries).toHaveLength(5);
    expect(fullList.truncated).toBe(false);
    expect(new Set(fullList.deliveries.map((row) => row.deliveryId))).toEqual(
      new Set(failuresC),
    );

    const cappedCounts = await ctx.t.run((c) =>
      countWebhookDeliveriesByOrgStatus(c, {
        organizationId: orgC,
        scanLimit: 3,
      }),
    );
    expect(cappedCounts).toMatchObject({
      total: 3,
      scanned: 3,
      truncated: true,
    });
    expect(
      cappedCounts.pending +
        cappedCounts.delivered +
        cappedCounts.failed +
        cappedCounts.deadLetter,
    ).toBe(3);

    expect(isFailedWebhookDelivery({ status: "failed" })).toBe(true);
    expect(isFailedWebhookDelivery({ status: "deadLetter" })).toBe(true);
    expect(isFailedWebhookDelivery({ status: "delivered" })).toBe(false);
    expect(isFailedWebhookDelivery({ status: "pending" })).toBe(false);

    for (const scanLimit of [0, -1, 1.5, 201, Number.NaN]) {
      await expect(
        ctx.t.run((c) =>
          getWebhookDeliveryFailureProjection(c, {
            organizationId: orgC,
            scanLimit,
          }),
        ),
      ).rejects.toThrow(/scanLimit must be an integer in \[1, 200\]/);
    }
    for (const recentLimit of [0, -1, 1.5, 201, Number.POSITIVE_INFINITY]) {
      await expect(
        ctx.t.run((c) =>
          getWebhookDeliveryFailureProjection(c, {
            organizationId: orgC,
            recentLimit,
          }),
        ),
      ).rejects.toThrow(/recentLimit must be an integer in \[1, 200\]/);
      await expect(
        ctx.t.run((c) =>
          listFailedWebhookDeliveriesForOrg(c, {
            organizationId: orgC,
            limit: recentLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer in \[1, 200\]/);
    }
  });

  test("outbox fanout is org-scoped, sanitizes payloads, and dedupes replays", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Webhooks Fanout Org A");
    const orgB = await insertOrg(ctx, "Webhooks Fanout Org B");
    const wildcard = await insertEndpoint(ctx, {
      organizationId: orgA,
      url: "https://example.org/wildcard",
      active: true,
      events: ["*"],
    });
    const specific = await insertEndpoint(ctx, {
      organizationId: orgA,
      url: "https://example.org/specific",
      active: true,
      events: ["occurrence.cancelled"],
    });
    const unrelated = await insertEndpoint(ctx, {
      organizationId: orgA,
      url: "https://example.org/unrelated",
      active: true,
      events: ["booking.created"],
    });
    await insertEndpoint(ctx, {
      organizationId: orgA,
      url: "https://example.org/inactive",
      active: false,
      events: ["*"],
    });
    await insertEndpoint(ctx, {
      organizationId: orgB,
      url: "https://example.org/other-org",
      active: true,
      events: ["*"],
    });

    const activeEndpoints = await ctx.t.run((c) =>
      listActiveWebhookEndpointsForOrg(c, orgA),
    );
    expect(activeEndpoints.map((endpoint) => endpoint._id).sort()).toEqual(
      [wildcard, specific, unrelated].sort(),
    );
    for (const endpoint of activeEndpoints) {
      expect(endpoint).not.toHaveProperty("secret");
      expect(endpoint).not.toHaveProperty("url");
    }

    const rawPayload = JSON.stringify({
      occurrenceId: "occ-1",
      eventTypeId: "event-type-1",
      actorProfileId: "actor-1",
      notifyProfileIds: ["profile-1", "profile-2"],
    });
    expect(
      sanitizeWebhookEventPayload("occurrence.cancelled", rawPayload),
    ).toBe(
      JSON.stringify({
        occurrenceId: "occ-1",
        eventTypeId: "event-type-1",
        actorProfileId: "actor-1",
      }),
    );
    // Sanitization is idempotent and leaves other event types/malformed
    // payloads untouched.
    const once = sanitizeWebhookEventPayload(
      "occurrence.cancelled",
      rawPayload,
    );
    expect(sanitizeWebhookEventPayload("occurrence.cancelled", once)).toBe(
      once,
    );
    expect(sanitizeWebhookEventPayload("booking.created", rawPayload)).toBe(
      rawPayload,
    );
    expect(sanitizeWebhookEventPayload("occurrence.cancelled", "{")).toBe("{");
    expect(sanitizeWebhookEventPayload("occurrence.cancelled", "[]")).toBe(
      "[]",
    );

    const now = Date.now() + 5_000_000;
    const enqueueArgs = {
      organizationId: orgA,
      eventId: "evt-fanout-1",
      eventType: "occurrence.cancelled",
      payload: rawPayload,
      now,
    };
    const firstEnqueue = await ctx.t.run((c) =>
      enqueueWebhookDeliveriesForEvent(c, enqueueArgs),
    );
    expect(firstEnqueue).toBe(2);
    const deliveries = await ctx.t.run((c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", orgA))
        .collect(),
    );
    expect(deliveries).toHaveLength(2);
    expect(deliveries.map((delivery) => delivery.endpointId).sort()).toEqual(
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
    const otherOrgDeliveries = await ctx.t.run((c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", orgB))
        .collect(),
    );
    expect(otherOrgDeliveries).toEqual([]);

    const replayEnqueue = await ctx.t.run((c) =>
      enqueueWebhookDeliveriesForEvent(c, enqueueArgs),
    );
    expect(replayEnqueue).toBe(0);
    const afterReplay = await ctx.t.run((c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", orgA))
        .collect(),
    );
    expect(afterReplay).toHaveLength(2);

    // Barrel also exposes the delivery worker claim API.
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
