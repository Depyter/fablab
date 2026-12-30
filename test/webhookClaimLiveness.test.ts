import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { claimDueWebhookDeliveries } from "../convex/webhooks/service/delivery";
import { createOrg } from "./fixtures";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Row = {
  organizationId: Id<"organizations">;
  endpointId: Id<"webhookEndpoints">;
  eventId: string;
  nextAttemptAt: number;
  leaseUntil?: number;
  status?: "pending" | "failed";
};
type Base = Pick<Row, "organizationId" | "endpointId" | "nextAttemptAt">;

const SECRET = "wclaim-liveness-secret-0123456789abcd";

async function fixture(ctx: Ctx, name: string) {
  const organizationId = await createOrg(ctx, name);
  const { endpointId } = await ctx.tMaker.mutation(
    api.webhooks.endpoints.createWebhookEndpoint,
    {
      organizationId,
      url: "https://example.org/wclaim-hook",
      events: ["booking.created"],
      secret: SECRET,
    },
  );
  return { organizationId, endpointId };
}

const seed = (ctx: Ctx, row: Row): Promise<Id<"webhookDeliveries">> =>
  ctx.t.run((c) =>
    c.db.insert("webhookDeliveries", {
      ...row,
      eventType: "booking.created",
      payload: JSON.stringify({ ok: true }),
      status: row.status ?? "pending",
      attempts: row.status === "failed" ? 1 : 0,
    }),
  );

async function seedMany(
  ctx: Ctx,
  base: Base,
  prefix: string,
  count: number,
  extra: Partial<Row> = {},
): Promise<Array<Id<"webhookDeliveries">>> {
  const ids: Array<Id<"webhookDeliveries">> = [];
  for (let i = 0; i < count; i++) {
    ids.push(
      await seed(ctx, {
        ...base,
        ...extra,
        eventId: `${prefix}-${i}`,
        nextAttemptAt: base.nextAttemptAt + i,
      }),
    );
  }
  return ids;
}

const claim = (ctx: Ctx, limit: number, now: number) =>
  ctx.t.run((c) => claimDueWebhookDeliveries(c, { limit, now }));

// Regression: claim starvation. The former claim took only the oldest
// `scanLimit` (= min(1000, max(limit*4, limit+50)) = 52 for limit=2) due
// rows and then dropped leased ones, so a prefix of leased-future rows
// larger than that starved every eligible row behind it.
describe("webhook claim liveness under leased backlog", () => {
  test("claim scans past >scanLimit earliest leased rows and repeated claims progress disjointly", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 10_000_000;
    const { organizationId, endpointId } = await fixture(
      ctx,
      "WClaim Liveness Org",
    );
    const leasedFuture = now + 60_000;
    const base = { organizationId, endpointId };

    // 120 leased-future rows with the earliest nextAttemptAt values: more than
    // the former scanLimit for limit=2 (52) and > one 100-row scan batch.
    const leasedIds = await seedMany(
      ctx,
      { ...base, nextAttemptAt: now - 5_000 },
      "wclaim-leased",
      120,
      { leaseUntil: leasedFuture },
    );
    const eligibleIds = await seedMany(
      ctx,
      { ...base, nextAttemptAt: now - 1_000 },
      "wclaim-eligible",
      5,
    );

    // First claim at fixed `now` must already reach the eligible rows.
    const first = await claim(ctx, 2, now);
    expect(first.cancelled).toBe(0);
    expect(first.deliveries.map((d) => d._id)).toEqual(eligibleIds.slice(0, 2));

    // Repeated claims progress through eligible rows without re-claiming leased ones.
    const batches = [first];
    for (const [start, end] of [
      [2, 4],
      [4, 5],
    ] as const) {
      const batch = await claim(ctx, 2, now);
      expect(batch.deliveries.map((d) => d._id)).toEqual(
        eligibleIds.slice(start, end),
      );
      batches.push(batch);
    }
    expect((await claim(ctx, 2, now)).deliveries).toEqual([]);

    const claimedIds = batches.flatMap((b) => b.deliveries.map((d) => d._id));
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
    const { organizationId, endpointId } = await fixture(
      ctx,
      "WClaim Equal-Timestamp Org",
    );
    const base = {
      organizationId,
      endpointId,
      nextAttemptAt: now - 1_000,
    };

    // 150 leased rows share one nextAttemptAt, then 4 eligible rows share it
    // too. The 100-row batch boundary falls inside this group, so a cursor of
    // gt(nextAttemptAt) would skip the eligible rows entirely; only the
    // (nextAttemptAt, _creationTime, _id) tuple cursor finds them.
    await seedMany(ctx, base, "wclaim-eq-leased", 150, {
      leaseUntil: now + 60_000,
    });
    const eligibleIds = await seedMany(ctx, base, "wclaim-eq-eligible", 4);

    const first = await claim(ctx, 3, now);
    expect(first.deliveries).toHaveLength(3);
    expect(new Set(first.deliveries.map((d) => d._id)).size).toBe(3);
    for (const delivery of first.deliveries) {
      expect(eligibleIds).toContain(delivery._id);
    }

    const second = await claim(ctx, 3, now);
    expect(second.deliveries).toHaveLength(1);
    expect(second.deliveries[0]?._id).toBeDefined();
    expect(eligibleIds).toContain(second.deliveries[0]?._id);

    const allClaimed = [
      ...first.deliveries.map((d) => d._id),
      ...second.deliveries.map((d) => d._id),
    ];
    expect(new Set(allClaimed)).toEqual(new Set(eligibleIds));
    expect((await claim(ctx, 3, now)).deliveries).toEqual([]);
  });

  test("leased failed rows do not starve eligible failed rows behind them", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 30_000_000;
    const { organizationId, endpointId } = await fixture(
      ctx,
      "WClaim Failed Liveness Org",
    );
    const base = { organizationId, endpointId };

    // 80 leased-future failed rows (> former scanLimit 52 for limit=2).
    await seedMany(
      ctx,
      { ...base, nextAttemptAt: now - 5_000 },
      "wclaim-failed-leased",
      80,
      { leaseUntil: now + 60_000, status: "failed" },
    );
    const eligibleIds = await seedMany(
      ctx,
      { ...base, nextAttemptAt: now - 1_000 },
      "wclaim-failed-eligible",
      3,
      { status: "failed" },
    );

    const first = await claim(ctx, 2, now);
    expect(first.deliveries.map((d) => d._id)).toEqual(eligibleIds.slice(0, 2));
    const second = await claim(ctx, 2, now);
    expect(second.deliveries.map((d) => d._id)).toEqual(
      eligibleIds.slice(2, 3),
    );
  });
});
