// Webhooks endpoints service: webhookEndpoints ownership + delivery cascade.
import { ConvexError } from "convex/values";
import { isRecord } from "../../../shared/primitives";
import { validateWebhookUrl } from "../../../shared/webhook";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import {
  normalizeOptionalDescription,
  resolveScanLimit,
} from "../../lib/invariants";
import { webhookWorkpool } from "./webhookWorkpool";

const MAX_WEBHOOK_URL_LENGTH = 2000;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_EVENTS = 50;
const MAX_EVENT_LENGTH = 100;
const MIN_SECRET_LENGTH = 32;
const MAX_SECRET_LENGTH = 256;
const MIN_SECRET_DISTINCT_CHARS = 8;
const MAX_WEBHOOK_ENDPOINTS_PER_ORG = 50;
const MAX_WEBHOOK_ENDPOINTS_LIST = 200;
const MAX_WEBHOOK_DELIVERIES_LIMIT = 200;
const DELETE_DELIVERIES_BATCH_SIZE = 100;
const CANCEL_DELIVERIES_BATCH_SIZE = 100;
const DEFAULT_WEBHOOK_FAILURE_SCAN_LIMIT = 200;
const MAX_WEBHOOK_FAILURE_SCAN_LIMIT = 200;
const DEFAULT_WEBHOOK_FAILURE_RECENT_LIMIT = 10;
const MAX_WEBHOOK_FAILURE_RECENT_LIMIT = 200;

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type WriteDbCtx = Pick<MutationCtx, "db"> &
  Partial<Pick<MutationCtx, "scheduler">>;
type DeliveryCascadeCtx = Pick<MutationCtx, "db" | "scheduler">;

function normalizeWebhookUrl(raw: string): string {
  if (/[\p{Cc}]/u.test(raw)) {
    throw new ConvexError("url must not contain control characters");
  }
  const trimmed = raw.trim();
  if (!trimmed) throw new ConvexError("url must not be empty");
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
    if (trimmed !== "*" && !/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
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
  const webCrypto: unknown = globalThis.crypto;
  if (
    typeof webCrypto !== "object" ||
    webCrypto === null ||
    typeof (webCrypto as { randomUUID?: unknown }).randomUUID !== "function"
  ) {
    throw new ConvexError(
      "Secure random generation unavailable; supply a secret explicitly",
    );
  }
  const cryptoWithUuid = webCrypto as { randomUUID: () => string };
  const id = () => cryptoWithUuid.randomUUID().replaceAll("-", "");
  return `whsec_${id()}${id()}`;
}

type FailedWebhookDeliveryStatus = "failed" | "deadLetter";

export function isFailedWebhookDelivery<
  T extends Pick<Doc<"webhookDeliveries">, "status">,
>(delivery: T): delivery is T & { status: FailedWebhookDeliveryStatus } {
  return delivery.status === "failed" || delivery.status === "deadLetter";
}

export function webhookEndpointRevision(
  endpoint: Pick<Doc<"webhookEndpoints">, "revision">,
): number {
  return endpoint.revision ?? 0;
}

export function webhookDeliveryRevision(
  delivery: Pick<Doc<"webhookDeliveries">, "revision">,
): number {
  return delivery.revision ?? 0;
}

export async function getWebhookEndpointById(
  ctx: DbCtx,
  endpointId: Id<"webhookEndpoints">,
): Promise<Doc<"webhookEndpoints"> | null> {
  return await ctx.db.get("webhookEndpoints", endpointId);
}

export async function getWebhookEndpointForDelivery(
  ctx: DbCtx,
  endpointId: Id<"webhookEndpoints">,
) {
  const endpoint = await getWebhookEndpointById(ctx, endpointId);
  if (!endpoint) return null;
  return {
    _id: endpoint._id,
    organizationId: endpoint.organizationId,
    url: endpoint.url,
    secret: endpoint.secret,
    active: endpoint.active,
    events: endpoint.events,
    revision: webhookEndpointRevision(endpoint),
  };
}

export function webhookEndpointSubscribesToEvent(
  endpoint: Pick<Doc<"webhookEndpoints">, "events">,
  eventType: string,
): boolean {
  return endpoint.events.includes("*") || endpoint.events.includes(eventType);
}

export async function listActiveWebhookEndpointsForOrg(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
) {
  const rows = await ctx.db
    .query("webhookEndpoints")
    .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
    .order("asc")
    .take(MAX_WEBHOOK_ENDPOINTS_LIST);
  return rows
    .filter((row) => row.active)
    .map((row) => ({
      _id: row._id,
      organizationId: row.organizationId,
      active: row.active,
      events: row.events,
      revision: webhookEndpointRevision(row),
    }));
}

export function sanitizeWebhookEventPayload(
  eventType: string,
  payload: string,
): string {
  if (eventType !== "occurrence.cancelled") return payload;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (isRecord(parsed)) {
      const sanitized = { ...parsed };
      delete sanitized.notifyProfileIds;
      return JSON.stringify(sanitized);
    }
  } catch {
    return payload;
  }
  return payload;
}

export async function enqueueWebhookDeliveriesForEvent(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    eventId: string;
    eventType: string;
    payload: string;
    now: number;
  },
) {
  if (!Number.isSafeInteger(args.now)) {
    throw new ConvexError("now must be an epoch-ms safe integer");
  }
  const endpoints = await listActiveWebhookEndpointsForOrg(
    ctx,
    args.organizationId,
  );
  const payload = sanitizeWebhookEventPayload(args.eventType, args.payload);
  let enqueued = 0;
  for (const endpoint of endpoints) {
    if (!webhookEndpointSubscribesToEvent(endpoint, args.eventType)) {
      continue;
    }
    const existing = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_event_endpoint", (q) =>
        q.eq("eventId", args.eventId).eq("endpointId", endpoint._id),
      )
      .first();
    if (existing) continue;
    const deliveryId = await ctx.db.insert("webhookDeliveries", {
      organizationId: args.organizationId,
      endpointId: endpoint._id,
      eventId: args.eventId,
      eventType: args.eventType,
      payload,
      status: "pending",
      attempts: 0,
      nextAttemptAt: args.now,
      revision: endpoint.revision,
    });
    await webhookWorkpool.enqueueAction(
      ctx,
      internal.webhooks.delivery.runWebhookDelivery,
      { deliveryId },
      {
        onComplete: internal.webhooks.delivery.onWebhookDeliveryComplete,
        context: { deliveryId },
      },
    );
    enqueued++;
  }
  return enqueued;
}

export async function createWebhookEndpointForOrg(
  ctx: WriteDbCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    url: string;
    description?: string;
    secret?: string;
    events?: string[];
  },
) {
  const url = normalizeWebhookUrl(args.url);
  const description = normalizeOptionalDescription(args.description, {
    maxLength: MAX_DESCRIPTION_LENGTH,
    field: "description",
  });
  const events = normalizeEvents(args.events);
  const secret =
    args.secret === undefined
      ? generateWebhookSecret()
      : normalizeSecret(args.secret);
  const existingEndpoints = await ctx.db
    .query("webhookEndpoints")
    .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
    .take(MAX_WEBHOOK_ENDPOINTS_PER_ORG);
  if (existingEndpoints.length >= MAX_WEBHOOK_ENDPOINTS_PER_ORG) {
    throw new ConvexError(
      `At most ${MAX_WEBHOOK_ENDPOINTS_PER_ORG} webhook endpoints are allowed per organization`,
    );
  }
  const endpointId = await ctx.db.insert("webhookEndpoints", {
    organizationId: args.organizationId,
    url,
    ...(description !== undefined ? { description } : {}),
    secret,
    active: true,
    events,
    revision: 0,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "webhookEndpoint.created",
    targetType: "webhookEndpoint",
    targetId: endpointId,
    details: `url=${urlForAudit(url)} events=${events.join(",")}`,
  });
  return { endpointId, secret };
}

export async function listWebhookEndpointsForOrg(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations"> },
) {
  const rows = await ctx.db
    .query("webhookEndpoints")
    .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
    .order("asc")
    .take(MAX_WEBHOOK_ENDPOINTS_LIST);
  return rows.map((row) => ({
    _id: row._id,
    url: row.url,
    description: row.description ?? null,
    active: row.active,
    events: row.events,
    createdAt: row._creationTime,
  }));
}

async function requireWebhookEndpointInOrg(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    endpointId: Id<"webhookEndpoints">;
  },
) {
  const endpoint = await ctx.db.get("webhookEndpoints", args.endpointId);
  if (!endpoint || endpoint.organizationId !== args.organizationId) {
    throw new ConvexError("Webhook endpoint not found in this organization");
  }
  return endpoint;
}

async function deletePendingEndpointDeliveriesBatch(
  ctx: WriteDbCtx,
  endpointId: Id<"webhookEndpoints">,
  limit: number,
  cutoffRevision: number,
) {
  let remaining = limit;
  let removed = 0;
  let scanned = 0;
  for (const status of ["pending", "failed"] as const) {
    if (remaining <= 0) break;
    const rows = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_status_endpoint", (q) =>
        q.eq("status", status).eq("endpointId", endpointId),
      )
      .take(remaining);
    scanned += rows.length;
    remaining -= rows.length;
    for (const row of rows) {
      if (webhookDeliveryRevision(row) >= cutoffRevision) continue;
      await ctx.db.delete("webhookDeliveries", row._id);
      removed++;
    }
  }
  return { removed, scanned };
}

async function scheduleEndpointDeliveryCleanupContinuation(
  ctx: DeliveryCascadeCtx,
  endpointId: Id<"webhookEndpoints">,
  cutoffRevision?: number,
): Promise<void> {
  await ctx.scheduler.runAfter(
    0,
    internal.webhooks.endpoints.deleteWebhookEndpointDeliveriesBatch,
    cutoffRevision === undefined
      ? { endpointId }
      : {
          endpointId,
          beforeRevision: cutoffRevision,
          currentRevision: cutoffRevision,
        },
  );
}

export async function updateWebhookEndpointForOrg(
  ctx: DeliveryCascadeCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    endpointId: Id<"webhookEndpoints">;
    url?: string;
    description?: string;
    active?: boolean;
    events?: string[];
  },
) {
  const endpoint = await requireWebhookEndpointInOrg(ctx, {
    organizationId: args.organizationId,
    endpointId: args.endpointId,
  });
  const patch: {
    url?: string;
    description?: string | undefined;
    active?: boolean;
    events?: string[];
  } = {};
  if (args.url !== undefined) patch.url = normalizeWebhookUrl(args.url);
  if (args.description !== undefined) {
    patch.description = normalizeOptionalDescription(args.description, {
      maxLength: MAX_DESCRIPTION_LENGTH,
      field: "description",
    });
  }
  if (args.active !== undefined) patch.active = args.active;
  if (args.events !== undefined) patch.events = normalizeEvents(args.events);
  if (Object.keys(patch).length === 0) return { endpointId: endpoint._id };
  const urlChanged = patch.url !== undefined && patch.url !== endpoint.url;
  const eventsChanged =
    patch.events !== undefined &&
    (patch.events.length !== endpoint.events.length ||
      patch.events.some((event, index) => event !== endpoint.events[index]));
  const invalidatesQueuedDeliveries =
    urlChanged ||
    eventsChanged ||
    patch.active === false ||
    (patch.active !== undefined && patch.active !== endpoint.active);
  const newRevision = webhookEndpointRevision(endpoint) + 1;
  await ctx.db.patch("webhookEndpoints", endpoint._id, {
    ...patch,
    ...(invalidatesQueuedDeliveries ? { revision: newRevision } : {}),
  });
  let cancelledDeliveries = 0;
  if (invalidatesQueuedDeliveries) {
    const batch = await deletePendingEndpointDeliveriesBatch(
      ctx,
      endpoint._id,
      CANCEL_DELIVERIES_BATCH_SIZE,
      newRevision,
    );
    cancelledDeliveries = batch.removed;
    if (batch.removed > 0 && batch.scanned >= CANCEL_DELIVERIES_BATCH_SIZE) {
      await scheduleEndpointDeliveryCleanupContinuation(
        ctx,
        endpoint._id,
        newRevision,
      );
    }
  }
  const effectiveUrl = patch.url ?? endpoint.url;
  const effectiveEvents = patch.events ?? endpoint.events;
  const effectiveActive = patch.active ?? endpoint.active;
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "webhookEndpoint.updated",
    targetType: "webhookEndpoint",
    targetId: endpoint._id,
    details: `changed=${Object.keys(patch).join(",")} url=${urlForAudit(effectiveUrl)} events=${effectiveEvents.join(",")} active=${effectiveActive}${cancelledDeliveries > 0 ? ` cancelledDeliveries=${cancelledDeliveries}` : ""}`,
  });
  return { endpointId: endpoint._id };
}

export async function rotateWebhookSecretForOrg(
  ctx: WriteDbCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    endpointId: Id<"webhookEndpoints">;
  },
) {
  const endpoint = await requireWebhookEndpointInOrg(ctx, {
    organizationId: args.organizationId,
    endpointId: args.endpointId,
  });
  const secret = generateWebhookSecret();
  await ctx.db.patch("webhookEndpoints", endpoint._id, {
    secret,
    revision: webhookEndpointRevision(endpoint) + 1,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "webhookEndpoint.secretRotated",
    targetType: "webhookEndpoint",
    targetId: endpoint._id,
    details: `url=${urlForAudit(endpoint.url)}`,
  });
  return { endpointId: endpoint._id, secret };
}

export async function deleteWebhookEndpointForOrg(
  ctx: DeliveryCascadeCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    endpointId: Id<"webhookEndpoints">;
  },
) {
  const endpoint = await requireWebhookEndpointInOrg(ctx, {
    organizationId: args.organizationId,
    endpointId: args.endpointId,
  });
  await ctx.db.delete("webhookEndpoints", endpoint._id);
  await ctx.scheduler.runAfter(
    0,
    internal.webhooks.endpoints.deleteWebhookEndpointDeliveriesBatch,
    { endpointId: endpoint._id },
  );
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "webhookEndpoint.deleted",
    targetType: "webhookEndpoint",
    targetId: endpoint._id,
    details: `url=${urlForAudit(endpoint.url)} cascade=batch`,
  });
  return { deleted: true, cascadeScheduled: true };
}

function resolveCleanupCutoffRevision(
  args: {
    endpointId: Id<"webhookEndpoints">;
    beforeRevision?: number;
    currentRevision?: number;
  },
  currentRevision: number,
): number {
  const supplied = args.beforeRevision ?? args.currentRevision;
  if (supplied === undefined) return currentRevision;
  if (!Number.isSafeInteger(supplied) || supplied < 0) {
    throw new ConvexError("beforeRevision must be a non-negative integer");
  }
  return Math.min(supplied, currentRevision);
}

export async function deleteWebhookEndpointDeliveriesBatch(
  ctx: DeliveryCascadeCtx,
  args: {
    endpointId: Id<"webhookEndpoints">;
    beforeRevision?: number;
    currentRevision?: number;
  },
) {
  const endpoint = await ctx.db.get("webhookEndpoints", args.endpointId);
  if (endpoint) {
    const cutoffRevision = resolveCleanupCutoffRevision(
      args,
      webhookEndpointRevision(endpoint),
    );
    const batch = await deletePendingEndpointDeliveriesBatch(
      ctx,
      endpoint._id,
      CANCEL_DELIVERIES_BATCH_SIZE,
      cutoffRevision,
    );
    const removed = batch.removed;
    if (batch.removed > 0 && batch.scanned >= CANCEL_DELIVERIES_BATCH_SIZE) {
      await scheduleEndpointDeliveryCleanupContinuation(
        ctx,
        endpoint._id,
        cutoffRevision,
      );
    }
    if (removed > 0) {
      await writeAudit(ctx, {
        organizationId: endpoint.organizationId,
        action: "webhookEndpoint.deliveriesCancelled",
        targetType: "webhookEndpoint",
        targetId: endpoint._id,
        details: `url=${urlForAudit(endpoint.url)} cancelledDeliveries=${removed} continuation=true`,
      });
    }
    return { removed };
  }
  const batch = await ctx.db
    .query("webhookDeliveries")
    .withIndex("by_endpoint", (q) => q.eq("endpointId", args.endpointId))
    .take(DELETE_DELIVERIES_BATCH_SIZE);
  for (const delivery of batch) {
    await ctx.db.delete("webhookDeliveries", delivery._id);
  }
  if (batch.length === DELETE_DELIVERIES_BATCH_SIZE) {
    await ctx.scheduler.runAfter(
      0,
      internal.webhooks.endpoints.deleteWebhookEndpointDeliveriesBatch,
      { endpointId: args.endpointId },
    );
  }
  return { removed: batch.length };
}

export async function listWebhookDeliveriesForOrg(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    endpointId?: Id<"webhookEndpoints">;
    limit?: number;
  },
) {
  const limit = resolveScanLimit(args.limit, MAX_WEBHOOK_DELIVERIES_LIMIT, {
    defaultLimit: 100,
  });
  let rows: Array<Doc<"webhookDeliveries">>;
  if (args.endpointId !== undefined) {
    const endpoint = await requireWebhookEndpointInOrg(ctx, {
      organizationId: args.organizationId,
      endpointId: args.endpointId,
    });
    rows = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_endpoint", (q) => q.eq("endpointId", endpoint._id))
      .order("desc")
      .take(limit);
  } else {
    rows = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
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
}

export async function getWebhookDeliveryFailureProjection(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    scanLimit?: number;
    recentLimit?: number;
  },
) {
  const scanLimit = resolveScanLimit(
    args.scanLimit,
    MAX_WEBHOOK_FAILURE_SCAN_LIMIT,
    {
      defaultLimit: DEFAULT_WEBHOOK_FAILURE_SCAN_LIMIT,
      field: "scanLimit",
    },
  );
  const recentLimit = resolveScanLimit(
    args.recentLimit,
    MAX_WEBHOOK_FAILURE_RECENT_LIMIT,
    {
      defaultLimit: DEFAULT_WEBHOOK_FAILURE_RECENT_LIMIT,
      field: "recentLimit",
    },
  );
  const rows = await ctx.db
    .query("webhookDeliveries")
    .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
    .order("desc")
    .take(scanLimit + 1);
  const truncated = rows.length > scanLimit;
  const bounded = truncated ? rows.slice(0, scanLimit) : rows;
  const failures = bounded.filter(isFailedWebhookDelivery);
  let failed = 0;
  let deadLetter = 0;
  for (const delivery of failures) {
    if (delivery.status === "failed") failed++;
    else deadLetter++;
  }
  return {
    count: failures.length,
    recent: failures.slice(0, recentLimit).map((delivery) => ({
      deliveryId: delivery._id,
      eventId: delivery.eventId,
      eventType: delivery.eventType,
      status: delivery.status,
      attempts: delivery.attempts,
      lastError: delivery.lastError ?? null,
      createdAt: delivery._creationTime,
    })),
    byStatus: { failed, deadLetter },
    scanned: bounded.length,
    truncated,
    recentTruncated: failures.length > recentLimit,
  };
}
