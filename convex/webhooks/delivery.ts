// Phase 6 webhook delivery worker: claim mutation (lease + fair pending/failed
// quotas), a mutation that records attempt outcomes/backoff/dead-lettering,
// and an internal action that performs the signed HTTP POST. Split so backoff
// and dead-letter semantics are deterministic and testable without network I/O.
import { ConvexError, v } from "convex/values";
import { retryBackoffSeconds } from "../../shared/notifications";
import {
  signWebhookPayload,
  validateWebhookUrl,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from "../../shared/webhook";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, internalMutation } from "../_generated/server";
import { writeAudit } from "../lib/audit";

const MAX_DELIVERY_ATTEMPTS = 5;
const CLAIM_LEASE_MS = 90_000;
const WEBHOOK_TIMEOUT_MS = 10_000;

function assertLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new ConvexError("limit must be an integer in [1, 200]");
  }
}

interface ClaimedWebhookDelivery {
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

interface WebhookEndpointSecret {
  _id: Id<"webhookEndpoints">;
  organizationId: Id<"organizations">;
  url: string;
  secret: string;
  active: boolean;
}

interface ClaimedWebhookDeliveries {
  deliveries: ClaimedWebhookDelivery[];
  endpoints: WebhookEndpointSecret[];
}

type RecordedDeliveryStatus = "pending" | "delivered" | "failed" | "deadLetter";

interface WebhookDeliveryResult {
  attempt: number;
  status: RecordedDeliveryStatus;
  deadLettered: boolean;
  finalized: boolean;
  stale: boolean;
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

export const claimDueWebhookDeliveries = internalMutation({
  args: { limit: v.number(), now: v.number() },
  handler: async (ctx, args): Promise<ClaimedWebhookDeliveries> => {
    assertLimit(args.limit);
    if (!Number.isSafeInteger(args.now)) {
      throw new ConvexError("now must be an epoch-ms safe integer");
    }
    const scanLimit = Math.min(1000, Math.max(args.limit * 4, args.limit + 50));
    const loadEligible = async (status: "pending" | "failed") => {
      const rows = await ctx.db
        .query("webhookDeliveries")
        .withIndex("by_status_next", (q) =>
          q.eq("status", status).lte("nextAttemptAt", args.now),
        )
        .order("asc")
        .take(scanLimit);
      return rows
        .filter(
          (row) => row.leaseUntil === undefined || row.leaseUntil <= args.now,
        )
        .sort(compareDue);
    };
    const pending = await loadEligible("pending");
    const failed = await loadEligible("failed");

    // Fair quotas: up to ceil(limit/2) from each status, then fill any
    // remaining slots from whichever status still has eligible rows so a
    // backlog of failed retries cannot starve fresh pending deliveries (and
    // vice versa).
    const half = Math.ceil(args.limit / 2);
    const selected: Array<(typeof pending)[number]> = [];
    const selectedIds = new Set<Id<"webhookDeliveries">>();
    const add = (row: (typeof pending)[number]) => {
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

    const leaseUntil = args.now + CLAIM_LEASE_MS;
    for (const row of selected) {
      await ctx.db.patch("webhookDeliveries", row._id, { leaseUntil });
    }

    const endpointIds = [...new Set(selected.map((row) => row.endpointId))];
    const endpoints: WebhookEndpointSecret[] = [];
    for (const endpointId of endpointIds) {
      const endpoint = await ctx.db.get("webhookEndpoints", endpointId);
      if (!endpoint) continue;
      endpoints.push({
        _id: endpoint._id,
        organizationId: endpoint.organizationId,
        url: endpoint.url,
        secret: endpoint.secret,
        active: endpoint.active,
      });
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
    };
  },
});

export const recordWebhookDeliveryResult = internalMutation({
  args: {
    deliveryId: v.id("webhookDeliveries"),
    success: v.boolean(),
    statusCode: v.optional(v.number()),
    error: v.optional(v.string()),
    now: v.optional(v.number()),
    leaseToken: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<WebhookDeliveryResult | null> => {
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
    if (
      args.leaseToken !== undefined &&
      !Number.isSafeInteger(args.leaseToken)
    ) {
      throw new ConvexError("leaseToken must be a safe integer");
    }
    const delivery = await ctx.db.get("webhookDeliveries", args.deliveryId);
    // Endpoint deletion cascades asynchronously; a missing row is a no-op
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
    if (attempt >= MAX_DELIVERY_ATTEMPTS) {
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
  },
});

export const dispatchDueWebhookDeliveries = internalAction({
  args: { limit: v.optional(v.number()), now: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 50;
    assertLimit(limit);
    const now = args.now ?? Date.now();
    if (!Number.isSafeInteger(now)) {
      throw new ConvexError("now must be an epoch-ms safe integer");
    }
    const claimed: ClaimedWebhookDeliveries = await ctx.runMutation(
      internal.webhooks.delivery.claimDueWebhookDeliveries,
      { limit, now },
    );
    const endpointById = new Map(
      claimed.endpoints.map((endpoint) => [endpoint._id, endpoint]),
    );
    let delivered = 0;
    let failed = 0;
    let deadLettered = 0;
    const timestamp = Math.floor(now / 1000);
    for (const delivery of claimed.deliveries) {
      const endpoint = endpointById.get(delivery.endpointId) ?? null;
      let success = false;
      let statusCode: number | undefined;
      let error: string | undefined;
      if (!endpoint?.active) {
        error = endpoint
          ? "Webhook endpoint is inactive"
          : "Webhook endpoint not found";
      } else {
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
              const signature = signWebhookPayload(
                endpoint.secret,
                timestamp,
                body,
              );
              const response = await fetch(targetUrl, {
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
                signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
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
      }
      const result: WebhookDeliveryResult | null = await ctx.runMutation(
        internal.webhooks.delivery.recordWebhookDeliveryResult,
        {
          deliveryId: delivery._id,
          success,
          statusCode,
          error,
          now,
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
    };
  },
});
