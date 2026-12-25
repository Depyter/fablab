// Phase 6 webhooks delivery domain service: owns webhookDeliveries table
// access and delivery business rules (lease-based claim with fair pending/
// failed quotas, endpoint/org/event eligibility, pre-send authorization,
// cancellation, result recording with backoff/dead-letter/audit, and the
// dispatch loop with signed HTTP POST + egress policy integration). Convex
// endpoints in ../delivery.ts stay thin validator/delegation wrappers over
// these functions; other domains should call the exported cross-domain
// claim/record/authorize/cancel helpers instead of reading or writing
// webhookDeliveries directly.
import { ConvexError } from "convex/values";
import { retryBackoffSeconds } from "../../../shared/notifications";
import {
  signWebhookPayload,
  validateWebhookUrl,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from "../../../shared/webhook";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../../_generated/server";
import {
  getOrganizationById,
  isOrganizationActive,
} from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import {
  createDefaultEgressResolver,
  DEFAULT_EGRESS_DNS_TIMEOUT_MS,
  type EgressFetchImpl,
  fetchWithEgressPolicy,
  type HostResolver,
} from "../../lib/providers/egress";
import {
  getWebhookEndpointForDelivery,
  webhookDeliveryRevision,
  webhookEndpointSubscribesToEvent,
} from "./endpoints";

type WriteDbCtx = Pick<MutationCtx, "db">;
type ActionRunnerCtx = Pick<ActionCtx, "runMutation">;

/**
 * Typed webhook delivery worker configuration. Defaults preserve the
 * historical lease, retry, timeout, clock-grace, limit, and DNS-timeout
 * semantics; tests/operations can inspect these constants instead of relying
 * on scattered magic numbers.
 */
export interface WebhookDeliveryConfig {
  readonly maxDeliveryAttempts: number;
  readonly minClaimLeaseMs: number;
  readonly claimLeaseMarginMs: number;
  readonly webhookTimeoutMs: number;
  readonly deliveryOverheadMs: number;
  readonly injectedClockGraceMs: number;
  readonly defaultLimit: number;
  readonly maxLimit: number;
  readonly egressDnsTimeoutMs: number;
}

export const WEBHOOK_DELIVERY_CONFIG: WebhookDeliveryConfig = Object.freeze({
  maxDeliveryAttempts: 5,
  minClaimLeaseMs: 120_000,
  claimLeaseMarginMs: 60_000,
  webhookTimeoutMs: 10_000,
  deliveryOverheadMs: 10_000,
  injectedClockGraceMs: 1_000,
  defaultLimit: 50,
  maxLimit: 200,
  egressDnsTimeoutMs: DEFAULT_EGRESS_DNS_TIMEOUT_MS,
});

/**
 * Claim-scan bounds (per status): rows are read from `by_status_next` in
 * keyset batches of this size, advancing a `(nextAttemptAt, _creationTime,
 * _id)` cursor (the index's implicit tie-break order), and the scan stops
 * after this many scanned rows even if every due row is leased. This keeps
 * a leased backlog from starving newer eligible rows (the scan proceeds
 * past leased rows) without ever turning the claim into an unbounded scan.
 */
const CLAIM_SCAN_BATCH_SIZE = 100;
const CLAIM_SCAN_MAX_ROWS_PER_STATUS = 10_000;

export interface ClaimedWebhookDelivery {
  _id: Id<"webhookDeliveries">;
  organizationId: Id<"organizations">;
  endpointId: Id<"webhookEndpoints">;
  eventId: string;
  eventType: string;
  payload: string;
  attempts: number;
  nextAttemptAt: number;
  leaseUntil: number;
}

export interface WebhookEndpointSecret {
  _id: Id<"webhookEndpoints">;
  organizationId: Id<"organizations">;
  url: string;
  secret: string;
  active: boolean;
  events: string[];
}

/** Claim-internal endpoint projection carrying the current revision. */
interface WebhookEndpointForClaim extends WebhookEndpointSecret {
  revision: number;
}

/** Cancellation reason for deliveries enqueued before an endpoint revision bump. */
const STALE_REVISION_REASON =
  "Webhook endpoint revision is stale (stale-revision)";

export interface ClaimedWebhookDeliveries {
  deliveries: ClaimedWebhookDelivery[];
  endpoints: WebhookEndpointSecret[];
  cancelled?: number;
}

export type RecordedDeliveryStatus =
  "pending" | "delivered" | "failed" | "deadLetter";

export interface WebhookDeliveryResult {
  attempt: number;
  status: RecordedDeliveryStatus;
  deadLettered: boolean;
  finalized: boolean;
  stale: boolean;
}

export interface AuthorizeWebhookDeliveryResult {
  proceed: boolean;
  cancelled: boolean;
  stale: boolean;
  reason?: string;
}

export interface CancelWebhookDeliveryResult {
  cancelled: boolean;
}

export interface WebhookDeliveryDispatchResult {
  processed: number;
  delivered: number;
  failed: number;
  deadLettered: number;
  cancelled: number;
}

/**
 * Optional egress transport/DNS injection for delivery dispatch. Every send
 * runs through `fetchWithEgressPolicy` (pure URL validation + DNS resolution
 * timeout + resolved-address special-use IP checks) before the HTTP request,
 * regardless of whether a resolver is supplied.
 */
export interface WebhookDeliveryEgressOptions {
  resolver?: HostResolver;
  fetchImpl?: EgressFetchImpl;
  dnsTimeoutMs?: number;
}

let testEgressOverride: WebhookDeliveryEgressOptions | null = null;

/**
 * Test-only override for the dispatch action's egress resolver/fetch/DNS
 * timeout. Pass `null` to clear it and fall back to the production default.
 * The test harness in `test/helper.ts` explicitly installs a deterministic
 * resolver for suites that mock fetch; production code never installs one
 * based on NODE_ENV/VITEST or any other environment flag. Server callers that
 * invoke the service helper directly should pass `options` instead of
 * mutating this.
 */
export function setWebhookDeliveryEgressForTests(
  options: WebhookDeliveryEgressOptions | null,
): void {
  testEgressOverride = options;
}

/**
 * Production/default resolver selection: always Node DNS when available, else
 * fetch-based DoH (see createDefaultEgressResolver). Deliberately no
 * environment-based test shortcut, so a leaked NODE_ENV=test/VITEST flag cannot
 * substitute a fixed public address for real resolution of internal hostnames.
 * A resolver failure fails closed — there is no URL-only bypass for hostname
 * endpoints. Residual DNS rebinding remains because the HTTP connection
 * re-resolves unless a pinned fetchImpl/proxy is used, so platform-level
 * outbound egress controls remain required.
 */
function defaultEgressResolver(): HostResolver {
  return createDefaultEgressResolver();
}

function claimLeaseDuration(limit: number): number {
  return Math.max(
    WEBHOOK_DELIVERY_CONFIG.minClaimLeaseMs,
    WEBHOOK_DELIVERY_CONFIG.claimLeaseMarginMs +
      limit *
        (WEBHOOK_DELIVERY_CONFIG.webhookTimeoutMs +
          WEBHOOK_DELIVERY_CONFIG.deliveryOverheadMs),
  );
}

function assertLimit(limit: number): void {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > WEBHOOK_DELIVERY_CONFIG.maxLimit
  ) {
    throw new ConvexError(
      `limit must be an integer in [1, ${WEBHOOK_DELIVERY_CONFIG.maxLimit}]`,
    );
  }
}

function compareDue(
  a: { nextAttemptAt: number; _id: string },
  b: { nextAttemptAt: number; _id: string },
): number {
  if (a.nextAttemptAt !== b.nextAttemptAt) {
    return a.nextAttemptAt - b.nextAttemptAt;
  }
  if (a._id < b._id) return -1;
  if (a._id > b._id) return 1;
  return 0;
}

async function cancelDeliveryRow(
  ctx: WriteDbCtx,
  delivery: Pick<
    Doc<"webhookDeliveries">,
    "_id" | "organizationId" | "eventType"
  >,
  reason: string,
): Promise<void> {
  await ctx.db.delete("webhookDeliveries", delivery._id);
  await writeAudit(ctx, {
    organizationId: delivery.organizationId,
    action: "webhookDelivery.cancelled",
    targetType: "webhookDelivery",
    targetId: delivery._id,
    details: `${delivery.eventType} ${reason}`.slice(0, 500),
  });
}

/**
 * Cross-domain service helper: claim due pending/failed `webhookDeliveries`
 * for the delivery worker (lease assignment + fair pending/failed quotas +
 * organization/endpoint/event eligibility checks, including the endpoint
 * revision captured at enqueue). Ineligible and stale-revision rows are
 * deleted with a `webhookDelivery.cancelled` audit. Other domains should
 * route through this helper instead of writing `webhookDeliveries` directly.
 */
export async function claimDueWebhookDeliveries(
  ctx: WriteDbCtx,
  args: { limit: number; now: number },
): Promise<ClaimedWebhookDeliveries> {
  assertLimit(args.limit);
  if (!Number.isSafeInteger(args.now)) {
    throw new ConvexError("now must be an epoch-ms safe integer");
  }
  // Candidate pool size per status (unchanged from the former single-scan
  // `scanLimit`): enough unleased rows to absorb eligibility cancellations
  // and fill the fair pending/failed quotas. Unlike the former code, the
  // pool is filled by scanning past leased rows in bounded keyset batches
  // (see CLAIM_SCAN_* above) rather than taking the oldest `scanLimit`
  // due rows — which returned nothing when those rows were all leased.
  const candidateTarget = Math.min(
    1000,
    Math.max(args.limit * 4, args.limit + 50),
  );
  const loadEligible = async (status: "pending" | "failed") => {
    const collected: Array<Doc<"webhookDeliveries">> = [];
    // Belt-and-suspenders dedupe: the strictly-advancing cursor already
    // guarantees each row is scanned once, and leases are only patched
    // after both status scans complete, so a row leased by this claim can
    // never be re-collected by a later batch.
    const seenIds = new Set<Id<"webhookDeliveries">>();
    let cursor: {
      nextAttemptAt: number;
      creationTime: number;
      id: Id<"webhookDeliveries">;
    } | null = null;
    let scanned = 0;
    while (
      scanned < CLAIM_SCAN_MAX_ROWS_PER_STATUS &&
      collected.length < candidateTarget
    ) {
      const batchSize = Math.min(
        CLAIM_SCAN_BATCH_SIZE,
        CLAIM_SCAN_MAX_ROWS_PER_STATUS - scanned,
      );
      let batch: Array<Doc<"webhookDeliveries">>;
      if (cursor === null) {
        batch = await ctx.db
          .query("webhookDeliveries")
          .withIndex("by_status_next", (q) =>
            q.eq("status", status).lte("nextAttemptAt", args.now),
          )
          .order("asc")
          .take(batchSize);
      } else {
        const cursorAtStart = cursor;
        // Remainder of the cursor's `nextAttemptAt` group, sought directly
        // via the index's implicit `_creationTime` tie-break; the filter
        // applies the `_id` tie-break for rows sharing `_creationTime`.
        // A plain `gt("nextAttemptAt", cursor)` seek would skip un-scanned
        // rows with the same `nextAttemptAt` as the cursor.
        const sameNext = await ctx.db
          .query("webhookDeliveries")
          .withIndex("by_status_next", (q) =>
            q
              .eq("status", status)
              .eq("nextAttemptAt", cursorAtStart.nextAttemptAt)
              .gte("_creationTime", cursorAtStart.creationTime),
          )
          .order("asc")
          // eslint-disable-next-line @convex-dev/no-filter-in-query
          .filter((q) =>
            q.or(
              q.gt(q.field("_creationTime"), cursorAtStart.creationTime),
              q.and(
                q.eq(q.field("_creationTime"), cursorAtStart.creationTime),
                q.gt(q.field("_id"), cursorAtStart.id),
              ),
            ),
          )
          .take(batchSize);
        batch = [...sameNext];
        if (batch.length < batchSize) {
          const laterNext = await ctx.db
            .query("webhookDeliveries")
            .withIndex("by_status_next", (q) =>
              q
                .eq("status", status)
                .gt("nextAttemptAt", cursorAtStart.nextAttemptAt)
                .lte("nextAttemptAt", args.now),
            )
            .order("asc")
            .take(batchSize - batch.length);
          batch.push(...laterNext);
        }
      }
      if (batch.length === 0) break;
      scanned += batch.length;
      for (const row of batch) {
        if (seenIds.has(row._id)) continue;
        seenIds.add(row._id);
        if (row.leaseUntil !== undefined && row.leaseUntil > args.now) {
          continue;
        }
        collected.push(row);
        if (collected.length >= candidateTarget) break;
      }
      const lastRow = batch[batch.length - 1];
      if (lastRow === undefined) break;
      cursor = {
        nextAttemptAt: lastRow.nextAttemptAt,
        creationTime: lastRow._creationTime,
        id: lastRow._id,
      };
      if (batch.length < batchSize) break;
    }
    return collected.sort(compareDue);
  };
  const pendingRows = await loadEligible("pending");
  const failedRows = await loadEligible("failed");

  const orgCache = new Map<
    Id<"organizations">,
    { active: boolean; reason: string }
  >();
  const endpointCache = new Map<
    Id<"webhookEndpoints">,
    { endpoint: WebhookEndpointForClaim | null; reason?: string }
  >();
  const organizationActive = async (
    organizationId: Id<"organizations">,
  ): Promise<{ active: boolean; reason: string }> => {
    const cached = orgCache.get(organizationId);
    if (cached) return cached;
    const org = await getOrganizationById(ctx, organizationId);
    const result = !org
      ? { active: false, reason: "Organization not found" }
      : !isOrganizationActive(org)
        ? { active: false, reason: "Organization archived" }
        : { active: true, reason: "" };
    orgCache.set(organizationId, result);
    return result;
  };
  const loadEndpoint = async (
    endpointId: Id<"webhookEndpoints">,
  ): Promise<{ endpoint: WebhookEndpointForClaim | null; reason?: string }> => {
    const cached = endpointCache.get(endpointId);
    if (cached) return cached;
    const endpoint = await getWebhookEndpointForDelivery(ctx, endpointId);
    const result: {
      endpoint: WebhookEndpointForClaim | null;
      reason?: string;
    } = !endpoint
      ? { endpoint: null, reason: "Webhook endpoint not found" }
      : {
          endpoint: {
            _id: endpoint._id,
            organizationId: endpoint.organizationId,
            url: endpoint.url,
            secret: endpoint.secret,
            active: endpoint.active,
            events: endpoint.events,
            revision: endpoint.revision,
          },
        };
    endpointCache.set(endpointId, result);
    return result;
  };

  let cancelled = 0;
  const filterEligible = async (
    rows: Array<Doc<"webhookDeliveries">>,
  ): Promise<Array<Doc<"webhookDeliveries">>> => {
    const valid: Array<Doc<"webhookDeliveries">> = [];
    for (const row of rows) {
      const orgState = await organizationActive(row.organizationId);
      if (!orgState.active) {
        await cancelDeliveryRow(ctx, row, orgState.reason);
        cancelled++;
        continue;
      }
      const endpointState = await loadEndpoint(row.endpointId);
      if (
        !endpointState.endpoint ||
        endpointState.endpoint.organizationId !== row.organizationId
      ) {
        await cancelDeliveryRow(ctx, row, "Webhook endpoint not found");
        cancelled++;
        continue;
      }
      if (!endpointState.endpoint.active) {
        await cancelDeliveryRow(ctx, row, "Webhook endpoint is inactive");
        cancelled++;
        continue;
      }
      if (
        !webhookEndpointSubscribesToEvent(endpointState.endpoint, row.eventType)
      ) {
        await cancelDeliveryRow(
          ctx,
          row,
          "Webhook endpoint is not subscribed to this event",
        );
        cancelled++;
        continue;
      }
      if (webhookDeliveryRevision(row) !== endpointState.endpoint.revision) {
        // Enqueued before a URL/events/active/secret revision bump (for
        // legacy rows: before the first bump). Cancel here so the row can
        // never be claimed — and therefore never POSTed — against the
        // endpoint's new configuration, even if the bounded cleanup
        // continuation has not drained it yet.
        await cancelDeliveryRow(ctx, row, STALE_REVISION_REASON);
        cancelled++;
        continue;
      }
      valid.push(row);
    }
    return valid;
  };

  const pending = await filterEligible(pendingRows);
  const failed = await filterEligible(failedRows);

  // Fair quotas: up to ceil(limit/2) from each status, then fill any
  // remaining slots from whichever status still has eligible rows so a
  // backlog of failed retries cannot starve fresh pending deliveries (and
  // vice versa).
  const half = Math.ceil(args.limit / 2);
  const selected: Array<Doc<"webhookDeliveries">> = [];
  const selectedIds = new Set<Id<"webhookDeliveries">>();
  const add = (row: Doc<"webhookDeliveries">) => {
    if (selected.length >= args.limit || selectedIds.has(row._id)) return;
    selected.push(row);
    selectedIds.add(row._id);
  };
  for (const row of pending.slice(0, half)) add(row);
  for (const row of failed.slice(0, half)) add(row);
  if (selected.length < args.limit) {
    const remaining = [...pending.slice(half), ...failed.slice(half)].sort(
      compareDue,
    );
    for (const row of remaining) {
      add(row);
      if (selected.length >= args.limit) break;
    }
  }
  selected.sort(compareDue);

  const leaseUntil = args.now + claimLeaseDuration(args.limit);
  for (const row of selected) {
    await ctx.db.patch("webhookDeliveries", row._id, { leaseUntil });
  }

  const endpointIds = [...new Set(selected.map((row) => row.endpointId))];
  const endpoints: WebhookEndpointSecret[] = [];
  for (const endpointId of endpointIds) {
    const endpointState = await loadEndpoint(endpointId);
    if (endpointState.endpoint) {
      // Strip the claim-internal revision: the returned endpoint secrets
      // keep their historical shape; authorize re-reads the current
      // revision from the endpoint row itself.
      const { revision: _revision, ...endpointSecret } = endpointState.endpoint;
      endpoints.push(endpointSecret);
    }
  }

  return {
    deliveries: selected.map((row) => ({
      _id: row._id,
      organizationId: row.organizationId,
      endpointId: row.endpointId,
      eventId: row.eventId,
      eventType: row.eventType,
      payload: row.payload,
      attempts: row.attempts,
      nextAttemptAt: row.nextAttemptAt,
      leaseUntil,
    })),
    endpoints,
    cancelled,
  };
}

/**
 * Cross-domain service helper: re-validate a claimed delivery against its
 * lease token, organization status, endpoint ownership/activity/subscription,
 * claim snapshot, and endpoint revision immediately before sending. A
 * delivery whose captured revision no longer matches the endpoint's current
 * revision (legacy undefined counts as 0, so legacy rows go stale at the
 * first bump) is cancelled as stale-revision; an explicitly supplied
 * `snapshotRevision` must likewise match. Invalid rows are cancelled with
 * audit; returns `{ proceed, cancelled, stale, reason? }`. Other domains
 * should route through this helper instead of mutating `webhookDeliveries`.
 */
export async function authorizeWebhookDelivery(
  ctx: WriteDbCtx,
  args: {
    deliveryId: Id<"webhookDeliveries">;
    endpointId: Id<"webhookEndpoints">;
    eventType: string;
    snapshotUrl: string;
    snapshotSecret: string;
    snapshotRevision?: number;
    leaseToken: number;
  },
): Promise<AuthorizeWebhookDeliveryResult> {
  const delivery = await ctx.db.get("webhookDeliveries", args.deliveryId);
  if (!delivery) {
    return {
      proceed: false,
      cancelled: false,
      stale: false,
      reason: "Delivery not found",
    };
  }
  if (delivery.status === "delivered" || delivery.status === "deadLetter") {
    return {
      proceed: false,
      cancelled: false,
      stale: false,
      reason: "Delivery already finalized",
    };
  }
  if (delivery.leaseUntil !== args.leaseToken) {
    return {
      proceed: false,
      cancelled: false,
      stale: true,
      reason: "Delivery lease is no longer held",
    };
  }
  const org = await getOrganizationById(ctx, delivery.organizationId);
  if (!isOrganizationActive(org)) {
    const reason = org ? "Organization archived" : "Organization not found";
    await cancelDeliveryRow(ctx, delivery, reason);
    return { proceed: false, cancelled: true, stale: false, reason };
  }
  const endpoint = await getWebhookEndpointForDelivery(ctx, args.endpointId);
  if (!endpoint || endpoint.organizationId !== delivery.organizationId) {
    const reason = "Webhook endpoint not found";
    await cancelDeliveryRow(ctx, delivery, reason);
    return { proceed: false, cancelled: true, stale: false, reason };
  }
  if (!endpoint.active) {
    const reason = "Webhook endpoint is inactive";
    await cancelDeliveryRow(ctx, delivery, reason);
    return { proceed: false, cancelled: true, stale: false, reason };
  }
  if (
    delivery.endpointId !== args.endpointId ||
    delivery.eventType !== args.eventType ||
    endpoint.url !== args.snapshotUrl ||
    endpoint.secret !== args.snapshotSecret ||
    !webhookEndpointSubscribesToEvent(endpoint, delivery.eventType)
  ) {
    const reason = "Webhook endpoint changed during batch";
    await cancelDeliveryRow(ctx, delivery, reason);
    return { proceed: false, cancelled: true, stale: false, reason };
  }
  if (
    webhookDeliveryRevision(delivery) !== endpoint.revision ||
    (args.snapshotRevision !== undefined &&
      args.snapshotRevision !== endpoint.revision)
  ) {
    const reason = STALE_REVISION_REASON;
    await cancelDeliveryRow(ctx, delivery, reason);
    return { proceed: false, cancelled: true, stale: false, reason };
  }
  return { proceed: true, cancelled: false, stale: false };
}

/**
 * Cross-domain service helper: cancel a leased delivery (delete row + write
 * `webhookDelivery.cancelled` audit with a trimmed reason capped at 300 chars;
 * blank reasons normalize to "Cancelled"). Lease mismatches are no-ops. Other
 * domains should route through this helper instead of deleting deliveries
 * directly.
 */
export async function cancelWebhookDelivery(
  ctx: WriteDbCtx,
  args: {
    deliveryId: Id<"webhookDeliveries">;
    leaseToken: number;
    reason: string;
  },
): Promise<CancelWebhookDeliveryResult> {
  const delivery = await ctx.db.get("webhookDeliveries", args.deliveryId);
  if (!delivery) return { cancelled: false };
  if (delivery.leaseUntil !== args.leaseToken) {
    return { cancelled: false };
  }
  await cancelDeliveryRow(
    ctx,
    delivery,
    args.reason.trim().slice(0, 300) || "Cancelled",
  );
  return { cancelled: true };
}

/**
 * Cross-domain service helper: record one delivery attempt outcome and apply
 * retry backoff or dead-letter after five attempts, writing the matching
 * `webhookDelivery.delivered`/`failed`/`deadLettered` audit row. A missing
 * row is a benign `null` no-op (endpoint deletion cascade race); stale leases
 * and finalized deliveries are returned without mutation. Other domains
 * should route through this helper instead of patching `webhookDeliveries`.
 */
export async function recordWebhookDeliveryResult(
  ctx: WriteDbCtx,
  args: {
    deliveryId: Id<"webhookDeliveries">;
    success: boolean;
    statusCode?: number;
    error?: string;
    now?: number;
    leaseToken?: number;
  },
): Promise<WebhookDeliveryResult | null> {
  const now = args.now ?? Date.now();
  if (!Number.isSafeInteger(now)) {
    throw new ConvexError("now must be an epoch-ms safe integer");
  }
  if (
    args.statusCode !== undefined &&
    (!Number.isSafeInteger(args.statusCode) ||
      args.statusCode < 0 ||
      args.statusCode > 999)
  ) {
    throw new ConvexError("statusCode must be an integer in [0, 999]");
  }
  if (args.leaseToken !== undefined && !Number.isSafeInteger(args.leaseToken)) {
    throw new ConvexError("leaseToken must be a safe integer");
  }
  const delivery = await ctx.db.get("webhookDeliveries", args.deliveryId);
  // Endpoint deletion/cancellation cascades; a missing row is a no-op
  // rather than an error so the worker's finalization race is benign.
  if (!delivery) return null;
  if (delivery.status === "delivered" || delivery.status === "deadLetter") {
    return {
      attempt: delivery.attempts,
      status: delivery.status,
      deadLettered: delivery.status === "deadLetter",
      finalized: true,
      stale: false,
    };
  }
  if (args.leaseToken !== undefined) {
    if (delivery.leaseUntil !== args.leaseToken) {
      return {
        attempt: delivery.attempts,
        status: delivery.status,
        deadLettered: false,
        finalized: false,
        stale: true,
      };
    }
  } else if (delivery.leaseUntil !== undefined && delivery.leaseUntil > now) {
    return {
      attempt: delivery.attempts,
      status: delivery.status,
      deadLettered: false,
      finalized: false,
      stale: true,
    };
  }
  const attempt = delivery.attempts + 1;
  if (args.success) {
    await ctx.db.patch("webhookDeliveries", delivery._id, {
      status: "delivered",
      attempts: attempt,
      lastError: undefined,
      nextAttemptAt: now,
      leaseUntil: undefined,
    });
    await writeAudit(ctx, {
      organizationId: delivery.organizationId,
      action: "webhookDelivery.delivered",
      targetType: "webhookDelivery",
      targetId: delivery._id,
      details: `${delivery.eventType} attempt=${attempt} status=${args.statusCode ?? 200}`,
    });
    return {
      attempt,
      status: "delivered",
      deadLettered: false,
      finalized: false,
      stale: false,
    };
  }
  const baseError = (
    args.error?.trim() ||
    (args.statusCode !== undefined
      ? `HTTP ${args.statusCode}`
      : "Webhook delivery failed")
  ).slice(0, 500);
  if (attempt >= WEBHOOK_DELIVERY_CONFIG.maxDeliveryAttempts) {
    const lastError = `dead-lettered after ${attempt} attempts: ${baseError}`;
    await ctx.db.patch("webhookDeliveries", delivery._id, {
      status: "deadLetter",
      attempts: attempt,
      lastError,
      nextAttemptAt: now,
      leaseUntil: undefined,
    });
    await writeAudit(ctx, {
      organizationId: delivery.organizationId,
      action: "webhookDelivery.deadLettered",
      targetType: "webhookDelivery",
      targetId: delivery._id,
      details: `${delivery.eventType} attempts=${attempt} ${baseError}`.slice(
        0,
        500,
      ),
    });
    return {
      attempt,
      status: "deadLetter",
      deadLettered: true,
      finalized: false,
      stale: false,
    };
  }
  const backoffMs = retryBackoffSeconds(delivery.attempts) * 1000;
  await ctx.db.patch("webhookDeliveries", delivery._id, {
    status: "failed",
    attempts: attempt,
    lastError: baseError,
    nextAttemptAt: now + backoffMs,
    leaseUntil: undefined,
  });
  await writeAudit(ctx, {
    organizationId: delivery.organizationId,
    action: "webhookDelivery.failed",
    targetType: "webhookDelivery",
    targetId: delivery._id,
    details: `${delivery.eventType} attempt=${attempt} ${baseError}`.slice(
      0,
      500,
    ),
  });
  return {
    attempt,
    status: "failed",
    deadLettered: false,
    finalized: false,
    stale: false,
  };
}

async function postWebhookDelivery(params: {
  url: string;
  init: RequestInit;
  resolver: HostResolver;
  fetchImpl?: EgressFetchImpl;
  dnsTimeoutMs: number;
}): Promise<Response> {
  // Always enforce resolved-IP validation before the outbound request. There
  // is deliberately no URL-only fallback for hostname endpoints: resolver or
  // DoH failures reject before fetchImpl is invoked.
  return await fetchWithEgressPolicy(params.url, params.resolver, {
    init: params.init,
    timeoutMs: params.dnsTimeoutMs,
    ...(params.fetchImpl !== undefined ? { fetchImpl: params.fetchImpl } : {}),
  });
}

/**
 * Dispatch due webhook deliveries: claim leased rows, authorize each against
 * the current endpoint snapshot, validate URL + DNS egress policy, POST the
 * signed envelope with event/id/delivery/signature headers, and record each
 * attempt with fresh per-delivery clock semantics. Resolver/fetch injection
 * is available through `options` or the test hook above; when no resolver is
 * configured, Node runtimes use node:dns and non-Node Convex isolates use
 * fetch-based DNS-over-HTTPS. Environment flags never select a test resolver;
 * mocked-fetch suites install the deterministic test resolver explicitly via
 * test/helper.ts (or per test through setWebhookDeliveryEgressForTests).
 */
export async function dispatchDueWebhookDeliveries(
  ctx: ActionRunnerCtx,
  args: { limit?: number; now?: number },
  options: WebhookDeliveryEgressOptions = {},
): Promise<WebhookDeliveryDispatchResult> {
  const limit = args.limit ?? WEBHOOK_DELIVERY_CONFIG.defaultLimit;
  assertLimit(limit);
  const injectedNow = args.now;
  if (injectedNow !== undefined && !Number.isSafeInteger(injectedNow)) {
    throw new ConvexError("now must be an epoch-ms safe integer");
  }
  const clockOriginReal = Date.now();
  const currentTime = (): number => {
    if (injectedNow === undefined) return Date.now();
    const elapsed = Date.now() - clockOriginReal;
    if (elapsed <= WEBHOOK_DELIVERY_CONFIG.injectedClockGraceMs) {
      return injectedNow;
    }
    return injectedNow + elapsed;
  };
  const claimNow = injectedNow ?? clockOriginReal;
  const claimed: ClaimedWebhookDeliveries = await ctx.runMutation(
    internal.webhooks.delivery.claimDueWebhookDeliveries,
    { limit, now: claimNow },
  );

  const egress: WebhookDeliveryEgressOptions = {
    ...(testEgressOverride ?? {}),
    ...options,
  };
  const resolver = egress.resolver ?? defaultEgressResolver();
  const dnsTimeoutMs =
    egress.dnsTimeoutMs ?? WEBHOOK_DELIVERY_CONFIG.egressDnsTimeoutMs;

  const endpointById = new Map(
    claimed.endpoints.map((endpoint) => [endpoint._id, endpoint]),
  );
  let delivered = 0;
  let failed = 0;
  let deadLettered = 0;
  let cancelled = claimed.cancelled ?? 0;
  for (const delivery of claimed.deliveries) {
    const endpoint = endpointById.get(delivery.endpointId) ?? null;
    if (!endpoint) {
      const result = await ctx.runMutation(
        internal.webhooks.delivery.cancelWebhookDelivery,
        {
          deliveryId: delivery._id,
          leaseToken: delivery.leaseUntil,
          reason: "Webhook endpoint not found",
        },
      );
      if (result.cancelled) cancelled++;
      continue;
    }
    const authorization = await ctx.runMutation(
      internal.webhooks.delivery.authorizeWebhookDelivery,
      {
        deliveryId: delivery._id,
        endpointId: delivery.endpointId,
        eventType: delivery.eventType,
        snapshotUrl: endpoint.url,
        snapshotSecret: endpoint.secret,
        leaseToken: delivery.leaseUntil,
      },
    );
    if (!authorization.proceed) {
      if (authorization.cancelled) cancelled++;
      continue;
    }
    let success = false;
    let statusCode: number | undefined;
    let error: string | undefined;
    let targetUrl: string | null = null;
    try {
      targetUrl = validateWebhookUrl(endpoint.url);
    } catch (e) {
      error = `Invalid webhook URL: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (targetUrl !== null) {
      let body: string | null = null;
      try {
        const parsedPayload = JSON.parse(delivery.payload) as unknown;
        body = JSON.stringify({
          eventType: delivery.eventType,
          eventId: delivery.eventId,
          deliveryId: delivery._id,
          data: parsedPayload,
        });
      } catch (e) {
        error = `Invalid delivery payload: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (body !== null) {
        try {
          const signedAt = currentTime();
          const timestamp = Math.floor(signedAt / 1000);
          const signature = signWebhookPayload(
            endpoint.secret,
            timestamp,
            body,
          );
          const response = await postWebhookDelivery({
            url: targetUrl,
            init: {
              method: "POST",
              headers: {
                "content-type": "application/json",
                [WEBHOOK_SIGNATURE_HEADER]: signature,
                [WEBHOOK_EVENT_HEADER]: delivery.eventType,
                [WEBHOOK_EVENT_ID_HEADER]: delivery.eventId,
                [WEBHOOK_DELIVERY_HEADER]: delivery._id,
              },
              body,
              redirect: "manual",
              signal: AbortSignal.timeout(
                WEBHOOK_DELIVERY_CONFIG.webhookTimeoutMs,
              ),
            },
            resolver,
            ...(egress.fetchImpl !== undefined
              ? { fetchImpl: egress.fetchImpl }
              : {}),
            dnsTimeoutMs,
          });
          statusCode = response.status;
          const okStatus = statusCode >= 200 && statusCode < 300;
          success = response.ok && okStatus;
          if (!success) {
            error =
              statusCode >= 300 && statusCode < 400
                ? `Redirect not allowed (HTTP ${statusCode})`
                : `HTTP ${statusCode}`;
          }
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
      }
    }
    const completedAt = currentTime();
    const result: WebhookDeliveryResult | null = await ctx.runMutation(
      internal.webhooks.delivery.recordWebhookDeliveryResult,
      {
        deliveryId: delivery._id,
        success,
        statusCode,
        error,
        now: completedAt,
        leaseToken: delivery.leaseUntil,
      },
    );
    if (!result || result.stale) continue;
    if (result.status === "delivered") delivered++;
    else if (result.status === "deadLetter") deadLettered++;
    else failed++;
  }
  return {
    processed: claimed.deliveries.length,
    delivered,
    failed,
    deadLettered,
    cancelled,
  };
}
