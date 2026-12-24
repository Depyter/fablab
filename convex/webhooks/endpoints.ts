// Phase 6 webhooks: org-scoped endpoint registry. Secrets are returned once
// on creation/rotation and never listed back to clients or written to audit
// details. Management is restricted to owner/admin (`webhooks.manage`).
import { ConvexError, v } from "convex/values";
import { validateWebhookUrl } from "../../shared/webhook";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";

const MAX_WEBHOOK_URL_LENGTH = 2000;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_EVENTS = 50;
const MAX_EVENT_LENGTH = 100;
const MIN_SECRET_LENGTH = 32;
const MAX_SECRET_LENGTH = 256;
const MIN_SECRET_DISTINCT_CHARS = 8;
const MAX_WEBHOOK_ENDPOINTS_PER_ORG = 50;

function normalizeWebhookUrl(raw: string): string {
  if (typeof raw !== "string") {
    throw new ConvexError("url must be a string");
  }
  if (/[\p{Cc}]/u.test(raw)) {
    throw new ConvexError("url must not contain control characters");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ConvexError("url must not be empty");
  }
  if (trimmed.length > MAX_WEBHOOK_URL_LENGTH) {
    throw new ConvexError(
      `url must be at most ${MAX_WEBHOOK_URL_LENGTH} characters`,
    );
  }
  try {
    return validateWebhookUrl(trimmed);
  } catch (e) {
    throw new ConvexError(
      e instanceof Error ? e.message : "url must be a valid https URL",
    );
  }
}

function urlForAudit(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
}

function normalizeDescription(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length > MAX_DESCRIPTION_LENGTH) {
    throw new ConvexError(
      `description must be at most ${MAX_DESCRIPTION_LENGTH} characters`,
    );
  }
  return trimmed === "" ? undefined : trimmed;
}

function normalizeEvents(events: string[] | undefined): string[] {
  if (events === undefined) return ["*"];
  if (events.length === 0) {
    throw new ConvexError("events must contain at least one event type");
  }
  if (events.length > MAX_EVENTS) {
    throw new ConvexError(`events must contain at most ${MAX_EVENTS} entries`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of events) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_EVENT_LENGTH) {
      throw new ConvexError(
        `events entries must be 1-${MAX_EVENT_LENGTH} characters`,
      );
    }
    if (trimmed === "*") {
      if (seen.has("*")) {
        throw new ConvexError("duplicate webhook event: *");
      }
      seen.add("*");
      out.push("*");
      continue;
    }
    if (!/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
      throw new ConvexError(
        `events entries must be event types or '*': ${trimmed}`,
      );
    }
    if (seen.has(trimmed)) {
      throw new ConvexError(`duplicate webhook event: ${trimmed}`);
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  if (seen.has("*") && out.length > 1) {
    throw new ConvexError(
      "Webhook events '*' must be the only event type when present",
    );
  }
  return seen.has("*") ? ["*"] : out.sort();
}

function normalizeSecret(secret: string): string {
  if (typeof secret !== "string") {
    throw new ConvexError("secret must be a string");
  }
  if (/[\p{Cc}]/u.test(secret)) {
    throw new ConvexError("secret must not contain control characters");
  }
  if (secret.length < MIN_SECRET_LENGTH || secret.length > MAX_SECRET_LENGTH) {
    throw new ConvexError(
      `secret must be ${MIN_SECRET_LENGTH}-${MAX_SECRET_LENGTH} characters`,
    );
  }
  if (new Set(secret).size < MIN_SECRET_DISTINCT_CHARS) {
    throw new ConvexError(
      "secret must have sufficient entropy (avoid repeated characters)",
    );
  }
  return secret;
}

function generateWebhookSecret(): string {
  const webCrypto = globalThis.crypto;
  if (!webCrypto || typeof webCrypto.randomUUID !== "function") {
    throw new ConvexError(
      "Secure random generation unavailable; supply a secret explicitly",
    );
  }
  return `whsec_${webCrypto.randomUUID().replaceAll("-", "")}${webCrypto
    .randomUUID()
    .replaceAll("-", "")}`;
}

export const createWebhookEndpoint = authzMutation({
  args: {
    url: v.string(),
    description: v.optional(v.string()),
    secret: v.optional(v.string()),
    events: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    const url = normalizeWebhookUrl(args.url);
    const description = normalizeDescription(args.description);
    const events = normalizeEvents(args.events);
    const secret =
      args.secret === undefined
        ? generateWebhookSecret()
        : normalizeSecret(args.secret);
    const existingEndpoints = await ctx.db
      .query("webhookEndpoints")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .take(MAX_WEBHOOK_ENDPOINTS_PER_ORG);
    if (existingEndpoints.length >= MAX_WEBHOOK_ENDPOINTS_PER_ORG) {
      throw new ConvexError(
        `At most ${MAX_WEBHOOK_ENDPOINTS_PER_ORG} webhook endpoints are allowed per organization`,
      );
    }
    const endpointId = await ctx.db.insert("webhookEndpoints", {
      organizationId: org._id,
      url,
      ...(description !== undefined ? { description } : {}),
      secret,
      active: true,
      events,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "webhookEndpoint.created",
      targetType: "webhookEndpoint",
      targetId: endpointId,
      details: `url=${urlForAudit(url)} events=${events.join(",")}`,
    });
    return { endpointId, secret };
  },
});

export const listWebhookEndpoints = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    const rows = await ctx.db
      .query("webhookEndpoints")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .order("asc")
      .take(200);
    return rows.map((row) => ({
      _id: row._id,
      url: row.url,
      description: row.description ?? null,
      active: row.active,
      events: row.events,
      createdAt: row._creationTime,
    }));
  },
});

async function cancelPendingEndpointDeliveries(
  ctx: { db: MutationCtx["db"] },
  endpointId: Id<"webhookEndpoints">,
): Promise<number> {
  const ids: Array<Id<"webhookDeliveries">> = [];
  let cursor: string | null = null;
  while (true) {
    const page = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_endpoint", (q) => q.eq("endpointId", endpointId))
      .paginate({ numItems: 200, cursor });
    for (const row of page.page) {
      if (row.status === "pending" || row.status === "failed") {
        ids.push(row._id);
      }
    }
    if (page.isDone) break;
    cursor = page.continueCursor;
  }
  for (const id of ids) {
    await ctx.db.delete("webhookDeliveries", id);
  }
  return ids.length;
}

export const updateWebhookEndpoint = authzMutation({
  args: {
    endpointId: v.id("webhookEndpoints"),
    url: v.optional(v.string()),
    description: v.optional(v.string()),
    active: v.optional(v.boolean()),
    events: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    const endpoint = await ctx.db.get("webhookEndpoints", args.endpointId);
    if (!endpoint || endpoint.organizationId !== org._id) {
      throw new ConvexError("Webhook endpoint not found in this organization");
    }
    const patch: {
      url?: string;
      description?: string | undefined;
      active?: boolean;
      events?: string[];
    } = {};
    if (args.url !== undefined) patch.url = normalizeWebhookUrl(args.url);
    if (args.description !== undefined) {
      patch.description = normalizeDescription(args.description);
    }
    if (args.active !== undefined) patch.active = args.active;
    if (args.events !== undefined) patch.events = normalizeEvents(args.events);
    if (Object.keys(patch).length === 0) return { endpointId: endpoint._id };
    const urlChanged = patch.url !== undefined && patch.url !== endpoint.url;
    const eventsChanged =
      patch.events !== undefined &&
      (patch.events.length !== endpoint.events.length ||
        patch.events.some((event, index) => event !== endpoint.events[index]));
    const deactivated = patch.active === false;
    await ctx.db.patch("webhookEndpoints", endpoint._id, patch);
    let cancelledDeliveries = 0;
    if (urlChanged || eventsChanged || deactivated) {
      // URL/event subscription changes and deactivation invalidate queued
      // deliveries; remove pending/failed rows atomically so they can never be
      // sent to a stale destination or for a stale subscription.
      cancelledDeliveries = await cancelPendingEndpointDeliveries(
        ctx,
        endpoint._id,
      );
    }
    const effectiveUrl = patch.url ?? endpoint.url;
    const effectiveEvents = patch.events ?? endpoint.events;
    const effectiveActive = patch.active ?? endpoint.active;
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "webhookEndpoint.updated",
      targetType: "webhookEndpoint",
      targetId: endpoint._id,
      details: `changed=${Object.keys(patch).join(",")} url=${urlForAudit(effectiveUrl)} events=${effectiveEvents.join(",")} active=${effectiveActive}${cancelledDeliveries > 0 ? ` cancelledDeliveries=${cancelledDeliveries}` : ""}`,
    });
    return { endpointId: endpoint._id };
  },
});

export const rotateWebhookSecret = authzMutation({
  rateLimit: "rotateWebhookSecret",
  args: { endpointId: v.id("webhookEndpoints") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    const endpoint = await ctx.db.get("webhookEndpoints", args.endpointId);
    if (!endpoint || endpoint.organizationId !== org._id) {
      throw new ConvexError("Webhook endpoint not found in this organization");
    }
    const secret = generateWebhookSecret();
    await ctx.db.patch("webhookEndpoints", endpoint._id, { secret });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "webhookEndpoint.secretRotated",
      targetType: "webhookEndpoint",
      targetId: endpoint._id,
      details: `url=${urlForAudit(endpoint.url)}`,
    });
    return { endpointId: endpoint._id, secret };
  },
});

export const deleteWebhookEndpoint = authzMutation({
  args: { endpointId: v.id("webhookEndpoints") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    const endpoint = await ctx.db.get("webhookEndpoints", args.endpointId);
    if (!endpoint || endpoint.organizationId !== org._id) {
      throw new ConvexError("Webhook endpoint not found in this organization");
    }
    await ctx.db.delete("webhookEndpoints", endpoint._id);
    await ctx.scheduler.runAfter(
      0,
      internal.webhooks.endpoints.deleteWebhookEndpointDeliveriesBatch,
      { endpointId: endpoint._id },
    );
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "webhookEndpoint.deleted",
      targetType: "webhookEndpoint",
      targetId: endpoint._id,
      details: `url=${urlForAudit(endpoint.url)} cascade=batch`,
    });
    return { deleted: true, cascadeScheduled: true };
  },
});

export const deleteWebhookEndpointDeliveriesBatch = internalMutation({
  args: { endpointId: v.id("webhookEndpoints") },
  handler: async (ctx, args) => {
    const batch = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_endpoint", (q) => q.eq("endpointId", args.endpointId))
      .take(100);
    for (const delivery of batch) {
      await ctx.db.delete("webhookDeliveries", delivery._id);
    }
    if (batch.length === 100) {
      await ctx.scheduler.runAfter(
        0,
        internal.webhooks.endpoints.deleteWebhookEndpointDeliveriesBatch,
        { endpointId: args.endpointId },
      );
    }
    return { removed: batch.length };
  },
});

function assertLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new ConvexError("limit must be an integer in [1, 200]");
  }
}

export const listWebhookDeliveries = authzQuery({
  args: {
    endpointId: v.optional(v.id("webhookEndpoints")),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "webhooks.manage");
    const limit = args.limit ?? 100;
    assertLimit(limit);
    let rows: Array<Doc<"webhookDeliveries">>;
    if (args.endpointId !== undefined) {
      const endpoint = await ctx.db.get("webhookEndpoints", args.endpointId);
      if (!endpoint || endpoint.organizationId !== org._id) {
        throw new ConvexError(
          "Webhook endpoint not found in this organization",
        );
      }
      rows = await ctx.db
        .query("webhookDeliveries")
        .withIndex("by_endpoint", (q) => q.eq("endpointId", endpoint._id))
        .order("desc")
        .take(limit);
    } else {
      rows = await ctx.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", org._id))
        .order("desc")
        .take(limit);
    }
    return rows.map((row) => ({
      _id: row._id,
      endpointId: row.endpointId,
      eventId: row.eventId,
      eventType: row.eventType,
      status: row.status,
      attempts: row.attempts,
      lastError: row.lastError ?? null,
      nextAttemptAt: row.nextAttemptAt,
      createdAt: row._creationTime,
    }));
  },
});
