// Phase 6 webhooks domain service: owns webhookEndpoints and
// webhookDeliveries table access and business rules (URL/description/event/
// secret validation, one-time secret creation/rotation, org-scoped CRUD,
// pending/failed delivery cancellation, batched delete cascade, bounded
// delivery listing, failure read projections for admin/reporting, webhook
// payload sanitization, audit, and cross-domain delivery/outbox helpers).
// Convex endpoints in ../endpoints.ts stay thin authz/validator wrappers over
// these functions; other domains should call the exported helpers instead of
// reading or writing webhook tables directly.
//
// No cross-domain table writes exist in this module: both webhookEndpoints and
// webhookDeliveries belong to the webhooks domain and audit rows go through
// the shared writeAudit helper.
import { ConvexError } from "convex/values";
import { validateWebhookUrl } from "../../../shared/webhook";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";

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
type WriteDbCtx = Pick<MutationCtx, "db">;
type DeliveryCascadeCtx = Pick<MutationCtx, "db" | "scheduler">;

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

function assertLimit(limit: number): void {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_WEBHOOK_DELIVERIES_LIMIT
  ) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_WEBHOOK_DELIVERIES_LIMIT}]`,
    );
  }
}

function assertBoundedLimit(
  value: number,
  field: string,
  min: number,
  max: number,
): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConvexError(`${field} must be an integer in [${min}, ${max}]`);
  }
}

function resolveFailureScanLimit(scanLimit: number | undefined): number {
  const resolved = scanLimit ?? DEFAULT_WEBHOOK_FAILURE_SCAN_LIMIT;
  assertBoundedLimit(resolved, "scanLimit", 1, MAX_WEBHOOK_FAILURE_SCAN_LIMIT);
  return resolved;
}

function resolveFailureRecentLimit(
  limit: number | undefined,
  field: string,
): number {
  const resolved = limit ?? DEFAULT_WEBHOOK_FAILURE_RECENT_LIMIT;
  assertBoundedLimit(resolved, field, 1, MAX_WEBHOOK_FAILURE_RECENT_LIMIT);
  return resolved;
}

/** Management DTO for a webhook endpoint (never includes the signing secret). */
export interface WebhookEndpointDto {
  _id: Id<"webhookEndpoints">;
  url: string;
  description: string | null;
  active: boolean;
  events: string[];
  createdAt: number;
}

/** Management DTO for a webhook delivery (never includes the payload). */
export interface WebhookDeliveryDto {
  _id: Id<"webhookDeliveries">;
  endpointId: Id<"webhookEndpoints">;
  eventId: string;
  eventType: string;
  status: Doc<"webhookDeliveries">["status"];
  attempts: number;
  lastError: string | null;
  nextAttemptAt: number;
  createdAt: number;
}

/** Webhook delivery statuses treated as delivery failures by reporting/UI. */
export type FailedWebhookDeliveryStatus = "failed" | "deadLetter";

/**
 * Privacy-safe failed/dead-lettered delivery projection shared by admin inbox
 * and reporting. Mirrors the staff inbox webhook failure fields exactly and
 * never exposes payload, endpoint URL, or signing secret.
 */
export interface WebhookDeliveryFailureDto {
  deliveryId: Id<"webhookDeliveries">;
  eventId: string;
  eventType: string;
  status: FailedWebhookDeliveryStatus;
  attempts: number;
  lastError: string | null;
  createdAt: number;
}

/** Per-status counts for failed and dead-lettered webhook deliveries. */
export interface WebhookDeliveryFailureStatusCounts {
  failed: number;
  deadLetter: number;
}

/** Arguments for `getWebhookDeliveryFailureProjection`. */
export interface GetWebhookDeliveryFailureProjectionArgs {
  organizationId: Id<"organizations">;
  scanLimit?: number;
  recentLimit?: number;
}

/** Bounded failed/dead-lettered webhook delivery projection for one org. */
export interface WebhookDeliveryFailureProjection {
  count: number;
  recent: WebhookDeliveryFailureDto[];
  byStatus: WebhookDeliveryFailureStatusCounts;
  scanned: number;
  truncated: boolean;
  recentTruncated: boolean;
}

/** Arguments for `listFailedWebhookDeliveriesForOrg`. */
export interface ListFailedWebhookDeliveriesForOrgArgs {
  organizationId: Id<"organizations">;
  limit?: number;
  scanLimit?: number;
}

/** Bounded failed/dead-lettered webhook delivery list for one org. */
export interface FailedWebhookDeliveriesForOrgResult {
  deliveries: WebhookDeliveryFailureDto[];
  count: number;
  byStatus: WebhookDeliveryFailureStatusCounts;
  scanned: number;
  scanTruncated: boolean;
  truncated: boolean;
}

/** Arguments for `countWebhookDeliveriesByOrgStatus`. */
export interface CountWebhookDeliveriesByOrgStatusArgs {
  organizationId: Id<"organizations">;
  scanLimit?: number;
}

/** Bounded org-scoped webhook delivery counts grouped by status. */
export interface WebhookDeliveryStatusCounts {
  total: number;
  pending: number;
  delivered: number;
  failed: number;
  deadLetter: number;
  scanned: number;
  truncated: boolean;
}

/**
 * True when a webhook delivery is in a failed/dead-lettered reporting state.
 * Type guard narrows the row's status while preserving the input row shape.
 */
export function isFailedWebhookDelivery<
  T extends Pick<Doc<"webhookDeliveries">, "status">,
>(delivery: T): delivery is T & { status: FailedWebhookDeliveryStatus } {
  return delivery.status === "failed" || delivery.status === "deadLetter";
}

/**
 * Effective revision of a webhook endpoint row. Legacy rows written before
 * revisioning have no `revision` field and are treated as revision 0; the
 * first delivery-affecting update bumps the stored revision to 1.
 */
export function webhookEndpointRevision(
  endpoint: Pick<Doc<"webhookEndpoints">, "revision">,
): number {
  return endpoint.revision ?? 0;
}

/**
 * Effective revision captured by a webhook delivery row. Legacy rows written
 * before revisioning (or seeded without one) are treated as revision 0, so
 * they become stale as soon as their endpoint's revision is bumped.
 */
export function webhookDeliveryRevision(
  delivery: Pick<Doc<"webhookDeliveries">, "revision">,
): number {
  return delivery.revision ?? 0;
}

/**
 * Delivery worker projection of a webhook endpoint, including the signing
 * secret. Internal-only; never return this shape to clients.
 */
export interface WebhookEndpointForDelivery {
  _id: Id<"webhookEndpoints">;
  organizationId: Id<"organizations">;
  url: string;
  secret: string;
  active: boolean;
  events: string[];
  revision: number;
}

/**
 * Secret-free endpoint projection used for outbox fanout routing.
 */
export interface WebhookEndpointRoutingRecord {
  _id: Id<"webhookEndpoints">;
  organizationId: Id<"organizations">;
  active: boolean;
  events: string[];
  revision: number;
}

/**
 * Load a webhook endpoint by id. Returns `null` when the endpoint does not
 * exist. Cross-domain callers should use this source helper instead of reading
 * the `webhookEndpoints` table directly.
 */
export async function getWebhookEndpointById(
  ctx: DbCtx,
  endpointId: Id<"webhookEndpoints">,
): Promise<Doc<"webhookEndpoints"> | null> {
  return await ctx.db.get("webhookEndpoints", endpointId);
}

/**
 * Load the delivery worker projection (including signing secret) for an
 * endpoint id. Returns `null` when the endpoint does not exist. Delivery
 * claim/authorization code should call this instead of reading the
 * `webhookEndpoints` table directly.
 */
export async function getWebhookEndpointForDelivery(
  ctx: DbCtx,
  endpointId: Id<"webhookEndpoints">,
): Promise<WebhookEndpointForDelivery | null> {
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

/**
 * True when an endpoint's event subscription matches `eventType` (either the
 * `"*"` wildcard or an exact event-type entry). Shared by outbox fanout and
 * delivery authorization checks.
 */
export function webhookEndpointSubscribesToEvent(
  endpoint: Pick<Doc<"webhookEndpoints">, "events">,
  eventType: string,
): boolean {
  return endpoint.events.includes("*") || endpoint.events.includes(eventType);
}

/**
 * List active webhook endpoints for an organization using the bounded
 * `by_org` scan (first 200 rows, preserving the outbox fanout bound). Rows are
 * projected without secrets. Outbox fanout should use this helper instead of
 * reading the `webhookEndpoints` table directly.
 */
export async function listActiveWebhookEndpointsForOrg(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
): Promise<WebhookEndpointRoutingRecord[]> {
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

/**
 * Sanitize a serialized domain-event payload for webhook consumers. Internal
 * routing hints must never leak: `occurrence.cancelled` payloads have the
 * `notifyProfileIds` field stripped from the parsed JSON object. Other event
 * types pass through unchanged, and malformed JSON or non-object JSON payloads
 * are returned verbatim so delivery validation surfaces the original error.
 * The transform is idempotent (re-sanitizing an already sanitized payload is a
 * no-op apart from JSON key ordering stability of the original serialization).
 */
export function sanitizeWebhookEventPayload(
  eventType: string,
  payload: string,
): string {
  if (eventType !== "occurrence.cancelled") return payload;
  try {
    const parsed: unknown = JSON.parse(payload);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      const sanitized = { ...(parsed as Record<string, unknown>) };
      delete sanitized.notifyProfileIds;
      return JSON.stringify(sanitized);
    }
  } catch {
    return payload;
  }
  return payload;
}

/** Arguments for `enqueueWebhookDeliveriesForEvent`. */
export interface EnqueueWebhookDeliveriesForEventArgs {
  organizationId: Id<"organizations">;
  eventId: string;
  eventType: string;
  payload: string;
  now: number;
}

/**
 * Fan out one domain event to active, subscribed organization endpoints by
 * inserting pending `webhookDeliveries` rows. Deduplicates per
 * `(eventId, endpointId)` through the `by_event_endpoint` index so replays are
 * idempotent. Sanitizes internal routing hints via
 * `sanitizeWebhookEventPayload` before insert, requires `now` to be an epoch-ms
 * safe integer, and returns the number of rows inserted.
 *
 * Outbox call sites should pass
 * `{ organizationId: event.organizationId, eventId: String(event._id),
 * eventType: event.eventType, payload: event.payload, now }` (skipping events
 * without an organization) instead of writing `webhookDeliveries` directly.
 * Endpoint selection is the bounded 200-row active org scan from
 * `listActiveWebhookEndpointsForOrg`.
 */
export async function enqueueWebhookDeliveriesForEvent(
  ctx: WriteDbCtx,
  args: EnqueueWebhookDeliveriesForEventArgs,
): Promise<number> {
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
    await ctx.db.insert("webhookDeliveries", {
      organizationId: args.organizationId,
      endpointId: endpoint._id,
      eventId: args.eventId,
      eventType: args.eventType,
      payload,
      status: "pending",
      attempts: 0,
      nextAttemptAt: args.now,
      // Capture the endpoint revision at enqueue: if the endpoint's URL,
      // events, active state, or secret changes afterwards the revision
      // bump makes this row stale before it can ever be sent.
      revision: endpoint.revision,
    });
    enqueued++;
  }
  return enqueued;
}

/** Arguments for `createWebhookEndpointForOrg`. */
export interface CreateWebhookEndpointForOrgArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  url: string;
  description?: string;
  secret?: string;
  events?: string[];
}

/**
 * Validate URL/description/event/secret inputs, enforce the per-organization
 * endpoint cap (50), insert an active endpoint, and write the
 * `webhookEndpoint.created` audit row (sanitized URL and sorted events only,
 * never the secret). Returns the new endpoint id and the plaintext secret once;
 * generated secrets use `whsec_` + two dashless UUIDs and fail closed when
 * secure randomness is unavailable.
 */
export async function createWebhookEndpointForOrg(
  ctx: WriteDbCtx,
  args: CreateWebhookEndpointForOrgArgs,
): Promise<{ endpointId: Id<"webhookEndpoints">; secret: string }> {
  const url = normalizeWebhookUrl(args.url);
  const description = normalizeDescription(args.description);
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

/**
 * List an organization's webhook endpoints (bounded 200-row `by_org` scan in
 * ascending order) as secret-free management DTOs.
 */
export async function listWebhookEndpointsForOrg(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations"> },
): Promise<WebhookEndpointDto[]> {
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
): Promise<Doc<"webhookEndpoints">> {
  const endpoint = await getWebhookEndpointById(ctx, args.endpointId);
  if (!endpoint || endpoint.organizationId !== args.organizationId) {
    throw new ConvexError("Webhook endpoint not found in this organization");
  }
  return endpoint;
}

interface PendingDeliveriesBatchResult {
  removed: number;
  scanned: number;
}

/**
 * Delete pending/failed deliveries for one endpoint whose captured revision
 * is below `cutoffRevision` (i.e. enqueued before the revision bump that
 * scheduled this cleanup), using the `by_status_endpoint` index so terminal
 * delivered/deadLetter rows are never scanned. The scan stays bounded:
 * at most `limit` rows are read via `take`, with the revision filter applied
 * in memory, so rows enqueued after the update (revision >= cutoff, in
 * particular rows at the endpoint's current revision) are never deleted by
 * a stale continuation. Callers reschedule a continuation only when this
 * batch both removed rows and filled its scan budget, so continuations
 * always make progress and terminate. Only rows belonging to `endpointId`
 * are considered.
 */
async function deletePendingEndpointDeliveriesBatch(
  ctx: WriteDbCtx,
  endpointId: Id<"webhookEndpoints">,
  limit: number,
  cutoffRevision: number,
): Promise<PendingDeliveriesBatchResult> {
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

function batchNeedsContinuation(
  batch: PendingDeliveriesBatchResult,
  limit: number,
): boolean {
  return batch.removed > 0 && batch.scanned >= limit;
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

/** Arguments for `updateWebhookEndpointForOrg`. */
export interface UpdateWebhookEndpointForOrgArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  endpointId: Id<"webhookEndpoints">;
  url?: string;
  description?: string;
  active?: boolean;
  events?: string[];
}

/**
 * Org-scoped endpoint update. Validates the existing endpoint ownership and
 * each provided field, returns `{ endpointId }` without writes when the patch
 * is empty (omitted description is a no-op; blank description clears it).
 * Patches the row, incrementing the endpoint `revision` whenever the update
 * changes delivery-relevant configuration (URL, event subscription, or
 * active state — deactivation and reactivation both bump, so rows queued
 * before either transition stay stale afterwards). Then removes
 * pending/failed deliveries from before the bump in a bounded batch
 * (max 100 rows scanned via `by_status_endpoint`, revision-filtered in
 * memory, never scanning delivered/deadLetter terminals) when the URL or
 * events changed or the active state was affected, leaving terminal rows
 * and rows enqueued at/after the new revision intact. When the bounded
 * batch is full, a scheduled continuation (`deleteWebhookEndpointDeliveriesBatch`
 * carrying the `beforeRevision` cutoff) drains the remaining pre-bump rows
 * while this mutation still returns immediately. Writes the
 * `webhookEndpoint.updated` audit row with changed keys, sanitized effective
 * URL, effective events/active state, and the inline `cancelledDeliveries`
 * count; continuation batches audit their own cancelled counts under
 * `webhookEndpoint.deliveriesCancelled`.
 */
export async function updateWebhookEndpointForOrg(
  ctx: DeliveryCascadeCtx,
  args: UpdateWebhookEndpointForOrgArgs,
): Promise<{ endpointId: Id<"webhookEndpoints"> }> {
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
  const activeChanged =
    patch.active !== undefined && patch.active !== endpoint.active;
  // URL/event/active changes invalidate queued deliveries: bump the
  // revision first so every row enqueued before this update is stale
  // (claim/authorize reject it even if cleanup has not reached it yet),
  // then remove a bounded pre-bump batch inline.
  const invalidatesQueuedDeliveries =
    urlChanged || eventsChanged || deactivated || activeChanged;
  const newRevision = webhookEndpointRevision(endpoint) + 1;
  await ctx.db.patch("webhookEndpoints", endpoint._id, {
    ...patch,
    ...(invalidatesQueuedDeliveries ? { revision: newRevision } : {}),
  });
  let cancelledDeliveries = 0;
  if (invalidatesQueuedDeliveries) {
    // URL/event subscription changes and active-state transitions invalidate
    // queued deliveries; remove a bounded pending/failed batch immediately
    // so this update/deactivation returns promptly, then drain larger
    // backlogs via scheduled continuation batches carrying the cutoff.
    const batch = await deletePendingEndpointDeliveriesBatch(
      ctx,
      endpoint._id,
      CANCEL_DELIVERIES_BATCH_SIZE,
      newRevision,
    );
    cancelledDeliveries = batch.removed;
    if (batchNeedsContinuation(batch, CANCEL_DELIVERIES_BATCH_SIZE)) {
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

/** Arguments for `rotateWebhookSecretForOrg`. */
export interface RotateWebhookSecretForOrgArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  endpointId: Id<"webhookEndpoints">;
}

/**
 * Rotate an org-scoped endpoint's signing secret, bump the endpoint
 * revision, persist it, and write the `webhookEndpoint.secretRotated` audit
 * row containing only the sanitized URL (never either secret). Returns the
 * new plaintext secret once. Pending deliveries are not cancelled here;
 * rows enqueued before the bump are stale-revision and are rejected later
 * by delivery claim/authorization (as are stale secret snapshots).
 */
export async function rotateWebhookSecretForOrg(
  ctx: WriteDbCtx,
  args: RotateWebhookSecretForOrgArgs,
): Promise<{ endpointId: Id<"webhookEndpoints">; secret: string }> {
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

/** Arguments for `deleteWebhookEndpointForOrg`. */
export interface DeleteWebhookEndpointForOrgArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  endpointId: Id<"webhookEndpoints">;
}

/**
 * Delete an org-scoped endpoint immediately, schedule the batched delivery
 * cleanup cascade (`deleteWebhookEndpointDeliveriesBatch` via the scheduler at
 * delay 0), and write the `webhookEndpoint.deleted` audit row with the
 * sanitized URL and `cascade=batch`. Returns `{ deleted: true,
 * cascadeScheduled: true }`.
 */
export async function deleteWebhookEndpointForOrg(
  ctx: DeliveryCascadeCtx,
  args: DeleteWebhookEndpointForOrgArgs,
): Promise<{ deleted: true; cascadeScheduled: true }> {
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

/** Arguments for `deleteWebhookEndpointDeliveriesBatch`. */
export interface DeleteWebhookEndpointDeliveriesBatchArgs {
  endpointId: Id<"webhookEndpoints">;
  /**
   * Revision cutoff scheduled by the update that owns this cleanup: only
   * pending/failed rows enqueued before this revision are deleted. Rows at
   * or after the cutoff — in particular rows enqueued after the update at
   * the endpoint's then-current revision — always survive. `currentRevision`
   * is accepted as an alias for the same cutoff. When neither is supplied
   * the endpoint's current revision is the cutoff.
   */
  beforeRevision?: number;
  currentRevision?: number;
}

function resolveCleanupCutoffRevision(
  args: DeleteWebhookEndpointDeliveriesBatchArgs,
  currentRevision: number,
): number {
  const supplied = args.beforeRevision ?? args.currentRevision;
  if (supplied === undefined) return currentRevision;
  if (!Number.isSafeInteger(supplied) || supplied < 0) {
    throw new ConvexError("beforeRevision must be a non-negative integer");
  }
  // Never delete rows at or after the endpoint's current revision, even if
  // a stale continuation carries an overshooting cutoff.
  return Math.min(supplied, currentRevision);
}

/**
 * Internal bounded delivery cleanup mutation shared by both cleanup paths.
 * When the endpoint still exists this is a continuation of an endpoint
 * update cancellation: remove up to 100 scanned pending/failed rows via
 * `by_status_endpoint` (never scanning or deleting delivered/deadLetter
 * terminal rows) whose revision is below the cutoff (`beforeRevision` /
 * `currentRevision` from the scheduling update, else the endpoint's current
 * revision), reschedule with the same cutoff when the batch removed rows
 * and filled its scan budget, and audit the batch under
 * `webhookEndpoint.deliveriesCancelled`. When the endpoint no longer exists
 * this is the endpoint-delete cascade: delete up to 100 rows of any status
 * in `by_endpoint` order and reschedule when the batch was full.
 * Returns `{ removed }`.
 */
export async function deleteWebhookEndpointDeliveriesBatch(
  ctx: DeliveryCascadeCtx,
  args: DeleteWebhookEndpointDeliveriesBatchArgs,
): Promise<{ removed: number }> {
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
    if (batchNeedsContinuation(batch, CANCEL_DELIVERIES_BATCH_SIZE)) {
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

/** Arguments for `listWebhookDeliveriesForOrg`. */
export interface ListWebhookDeliveriesForOrgArgs {
  organizationId: Id<"organizations">;
  endpointId?: Id<"webhookEndpoints">;
  limit?: number;
}

/**
 * List organization webhook deliveries newest-first as management DTOs
 * (never includes payload or secret). Defaults to 100 rows and validates
 * `limit` as an integer in [1, 200]; when `endpointId` is supplied the
 * endpoint must exist in the same organization or the org-scoped not-found
 * error is thrown.
 */
export async function listWebhookDeliveriesForOrg(
  ctx: DbCtx,
  args: ListWebhookDeliveriesForOrgArgs,
): Promise<WebhookDeliveryDto[]> {
  const limit = args.limit ?? 100;
  assertLimit(limit);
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

interface OrgWebhookDeliveryScan {
  rows: Array<Doc<"webhookDeliveries">>;
  scanned: number;
  truncated: boolean;
}

async function scanRecentWebhookDeliveriesForOrg(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  scanLimit: number,
): Promise<OrgWebhookDeliveryScan> {
  const rows = await ctx.db
    .query("webhookDeliveries")
    .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
    .order("desc")
    .take(scanLimit + 1);
  const truncated = rows.length > scanLimit;
  const bounded = truncated ? rows.slice(0, scanLimit) : rows;
  return { rows: bounded, scanned: bounded.length, truncated };
}

function buildWebhookDeliveryFailureDto(
  delivery: Pick<
    Doc<"webhookDeliveries">,
    "_id" | "eventId" | "eventType" | "attempts" | "lastError" | "_creationTime"
  > & { status: FailedWebhookDeliveryStatus },
): WebhookDeliveryFailureDto {
  return {
    deliveryId: delivery._id,
    eventId: delivery.eventId,
    eventType: delivery.eventType,
    status: delivery.status,
    attempts: delivery.attempts,
    lastError: delivery.lastError ?? null,
    createdAt: delivery._creationTime,
  };
}

function countFailedWebhookDeliveriesByStatus(
  failures: Array<{ status: FailedWebhookDeliveryStatus }>,
): WebhookDeliveryFailureStatusCounts {
  let failed = 0;
  let deadLetter = 0;
  for (const delivery of failures) {
    if (delivery.status === "failed") failed++;
    else deadLetter++;
  }
  return { failed, deadLetter };
}

/**
 * Bounded org-scoped failed/dead-lettered webhook delivery projection for the
 * admin inbox and reporting. Uses the `by_org` index newest-first, scans at
 * most `scanLimit` rows (default 200, max 200), and filters to `failed` /
 * `deadLetter` statuses because the schema has no org+status index. `count`
 * and `byStatus` describe that bounded window; `truncated` is true when the
 * scan hit its cap (counts may omit older failures), while `recentTruncated`
 * reports whether `count` exceeds `recentLimit`. `recent` defaults to 10
 * privacy-safe rows (max 200) matching the staff inbox failure DTO fields.
 */
export async function getWebhookDeliveryFailureProjection(
  ctx: DbCtx,
  args: GetWebhookDeliveryFailureProjectionArgs,
): Promise<WebhookDeliveryFailureProjection> {
  const scanLimit = resolveFailureScanLimit(args.scanLimit);
  const recentLimit = resolveFailureRecentLimit(
    args.recentLimit,
    "recentLimit",
  );
  const scan = await scanRecentWebhookDeliveriesForOrg(
    ctx,
    args.organizationId,
    scanLimit,
  );
  const failures = scan.rows.filter(isFailedWebhookDelivery);
  return {
    count: failures.length,
    recent: failures.slice(0, recentLimit).map(buildWebhookDeliveryFailureDto),
    byStatus: countFailedWebhookDeliveriesByStatus(failures),
    scanned: scan.scanned,
    truncated: scan.truncated,
    recentTruncated: failures.length > recentLimit,
  };
}

/**
 * List recent failed/dead-lettered webhook deliveries for one organization
 * (privacy-safe projection, never payload/secret) newest-first. Scans at most
 * `scanLimit` rows (default 200, max 200) through the `by_org` index and
 * returns at most `limit` failures (default 10, max 200). `scanTruncated` is
 * true when the org scan hit its cap; `truncated` is true when either the scan
 * hit its cap or more failures matched than `limit` returned. Bounded counts
 * for the scanned window are included in `count`/`byStatus`/`scanned`.
 */
export async function listFailedWebhookDeliveriesForOrg(
  ctx: DbCtx,
  args: ListFailedWebhookDeliveriesForOrgArgs,
): Promise<FailedWebhookDeliveriesForOrgResult> {
  const scanLimit = resolveFailureScanLimit(args.scanLimit);
  const limit = resolveFailureRecentLimit(args.limit, "limit");
  const scan = await scanRecentWebhookDeliveriesForOrg(
    ctx,
    args.organizationId,
    scanLimit,
  );
  const failures = scan.rows.filter(isFailedWebhookDelivery);
  const deliveries = failures
    .slice(0, limit)
    .map(buildWebhookDeliveryFailureDto);
  return {
    deliveries,
    count: failures.length,
    byStatus: countFailedWebhookDeliveriesByStatus(failures),
    scanned: scan.scanned,
    scanTruncated: scan.truncated,
    truncated: scan.truncated || failures.length > deliveries.length,
  };
}

/**
 * Bounded org-scoped webhook delivery counts grouped by status. Uses the
 * `by_org` index newest-first with at most `scanLimit` rows scanned (default
 * 200, max 200); `truncated` is true when more rows exist beyond the scanned
 * window, in which case all returned counts describe only that recent window.
 */
export async function countWebhookDeliveriesByOrgStatus(
  ctx: DbCtx,
  args: CountWebhookDeliveriesByOrgStatusArgs,
): Promise<WebhookDeliveryStatusCounts> {
  const scanLimit = resolveFailureScanLimit(args.scanLimit);
  const scan = await scanRecentWebhookDeliveriesForOrg(
    ctx,
    args.organizationId,
    scanLimit,
  );
  let pending = 0;
  let delivered = 0;
  let failed = 0;
  let deadLetter = 0;
  for (const row of scan.rows) {
    switch (row.status) {
      case "pending":
        pending++;
        break;
      case "delivered":
        delivered++;
        break;
      case "failed":
        failed++;
        break;
      case "deadLetter":
        deadLetter++;
        break;
    }
  }
  return {
    total: scan.scanned,
    pending,
    delivered,
    failed,
    deadLetter,
    scanned: scan.scanned,
    truncated: scan.truncated,
  };
}
