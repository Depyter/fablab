// Webhook delivery service: `webhookDeliveries` ownership, Workpool dispatch,
// Web Crypto signing, and transactional completion.
import { NonRetryableError } from "@convex-dev/workpool";
import { ConvexError, type Infer, v } from "convex/values";
import { isRecord } from "../../../shared/primitives";
import {
  validateWebhookUrl,
  WEBHOOK_DELIVERY_HEADER,
  WEBHOOK_EVENT_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from "../../../shared/webhook";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "../../_generated/server";
import {
  getOrganizationById,
  isOrganizationActive,
} from "../../identity/helpers";
import { writeAudit } from "../../lib/audit";
import { sanitizeProviderErrorMessage } from "../../lib/providers/errors";
import { truncateUtf16Safe } from "../../lib/text";
import {
  getWebhookEndpointForDelivery,
  webhookDeliveryRevision,
  webhookEndpointSubscribesToEvent,
} from "./endpoints";
import { signWebhookPayload } from "./signing";

export const WEBHOOK_DELIVERY_CONFIG = Object.freeze({
  maxDeliveryAttempts: 5,
  webhookTimeoutMs: 10_000,
});

const STALE_REVISION_REASON =
  "Webhook endpoint revision is stale (stale-revision)";
const MAX_ERROR_LENGTH = 500;

type WebhookFetchImpl = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

let testFetchOverride: WebhookFetchImpl | null = null;
let testTimeoutOverride: number | undefined;

/** Test-only override for the delivery action's fetch transport. */
export function setWebhookDeliveryFetchForTests(
  fetchImpl: WebhookFetchImpl | null,
): void {
  testFetchOverride = fetchImpl;
}

/** Test-only override for the delivery action's timeout. */
export function setWebhookDeliveryTimeoutForTests(
  timeoutMs: number | null,
): void {
  testTimeoutOverride = timeoutMs ?? undefined;
}

export const webhookDeliveryContextValidator = v.object({
  deliveryId: v.id("webhookDeliveries"),
});
export type WebhookDeliveryContext = Infer<
  typeof webhookDeliveryContextValidator
>;

export type WebhookDeliveryRunResult =
  | { kind: "delivered"; statusCode: number }
  | { kind: "cancelled"; reason: string }
  | { kind: "stale" };

type WebhookDeliveryCompleteResult =
  | { kind: "success"; returnValue?: unknown }
  | { kind: "failed"; error: string }
  | { kind: "canceled" };

export async function getWebhookDispatchSnapshot(
  ctx: Pick<QueryCtx, "db">,
  args: { deliveryId: Id<"webhookDeliveries"> },
) {
  const delivery = await ctx.db.get("webhookDeliveries", args.deliveryId);
  if (!delivery) return null;
  const org = await getOrganizationById(ctx, delivery.organizationId);
  const organizationActive = org !== null && isOrganizationActive(org);
  const organizationReason =
    org === null
      ? "Organization not found"
      : !isOrganizationActive(org)
        ? "Organization archived"
        : null;
  const endpoint = await getWebhookEndpointForDelivery(
    ctx,
    delivery.endpointId,
  );
  return {
    delivery,
    organizationActive,
    organizationReason,
    endpoint,
  };
}

function safeError(
  error: unknown,
  fallback = "Webhook delivery failed",
  extraSecrets?: ReadonlyArray<string>,
): string {
  const raw =
    error instanceof Error
      ? error.message || error.name
      : typeof error === "string"
        ? error
        : undefined;
  return sanitizeProviderErrorMessage(raw, {
    fallback,
    maxLength: MAX_ERROR_LENGTH,
    ...(extraSecrets !== undefined ? { extraSecrets } : {}),
  });
}

export async function recordWebhookDeliveryAttemptFailure(
  ctx: MutationCtx,
  args: {
    deliveryId: Id<"webhookDeliveries">;
    error: string;
    statusCode?: number;
  },
): Promise<{ recorded: boolean; attempts: number; error: string }> {
  if (
    args.statusCode !== undefined &&
    (!Number.isSafeInteger(args.statusCode) ||
      args.statusCode < 0 ||
      args.statusCode > 999)
  ) {
    throw new ConvexError("statusCode must be an integer in [0, 999]");
  }
  const delivery = await ctx.db.get("webhookDeliveries", args.deliveryId);
  if (
    !delivery ||
    delivery.status === "delivered" ||
    delivery.status === "deadLetter"
  ) {
    return { recorded: false, attempts: delivery?.attempts ?? 0, error: "" };
  }
  const baseError = truncateUtf16Safe(
    args.error.trim() ||
      (args.statusCode !== undefined
        ? `HTTP ${args.statusCode}`
        : "Webhook delivery failed"),
    MAX_ERROR_LENGTH,
  );
  const attempts = delivery.attempts + 1;
  await ctx.db.patch("webhookDeliveries", delivery._id, {
    status: "failed",
    attempts,
    lastError: baseError,
    nextAttemptAt: Date.now(),
    leaseUntil: undefined,
  });
  await writeAudit(ctx, {
    organizationId: delivery.organizationId,
    action: "webhookDelivery.failed",
    targetType: "webhookDelivery",
    targetId: delivery._id,
    details: truncateUtf16Safe(
      `${delivery.eventType} attempt=${attempts} ${baseError}`,
      MAX_ERROR_LENGTH,
    ),
  });
  return { recorded: true, attempts, error: baseError };
}

async function failDeliveryAttempt(
  ctx: ActionCtx,
  args: {
    deliveryId: Id<"webhookDeliveries">;
    error: string;
    statusCode?: number;
    permanent: boolean;
  },
): Promise<WebhookDeliveryRunResult> {
  const recorded = await ctx.runMutation(
    internal.webhooks.delivery.recordWebhookDeliveryAttemptFailure,
    {
      deliveryId: args.deliveryId,
      error: args.error,
      ...(args.statusCode !== undefined ? { statusCode: args.statusCode } : {}),
    },
  );
  if (!recorded.recorded) return { kind: "stale" };
  if (args.permanent) {
    throw new NonRetryableError(recorded.error);
  }
  throw new Error(recorded.error);
}

export async function runWebhookDelivery(
  ctx: ActionCtx,
  args: { deliveryId: Id<"webhookDeliveries"> },
): Promise<WebhookDeliveryRunResult> {
  const snapshot = await ctx.runQuery(
    internal.webhooks.delivery.getWebhookDispatchSnapshot,
    { deliveryId: args.deliveryId },
  );
  if (!snapshot) return { kind: "stale" };
  const { delivery, endpoint, organizationActive, organizationReason } =
    snapshot;
  if (delivery.status === "delivered" || delivery.status === "deadLetter") {
    return { kind: "stale" };
  }
  if (!organizationActive) {
    return {
      kind: "cancelled",
      reason: organizationReason ?? "Organization inactive",
    };
  }
  if (!endpoint || endpoint.organizationId !== delivery.organizationId) {
    return { kind: "cancelled", reason: "Webhook endpoint not found" };
  }
  if (!endpoint.active) {
    return { kind: "cancelled", reason: "Webhook endpoint is inactive" };
  }
  if (!webhookEndpointSubscribesToEvent(endpoint, delivery.eventType)) {
    return {
      kind: "cancelled",
      reason: "Webhook endpoint is not subscribed to this event",
    };
  }
  if (webhookDeliveryRevision(delivery) !== endpoint.revision) {
    return { kind: "cancelled", reason: STALE_REVISION_REASON };
  }
  let targetUrl: string;
  try {
    targetUrl = validateWebhookUrl(endpoint.url);
  } catch (error) {
    return await failDeliveryAttempt(ctx, {
      deliveryId: delivery._id,
      error: `Invalid webhook URL: ${error instanceof Error ? error.message : String(error)}`,
      permanent: true,
    });
  }
  let body: string;
  try {
    const parsed: unknown = JSON.parse(delivery.payload);
    body = JSON.stringify({
      eventType: delivery.eventType,
      eventId: delivery.eventId,
      deliveryId: delivery._id,
      data: parsed,
    });
  } catch {
    return await failDeliveryAttempt(ctx, {
      deliveryId: delivery._id,
      error: "Invalid delivery payload: malformed JSON",
      permanent: true,
    });
  }
  const timestamp = Math.floor(Date.now() / 1000);
  let signature: string;
  try {
    signature = await signWebhookPayload(endpoint.secret, timestamp, body);
  } catch {
    return await failDeliveryAttempt(ctx, {
      deliveryId: delivery._id,
      error: "Unable to sign webhook payload",
      permanent: true,
    });
  }
  const fetchImpl: WebhookFetchImpl | undefined =
    testFetchOverride ??
    (typeof fetch === "function"
      ? (input, init) => fetch(input, init)
      : undefined);
  if (!fetchImpl) {
    return await failDeliveryAttempt(ctx, {
      deliveryId: delivery._id,
      error: "fetch is not available",
      permanent: false,
    });
  }
  const timeoutMs =
    testTimeoutOverride ?? WEBHOOK_DELIVERY_CONFIG.webhookTimeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetchImpl(targetUrl, {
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
      signal,
    });
  } catch (error) {
    return await failDeliveryAttempt(ctx, {
      deliveryId: delivery._id,
      error: signal.aborted
        ? `Webhook delivery timed out after ${timeoutMs}ms`
        : safeError(error, "Webhook delivery failed", [endpoint.secret]),
      permanent: false,
    });
  }
  const statusCode = response.status;
  if (response.ok && statusCode >= 200 && statusCode < 300) {
    return { kind: "delivered", statusCode };
  }
  const error =
    statusCode >= 300 && statusCode < 400
      ? `Redirect not allowed (HTTP ${statusCode})`
      : `HTTP ${statusCode}`;
  const permanent =
    (statusCode >= 300 && statusCode < 400) ||
    (statusCode >= 400 &&
      statusCode < 500 &&
      statusCode !== 408 &&
      statusCode !== 429);
  return await failDeliveryAttempt(ctx, {
    deliveryId: delivery._id,
    error,
    statusCode,
    permanent,
  });
}

function parseWebhookRunResult(
  value: unknown,
): WebhookDeliveryRunResult | null {
  if (!isRecord(value) || typeof value.kind !== "string") return null;
  if (value.kind === "stale") return { kind: "stale" };
  if (
    value.kind === "delivered" &&
    typeof value.statusCode === "number" &&
    Number.isInteger(value.statusCode) &&
    value.statusCode >= 0 &&
    value.statusCode <= 999
  ) {
    return { kind: "delivered", statusCode: value.statusCode };
  }
  if (value.kind === "cancelled" && typeof value.reason === "string") {
    return { kind: "cancelled", reason: value.reason };
  }
  return null;
}

async function cancelDeliveryRow(
  ctx: MutationCtx,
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
    details: truncateUtf16Safe(
      `${delivery.eventType} ${truncateUtf16Safe(reason.trim(), 300) || "Cancelled"}`,
      MAX_ERROR_LENGTH,
    ),
  });
}

async function deadLetterDelivery(
  ctx: MutationCtx,
  delivery: Doc<"webhookDeliveries">,
  error: string,
): Promise<void> {
  const attempts =
    delivery.status === "failed" && delivery.attempts > 0
      ? delivery.attempts
      : delivery.attempts + 1;
  const lastError = `dead-lettered after ${attempts} attempts: ${error}`;
  await ctx.db.patch("webhookDeliveries", delivery._id, {
    status: "deadLetter",
    attempts,
    lastError,
    nextAttemptAt: Date.now(),
    leaseUntil: undefined,
  });
  await writeAudit(ctx, {
    organizationId: delivery.organizationId,
    action: "webhookDelivery.deadLettered",
    targetType: "webhookDelivery",
    targetId: delivery._id,
    details: truncateUtf16Safe(
      `${delivery.eventType} attempts=${attempts} ${error}`,
      MAX_ERROR_LENGTH,
    ),
  });
}

export async function onWebhookDeliveryComplete(
  ctx: MutationCtx,
  args: {
    workId: string;
    context: WebhookDeliveryContext;
    result: WebhookDeliveryCompleteResult;
  },
): Promise<void> {
  const delivery = await ctx.db.get(
    "webhookDeliveries",
    args.context.deliveryId,
  );
  if (
    !delivery ||
    delivery.status === "delivered" ||
    delivery.status === "deadLetter"
  ) {
    return;
  }
  if (args.result.kind === "canceled") {
    await deadLetterDelivery(ctx, delivery, "Webhook delivery job canceled");
    return;
  }
  if (args.result.kind === "failed") {
    const error = sanitizeProviderErrorMessage(args.result.error, {
      fallback: "Webhook delivery failed",
      maxLength: MAX_ERROR_LENGTH,
    });
    await deadLetterDelivery(ctx, delivery, error);
    return;
  }
  const parsed = parseWebhookRunResult(args.result.returnValue);
  if (!parsed) {
    await deadLetterDelivery(
      ctx,
      delivery,
      "Malformed webhook delivery result",
    );
    return;
  }
  if (parsed.kind === "stale") return;
  if (parsed.kind === "cancelled") {
    await cancelDeliveryRow(ctx, delivery, parsed.reason);
    return;
  }
  const attempts = delivery.attempts + 1;
  await ctx.db.patch("webhookDeliveries", delivery._id, {
    status: "delivered",
    attempts,
    lastError: undefined,
    nextAttemptAt: Date.now(),
    leaseUntil: undefined,
  });
  await writeAudit(ctx, {
    organizationId: delivery.organizationId,
    action: "webhookDelivery.delivered",
    targetType: "webhookDelivery",
    targetId: delivery._id,
    details: `${delivery.eventType} attempt=${attempts} status=${parsed.statusCode}`,
  });
}
