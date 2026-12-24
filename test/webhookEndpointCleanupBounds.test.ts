import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { flushScheduledFunctions, setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type DeliveryStatus = Doc<"webhookDeliveries">["status"];

async function createOwnerOrg(ctx: Ctx, name: string) {
  return await ctx.t.run(async (c) => {
    const organizationId = await c.db.insert("organizations", {
      name,
      slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    });
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: ctx.makerId,
      role: "owner",
      status: "active",
    });
    return organizationId;
  });
}

async function deliveryRows(ctx: Ctx, endpointId: Id<"webhookEndpoints">) {
  return await ctx.t.run((c) =>
    c.db
      .query("webhookDeliveries")
      .withIndex("by_endpoint", (q) => q.eq("endpointId", endpointId))
      .collect(),
  );
}

function countByStatus(
  rows: Array<Pick<Doc<"webhookDeliveries">, "status">>,
): Record<DeliveryStatus, number> {
  const counts: Record<DeliveryStatus, number> = {
    pending: 0,
    delivered: 0,
    failed: 0,
    deadLetter: 0,
  };
  for (const row of rows) counts[row.status]++;
  return counts;
}

async function auditRows(ctx: Ctx, organizationId: Id<"organizations">) {
  return await ctx.t.run((c) =>
    c.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect(),
  );
}

describe("webhook endpoint cleanup bounds", () => {
  test("URL update cancels a bounded batch of pending/failed rows inline, schedules continuation, and never scans terminal rows", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOwnerOrg(ctx, "Webhook Bounds Lab");
    const now = Date.now();
    const fixture = await ctx.t.run(async (c) => {
      const endpointId = await c.db.insert("webhookEndpoints", {
        organizationId,
        url: "https://example.org/bounds-v1",
        secret: "bounds-secret-0123456789abcdefghij",
        active: true,
        events: ["*"],
      });
      const otherEndpointId = await c.db.insert("webhookEndpoints", {
        organizationId,
        url: "https://example.org/other-bounds",
        secret: "other-bounds-secret-0123456789abcdef",
        active: true,
        events: ["*"],
      });

      const insert = async (
        endpointId: Id<"webhookEndpoints">,
        eventId: string,
        status: DeliveryStatus,
      ) =>
        await c.db.insert("webhookDeliveries", {
          organizationId,
          endpointId,
          eventId,
          eventType: "booking.created",
          payload: "{}",
          status,
          attempts: status === "pending" ? 0 : 1,
          nextAttemptAt: now,
        });

      // Insert terminal rows first: an unbounded/filtered by_endpoint scan
      // would have to read through them before reaching cancellable rows.
      for (let i = 0; i < 45; i++) {
        await insert(endpointId, `delivered-${i}`, "delivered");
      }
      for (let i = 0; i < 45; i++) {
        await insert(endpointId, `dead-${i}`, "deadLetter");
      }
      for (let i = 0; i < 120; i++) {
        await insert(endpointId, `pending-${i}`, "pending");
      }
      for (let i = 0; i < 110; i++) {
        await insert(endpointId, `failed-${i}`, "failed");
      }
      for (let i = 0; i < 20; i++) {
        await insert(otherEndpointId, `other-pending-${i}`, "pending");
      }
      for (let i = 0; i < 5; i++) {
        await insert(otherEndpointId, `other-failed-${i}`, "failed");
      }
      for (let i = 0; i < 10; i++) {
        await insert(otherEndpointId, `other-delivered-${i}`, "delivered");
      }

      return { endpointId, otherEndpointId };
    });

    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId: fixture.endpointId,
      url: "https://example.org/bounds-v2",
    });

    // Exactly one bounded batch (100 rows) is removed synchronously; the
    // remaining 130 cancellable rows wait for the scheduled continuation.
    const afterMutationTarget = await deliveryRows(ctx, fixture.endpointId);
    expect(countByStatus(afterMutationTarget)).toEqual({
      pending: 20,
      failed: 110,
      delivered: 45,
      deadLetter: 45,
    });
    expect(
      countByStatus(await deliveryRows(ctx, fixture.otherEndpointId)),
    ).toEqual({ pending: 20, failed: 5, delivered: 10, deadLetter: 0 });

    const initialAudits = await auditRows(ctx, organizationId);
    const updatedAudit = initialAudits.find(
      (row) =>
        row.action === "webhookEndpoint.updated" &&
        row.targetId === fixture.endpointId,
    );
    expect(updatedAudit?.details).toContain("changed=url");
    expect(updatedAudit?.details).toContain("cancelledDeliveries=100");
    expect(
      initialAudits.filter(
        (row) => row.action === "webhookEndpoint.deliveriesCancelled",
      ),
    ).toHaveLength(0);

    await flushScheduledFunctions(ctx.t);

    expect(countByStatus(await deliveryRows(ctx, fixture.endpointId))).toEqual({
      pending: 0,
      failed: 0,
      delivered: 45,
      deadLetter: 45,
    });
    expect(
      countByStatus(await deliveryRows(ctx, fixture.otherEndpointId)),
    ).toEqual({ pending: 20, failed: 5, delivered: 10, deadLetter: 0 });

    const continuationAudits = (await auditRows(ctx, organizationId)).filter(
      (row) =>
        row.action === "webhookEndpoint.deliveriesCancelled" &&
        row.targetId === fixture.endpointId,
    );
    const continuationCancelled = continuationAudits.reduce((sum, row) => {
      const match = /cancelledDeliveries=(\d+)/.exec(row.details ?? "");
      return sum + Number(match?.[1] ?? 0);
    }, 0);
    expect(continuationCancelled).toBe(130);
    for (const row of continuationAudits) {
      expect(row.organizationId).toBe(organizationId);
      expect(row.actorProfileId).toBeUndefined();
      expect(row.details).not.toContain("bounds-secret");
    }
  });

  test("deactivation and event changes cancel small pending/failed sets immediately and keep terminal rows", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOwnerOrg(
      ctx,
      "Webhook Small Cleanup Lab",
    );
    const now = Date.now();
    const endpointId = await ctx.t.run(async (c) => {
      const id = await c.db.insert("webhookEndpoints", {
        organizationId,
        url: "https://example.org/small-bounds",
        secret: "small-bounds-secret-0123456789abcdef",
        active: true,
        events: ["*"],
      });
      const insert = async (eventId: string, status: DeliveryStatus) =>
        await c.db.insert("webhookDeliveries", {
          organizationId,
          endpointId: id,
          eventId,
          eventType: "booking.created",
          payload: "{}",
          status,
          attempts: status === "pending" ? 0 : 1,
          nextAttemptAt: now,
        });
      for (let i = 0; i < 12; i++) await insert(`pending-${i}`, "pending");
      for (let i = 0; i < 8; i++) await insert(`failed-${i}`, "failed");
      for (let i = 0; i < 3; i++) await insert(`delivered-${i}`, "delivered");
      for (let i = 0; i < 2; i++) await insert(`dead-${i}`, "deadLetter");
      return id;
    });

    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId,
      active: false,
    });
    expect(countByStatus(await deliveryRows(ctx, endpointId))).toEqual({
      pending: 0,
      failed: 0,
      delivered: 3,
      deadLetter: 2,
    });
    let audits = await auditRows(ctx, organizationId);
    const deactivateAudit = audits.find(
      (row) =>
        row.action === "webhookEndpoint.updated" &&
        row.targetId === endpointId &&
        row.details?.includes("changed=active"),
    );
    expect(deactivateAudit?.details).toContain("cancelledDeliveries=20");
    expect(
      audits.some(
        (row) =>
          row.action === "webhookEndpoint.deliveriesCancelled" &&
          row.targetId === endpointId,
      ),
    ).toBe(false);

    await ctx.t.run(async (c) => {
      for (let i = 0; i < 5; i++) {
        await c.db.insert("webhookDeliveries", {
          organizationId,
          endpointId,
          eventId: `events-pending-${i}`,
          eventType: "booking.created",
          payload: "{}",
          status: "pending",
          attempts: 0,
          nextAttemptAt: now,
        });
      }
      for (let i = 0; i < 2; i++) {
        await c.db.insert("webhookDeliveries", {
          organizationId,
          endpointId,
          eventId: `events-failed-${i}`,
          eventType: "booking.created",
          payload: "{}",
          status: "failed",
          attempts: 1,
          nextAttemptAt: now,
        });
      }
    });
    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId,
      events: ["payment.recorded"],
    });
    expect(countByStatus(await deliveryRows(ctx, endpointId))).toEqual({
      pending: 0,
      failed: 0,
      delivered: 3,
      deadLetter: 2,
    });
    audits = await auditRows(ctx, organizationId);
    const eventsAudit = audits.find(
      (row) =>
        row.action === "webhookEndpoint.updated" &&
        row.targetId === endpointId &&
        row.details?.includes("changed=events"),
    );
    expect(eventsAudit?.details).toContain("cancelledDeliveries=7");
    expect(
      audits.filter(
        (row) =>
          row.action === "webhookEndpoint.deliveriesCancelled" &&
          row.targetId === endpointId,
      ),
    ).toHaveLength(0);
  });
});
