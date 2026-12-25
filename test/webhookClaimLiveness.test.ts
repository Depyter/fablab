import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { claimDueWebhookDeliveries } from "../convex/webhooks/service/delivery";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const SECRET = "wclaim-liveness-secret-0123456789abcd";

async function setupWebhookFixture(
  ctx: Ctx,
  name: string,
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
      url: "https://example.org/wclaim-hook",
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
    leaseUntil?: number;
    status?: "pending" | "failed";
  },
): Promise<Id<"webhookDeliveries">> {
  return await ctx.t.run((c) =>
    c.db.insert("webhookDeliveries", {
      organizationId: args.organizationId,
      endpointId: args.endpointId,
      eventId: args.eventId,
      eventType: "booking.created",
      payload: JSON.stringify({ ok: true }),
      status: args.status ?? "pending",
      attempts: args.status === "failed" ? 1 : 0,
      nextAttemptAt: args.nextAttemptAt,
      ...(args.leaseUntil !== undefined ? { leaseUntil: args.leaseUntil } : {}),
    }),
  );
}

// Regression: claim starvation. The former claim took only the oldest
// `scanLimit` (= min(1000, max(limit*4, limit+50)) = 52 for limit=2) due
// rows and then dropped leased ones, so a prefix of leased-future rows
// larger than that starved every eligible row behind it.
describe("webhook claim liveness under leased backlog", () => {
  test("claim scans past >scanLimit earliest leased rows and repeated claims progress disjointly", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 10_000_000;
    const { organizationId, endpointId } = await setupWebhookFixture(
      ctx,
      "WClaim Liveness Org",
    );
    const leasedFuture = now + 60_000;

    // 120 leased-future rows with the earliest nextAttemptAt values:
    // more than the former scanLimit for limit=2 (52) and more than one
    // 100-row scan batch.
    const leasedIds: Array<Id<"webhookDeliveries">> = [];
    for (let i = 0; i < 120; i++) {
      leasedIds.push(
        await seedDelivery(ctx, {
          organizationId,
          endpointId,
          eventId: `wclaim-leased-${i}`,
          nextAttemptAt: now - 5_000 + i,
          leaseUntil: leasedFuture,
        }),
      );
    }
    const eligibleIds: Array<Id<"webhookDeliveries">> = [];
    for (let i = 0; i < 5; i++) {
      eligibleIds.push(
        await seedDelivery(ctx, {
          organizationId,
          endpointId,
          eventId: `wclaim-eligible-${i}`,
          nextAttemptAt: now - 1_000 + i,
        }),
      );
    }

    const claim = async () =>
      ctx.t.run((c) => claimDueWebhookDeliveries(c, { limit: 2, now }));

    // First claim at the fixed `now` must already reach the eligible rows.
    const first = await claim();
    expect(first.cancelled).toBe(0);
    expect(first.deliveries.map((d) => d._id)).toEqual(eligibleIds.slice(0, 2));

    // Repeated claims at the same `now` progress through the eligible
    // rows without re-claiming rows leased by earlier claims.
    const second = await claim();
    expect(second.deliveries.map((d) => d._id)).toEqual(
      eligibleIds.slice(2, 4),
    );
    const third = await claim();
    expect(third.deliveries.map((d) => d._id)).toEqual(eligibleIds.slice(4, 5));
    const fourth = await claim();
    expect(fourth.deliveries).toEqual([]);

    const claimedIds = [
      ...first.deliveries,
      ...second.deliveries,
      ...third.deliveries,
    ].map((d) => d._id);
    expect(new Set(claimedIds).size).toBe(claimedIds.length);
    expect(new Set(claimedIds)).toEqual(new Set(eligibleIds));
    for (const leasedId of leasedIds) {
      expect(claimedIds).not.toContain(leasedId);
    }
    // Untouched leased rows keep their original lease and status.
    for (const leasedId of [leasedIds[0], leasedIds[leasedIds.length - 1]]) {
      if (leasedId === undefined) throw new Error("seeded leased row missing");
      const stored = await ctx.t.run((c) =>
        c.db.get("webhookDeliveries", leasedId),
      );
      expect(stored).toMatchObject({
        status: "pending",
        leaseUntil: leasedFuture,
      });
    }
  });

  test("cursor correctness when >one batch shares the same nextAttemptAt", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 20_000_000;
    const { organizationId, endpointId } = await setupWebhookFixture(
      ctx,
      "WClaim Equal-Timestamp Org",
    );
    const sameNextAttemptAt = now - 1_000;

    // 150 leased rows share one nextAttemptAt, then 4 eligible rows share
    // it too. The 100-row batch boundary falls inside this group, so a
    // cursor of gt(nextAttemptAt) would skip the eligible rows entirely;
    // only the (nextAttemptAt, _creationTime, _id) tuple cursor finds them.
    for (let i = 0; i < 150; i++) {
      await seedDelivery(ctx, {
        organizationId,
        endpointId,
        eventId: `wclaim-eq-leased-${i}`,
        nextAttemptAt: sameNextAttemptAt,
        leaseUntil: now + 60_000,
      });
    }
    const eligibleIds: Array<Id<"webhookDeliveries">> = [];
    for (let i = 0; i < 4; i++) {
      eligibleIds.push(
        await seedDelivery(ctx, {
          organizationId,
          endpointId,
          eventId: `wclaim-eq-eligible-${i}`,
          nextAttemptAt: sameNextAttemptAt,
        }),
      );
    }

    const claim = async () =>
      ctx.t.run((c) => claimDueWebhookDeliveries(c, { limit: 3, now }));

    const first = await claim();
    expect(first.deliveries).toHaveLength(3);
    expect(new Set(first.deliveries.map((d) => d._id)).size).toBe(3);
    for (const delivery of first.deliveries) {
      expect(eligibleIds).toContain(delivery._id);
    }

    const second = await claim();
    expect(second.deliveries).toHaveLength(1);
    expect(second.deliveries[0]?._id).toBeDefined();
    expect(eligibleIds).toContain(second.deliveries[0]?._id);

    const allClaimed = [
      ...first.deliveries.map((d) => d._id),
      ...second.deliveries.map((d) => d._id),
    ];
    expect(new Set(allClaimed)).toEqual(new Set(eligibleIds));

    const third = await claim();
    expect(third.deliveries).toEqual([]);
  });

  test("leased failed rows do not starve eligible failed rows behind them", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 30_000_000;
    const { organizationId, endpointId } = await setupWebhookFixture(
      ctx,
      "WClaim Failed Liveness Org",
    );

    // 80 leased-future failed rows (> former scanLimit 52 for limit=2).
    for (let i = 0; i < 80; i++) {
      await seedDelivery(ctx, {
        organizationId,
        endpointId,
        eventId: `wclaim-failed-leased-${i}`,
        nextAttemptAt: now - 5_000 + i,
        leaseUntil: now + 60_000,
        status: "failed",
      });
    }
    const eligibleIds: Array<Id<"webhookDeliveries">> = [];
    for (let i = 0; i < 3; i++) {
      eligibleIds.push(
        await seedDelivery(ctx, {
          organizationId,
          endpointId,
          eventId: `wclaim-failed-eligible-${i}`,
          nextAttemptAt: now - 1_000 + i,
          status: "failed",
        }),
      );
    }

    const first = await ctx.t.run((c) =>
      claimDueWebhookDeliveries(c, { limit: 2, now }),
    );
    expect(first.deliveries.map((d) => d._id)).toEqual(eligibleIds.slice(0, 2));
    const second = await ctx.t.run((c) =>
      claimDueWebhookDeliveries(c, { limit: 2, now }),
    );
    expect(second.deliveries.map((d) => d._id)).toEqual(
      eligibleIds.slice(2, 3),
    );
  });
});
