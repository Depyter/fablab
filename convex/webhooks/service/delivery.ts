// Webhooks delivery domain service: owns webhookDeliveries table access and
// delivery business rules (lease-based claim with fair pending/failed quotas,
// endpoint/org/event eligibility, pre-send authorization, cancellation, result
// recording with backoff/dead-letter/audit, and the dispatch loop with signed
// HTTP POST, URL validation, manual redirects, bounded timeout, and sanitized
// errors). Convex endpoints in ../delivery.ts stay thin validator/delegation
// wrappers over these functions; other domains should call the exported
// cross-domain claim/record/authorize/cancel helpers instead of reading or
// writing webhookDeliveries directly.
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
  compareStrings,
  MAX_DATE_MS,
  resolveScanLimit,
} from "../../lib/invariants";
import { sanitizeProviderErrorMessage } from "../../lib/providers/errors";
import { withAbortableTimeout } from "../../lib/providers/timeout";
import { resolveFutureScheduleTime } from "../../lib/scheduling";
import { truncateUtf16Safe } from "../../lib/text";
import {
  getWebhookEndpointForDelivery,
  webhookDeliveryRevision,
  webhookEndpointSubscribesToEvent,
} from "./endpoints";

type WriteDbCtx = Pick<MutationCtx, "db"> &
  Partial<Pick<MutationCtx, "scheduler">>;
type ActionRunnerCtx = Pick<ActionCtx, "runMutation"> &
  Partial<Pick<ActionCtx, "scheduler">>;

/**
 * Typed webhook delivery worker configuration. Defaults preserve the
 * historical lease, retry, timeout, clock-grace, and limit semantics;
 * tests/operations can inspect these constants instead of relying on
 * scattered magic numbers.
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
/**
 * Maximum leased rows parked forward per claim mutation so a leased due
 * prefix cannot sit in front of later eligible rows forever while keeping
 * write volume bounded. Parked rows are moved to their `leaseUntil` (the
 * instant they become reclaimable anyway) and never past it.
 */
const CLAIM_LEASE_PARK_BATCH_SIZE = 1_000;
const WEBHOOK_CONTINUATION_DELAY_MS = 1_000;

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
  /**
   * True when a bounded due scan stopped before proving no further due rows
   * exist (candidate pool filled or scan cap reached), so callers should
   * continue bounded work instead of waiting for the next wake/sweep.
   */
  truncated?: boolean;
  /**
   * Leased rows parked forward to their lease expiry so this claim could
   * advance past a bounded leased prefix without busy-spinning it.
   */
  parkedLeased?: number;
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

export type WebhookFetchImpl = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * Optional transport override for webhook delivery dispatch. Every send
 * re-validates the URL via `validateWebhookUrl`, enforces `redirect: "manual"`,
 * and bounds requests with `withAbortableTimeout` (clearing timers and
 * aborting on settlement) as app-level defense-in-depth behind the
 * infrastructure egress firewall/proxy.
 */
export interface WebhookDeliveryTransportOptions {
  fetchImpl?: WebhookFetchImpl;
  timeoutMs?: number;
}

let testFetchOverride: WebhookFetchImpl | null = null;

/**
 * Test-only override for the dispatch action's `fetch` transport. Pass `null`
 * to clear it and fall back to global `fetch`. Server callers that invoke the
 * service helper directly should pass `options.fetchImpl` instead of mutating
 * this.
 */
export function setWebhookDeliveryFetchForTests(
  fetchImpl: WebhookFetchImpl | null,
): void {
  testFetchOverride = fetchImpl;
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

function resolveDeliveryLimit(limit: number | undefined): number {
  return resolveScanLimit(limit, WEBHOOK_DELIVERY_CONFIG.maxLimit, {
    defaultLimit: WEBHOOK_DELIVERY_CONFIG.defaultLimit,
  });
}

function compareDue(
  a: { nextAttemptAt: number; _id: string },
  b: { nextAttemptAt: number; _id: string },
): number {
  if (a.nextAttemptAt !== b.nextAttemptAt) {
    return a.nextAttemptAt - b.nextAttemptAt;
  }
  return compareStrings(a._id, b._id);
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
    details: truncateUtf16Safe(`${delivery.eventType} ${reason}`, 500),
  });
}

interface DeliveryEligibilitySnapshot {
  endpointId: Id<"webhookEndpoints">;
  eventType: string;
  url: string;
  secret: string;
  revision?: number;
}

type DeliveryEligibilityResult =
  { eligible: true } | { eligible: false; reason: string };

/**
 * Pure eligibility check shared by claim-time filtering and pre-send
 * authorization. Every ineligible delivery is cancelled with the returned
 * reason; revision mismatches always fail stale.
 */
function evaluateDeliveryEligibility(
  delivery: Pick<
    Doc<"webhookDeliveries">,
    "organizationId" | "endpointId" | "eventType" | "revision"
  >,
  state: {
    organizationActive: boolean;
    organizationInactiveReason: string;
    endpoint: WebhookEndpointForClaim | null;
    snapshot?: DeliveryEligibilitySnapshot;
  },
): DeliveryEligibilityResult {
  if (!state.organizationActive) {
    return { eligible: false, reason: state.organizationInactiveReason };
  }
  const endpoint = state.endpoint;
  if (!endpoint || endpoint.organizationId !== delivery.organizationId) {
    return { eligible: false, reason: "Webhook endpoint not found" };
  }
  if (!endpoint.active) {
    return { eligible: false, reason: "Webhook endpoint is inactive" };
  }
  const snapshot = state.snapshot;
  if (snapshot !== undefined) {
    if (
      delivery.endpointId !== snapshot.endpointId ||
      delivery.eventType !== snapshot.eventType ||
      endpoint.url !== snapshot.url ||
      endpoint.secret !== snapshot.secret ||
      !webhookEndpointSubscribesToEvent(endpoint, delivery.eventType)
    ) {
      return {
        eligible: false,
        reason: "Webhook endpoint changed during batch",
      };
    }
  } else if (!webhookEndpointSubscribesToEvent(endpoint, delivery.eventType)) {
    return {
      eligible: false,
      reason: "Webhook endpoint is not subscribed to this event",
    };
  }
  const snapshotRevisionMismatch =
    snapshot?.revision !== undefined && snapshot.revision !== endpoint.revision;
  if (
    webhookDeliveryRevision(delivery) !== endpoint.revision ||
    snapshotRevisionMismatch
  ) {
    return { eligible: false, reason: STALE_REVISION_REASON };
  }
  return { eligible: true };
}

interface ClaimScanCursor {
  nextAttemptAt: number;
  creationTime: number;
  id: Id<"webhookDeliveries">;
}

async function fetchDueWebhookBatch(
  ctx: WriteDbCtx,
  args: {
    status: "pending" | "failed";
    now: number;
    cursor: ClaimScanCursor | null;
    batchSize: number;
  },
): Promise<Array<Doc<"webhookDeliveries">>> {
  if (args.cursor === null) {
    return await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_status_next", (q) =>
        q.eq("status", args.status).lte("nextAttemptAt", args.now),
      )
      .order("asc")
      .take(args.batchSize);
  }
  const cursorAtStart = args.cursor;
  // Remainder of the cursor's `nextAttemptAt` group, sought directly via the
  // index's implicit `_creationTime` tie-break; the filter applies the `_id`
  // tie-break for rows sharing `_creationTime`. A plain
  // `gt("nextAttemptAt", cursor)` seek would skip un-scanned rows with the
  // same `nextAttemptAt` as the cursor.
  const sameNext = await ctx.db
    .query("webhookDeliveries")
    .withIndex("by_status_next", (q) =>
      q
        .eq("status", args.status)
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
    .take(args.batchSize);
  const batch = [...sameNext];
  if (batch.length < args.batchSize) {
    const laterNext = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_status_next", (q) =>
        q
          .eq("status", args.status)
          .gt("nextAttemptAt", cursorAtStart.nextAttemptAt)
          .lte("nextAttemptAt", args.now),
      )
      .order("asc")
      .take(args.batchSize - batch.length);
    batch.push(...laterNext);
  }
  return batch;
}

interface EligibleScanResult {
  rows: Array<Doc<"webhookDeliveries">>;
  truncated: boolean;
  parkedLeased: number;
}

function createEligibleScanner(
  ctx: WriteDbCtx,
  options: { now: number; scanMaxRows: number; candidateTarget: number },
) {
  return async function loadEligible(
    status: "pending" | "failed",
  ): Promise<EligibleScanResult> {
    const collected: Array<Doc<"webhookDeliveries">> = [];
    const parkCandidates: Array<Doc<"webhookDeliveries">> = [];
    // Belt-and-suspenders dedupe: the strictly-advancing cursor already
    // guarantees each row is scanned once, and leases are only patched after
    // both status scans complete, so a row leased by this claim can never be
    // re-collected by a later batch.
    const seenIds = new Set<Id<"webhookDeliveries">>();
    let cursor: ClaimScanCursor | null = null;
    let scanned = 0;
    let truncated = false;
    let exhausted = false;
    while (
      scanned < options.scanMaxRows &&
      collected.length < options.candidateTarget
    ) {
      const batchSize = Math.min(
        CLAIM_SCAN_BATCH_SIZE,
        options.scanMaxRows - scanned,
      );
      const batch = await fetchDueWebhookBatch(ctx, {
        status,
        now: options.now,
        cursor,
        batchSize,
      });
      if (batch.length === 0) {
        exhausted = true;
        break;
      }
      scanned += batch.length;
      let reachedTarget = false;
      for (const row of batch) {
        if (seenIds.has(row._id)) continue;
        seenIds.add(row._id);
        if (row.leaseUntil !== undefined && row.leaseUntil > options.now) {
          if (parkCandidates.length < CLAIM_LEASE_PARK_BATCH_SIZE) {
            parkCandidates.push(row);
          }
          continue;
        }
        collected.push(row);
        if (collected.length >= options.candidateTarget) {
          reachedTarget = true;
          break;
        }
      }
      const lastRow = batch[batch.length - 1];
      if (lastRow === undefined) {
        exhausted = true;
        break;
      }
      cursor = {
        nextAttemptAt: lastRow.nextAttemptAt,
        creationTime: lastRow._creationTime,
        id: lastRow._id,
      };
      if (reachedTarget) {
        truncated = true;
        break;
      }
      if (batch.length < batchSize) {
        exhausted = true;
        break;
      }
      if (scanned >= options.scanMaxRows) {
        truncated = true;
        break;
      }
    }
    if (!exhausted && !truncated) truncated = true;
    // Advance past a leased prefix only when the bounded scan was blocked
    // before reaching enough eligible rows. Parking to `leaseUntil` keeps rows
    // out of the due scan until they are reclaimable anyway without touching
    // their active lease token; each call moves a bounded batch so repeated
    // calls make forward progress instead of spinning on row 1.
    let parkedLeased = 0;
    if (truncated && collected.length < options.candidateTarget) {
      for (const row of parkCandidates) {
        const leaseUntil = row.leaseUntil;
        if (leaseUntil === undefined || leaseUntil <= options.now) continue;
        const parkedAt = Math.min(MAX_DATE_MS, Math.trunc(leaseUntil));
        if (parkedAt <= options.now || row.nextAttemptAt === parkedAt) continue;
        await ctx.db.patch("webhookDeliveries", row._id, {
          nextAttemptAt: parkedAt,
        });
        parkedLeased++;
      }
    }
    return { rows: collected.sort(compareDue), truncated, parkedLeased };
  };
}

function selectFairDeliveryBatch(
  pending: Array<Doc<"webhookDeliveries">>,
  failed: Array<Doc<"webhookDeliveries">>,
  limit: number,
): Array<Doc<"webhookDeliveries">> {
  // Fair quotas: up to ceil(limit/2) from each status, then fill remaining
  // slots from whichever status still has eligible rows so failed retries
  // cannot starve fresh pending deliveries (and vice versa).
  const half = Math.ceil(limit / 2);
  const selected: Array<Doc<"webhookDeliveries">> = [];
  const selectedIds = new Set<Id<"webhookDeliveries">>();
  const add = (row: Doc<"webhookDeliveries">) => {
    if (selected.length >= limit || selectedIds.has(row._id)) return;
    selected.push(row);
    selectedIds.add(row._id);
  };
  for (const row of pending.slice(0, half)) add(row);
  for (const row of failed.slice(0, half)) add(row);
  if (selected.length < limit) {
    const remaining = [...pending.slice(half), ...failed.slice(half)].sort(
      compareDue,
    );
    for (const row of remaining) {
      add(row);
      if (selected.length >= limit) break;
    }
  }
  return selected.sort(compareDue);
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
  options: { scanMaxRows?: number } = {},
): Promise<ClaimedWebhookDeliveries> {
  const limit = resolveDeliveryLimit(args.limit);
  if (!Number.isSafeInteger(args.now)) {
    throw new ConvexError("now must be an epoch-ms safe integer");
  }
  const scanMaxRows = options.scanMaxRows ?? CLAIM_SCAN_MAX_ROWS_PER_STATUS;
  if (!Number.isSafeInteger(scanMaxRows) || scanMaxRows < 1) {
    throw new ConvexError("scanMaxRows must be a positive safe integer");
  }
  // Candidate pool size per status: enough unleased rows to absorb
  // eligibility cancellations and fill the fair pending/failed quotas. The
  // pool is filled by scanning past leased rows in bounded keyset batches
  // (see CLAIM_SCAN_* above) rather than taking only the oldest due rows,
  // which would return nothing when those rows are all leased.
  const candidateTarget = Math.min(1000, Math.max(limit * 4, limit + 50));
  const loadEligible = createEligibleScanner(ctx, {
    now: args.now,
    scanMaxRows,
    candidateTarget,
  });
  const pendingScan = await loadEligible("pending");
  const failedScan = await loadEligible("failed");
  const truncated = pendingScan.truncated || failedScan.truncated;
  const parkedLeased = pendingScan.parkedLeased + failedScan.parkedLeased;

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
      const eligibility = evaluateDeliveryEligibility(row, {
        organizationActive: true,
        organizationInactiveReason: orgState.reason,
        endpoint: endpointState.endpoint,
      });
      if (!eligibility.eligible) {
        await cancelDeliveryRow(ctx, row, eligibility.reason);
        cancelled++;
        continue;
      }
      valid.push(row);
    }
    return valid;
  };

  const pending = await filterEligible(pendingScan.rows);
  const failed = await filterEligible(failedScan.rows);
  const selected = selectFairDeliveryBatch(pending, failed, limit);
  const leaseUntil = Math.min(
    MAX_DATE_MS,
    args.now + claimLeaseDuration(limit),
  );
  for (const row of selected) {
    await ctx.db.patch("webhookDeliveries", row._id, { leaseUntil });
  }

  const endpointIds = [...new Set(selected.map((row) => row.endpointId))];
  const endpoints: WebhookEndpointSecret[] = [];
  for (const endpointId of endpointIds) {
    const endpointState = await loadEndpoint(endpointId);
    if (endpointState.endpoint) {
      // Strip the claim-internal revision: the returned endpoint secrets keep
      // their historical shape; authorize re-reads the current revision from
      // the endpoint row itself.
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
    ...(truncated ? { truncated: true } : {}),
    ...(parkedLeased > 0 ? { parkedLeased } : {}),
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
  const orgActive = isOrganizationActive(org);
  const endpoint = orgActive
    ? await getWebhookEndpointForDelivery(ctx, args.endpointId)
    : null;
  const eligibility = evaluateDeliveryEligibility(delivery, {
    organizationActive: orgActive,
    organizationInactiveReason: org
      ? "Organization archived"
      : "Organization not found",
    endpoint,
    ...(endpoint !== null
      ? {
          snapshot: {
            endpointId: args.endpointId,
            eventType: args.eventType,
            url: args.snapshotUrl,
            secret: args.snapshotSecret,
            ...(args.snapshotRevision !== undefined
              ? { revision: args.snapshotRevision }
              : {}),
          },
        }
      : {}),
  });
  if (!eligibility.eligible) {
    await cancelDeliveryRow(ctx, delivery, eligibility.reason);
    return {
      proceed: false,
      cancelled: true,
      stale: false,
      reason: eligibility.reason,
    };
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
    truncateUtf16Safe(args.reason.trim(), 300) || "Cancelled",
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
  const baseError = truncateUtf16Safe(
    args.error?.trim() ||
      (args.statusCode !== undefined
        ? `HTTP ${args.statusCode}`
        : "Webhook delivery failed"),
    500,
  );
  const backoffMs =
    attempt >= WEBHOOK_DELIVERY_CONFIG.maxDeliveryAttempts
      ? null
      : retryBackoffSeconds(delivery.attempts) * 1000;
  const retryAt =
    backoffMs === null ? null : resolveFutureScheduleTime(now, now + backoffMs);
  if (
    attempt >= WEBHOOK_DELIVERY_CONFIG.maxDeliveryAttempts ||
    retryAt === null
  ) {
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
      details: truncateUtf16Safe(
        `${delivery.eventType} attempts=${attempt} ${baseError}`,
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
  await ctx.db.patch("webhookDeliveries", delivery._id, {
    status: "failed",
    attempts: attempt,
    lastError: baseError,
    nextAttemptAt: retryAt,
    leaseUntil: undefined,
  });
  if (ctx.scheduler && backoffMs !== null) {
    await ctx.scheduler.runAfter(
      Math.max(1_000, backoffMs),
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      {},
    );
  }
  await writeAudit(ctx, {
    organizationId: delivery.organizationId,
    action: "webhookDelivery.failed",
    targetType: "webhookDelivery",
    targetId: delivery._id,
    details: truncateUtf16Safe(
      `${delivery.eventType} attempt=${attempt} ${baseError}`,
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

interface DeliveryAttemptOutcome {
  success: boolean;
  statusCode?: number;
  error?: string;
}

/**
 * Re-validate the URL, sign the envelope, POST it with manual redirects and a
 * bounded timeout, and normalize the attempt outcome.
 */
async function attemptWebhookDelivery(
  delivery: ClaimedWebhookDelivery,
  endpoint: WebhookEndpointSecret,
  options: {
    fetchImpl: WebhookFetchImpl | undefined;
    timeoutMs: number;
    currentTime: () => number;
  },
): Promise<DeliveryAttemptOutcome> {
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
      const parsedPayload: unknown = JSON.parse(delivery.payload);
      body = JSON.stringify({
        eventType: delivery.eventType,
        eventId: delivery.eventId,
        deliveryId: delivery._id,
        data: parsedPayload,
      });
    } catch {
      error = "Invalid delivery payload: malformed JSON";
    }
    if (body !== null) {
      try {
        const signedAt = options.currentTime();
        const timestamp = Math.floor(signedAt / 1000);
        const signature = signWebhookPayload(endpoint.secret, timestamp, body);
        const fetchImpl = options.fetchImpl;
        if (fetchImpl === undefined) {
          throw new Error("fetch is not available");
        }
        const requestBody = body;
        const requestUrl = targetUrl;
        const response = await withAbortableTimeout({
          provider: "webhooks",
          timeoutMs: options.timeoutMs,
          message: `Webhook delivery timed out after ${options.timeoutMs}ms`,
          operation: (signal) =>
            fetchImpl(requestUrl, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                [WEBHOOK_SIGNATURE_HEADER]: signature,
                [WEBHOOK_EVENT_HEADER]: delivery.eventType,
                [WEBHOOK_EVENT_ID_HEADER]: delivery.eventId,
                [WEBHOOK_DELIVERY_HEADER]: delivery._id,
              },
              body: requestBody,
              redirect: "manual",
              signal,
            }),
        });
        statusCode = response.status;
        success = statusCode >= 200 && statusCode < 300;
        if (!success) {
          error =
            statusCode >= 300 && statusCode < 400
              ? `Redirect not allowed (HTTP ${statusCode})`
              : `HTTP ${statusCode}`;
        }
      } catch (e) {
        const rawError =
          e instanceof Error
            ? e.message || e.name
            : typeof e === "string"
              ? e
              : undefined;
        error = sanitizeProviderErrorMessage(rawError, {
          fallback: "Webhook delivery failed",
          maxLength: 500,
        });
      }
    }
  }
  return {
    success,
    ...(statusCode !== undefined ? { statusCode } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

async function recordOutcome(
  ctx: ActionRunnerCtx,
  delivery: ClaimedWebhookDelivery,
  outcome: DeliveryAttemptOutcome,
  completedAt: number,
  counts: { delivered: number; failed: number; deadLettered: number },
): Promise<void> {
  const result: WebhookDeliveryResult | null = await ctx.runMutation(
    internal.webhooks.delivery.recordWebhookDeliveryResult,
    {
      deliveryId: delivery._id,
      success: outcome.success,
      statusCode: outcome.statusCode,
      error: outcome.error,
      now: completedAt,
      leaseToken: delivery.leaseUntil,
    },
  );
  if (!result || result.stale) return;
  if (result.status === "delivered") counts.delivered++;
  else if (result.status === "deadLetter") counts.deadLettered++;
  else counts.failed++;
}

/**
 * Dispatch due webhook deliveries: claim leased rows, authorize each against
 * the current endpoint snapshot, re-validate the target URL as app-level
 * defense-in-depth (behind infrastructure egress controls), POST the signed
 * envelope with `redirect: "manual"` and a bounded timeout, and record each
 * attempt with fresh per-delivery clock semantics and sanitized errors.
 */
export async function dispatchDueWebhookDeliveries(
  ctx: ActionRunnerCtx,
  args: { limit?: number; now?: number },
  options: WebhookDeliveryTransportOptions = {},
): Promise<WebhookDeliveryDispatchResult> {
  const limit = resolveDeliveryLimit(args.limit);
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

  const fetchImpl: WebhookFetchImpl | undefined =
    options.fetchImpl ??
    testFetchOverride ??
    (typeof fetch === "function"
      ? (input, init) => fetch(input, init)
      : undefined);
  const timeoutMs =
    options.timeoutMs ?? WEBHOOK_DELIVERY_CONFIG.webhookTimeoutMs;

  const endpointById = new Map(
    claimed.endpoints.map((endpoint) => [endpoint._id, endpoint]),
  );
  const counts = { delivered: 0, failed: 0, deadLettered: 0 };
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
    const outcome = await attemptWebhookDelivery(delivery, endpoint, {
      fetchImpl,
      timeoutMs,
      currentTime,
    });
    await recordOutcome(ctx, delivery, outcome, currentTime(), counts);
  }
  const madeProgress =
    counts.delivered + counts.failed + counts.deadLettered + cancelled > 0;
  const fullBatch = claimed.deliveries.length >= limit;
  const truncated = claimed.truncated === true;
  const parkedLeased = claimed.parkedLeased ?? 0;
  const continuedBoundedScan = truncated && (madeProgress || parkedLeased > 0);
  if (
    ctx.scheduler &&
    (madeProgress || parkedLeased > 0) &&
    (fullBatch || continuedBoundedScan)
  ) {
    await ctx.scheduler.runAfter(
      WEBHOOK_CONTINUATION_DELAY_MS,
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      {},
    );
  }
  return {
    processed: claimed.deliveries.length,
    ...counts,
    cancelled,
  };
}

/** O(1) due probe used by the hourly recovery sweep (single-row index peeks). */
export async function hasDueWebhookDeliveries(
  ctx: { db: MutationCtx["db"] },
  now: number,
): Promise<boolean> {
  const pending = await ctx.db
    .query("webhookDeliveries")
    .withIndex("by_status_next", (q) =>
      q.eq("status", "pending").lte("nextAttemptAt", now),
    )
    .take(1);
  if (pending.length > 0) return true;
  const failed = await ctx.db
    .query("webhookDeliveries")
    .withIndex("by_status_next", (q) =>
      q.eq("status", "failed").lte("nextAttemptAt", now),
    )
    .take(1);
  return failed.length > 0;
}
