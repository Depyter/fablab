import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { addMember, auditActions, insertOrg, type TestSetup } from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";

type Ctx = TestSetup;
type DbCtx = Parameters<Parameters<Ctx["t"]["run"]>[0]>[0];
type OrgId = Id<"organizations">;
type EndpointId = Id<"webhookEndpoints">;
type DeliveryStatus = Doc<"webhookDeliveries">["status"];
type AuditRow = Doc<"auditEvents">;
const rows = (ctx: Ctx, endpointId: EndpointId) =>
  ctx.t.run((c) =>
    c.db
      .query("webhookDeliveries")
      .withIndex("by_endpoint", (q) => q.eq("endpointId", endpointId))
      .collect(),
  );
function counts(
  deliveries: Array<Pick<Doc<"webhookDeliveries">, "status">>,
): Record<DeliveryStatus, number> {
  const out: Record<DeliveryStatus, number> = {
    pending: 0,
    delivered: 0,
    failed: 0,
    deadLetter: 0,
  };
  for (const row of deliveries) out[row.status]++;
  return out;
}
const endpoint = (c: DbCtx, org: OrgId, url: string, secret: string) =>
  c.db.insert("webhookEndpoints", {
    organizationId: org,
    url,
    secret,
    active: true,
    events: ["*"],
  });
async function seed(
  c: DbCtx,
  org: OrgId,
  endpointId: EndpointId,
  now: number,
  batches: Array<[prefix: string, count: number, status: DeliveryStatus]>,
) {
  for (const [prefix, count, status] of batches) {
    for (let i = 0; i < count; i++) {
      await c.db.insert("webhookDeliveries", {
        organizationId: org,
        endpointId,
        eventId: `${prefix}${i}`,
        eventType: "booking.created",
        payload: "{}",
        status,
        attempts: status === "pending" ? 0 : 1,
        nextAttemptAt: now,
      });
    }
  }
}
async function ownerOrg(ctx: Ctx, name: string) {
  const organizationId = await insertOrg(ctx.t, name);
  await addMember(ctx, organizationId, ctx.makerId, "owner");
  return organizationId;
}
const updated = (audits: AuditRow[], endpointId: EndpointId, changed: string) =>
  audits.find(
    (row) =>
      row.action === "webhookEndpoint.updated" &&
      row.targetId === endpointId &&
      row.details?.includes(changed),
  );
const cancelled = (audits: AuditRow[], endpointId: EndpointId) =>
  audits.filter(
    (row) =>
      row.action === "webhookEndpoint.deliveriesCancelled" &&
      row.targetId === endpointId,
  );
describe("webhook endpoint cleanup bounds", () => {
  test("URL update cancels a bounded batch of pending/failed rows inline, schedules continuation, and never scans terminal rows", async () => {
    const ctx = await setupUsers();
    const org = await ownerOrg(ctx, "Webhook Bounds Lab");
    const now = Date.now();
    const fixture = await ctx.t.run(async (c) => {
      const endpointId = await endpoint(
        c,
        org,
        "https://example.org/bounds-v1",
        "bounds-secret-0123456789abcdefghij",
      );
      const otherEndpointId = await endpoint(
        c,
        org,
        "https://example.org/other-bounds",
        "other-bounds-secret-0123456789abcdef",
      );
      // Insert terminal rows first: an unbounded/filtered by_endpoint scan
      // would have to read through them before reaching cancellable rows.
      await seed(c, org, endpointId, now, [
        ["delivered-", 45, "delivered"],
        ["dead-", 45, "deadLetter"],
        ["pending-", 120, "pending"],
        ["failed-", 110, "failed"],
      ]);
      await seed(c, org, otherEndpointId, now, [
        ["other-pending-", 20, "pending"],
        ["other-failed-", 5, "failed"],
        ["other-delivered-", 10, "delivered"],
      ]);
      return { endpointId, otherEndpointId };
    });
    await ctx.tMaker.mutation(api.webhooks.mutations.updateWebhookEndpoint, {
      organizationId: org,
      endpointId: fixture.endpointId,
      url: "https://example.org/bounds-v2",
    });
    // Exactly one bounded batch (100 rows) is removed synchronously; the
    // remaining 130 cancellable rows wait for the scheduled continuation.
    expect(counts(await rows(ctx, fixture.endpointId))).toEqual({
      pending: 20,
      failed: 110,
      delivered: 45,
      deadLetter: 45,
    });
    expect(counts(await rows(ctx, fixture.otherEndpointId))).toEqual({
      pending: 20,
      failed: 5,
      delivered: 10,
      deadLetter: 0,
    });
    const initialAudits = await auditActions(ctx.t, org);
    const urlAudit = updated(initialAudits, fixture.endpointId, "changed=url");
    expect(urlAudit?.details).toContain("changed=url");
    expect(urlAudit?.details).toContain("cancelledDeliveries=100");
    expect(cancelled(initialAudits, fixture.endpointId)).toHaveLength(0);
    await flushScheduledFunctions(ctx.t);
    expect(counts(await rows(ctx, fixture.endpointId))).toEqual({
      pending: 0,
      failed: 0,
      delivered: 45,
      deadLetter: 45,
    });
    expect(counts(await rows(ctx, fixture.otherEndpointId))).toEqual({
      pending: 20,
      failed: 5,
      delivered: 10,
      deadLetter: 0,
    });
    const continuationAudits = cancelled(
      await auditActions(ctx.t, org),
      fixture.endpointId,
    );
    const continuationCancelled = continuationAudits.reduce((sum, row) => {
      const match = /cancelledDeliveries=(\d+)/.exec(row.details ?? "");
      return sum + Number(match?.[1] ?? 0);
    }, 0);
    expect(continuationCancelled).toBe(130);
    for (const row of continuationAudits) {
      expect(row.organizationId).toBe(org);
      expect(row.actorProfileId).toBeUndefined();
      expect(row.details).not.toContain("bounds-secret");
    }
  });
  test("deactivation and event changes cancel small pending/failed sets immediately and keep terminal rows", async () => {
    const ctx = await setupUsers();
    const org = await ownerOrg(ctx, "Webhook Small Cleanup Lab");
    const now = Date.now();
    const endpointId = await ctx.t.run(async (c) => {
      const id = await endpoint(
        c,
        org,
        "https://example.org/small-bounds",
        "small-bounds-secret-0123456789abcdef",
      );
      await seed(c, org, id, now, [
        ["pending-", 12, "pending"],
        ["failed-", 8, "failed"],
        ["delivered-", 3, "delivered"],
        ["dead-", 2, "deadLetter"],
      ]);
      return id;
    });
    const update = (patch: { active?: boolean; events?: string[] }) =>
      ctx.tMaker.mutation(api.webhooks.mutations.updateWebhookEndpoint, {
        organizationId: org,
        endpointId,
        ...patch,
      });
    await update({ active: false });
    expect(counts(await rows(ctx, endpointId))).toEqual({
      pending: 0,
      failed: 0,
      delivered: 3,
      deadLetter: 2,
    });
    let audits = await auditActions(ctx.t, org);
    const deactivateAudit = updated(audits, endpointId, "changed=active");
    expect(deactivateAudit?.details).toContain("cancelledDeliveries=20");
    expect(cancelled(audits, endpointId)).toHaveLength(0);
    await ctx.t.run((c) =>
      seed(c, org, endpointId, now, [
        ["events-pending-", 5, "pending"],
        ["events-failed-", 2, "failed"],
      ]),
    );
    await update({ events: ["payment.recorded"] });
    expect(counts(await rows(ctx, endpointId))).toEqual({
      pending: 0,
      failed: 0,
      delivered: 3,
      deadLetter: 2,
    });
    audits = await auditActions(ctx.t, org);
    const eventsAudit = updated(audits, endpointId, "changed=events");
    expect(eventsAudit?.details).toContain("cancelledDeliveries=7");
    expect(cancelled(audits, endpointId)).toHaveLength(0);
  });
});
