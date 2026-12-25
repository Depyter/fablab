import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import {
  authorizeWebhookDelivery,
  claimDueWebhookDeliveries,
} from "../convex/webhooks/service/delivery";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const SECRET = "w-boundary-secret-0123456789abcdef";

function readSource(relativePath: string): string {
  return readFileSync(path.resolve(relativePath), "utf8");
}

async function seedFixture(
  ctx: Ctx,
  args: { orgStatus?: "active" | "archived"; now?: number } = {},
): Promise<{
  organizationId: Id<"organizations">;
  endpointId: Id<"webhookEndpoints">;
  deliveryId: Id<"webhookDeliveries">;
}> {
  const now = args.now ?? Date.now() + 1_000_000;
  return await ctx.t.run(async (c) => {
    const organizationId = await c.db.insert("organizations", {
      name: "Webhooks Boundary Org",
      slug: "webhooks-boundary-org",
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: args.orgStatus ?? "active",
    });
    const endpointId = await c.db.insert("webhookEndpoints", {
      organizationId,
      url: "https://example.org/boundary-hook",
      secret: SECRET,
      active: true,
      events: ["booking.created"],
    });
    const deliveryId = await c.db.insert("webhookDeliveries", {
      organizationId,
      endpointId,
      eventId: "boundary-evt-1",
      eventType: "booking.created",
      payload: JSON.stringify({ ok: true }),
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
    });
    return { organizationId, endpointId, deliveryId };
  });
}

describe("webhooks boundary routing", () => {
  test("webhook service modules only access webhook tables and route org reads through identity service", () => {
    const serviceDir = path.resolve("convex/webhooks/service");
    const webhookTables = new Set(["webhookEndpoints", "webhookDeliveries"]);
    const tableAccess =
      /ctx\.db\s*(?:\.system)?\s*\.\s*(?:get|query|insert|patch|replace|delete)\(\s*"([^"]+)"/g;
    for (const file of ["delivery.ts", "endpoints.ts"]) {
      const source = readFileSync(path.join(serviceDir, file), "utf8");
      const matches = [...source.matchAll(tableAccess)];
      expect(
        matches.length,
        `${file}: expected direct table access`,
      ).toBeGreaterThan(0);
      for (const match of matches) {
        const table = match[1] ?? "";
        expect(webhookTables.has(table), `${file}: ${table}`).toBe(true);
      }
    }

    const deliverySource = readSource("convex/webhooks/service/delivery.ts");
    expect(deliverySource).toMatch(
      /import \{[^}]*getOrganizationById[^}]*\} from "\.\.\/\.\.\/identity\/service"/,
    );
    expect(deliverySource).toMatch(
      /import \{[^}]*isOrganizationActive[^}]*\} from "\.\.\/\.\.\/identity\/service"/,
    );
    expect(deliverySource).not.toMatch(
      /\.db\s*\.\s*(?:get|query)\(\s*"organizations"/,
    );
    expect(deliverySource).not.toContain('db.get("organizations"');
  });

  test("claim cancels archived-org deliveries with the historical reason and audit", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 1_000_000;
    const { organizationId, deliveryId } = await seedFixture(ctx, {
      orgStatus: "archived",
      now,
    });

    const claimed = await ctx.t.run((c) =>
      claimDueWebhookDeliveries(c, { limit: 5, now }),
    );
    expect(claimed).toEqual({ deliveries: [], endpoints: [], cancelled: 1 });
    expect(
      await ctx.t.run((c) => c.db.get("webhookDeliveries", deliveryId)),
    ).toBeNull();
    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    const cancellation = audits.find(
      (row) => row.action === "webhookDelivery.cancelled",
    );
    expect(cancellation).toMatchObject({
      targetType: "webhookDelivery",
      targetId: deliveryId,
      details: "booking.created Organization archived",
    });
  });

  test("claim cancels deliveries whose organization row is missing with the historical reason and audit", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 1_000_000;
    const { organizationId, deliveryId } = await seedFixture(ctx, { now });
    await ctx.t.run((c) => c.db.delete("organizations", organizationId));

    const claimed = await ctx.t.run((c) =>
      claimDueWebhookDeliveries(c, { limit: 5, now }),
    );
    expect(claimed).toEqual({ deliveries: [], endpoints: [], cancelled: 1 });
    expect(
      await ctx.t.run((c) => c.db.get("webhookDeliveries", deliveryId)),
    ).toBeNull();
    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    const cancellation = audits.find(
      (row) => row.action === "webhookDelivery.cancelled",
    );
    expect(cancellation).toMatchObject({
      targetType: "webhookDelivery",
      targetId: deliveryId,
      details: "booking.created Organization not found",
    });
  });

  test("authorize cancels archived-org deliveries and preserves the reason", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 1_000_000;
    const { organizationId, endpointId, deliveryId } = await seedFixture(ctx, {
      now,
    });
    const claimed = await ctx.t.run((c) =>
      claimDueWebhookDeliveries(c, { limit: 5, now }),
    );
    const lease = claimed.deliveries[0]?.leaseUntil;
    if (lease === undefined) throw new Error("claimed delivery missing");
    await ctx.t.run((c) =>
      c.db.patch("organizations", organizationId, { status: "archived" }),
    );

    const authorized = await ctx.t.run((c) =>
      authorizeWebhookDelivery(c, {
        deliveryId,
        endpointId,
        eventType: "booking.created",
        snapshotUrl: "https://example.org/boundary-hook",
        snapshotSecret: SECRET,
        leaseToken: lease,
      }),
    );
    expect(authorized).toEqual({
      proceed: false,
      cancelled: true,
      stale: false,
      reason: "Organization archived",
    });
    expect(
      await ctx.t.run((c) => c.db.get("webhookDeliveries", deliveryId)),
    ).toBeNull();
    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    expect(
      audits.find((row) => row.action === "webhookDelivery.cancelled")?.details,
    ).toBe("booking.created Organization archived");
  });

  test("authorize cancels missing-org deliveries and preserves the reason", async () => {
    const ctx = await setupUsers();
    const now = Date.now() + 1_000_000;
    const { organizationId, endpointId, deliveryId } = await seedFixture(ctx, {
      now,
    });
    const claimed = await ctx.t.run((c) =>
      claimDueWebhookDeliveries(c, { limit: 5, now }),
    );
    const lease = claimed.deliveries[0]?.leaseUntil;
    if (lease === undefined) throw new Error("claimed delivery missing");
    await ctx.t.run((c) => c.db.delete("organizations", organizationId));

    const authorized = await ctx.t.run((c) =>
      authorizeWebhookDelivery(c, {
        deliveryId,
        endpointId,
        eventType: "booking.created",
        snapshotUrl: "https://example.org/boundary-hook",
        snapshotSecret: SECRET,
        leaseToken: lease,
      }),
    );
    expect(authorized).toEqual({
      proceed: false,
      cancelled: true,
      stale: false,
      reason: "Organization not found",
    });
    expect(
      await ctx.t.run((c) => c.db.get("webhookDeliveries", deliveryId)),
    ).toBeNull();
    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    expect(
      audits.find((row) => row.action === "webhookDelivery.cancelled")?.details,
    ).toBe("booking.created Organization not found");
  });
});
