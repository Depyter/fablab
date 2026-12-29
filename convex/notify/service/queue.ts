// Phase 4/7 notify queue domain service: owns notifications and
// notificationDeliveries table access and business rules (idempotent enqueue,
// template rendering, quiet-hours deferral, aggregate cancellation drain,
// due-delivery worker with opt-out/offboarding/org-archive gates, Resend
// adapter send path, retry backoff/dead-letter, staff/self DTO projections,
// and provider status reconciliation hooks). Convex endpoints in ../queue.ts
// stay thin authz/validator wrappers over these functions; other domains
// should call the exported helpers instead of reading or writing notification
// queue tables directly.
//
// Cross-domain reads route through the identity service APIs
// (organizations, userProfile, memberships); notification queue tables and
// notification settings/preferences remain owned by the notify service.
// Provider-status reconciliation hooks are wired to a bounded daily cron sweep
// (`reconcileProviderNotificationStatuses` + internal endpoint) in crons.ts.
import { ConvexError } from "convex/values";
import {
  idempotencyKey as buildSharedIdempotencyKey,
  retryBackoffSeconds,
} from "../../../shared/notifications";
import { applyQuietHoursZoned } from "../../../shared/zonedTime";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import {
  getOrganizationById,
  getProfileById,
  hasActiveOrgMembership,
  isProfileSuspendedProfile,
} from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import {
  assertEpochMs,
  MAX_DATE_MS,
  resolveScanLimit,
} from "../../lib/invariants";
import { isPermanentProviderError } from "../../lib/providers/errors";
import {
  createResendComponentAdapter,
  type NormalizedProviderEmailStatus,
  normalizeProviderEmailStatus,
  type ProviderEmailStatus,
  RESEND_TERMINAL_PROVIDER_STATUSES,
  type ResendComponentAdapter,
  type ResendEmailMessage,
  shouldAdvanceProviderStatus,
} from "../../lib/providers/resend";
import { truncateUtf16Safe } from "../../lib/text";
import {
  createResendClient,
  sendResendMessage as sendValidatedResendMessage,
} from "../resend";
import {
  buildNotificationEmailHtml,
  normalizeRecipientEmail,
  renderNotificationSubject,
  renderTemplate,
  unescapeHtml,
} from "../templateData";
import { getPreferencesFor } from "./preferences";
import { getNotificationSettingsForOrg } from "./settings";
import { type NotificationChannel, resolveTemplate } from "./templates";

export { buildNotificationEmailHtml, normalizeRecipientEmail };

const MAX_DELIVERY_ATTEMPTS = 5;
const EMAIL_PROVIDER = "resend";
const INAPP_PROVIDER = "inApp";
const NOTIFICATION_FROM = "Iskolab <notifications@fablab.harleyvan.com>";
const MAX_IDEMPOTENCY_KEY_LENGTH = 200;
const MAX_PROVIDER_ERROR_LENGTH = 500;
const DEFAULT_NOTIFICATION_FAILURE_SCAN_LIMIT = 100;
const MAX_NOTIFICATION_FAILURE_SCAN_LIMIT = 200;
const DEFAULT_NOTIFICATION_FAILURE_RECENT_LIMIT = 5;
const DEFAULT_NOTIFICATION_STATUS_SCAN_LIMIT = 2000;
export const MAX_NOTIFICATION_STATUS_SCAN_ROWS = 2000;
const DEFAULT_PROVIDER_RECONCILIATION_LIMIT = 50;
const MAX_PROVIDER_RECONCILIATION_LIMIT = 200;
const PROVIDER_RECONCILE_DAY_MS = 86_400_000;
/** Non-advancing provider outcomes (no record/equal/error) tolerated before done. */
const PROVIDER_RECONCILE_MAX_MISSES = 3;
/** Provider polling stops once a delivery is older than this, even with misses left. */
const PROVIDER_RECONCILE_MAX_AGE_MS = 90 * PROVIDER_RECONCILE_DAY_MS;
/** Advancing non-terminal statuses are rechecked after this interval. */
const PROVIDER_RECONCILE_ADVANCED_DELAY_MS = 7 * PROVIDER_RECONCILE_DAY_MS;
/**
 * Done rows are parked at this `nextProviderReconcileAt` so the due-range
 * index scan (`nextProviderReconcileAt <= now`) skips them forever;
 * `providerReconcileDone` remains the authoritative in-code filter if a
 * row's `nextProviderReconcileAt` is ever rewound manually.
 */
const PROVIDER_RECONCILE_PARKED_AT = Number.MAX_SAFE_INTEGER;
const TERMINAL_PROVIDER_STATUS_SET: ReadonlySet<string> = new Set(
  RESEND_TERMINAL_PROVIDER_STATUSES,
);
const DEFAULT_PENDING_AGGREGATE_CANCEL_LIMIT = 500;
const MAX_PENDING_AGGREGATE_CANCEL_LIMIT = 500;
const MAX_CANCEL_REASON_LENGTH = 500;
const MIN_WAKE_DELAY_MS = 1_000;
const CONTINUATION_DELAY_MS = 1_000;

type PayloadValue = string | number | boolean;

/**
 * Clamp a scheduling timestamp into the representable epoch-ms Date range.
 * Never returns NaN/Infinity; callers that need a strictly future instant use
 * {@link resolveFutureScheduleTime} or {@link resolveSafeWakeAt}.
 */
export function clampScheduledTimestamp(value: number): number {
  if (!Number.isFinite(value)) return MAX_DATE_MS;
  return Math.max(-MAX_DATE_MS, Math.min(MAX_DATE_MS, Math.trunc(value)));
}

/**
 * Resolve a persisted retry/deferral timestamp that must be strictly in the
 * future relative to `now`. Returns null when no representable future instant
 * exists (at/above MAX_DATE_MS) so callers can terminate the row instead of
 * leaving it due forever at the same `now`.
 */
export function resolveFutureScheduleTime(
  now: number,
  timestamp: number,
): number | null {
  if (!Number.isFinite(now) || !Number.isFinite(timestamp)) return null;
  if (now >= MAX_DATE_MS) return null;
  const clamped = Math.min(MAX_DATE_MS, Math.trunc(timestamp));
  return clamped > now ? clamped : null;
}

/**
 * Resolve a safe scheduler `runAt` timestamp: at least 1s after `now` (or the
 * Date upper bound when `now` is within 1s of it) and never beyond
 * MAX_DATE_MS. Returns null when no strictly future timestamp is
 * representable, preventing out-of-range schedules and non-progressing wakes.
 */
export function resolveSafeWakeAt(now: number, target: number): number | null {
  if (!Number.isFinite(now) || !Number.isFinite(target)) return null;
  if (now >= MAX_DATE_MS) return null;
  const floor = Math.min(now + MIN_WAKE_DELAY_MS, MAX_DATE_MS);
  const desired = Math.max(
    -MAX_DATE_MS,
    Math.min(MAX_DATE_MS, Math.trunc(target)),
  );
  const wake = Math.max(floor, desired);
  return wake > now ? wake : null;
}

/** Recover the originally requested fire time, falling back to stored fireAt. */
function readRequestedFireAt(row: {
  fireAt: number;
  requestedFireAt?: number;
}): number {
  const value = row.requestedFireAt;
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    Math.abs(value) <= MAX_DATE_MS
  ) {
    return value;
  }
  return row.fireAt;
}

/** JSON-serializable payload values rendered into notification templates. */
export type NotificationPayload = Record<string, PayloadValue>;

type NotificationStatus = Doc<"notifications">["status"];

type WriteDbCtx = {
  db: MutationCtx["db"];
  scheduler?: MutationCtx["scheduler"];
};
type ReadDbCtx = { db: QueryCtx["db"] };

function assertCancelReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) {
    throw new ConvexError("reason must not be empty");
  }
  if (trimmed.length > MAX_CANCEL_REASON_LENGTH) {
    throw new ConvexError(
      `reason must be at most ${MAX_CANCEL_REASON_LENGTH} characters`,
    );
  }
  return trimmed;
}

function boundProviderError(message: string): string {
  return truncateUtf16Safe(message, MAX_PROVIDER_ERROR_LENGTH);
}

/**
 * Provider-facing Resend idempotency key for one notification attempt.
 * Namespaced by organization + notification row + the app-level raw key via
 * the shared 128-bit hash helper (32 hex chars, well within component/provider
 * string limits), so two tenants reusing the same raw idempotency key can
 * never collide at the provider, while retries of the same notification row
 * (same org, row id, and raw key) remain stable and dedupe at the provider.
 * App-level enqueue dedup (`by_org_idempotency`) is unchanged.
 */
export function buildResendProviderIdempotencyKey(args: {
  organizationId: string;
  notificationId: string;
  idempotencyKey: string;
}): string {
  return buildSharedIdempotencyKey([
    "resend",
    args.organizationId,
    args.notificationId,
    args.idempotencyKey,
  ]);
}

function stripControlCharacters(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    out += code < 32 || code === 127 ? " " : char;
  }
  return out;
}

function redactProviderError(message: string): string {
  const redacted = message
    .replace(/\b(?:re|sk|rk|pk)[_-][A-Za-z0-9_-]{6,}\b/gi, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|authorization)\b(\s*[:=]\s*)[^\s,;]+/gi,
      "$1$2[redacted]",
    );
  return stripControlCharacters(redacted).trim();
}

function boundErrorFromUnknown(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return boundProviderError(redactProviderError(message) || "Delivery failed");
}

function boundReconciliationError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return boundProviderError(
    redactProviderError(message) || "Provider reconciliation failed",
  );
}

function deadLetterError(attemptNumber: number, failure: string): string {
  return boundProviderError(
    `dead-lettered after ${attemptNumber} attempts: ${failure}`,
  );
}

function boundNullableError(error: string | null | undefined): string | null {
  return error === undefined || error === null
    ? null
    : boundProviderError(error);
}

function normalizeTemplateFilter(
  templateKeys: ReadonlyArray<string> | undefined,
): Set<string> | null {
  if (templateKeys === undefined) return null;
  const filter = new Set<string>();
  for (const key of templateKeys) {
    if (!key || key.length > 200) {
      throw new ConvexError(
        "templateKeys entries must be non-empty strings of at most 200 characters",
      );
    }
    filter.add(key);
  }
  return filter;
}

/**
 * Return `ts` deferred past the organization's configured quiet hours window
 * when enabled, or `ts` unchanged otherwise.
 */
export async function quietDeferredAt(
  ctx: ReadDbCtx,
  organizationId: Id<"organizations">,
  ts: number,
): Promise<number> {
  const settings = await getNotificationSettingsForOrg(ctx, organizationId);
  if (!settings.quietHoursEnabled) return ts;
  const org = await getOrganizationById(ctx, organizationId);
  if (!org) throw new ConvexError("Organization not found");
  return applyQuietHoursZoned(ts, {
    startMinuteOfDay: settings.quietHoursStartMinute,
    endMinuteOfDay: settings.quietHoursEndMinute,
    timeZone: org.timeZone,
  });
}

const QUIET_RECOMPUTE_PAGE_SIZE = 100;
const QUIET_RECOMPUTE_MAX_BATCHES = 20; // up to 2000 pending rows per call

/** Arguments for {@link recomputeQuietDeferredNotificationsForOrg}. */
export interface RecomputeQuietDeferredNotificationsForOrgArgs {
  organizationId: Id<"organizations">;
  /** Continuation cursor from a previous truncated recompute pass. */
  cursor?: string;
}

/** Outcome of a quiet-hours retroactive recompute pass. */
export interface RecomputeQuietDeferredNotificationsForOrgResult {
  /** Pending notification rows scanned (within the bounded batches). */
  scanned: number;
  /** Rows whose `nextAttemptAt` was pulled earlier under the new settings. */
  pulledEarlier: number;
  /** True when more pending rows remain beyond the bounded batches. */
  truncated: boolean;
  /** Continuation cursor when truncated; absent when the pending set is done. */
  nextCursor?: string;
}

/**
 * Retroactively recompute quiet-deferred `nextAttemptAt` for one
 * organization's pending notifications after a quiet-hours settings change
 * (L7). Streams keyset batches (100-row pages over `by_org_status`,
 * pending only, at most 2000 rows) and, for each never-attempted row
 * (`attempts === 0`, so retry backoff rows are never pulled earlier),
 * recomputes the deferral from the row's originally requested fire time
 * (recovered from internal payload metadata when quiet hours deferred it at
 * enqueue, else stored `fireAt`) under the *current* settings via
 * `quietDeferredAt`. A row is patched only when the recomputed time is
 * strictly earlier than its current `nextAttemptAt` (loosened settings pull
 * delivery earlier — e.g. back to the original requested time when quiet
 * hours are disabled — while tightened settings leave rows unchanged; the
 * delivery worker's recheck still defers at send time), and the earliest
 * newly-pulled row schedules a delivery wake when a scheduler is available.
 * Returns scan/pull counts plus `truncated` when the bounded batches stopped
 * before the pending set was exhausted.
 */
export async function recomputeQuietDeferredNotificationsForOrg(
  ctx: WriteDbCtx,
  args: RecomputeQuietDeferredNotificationsForOrgArgs,
): Promise<RecomputeQuietDeferredNotificationsForOrgResult> {
  let scanned = 0;
  let pulledEarlier = 0;
  let earliestPulledAt: number | null = null;
  let cursor: string | null = args.cursor ?? null;
  let truncated = false;
  let nextCursor: string | undefined;
  for (let batch = 0; batch < QUIET_RECOMPUTE_MAX_BATCHES; batch++) {
    const page = await ctx.db
      .query("notifications")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", args.organizationId).eq("status", "pending"),
      )
      .paginate({ numItems: QUIET_RECOMPUTE_PAGE_SIZE, cursor });
    for (const row of page.page) {
      scanned++;
      // Retry-backoff rows (attempts >= 1) have a provider-failure
      // schedule, not a quiet deferral; never pull them earlier here.
      if (row.attempts !== 0) continue;
      const requestedFireAt = readRequestedFireAt(row);
      if (
        !Number.isFinite(requestedFireAt) ||
        Math.abs(requestedFireAt) > MAX_DATE_MS
      ) {
        continue;
      }
      const candidate = clampScheduledTimestamp(
        await quietDeferredAt(ctx, args.organizationId, requestedFireAt),
      );
      if (candidate < row.nextAttemptAt) {
        await ctx.db.patch("notifications", row._id, {
          nextAttemptAt: candidate,
        });
        pulledEarlier++;
        earliestPulledAt =
          earliestPulledAt === null
            ? candidate
            : Math.min(earliestPulledAt, candidate);
      }
    }
    if (page.isDone) {
      cursor = null;
      nextCursor = undefined;
      break;
    }
    cursor = page.continueCursor;
    if (batch === QUIET_RECOMPUTE_MAX_BATCHES - 1) {
      truncated = true;
      nextCursor = page.continueCursor;
    }
  }
  if (earliestPulledAt !== null && ctx.scheduler) {
    const wakeAt = resolveSafeWakeAt(Date.now(), earliestPulledAt);
    if (wakeAt !== null) {
      await ctx.scheduler.runAt(
        wakeAt,
        internal.notify.queue.deliverDueNotifications,
        {},
      );
    }
  }
  return {
    scanned,
    pulledEarlier,
    truncated,
    ...(truncated && nextCursor !== undefined ? { nextCursor } : {}),
  };
}

const CANCEL_DRAIN_PAGE_SIZE = 100;
const CANCEL_DRAIN_INLINE_BATCHES = 20; // up to 2000 rows per mutation

/** Identifies the aggregate whose pending notifications should be cancelled. */
export interface CancelNotificationsForAggregateArgs {
  organizationId: Id<"organizations">;
  aggregateType: string;
  aggregateId: string;
}

async function drainPendingNotificationsForAggregate(
  ctx: { db: MutationCtx["db"] },
  args: CancelNotificationsForAggregateArgs,
  reason: string,
  cursor?: string | null,
): Promise<{ cancelled: number; nextCursor: string | null }> {
  let cancelled = 0;
  let currentCursor: string | null = cursor ?? null;
  for (let batch = 0; batch < CANCEL_DRAIN_INLINE_BATCHES; batch++) {
    const page = await ctx.db
      .query("notifications")
      .withIndex("by_org_aggregate", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("aggregateType", args.aggregateType)
          .eq("aggregateId", args.aggregateId),
      )
      .paginate({ numItems: CANCEL_DRAIN_PAGE_SIZE, cursor: currentCursor });
    for (const row of page.page) {
      if (row.status !== "pending") continue;
      await ctx.db.patch("notifications", row._id, {
        status: "cancelled",
        lastError: reason,
      });
      cancelled++;
    }
    if (page.isDone) {
      currentCursor = null;
      break;
    }
    currentCursor = page.continueCursor;
  }
  return { cancelled, nextCursor: currentCursor };
}

async function auditAggregateNotificationCancellation(
  ctx: { db: MutationCtx["db"] },
  args: CancelNotificationsForAggregateArgs,
  cancelled: number,
  reason: string,
): Promise<void> {
  if (cancelled <= 0) return;
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    action: "notifications.cancelledForAggregate",
    targetType: "notificationBatch",
    targetId: args.aggregateId,
    details: `cancelled=${cancelled} reason=${reason}`,
  });
}

type CancelCtx = {
  db: MutationCtx["db"];
  scheduler?: Pick<MutationCtx["scheduler"], "runAfter">;
};

async function runAggregateNotificationCancellation(
  ctx: CancelCtx,
  args: CancelNotificationsForAggregateArgs,
  reason: string,
  cursor?: string | null,
): Promise<number> {
  const result = await drainPendingNotificationsForAggregate(
    ctx,
    args,
    reason,
    cursor,
  );
  let total = result.cancelled;
  if (result.nextCursor !== null) {
    if (ctx.scheduler) {
      await ctx.scheduler.runAfter(
        0,
        internal.notify.queue.cancelNotificationsForAggregateBatch,
        {
          organizationId: args.organizationId,
          aggregateType: args.aggregateType,
          aggregateId: args.aggregateId,
          reason,
          cursor: result.nextCursor,
        },
      );
    } else {
      // Defensive fallback for callers without a scheduler: keep draining.
      let nextCursor: string | null = result.nextCursor;
      while (nextCursor !== null) {
        const more = await drainPendingNotificationsForAggregate(
          ctx,
          args,
          reason,
          nextCursor,
        );
        total += more.cancelled;
        nextCursor = more.nextCursor;
      }
    }
  }
  await auditAggregateNotificationCancellation(ctx, args, total, reason);
  return total;
}

/**
 * Cancels all pending notifications for a cancelled/rejected aggregate.
 * Drains up to 2000 rows inline (paginated in 100-row pages) and schedules
 * continuation batches when a scheduler is available, falling back to an
 * inline drain otherwise; audits the total cancelled count once.
 */
export async function cancelNotificationsForAggregate(
  ctx: CancelCtx,
  args: CancelNotificationsForAggregateArgs & { reason?: string },
  options?: { reason?: string },
): Promise<number> {
  const reason = options?.reason ?? args.reason ?? "Aggregate cancelled";
  return await runAggregateNotificationCancellation(ctx, args, reason);
}

/** Arguments for a scheduled continuation of aggregate notification cancellation. */
export interface CancelNotificationsForAggregateBatchArgs
  extends CancelNotificationsForAggregateArgs {
  reason: string;
  cursor?: string | null;
}

/**
 * Drain one scheduled batch of pending notifications for an aggregate,
 * scheduling the next cursor page when more rows remain and auditing this
 * batch's cancelled count. Returns the cancelled count for this batch.
 */
export async function cancelNotificationsForAggregateBatch(
  ctx: {
    db: MutationCtx["db"];
    scheduler: Pick<MutationCtx["scheduler"], "runAfter">;
  },
  args: CancelNotificationsForAggregateBatchArgs,
): Promise<{ cancelled: number }> {
  const cancelled = await runAggregateNotificationCancellation(
    ctx,
    args,
    args.reason,
    args.cursor ?? null,
  );
  return { cancelled };
}

/** Arguments for selectively cancelling pending aggregate notifications. */
export interface CancelPendingNotificationsForAggregateArgs {
  organizationId: Id<"organizations">;
  aggregateType: string;
  aggregateId: string;
  reason: string;
  /** Optional exact template-key allowlist (e.g. stale cancellation/status rows). */
  templateKeys?: ReadonlyArray<string>;
  limit?: number;
}

/**
 * Cancel only pending notifications for one aggregate within an explicit
 * cancellable-row cap (default/max 500), optionally restricted to
 * `templateKeys` so unrelated pending notifications (receipts, created
 * emails) remain deliverable. Streams keyset batches (100-row pages) over
 * `by_org_aggregate`, filtering status/template in-batch, and collects the
 * matching `pending` ids first; historical `sent`/`cancelled`/`deadLetter`
 * (and non-matching-template) rows never count toward `limit`, so an
 * aggregate with >500 historical rows plus one pending still cancels.
 * Throws before writing only when cancellable rows exceed `limit`, then
 * patches each collected row to `cancelled` with the trimmed reason and
 * writes one `notifications.cancelledForAggregate` audit row when any row
 * changed. Unlike `cancelNotificationsForAggregate`, this helper never
 * drains future pages or schedules continuation batches; callers that may
 * exceed the cap should use the draining cancellation API instead.
 */
export async function cancelPendingNotificationsForAggregate(
  ctx: WriteDbCtx,
  args: CancelPendingNotificationsForAggregateArgs,
): Promise<number> {
  const limit = resolveScanLimit(
    args.limit,
    MAX_PENDING_AGGREGATE_CANCEL_LIMIT,
    { defaultLimit: DEFAULT_PENDING_AGGREGATE_CANCEL_LIMIT },
  );
  const reason = assertCancelReason(args.reason);
  const templateFilter = normalizeTemplateFilter(args.templateKeys);
  const cancellableIds: Array<Id<"notifications">> = [];
  let cursor: string | null = null;
  let isDone = false;
  while (!isDone) {
    const page = await ctx.db
      .query("notifications")
      .withIndex("by_org_aggregate", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("aggregateType", args.aggregateType)
          .eq("aggregateId", args.aggregateId),
      )
      .paginate({ numItems: CANCEL_DRAIN_PAGE_SIZE, cursor });
    for (const row of page.page) {
      if (row.status !== "pending") continue;
      if (templateFilter !== null && !templateFilter.has(row.templateKey)) {
        continue;
      }
      cancellableIds.push(row._id);
      if (cancellableIds.length > limit) {
        throw new ConvexError(
          `Too many notifications for aggregate cancellation (max ${limit})`,
        );
      }
    }
    isDone = page.isDone;
    cursor = page.continueCursor;
  }
  let cancelled = 0;
  for (const notificationId of cancellableIds) {
    await ctx.db.patch("notifications", notificationId, {
      status: "cancelled",
      lastError: reason,
    });
    cancelled++;
  }
  await auditAggregateNotificationCancellation(ctx, args, cancelled, reason);
  return cancelled;
}

/** Input for idempotently enqueueing one notification row. */
export interface EnqueueNotificationInput {
  organizationId: Id<"organizations">;
  recipientProfileId: Id<"userProfile">;
  channel: NotificationChannel;
  templateKey: string;
  eventType: string;
  aggregateType?: string;
  aggregateId?: string;
  payload: NotificationPayload;
  /** Required caller-supplied idempotency key (so same-shape events don't collapse). */
  idempotencyKey: string;
  now?: number;
  /**
   * Optional pre-rendered subject/body/fireAt to avoid repeated lookups during
   * fanout. `fireAt` is the effective (quiet-hours-adjusted) schedule; when
   * quiet hours moved it later, pass the original requested time as
   * `requestedFireAt` so later settings changes can pull it earlier.
   */
  preRendered?: {
    subject: string;
    body: string;
    fireAt: number;
    requestedFireAt?: number;
  };
  /** When true, skip scheduling a `deliverDueNotifications` wake-up (batch callers schedule once). */
  skipSchedule?: boolean;
}

/**
 * Idempotently enqueue a notification for an organization/recipient key:
 * validates epoch-ms `now` and trimmed idempotency key length, returns the
 * existing row when the key already exists, resolves the active/custom or
 * default template (unless `preRendered` is supplied), renders subject/body
 * through the strict template kernel, applies quiet-hours zoned deferral to
 * `fireAt`/`nextAttemptAt`, inserts a pending notification row with zero
 * attempts, and schedules a wake-up via `ctx.scheduler` unless `skipSchedule`
 * is true.
 */
export async function enqueueNotification(
  ctx: WriteDbCtx,
  input: EnqueueNotificationInput,
): Promise<{ notificationId: Id<"notifications">; deduplicated: boolean }> {
  const now = assertEpochMs(input.now ?? Date.now());
  const dedupKey = input.idempotencyKey.trim();
  if (!dedupKey || input.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new ConvexError(
      `idempotencyKey must be 1-${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    );
  }
  const existing = await ctx.db
    .query("notifications")
    .withIndex("by_org_idempotency", (q) =>
      q
        .eq("organizationId", input.organizationId)
        .eq("idempotencyKey", dedupKey),
    )
    .first();
  if (existing) {
    return { notificationId: existing._id, deduplicated: true };
  }
  let subject: string;
  let body: string;
  let requestedFireAt: number;
  let fireAt: number;
  if (input.preRendered !== undefined) {
    subject = input.preRendered.subject;
    body = input.preRendered.body;
    fireAt = clampScheduledTimestamp(
      assertEpochMs(input.preRendered.fireAt, "fireAt"),
    );
    requestedFireAt =
      input.preRendered.requestedFireAt !== undefined
        ? clampScheduledTimestamp(
            assertEpochMs(input.preRendered.requestedFireAt, "requestedFireAt"),
          )
        : fireAt;
  } else {
    const template = await resolveTemplate(
      ctx,
      input.organizationId,
      input.templateKey,
      input.channel,
    );
    subject = renderNotificationSubject(
      template.subjectTemplate,
      input.payload,
    );
    body = renderTemplate(template.bodyTemplate, input.payload);
    requestedFireAt = now;
    fireAt = clampScheduledTimestamp(
      await quietDeferredAt(ctx, input.organizationId, requestedFireAt),
    );
  }
  const notificationId = await ctx.db.insert("notifications", {
    organizationId: input.organizationId,
    recipientProfileId: input.recipientProfileId,
    channel: input.channel,
    templateKey: input.templateKey,
    eventType: input.eventType,
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    subject,
    body,
    payload: JSON.stringify(input.payload),
    status: "pending",
    idempotencyKey: dedupKey,
    fireAt,
    ...(requestedFireAt !== fireAt ? { requestedFireAt } : {}),
    nextAttemptAt: fireAt,
    attempts: 0,
  });
  if (!input.skipSchedule && ctx.scheduler) {
    const wakeAt = resolveSafeWakeAt(now, fireAt);
    if (wakeAt !== null) {
      await ctx.scheduler.runAt(
        wakeAt,
        internal.notify.queue.deliverDueNotifications,
        {},
      );
    }
  }
  return { notificationId, deduplicated: false };
}

type OrgBatchCounts = {
  sent: number;
  retried: number;
  deadLettered: number;
  cancelled: number;
  deferred: number;
};

/** Arguments for the due-notification delivery worker. */
export interface DeliverDueNotificationsArgs {
  limit?: number;
  now?: number;
}

/** Per-run delivery outcome totals from `deliverDueNotifications`. */
export interface DeliverDueNotificationsResult {
  processed: number;
  sent: number;
  retried: number;
  deadLettered: number;
  cancelled: number;
  deferred: number;
}

/**
 * Injectable Resend/provider options shared by delivery and reconciliation
 * hooks. Supplying `resend` lets callers/tests bind a fake sender/status
 * reader; otherwise the shared component client is adapted to `ctx` per call.
 */
export interface QueueProviderOptions {
  resend?: ResendComponentAdapter;
}

function resolveResendAdapter(
  ctx: WriteDbCtx,
  options: QueueProviderOptions,
): ResendComponentAdapter {
  if (options.resend !== undefined) return options.resend;
  // Callers from Convex handlers pass the full mutation ctx; the narrower
  // service type only requires `db` for non-provider tests/callers. Build the
  // Resend client per call so current environment configuration (test mode /
  // provider key) is observed instead of freezing at module import time.
  return createResendComponentAdapter(createResendClient(), ctx as MutationCtx);
}

/**
 * Send one message through an injectable Resend adapter sender using shared
 * validation/classification that avoids the provider adapter's `setTimeout`
 * timeout wrapper (prohibited inside Convex mutations). Delivery retries /
 * backoff remain owned by the queue, which fails permanent provider errors
 * immediately instead of retrying them. The production component adapter is
 * not abortable inside a mutation; injected tests/fakes may honor the optional
 * cooperative signal.
 */
async function sendResendMessage(
  adapter: ResendComponentAdapter,
  message: ResendEmailMessage,
): Promise<string> {
  return await sendValidatedResendMessage(adapter.sender, message);
}

function hasTerminalProviderStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL_PROVIDER_STATUS_SET.has(status);
}

/** Backoff after the `misses`-th non-advancing outcome: 1d, then 7d, then 30d. */
function providerReconcileMissBackoffMs(misses: number): number {
  if (misses <= 1) return PROVIDER_RECONCILE_DAY_MS;
  if (misses === 2) return 7 * PROVIDER_RECONCILE_DAY_MS;
  return 30 * PROVIDER_RECONCILE_DAY_MS;
}

/**
 * Record one non-advancing reconciliation outcome (provider has no record,
 * provider status does not strictly advance, or the status read failed):
 * increment the miss counter, push `nextProviderReconcileAt` out by the
 * miss-count backoff (1d/7d/30d), and mark the row done once misses reach
 * `PROVIDER_RECONCILE_MAX_MISSES` or the delivery is older than
 * `PROVIDER_RECONCILE_MAX_AGE_MS`. Done rows park `nextProviderReconcileAt`
 * at `PROVIDER_RECONCILE_PARKED_AT` so due-range scans skip them.
 * `failureAuditDetails` is supplied only for provider errors and is audited
 * solely on the first miss of an episode or the transition to done, so a
 * permanently erroring row cannot spam one audit per sweep.
 */
async function recordProviderReconcileMiss(
  ctx: WriteDbCtx,
  delivery: Doc<"notificationDeliveries">,
  now: number,
  failureAuditDetails?: string,
): Promise<{ misses: number; done: boolean }> {
  const misses = (delivery.providerReconcileMisses ?? 0) + 1;
  const done =
    misses >= PROVIDER_RECONCILE_MAX_MISSES ||
    now - delivery._creationTime > PROVIDER_RECONCILE_MAX_AGE_MS;
  await ctx.db.patch("notificationDeliveries", delivery._id, {
    providerReconcileMisses: misses,
    providerReconcileDone: done,
    nextProviderReconcileAt: done
      ? PROVIDER_RECONCILE_PARKED_AT
      : Math.min(
          now + providerReconcileMissBackoffMs(misses),
          PROVIDER_RECONCILE_PARKED_AT,
        ),
  });
  if (failureAuditDetails !== undefined && (misses === 1 || done)) {
    await writeAudit(ctx, {
      organizationId: delivery.organizationId,
      action: "notification.providerReconcileFailed",
      targetType: "notificationDelivery",
      targetId: String(delivery._id),
      details: boundProviderError(failureAuditDetails),
    });
  }
  return { misses, done };
}

/**
 * Read provider truth through the adapter statusReader and normalize/advance
 * using the provider adapter's pure monotonic rank rules. Like send, this
 * avoids the timeout wrapper's `setTimeout` inside a Convex mutation.
 * Non-advancing outcomes (no provider record, equal/lower status, or a
 * status-read error, which is recorded then rethrown for the caller) age
 * the row via `recordProviderReconcileMiss`; advancing outcomes reset the
 * miss counter in `applyReconciledProviderStatus`. Rows whose stored
 * providerStatus is already terminal are never regressed or aged.
 */
async function reconcileDeliveryWithProvider(
  ctx: WriteDbCtx,
  delivery: Doc<"notificationDeliveries">,
  adapter: ResendComponentAdapter,
  now: number,
): Promise<ReconcileNotificationDeliveryStatusResult | null> {
  if (
    delivery.provider !== EMAIL_PROVIDER ||
    delivery.providerMessageId === undefined ||
    delivery.providerMessageId.length === 0
  ) {
    return null;
  }
  // Already-terminal/done deliveries are settled forever: never spend an
  // outbound Resend status call on them (even when this hook is invoked
  // directly outside the sweep's candidate filter).
  if (
    delivery.providerReconcileDone === true ||
    hasTerminalProviderStatus(delivery.providerStatus)
  ) {
    return null;
  }
  const providerMessageId = delivery.providerMessageId;
  let rawStatus: unknown;
  try {
    rawStatus = await adapter.statusReader.status(providerMessageId);
  } catch (error) {
    if (!hasTerminalProviderStatus(delivery.providerStatus)) {
      await recordProviderReconcileMiss(
        ctx,
        delivery,
        now,
        `providerStatus reconciliation failed: ${boundReconciliationError(error)}`,
      );
    }
    throw error;
  }
  const providerStatus = normalizeProviderEmailStatus(
    providerMessageId,
    rawStatus,
  );
  if (providerStatus === null) {
    if (!hasTerminalProviderStatus(delivery.providerStatus)) {
      await recordProviderReconcileMiss(ctx, delivery, now);
    }
    return null;
  }
  const shouldUpdate = shouldAdvanceProviderStatus(
    delivery.providerStatus,
    providerStatus.status,
  );
  return await applyReconciledProviderStatus(
    ctx,
    delivery,
    providerMessageId,
    providerStatus,
    shouldUpdate,
    now,
  );
}

/**
 * Process up to `limit` (default 50, max 200) pending notifications whose
 * `nextAttemptAt` is due at `now` (default Date.now(), epoch-ms safe integer):
 * cancels for missing/archived org (audited), suspended/missing recipient,
 * non-active membership (audited for org archival), or opted-out
 * reminder/announcement preferences (audited); re-checks quiet-hours deferral
 * (dead-lettering on calculation failure); sends email/inApp through the
 * Resend adapter (inApp records delivery with provider "inApp"); records one
 * `notificationDeliveries` row per attempt with provider id on acceptance;
 * patches sent/deadLetter/backoff state (5-attempt cap, deterministic backoff)
 * and writes one per-org batch audit summary. Returns per-run counters.
 */
export async function deliverDueNotifications(
  ctx: WriteDbCtx,
  args: DeliverDueNotificationsArgs = {},
  options: QueueProviderOptions = {},
): Promise<DeliverDueNotificationsResult> {
  const limit = resolveScanLimit(args.limit, 200, { defaultLimit: 50 });
  const now = assertEpochMs(args.now ?? Date.now());
  const due = await ctx.db
    .query("notifications")
    .withIndex("by_status_next", (q) =>
      q.eq("status", "pending").lte("nextAttemptAt", now),
    )
    .order("asc")
    .take(limit);
  let sent = 0;
  let retried = 0;
  let deadLettered = 0;
  let cancelled = 0;
  let deferred = 0;
  const nextWake: { at: number | null } = { at: null };
  const trackNextWake = (ts: number) => {
    nextWake.at = nextWake.at === null ? ts : Math.min(nextWake.at, ts);
  };
  const byOrg = new Map<Id<"organizations">, OrgBatchCounts>();
  const bump = (
    organizationId: Id<"organizations">,
    field: keyof OrgBatchCounts,
  ) => {
    const entry = byOrg.get(organizationId) ?? {
      sent: 0,
      retried: 0,
      deadLettered: 0,
      cancelled: 0,
      deferred: 0,
    };
    entry[field]++;
    byOrg.set(organizationId, entry);
  };
  const resendAdapter = resolveResendAdapter(ctx, options);

  for (const notification of due) {
    const attemptNumber = notification.attempts + 1;
    const recipient = await getProfileById(
      ctx,
      notification.recipientProfileId,
    );
    const org = await getOrganizationById(ctx, notification.organizationId);
    const activeMember = await hasActiveOrgMembership(
      ctx,
      notification.organizationId,
      notification.recipientProfileId,
    );
    let cancelReason: string | null = null;
    let organizationCancellation = false;
    if (!org) {
      cancelReason = "Organization not found";
      organizationCancellation = true;
    } else if (org.status !== "active") {
      cancelReason = "Organization archived";
      organizationCancellation = true;
    } else if (!recipient) {
      cancelReason = "Recipient profile not found";
    } else if (isProfileSuspendedProfile(recipient, now)) {
      cancelReason = "Recipient account is suspended";
    } else if (!activeMember) {
      cancelReason = "Recipient is not an active member of this organization";
    }
    if (cancelReason !== null) {
      await ctx.db.patch("notifications", notification._id, {
        status: "cancelled",
        nextAttemptAt: now,
        lastError: cancelReason,
      });
      if (organizationCancellation) {
        await writeAudit(ctx, {
          organizationId: notification.organizationId,
          action: "notification.cancelledOrganization",
          targetType: "notification",
          targetId: notification._id,
          details: cancelReason,
        });
      }
      cancelled++;
      bump(notification.organizationId, "cancelled");
      continue;
    }

    // Opt-out center: cancel reminder/announcement notifications for
    // recipients who opted out (checked before quiet-hours deferral so an
    // opted-out row terminates immediately).
    const preferences = await getPreferencesFor(
      ctx,
      notification.organizationId,
      notification.recipientProfileId,
    );
    const isReminderNotification =
      notification.templateKey === "reminder.upcoming" ||
      notification.eventType === "reminder.due";
    const isAnnouncementNotification =
      notification.templateKey === "announcement.generic" ||
      notification.eventType === "announcement";
    if (
      (isReminderNotification && preferences.remindersOptOut) ||
      (isAnnouncementNotification && preferences.announcementsOptOut)
    ) {
      await ctx.db.patch("notifications", notification._id, {
        status: "cancelled",
        nextAttemptAt: now,
        lastError: "Recipient opted out",
      });
      await writeAudit(ctx, {
        organizationId: notification.organizationId,
        action: "notification.cancelledOptOut",
        targetType: "notification",
        targetId: notification._id,
        details: `${notification.templateKey} (${notification.eventType})`,
      });
      cancelled++;
      bump(notification.organizationId, "cancelled");
      continue;
    }

    // Quiet hours may have been enabled/changed since enqueue; defer
    // instead of sending during quiet and never loop in the same run
    // because nextAttemptAt moves strictly into the future.
    let deferredTo = now;
    try {
      deferredTo = await quietDeferredAt(ctx, notification.organizationId, now);
    } catch (e) {
      const quietFailure = boundErrorFromUnknown(e);
      await ctx.db.patch("notifications", notification._id, {
        status: "deadLetter",
        attempts: attemptNumber,
        nextAttemptAt: now,
        lastError: deadLetterError(attemptNumber, quietFailure),
      });
      deadLettered++;
      bump(notification.organizationId, "deadLettered");
      continue;
    }
    if (deferredTo > now) {
      const deferredTarget = resolveFutureScheduleTime(now, deferredTo);
      if (deferredTarget === null) {
        await ctx.db.patch("notifications", notification._id, {
          status: "deadLetter",
          attempts: attemptNumber,
          nextAttemptAt: now,
          lastError: deadLetterError(
            attemptNumber,
            "Quiet-hours deferral exceeds maximum Date range",
          ),
        });
        deadLettered++;
        bump(notification.organizationId, "deadLettered");
        continue;
      }
      await ctx.db.patch("notifications", notification._id, {
        nextAttemptAt: deferredTarget,
      });
      trackNextWake(deferredTarget);
      deferred++;
      bump(notification.organizationId, "deferred");
      continue;
    }

    const provider =
      notification.channel === "email" ? EMAIL_PROVIDER : INAPP_PROVIDER;
    let error: string | null = null;
    let permanentFailure = false;
    let providerMessageId: string | undefined;
    let toEmail: string | null = null;
    if (notification.channel === "email") {
      if (!recipient) {
        error = "Recipient profile not found";
        permanentFailure = true;
      } else if (!recipient.email.trim()) {
        error = "Recipient email is missing";
        // Locally invalid/missing recipient data cannot be fixed by retrying
        // the same notification row: dead-letter immediately.
        permanentFailure = true;
      } else {
        toEmail = normalizeRecipientEmail(recipient.email);
        if (toEmail === null) {
          error = "Recipient email is invalid";
          permanentFailure = true;
        }
      }
    }
    if (
      error === null &&
      notification.channel === "email" &&
      recipient &&
      toEmail !== null
    ) {
      try {
        // "sent" means accepted/enqueued by the Resend component; the
        // component owns provider delivery/retries (no webhook route in
        // this cutover). The injectable adapter sender normalizes the email
        // id result.
        providerMessageId = await sendResendMessage(resendAdapter, {
          from: NOTIFICATION_FROM,
          to: toEmail,
          subject: notification.subject,
          html: buildNotificationEmailHtml(notification.body),
          text: unescapeHtml(notification.body),
          // Tenant-namespaced provider key (see
          // buildResendProviderIdempotencyKey): the raw app key is only
          // unique per organization, so it must never reach the provider
          // unscoped. Stable across retries of this notification row.
          idempotencyKey: buildResendProviderIdempotencyKey({
            organizationId: notification.organizationId,
            notificationId: notification._id,
            idempotencyKey: notification.idempotencyKey,
          }),
        });
      } catch (e) {
        permanentFailure = isPermanentProviderError(e);
        error = boundErrorFromUnknown(e);
      }
    }
    if (error === null && recipient) {
      await ctx.db.insert("notificationDeliveries", {
        organizationId: notification.organizationId,
        notificationId: notification._id,
        attempt: attemptNumber,
        provider,
        status: "sent",
        ...(providerMessageId !== undefined ? { providerMessageId } : {}),
      });
      await ctx.db.patch("notifications", notification._id, {
        status: "sent",
        attempts: attemptNumber,
        sentAt: now,
        nextAttemptAt: now,
        lastError: undefined,
      });
      sent++;
      bump(notification.organizationId, "sent");
    } else {
      const failure = boundProviderError(error ?? "Recipient unavailable");
      await ctx.db.insert("notificationDeliveries", {
        organizationId: notification.organizationId,
        notificationId: notification._id,
        attempt: attemptNumber,
        provider,
        status: "failed",
        error: failure,
      });
      if (permanentFailure || attemptNumber >= MAX_DELIVERY_ATTEMPTS) {
        await ctx.db.patch("notifications", notification._id, {
          status: "deadLetter",
          attempts: attemptNumber,
          nextAttemptAt: now,
          lastError: deadLetterError(attemptNumber, failure),
        });
        deadLettered++;
        bump(notification.organizationId, "deadLettered");
      } else {
        const backoffMs = retryBackoffSeconds(notification.attempts) * 1000;
        const nextAttemptAt = resolveFutureScheduleTime(now, now + backoffMs);
        if (nextAttemptAt === null) {
          await ctx.db.patch("notifications", notification._id, {
            status: "deadLetter",
            attempts: attemptNumber,
            nextAttemptAt: now,
            lastError: deadLetterError(attemptNumber, failure),
          });
          deadLettered++;
          bump(notification.organizationId, "deadLettered");
          continue;
        }
        await ctx.db.patch("notifications", notification._id, {
          attempts: attemptNumber,
          nextAttemptAt,
          lastError: failure,
        });
        trackNextWake(nextAttemptAt);
        retried++;
        bump(notification.organizationId, "retried");
      }
    }
  }
  for (const [organizationId, counts] of byOrg) {
    await writeAudit(ctx, {
      organizationId,
      action: "notifications.delivered",
      targetType: "notificationBatch",
      targetId: organizationId,
      details: `sent=${counts.sent} retried=${counts.retried} deadLetter=${counts.deadLettered} cancelled=${counts.cancelled} deferred=${counts.deferred}`,
    });
  }
  if (ctx.scheduler) {
    if (nextWake.at !== null) {
      const wakeAt = resolveSafeWakeAt(now, nextWake.at);
      if (wakeAt !== null) {
        await ctx.scheduler.runAt(
          wakeAt,
          internal.notify.queue.deliverDueNotifications,
          {},
        );
      }
    }
    const hasMore =
      due.length === limit &&
      sent + retried + deadLettered + cancelled + deferred > 0;
    if (hasMore) {
      await ctx.scheduler.runAfter(
        CONTINUATION_DELAY_MS,
        internal.notify.queue.deliverDueNotifications,
        {},
      );
    }
  }
  return {
    processed: due.length,
    sent,
    retried,
    deadLettered,
    cancelled,
    deferred,
  };
}

/** Arguments for the staff notification list DTO query. */
export interface ListNotificationsForOrgArgs {
  organizationId: Id<"organizations">;
  status?: NotificationStatus;
  limit?: number;
}

/** Staff notification row DTO (omits payload and idempotency key). */
export interface NotificationListEntry {
  _id: Id<"notifications">;
  recipientProfileId: Id<"userProfile">;
  channel: Doc<"notifications">["channel"];
  templateKey: string;
  eventType: string;
  aggregateType: string | null;
  aggregateId: string | null;
  subject: string;
  body: string;
  status: NotificationStatus;
  fireAt: number;
  nextAttemptAt: number;
  attempts: number;
  lastError: string | null;
  sentAt: number | null;
}

/**
 * List an organization's notifications newest-first, optionally filtered by
 * status, capped by validated `limit` (default 100, max 200). Returns the
 * staff DTO projection only (never payload/idempotency key).
 */
export async function listNotificationsForOrg(
  ctx: ReadDbCtx,
  args: ListNotificationsForOrgArgs,
): Promise<NotificationListEntry[]> {
  const limit = resolveScanLimit(args.limit, 200, { defaultLimit: 100 });
  const status = args.status;
  const rows =
    status === undefined
      ? await ctx.db
          .query("notifications")
          .withIndex("by_org_created", (q) =>
            q.eq("organizationId", args.organizationId),
          )
          .order("desc")
          .take(limit)
      : await ctx.db
          .query("notifications")
          .withIndex("by_org_status", (q) =>
            q.eq("organizationId", args.organizationId).eq("status", status),
          )
          .order("desc")
          .take(limit);
  return rows.map((row) => ({
    _id: row._id,
    recipientProfileId: row.recipientProfileId,
    channel: row.channel,
    templateKey: row.templateKey,
    eventType: row.eventType,
    aggregateType: row.aggregateType ?? null,
    aggregateId: row.aggregateId ?? null,
    subject: row.subject,
    body: row.body,
    status: row.status,
    fireAt: row.fireAt,
    nextAttemptAt: row.nextAttemptAt,
    attempts: row.attempts,
    lastError: boundNullableError(row.lastError),
    sentAt: row.sentAt ?? null,
  }));
}

/** Recent dead-lettered notification row projected for staff inbox failure UI. */
export interface NotificationFailureProjectionEntry {
  notificationId: Id<"notifications">;
  templateKey: string;
  channel: Doc<"notifications">["channel"];
  attempts: number;
  lastError: string | null;
  createdAt: number;
}

/** Arguments for bounded dead-letter notification failure projection. */
export interface ListNotificationFailureProjectionForOrgArgs {
  organizationId: Id<"organizations">;
  /** Scan cap/window (default 100, max 200). */
  limit?: number;
  /** Number of newest entries returned in `recent` (default 5, max `limit`). */
  recentLimit?: number;
  /** Optional epoch-ms clock anchor (validated when provided). */
  now?: number;
}

/** Bounded dead-letter notification failure counts and recent rows. */
export interface NotificationFailureProjection {
  /** All dead-letter entries within the bounded scan window, newest-first. */
  items: NotificationFailureProjectionEntry[];
  /** Newest `recentLimit` entries from `items`. */
  recent: NotificationFailureProjectionEntry[];
  count: number;
  truncated: boolean;
}

/**
 * Read an organization's dead-lettered notifications newest-first via the
 * `by_org_status` index as a privacy-safe staff failure projection (never
 * payload, body, recipient, or idempotency key). Scans at most `limit + 1`
 * rows (default 100, max 200) to report truncation explicitly, projects the
 * bounded sample (matching the admin inbox's 100-row scan / 5 recent window),
 * and returns `recent` capped by `recentLimit` (default 5) plus the bounded
 * `count`. `truncated` is true when more dead-letter rows exist beyond the
 * scan window.
 */
export async function listNotificationFailureProjectionForOrg(
  ctx: ReadDbCtx,
  args: ListNotificationFailureProjectionForOrgArgs,
): Promise<NotificationFailureProjection> {
  const limit = resolveScanLimit(
    args.limit,
    MAX_NOTIFICATION_FAILURE_SCAN_LIMIT,
    { defaultLimit: DEFAULT_NOTIFICATION_FAILURE_SCAN_LIMIT },
  );
  if (args.now !== undefined) assertEpochMs(args.now);
  const recentLimit =
    args.recentLimit ??
    Math.min(DEFAULT_NOTIFICATION_FAILURE_RECENT_LIMIT, limit);
  if (
    !Number.isSafeInteger(recentLimit) ||
    recentLimit < 1 ||
    recentLimit > limit
  ) {
    throw new ConvexError(`recentLimit must be an integer in [1, ${limit}]`);
  }
  const rows = await ctx.db
    .query("notifications")
    .withIndex("by_org_status", (q) =>
      q.eq("organizationId", args.organizationId).eq("status", "deadLetter"),
    )
    .order("desc")
    .take(limit + 1);
  const truncated = rows.length > limit;
  const bounded = truncated ? rows.slice(0, limit) : rows;
  const items = bounded.map((row) => ({
    notificationId: row._id,
    templateKey: row.templateKey,
    channel: row.channel,
    attempts: row.attempts,
    lastError: boundNullableError(row.lastError),
    createdAt: row._creationTime,
  }));
  return {
    items,
    recent: items.slice(0, recentLimit),
    count: items.length,
    truncated,
  };
}

/** Arguments for bounded notification status counts in one organization. */
export interface GetNotificationStatusCountsForOrgArgs {
  organizationId: Id<"organizations">;
  /** Maximum rows scanned/counted (default/max 2000). */
  limit?: number;
}

/** Bounded per-status notification counts for reporting aggregates. */
export interface NotificationStatusCountsResult {
  counts: Record<NotificationStatus, number>;
  total: number;
  truncated: boolean;
}

/**
 * Count an organization's notifications by status over a bounded scan window
 * using the `by_org_created` index (default/max 2000 rows, matching the
 * reporting analytics cap). Scans at most `limit + 1` rows; when more rows
 * exist, sets `truncated: true` and counts only the bounded sample. Never
 * projects notification contents/payloads.
 */
export async function getNotificationStatusCountsForOrg(
  ctx: ReadDbCtx,
  args: GetNotificationStatusCountsForOrgArgs,
): Promise<NotificationStatusCountsResult> {
  const limit = resolveScanLimit(
    args.limit,
    MAX_NOTIFICATION_STATUS_SCAN_ROWS,
    {
      defaultLimit: DEFAULT_NOTIFICATION_STATUS_SCAN_LIMIT,
    },
  );
  const rows = await ctx.db
    .query("notifications")
    .withIndex("by_org_created", (q) =>
      q.eq("organizationId", args.organizationId),
    )
    .take(limit + 1);
  const truncated = rows.length > limit;
  const sample = truncated ? rows.slice(0, limit) : rows;
  const counts: Record<NotificationStatus, number> = {
    pending: 0,
    sent: 0,
    deadLetter: 0,
    cancelled: 0,
  };
  for (const row of sample) {
    counts[row.status]++;
  }
  return { counts, total: sample.length, truncated };
}

/** Arguments for the caller's own notification list DTO query. */
export interface ListMyNotificationsForOrgArgs {
  organizationId: Id<"organizations">;
  recipientProfileId: Id<"userProfile">;
  limit?: number;
}

/** Self notification row DTO (privacy-minimal: no error/payload/aggregate). */
export interface MyNotificationListEntry {
  _id: Id<"notifications">;
  channel: Doc<"notifications">["channel"];
  templateKey: string;
  eventType: string;
  subject: string;
  body: string;
  status: NotificationStatus;
  fireAt: number;
  sentAt: number | null;
}

/**
 * List a recipient's own notifications in one organization newest-first,
 * capped by validated `limit` (default 50, max 100), returning the
 * privacy-minimal self DTO projection.
 */
export async function listMyNotificationsForOrg(
  ctx: ReadDbCtx,
  args: ListMyNotificationsForOrgArgs,
): Promise<MyNotificationListEntry[]> {
  const limit = resolveScanLimit(args.limit, 100, { defaultLimit: 50 });
  const rows = await ctx.db
    .query("notifications")
    .withIndex("by_org_recipient", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("recipientProfileId", args.recipientProfileId),
    )
    .order("desc")
    .take(limit);
  return rows.map((row) => ({
    _id: row._id,
    channel: row.channel,
    templateKey: row.templateKey,
    eventType: row.eventType,
    subject: row.subject,
    body: row.body,
    status: row.status,
    fireAt: row.fireAt,
    sentAt: row.sentAt ?? null,
  }));
}

/** Arguments for the staff notification-delivery list DTO query. */
export interface ListNotificationDeliveriesForOrgArgs {
  organizationId: Id<"organizations">;
  notificationId: Id<"notifications">;
}

/** Staff notification-delivery row DTO including provider status fields. */
export interface NotificationDeliveryListEntry {
  attempt: number;
  provider: string;
  status: Doc<"notificationDeliveries">["status"];
  error: string | null;
  providerMessageId: string | null;
  providerStatus: string | null;
  providerStatusUpdatedAt: number | null;
  createdAt: number;
}

/**
 * List delivery attempts for a notification scoped to an organization,
 * oldest-first capped at 200, throwing "Notification not found in this
 * organization" when the notification is missing or belongs to another org.
 * Returns the staff-only DTO including provider message/status fields.
 */
export async function listNotificationDeliveriesForOrg(
  ctx: ReadDbCtx,
  args: ListNotificationDeliveriesForOrgArgs,
): Promise<NotificationDeliveryListEntry[]> {
  const notification = await ctx.db.get("notifications", args.notificationId);
  if (!notification || notification.organizationId !== args.organizationId) {
    throw new ConvexError("Notification not found in this organization");
  }
  const rows = await ctx.db
    .query("notificationDeliveries")
    .withIndex("by_notification", (q) =>
      q.eq("notificationId", notification._id),
    )
    .order("asc")
    .take(200);
  return rows.map((row) => ({
    attempt: row.attempt,
    provider: row.provider,
    status: row.status,
    error: boundNullableError(row.error),
    providerMessageId: row.providerMessageId ?? null,
    providerStatus: row.providerStatus ?? null,
    providerStatusUpdatedAt: row.providerStatusUpdatedAt ?? null,
    createdAt: row._creationTime,
  }));
}

/** Arguments for reconciling one notification delivery's provider status. */
export interface ReconcileNotificationDeliveryStatusArgs {
  deliveryId: Id<"notificationDeliveries">;
  now?: number;
}

/** Result of reading/reconciling one delivery against the provider adapter. */
export interface ReconcileNotificationDeliveryStatusResult {
  deliveryId: Id<"notificationDeliveries">;
  notificationId: Id<"notifications">;
  providerMessageId: string;
  providerStatus: NormalizedProviderEmailStatus;
  providerStatusUpdatedAt: number | null;
  updated: boolean;
  terminal: boolean;
}

function providerStatusAuditAction(
  status: NormalizedProviderEmailStatus,
): string | undefined {
  switch (status) {
    case "failed":
      return "notification.emailFailed";
    case "bounced":
      return "notification.emailBounced";
    case "complained":
      return "notification.emailComplained";
    case "waiting":
    case "queued":
    case "sent":
    case "delivery_delayed":
    case "delivered":
    case "cancelled":
      return undefined;
  }
}

function providerFailureMessage(status: ProviderEmailStatus): string | null {
  if (status.status === "bounced") return "Email bounced";
  if (status.status === "failed") {
    const reason = status.errorMessage?.trim() ?? "";
    return boundProviderError(redactProviderError(reason || "Email failed"));
  }
  return null;
}

async function applyReconciledProviderStatus(
  ctx: WriteDbCtx,
  delivery: Doc<"notificationDeliveries">,
  providerMessageId: string,
  status: ProviderEmailStatus,
  shouldUpdate: boolean,
  now: number,
): Promise<ReconcileNotificationDeliveryStatusResult> {
  if (shouldUpdate) {
    const failure = providerFailureMessage(status);
    // An advancing outcome resets the miss counter: terminal statuses are
    // done (parked), non-terminal progress is rechecked in 7 days.
    const aging = {
      providerReconcileMisses: 0,
      providerReconcileDone: status.terminal,
      nextProviderReconcileAt: status.terminal
        ? PROVIDER_RECONCILE_PARKED_AT
        : Math.min(
            now + PROVIDER_RECONCILE_ADVANCED_DELAY_MS,
            PROVIDER_RECONCILE_PARKED_AT,
          ),
    };
    if (failure !== null) {
      await ctx.db.patch("notificationDeliveries", delivery._id, {
        status: "failed",
        error: failure,
        providerStatus: status.status,
        providerStatusUpdatedAt: now,
        ...aging,
      });
    } else {
      await ctx.db.patch("notificationDeliveries", delivery._id, {
        providerStatus: status.status,
        providerStatusUpdatedAt: now,
        ...aging,
      });
    }
    const auditAction = providerStatusAuditAction(status.status);
    if (auditAction !== undefined) {
      await writeAudit(ctx, {
        organizationId: delivery.organizationId,
        action: auditAction,
        targetType: "notificationDelivery",
        targetId: String(delivery._id),
        details: `providerStatus=${status.status}`,
      });
    }
  } else if (!hasTerminalProviderStatus(delivery.providerStatus)) {
    // Equal/lower-rank provider status: a miss. Back off (and eventually
    // mark done) instead of leaving the row due on every daily sweep.
    await recordProviderReconcileMiss(ctx, delivery, now);
  }
  return {
    deliveryId: delivery._id,
    notificationId: delivery.notificationId,
    providerMessageId,
    providerStatus: status.status,
    providerStatusUpdatedAt: shouldUpdate
      ? now
      : (delivery.providerStatusUpdatedAt ?? null),
    updated: shouldUpdate,
    terminal: status.terminal,
  };
}

/**
 * Reconcile one notification delivery's stored provider status against the
 * provider adapter's statusReader using the monotonic rank rules (terminal
 * statuses are never regressed). Provider failure/cancel normalization mirrors
 * the webhook handler: bounced/failed mark the delivery failed with a bounded
 * PII-free error, and failed/bounced/complained transitions write an audit row.
 * Advancing outcomes reset the reconciliation miss counter; no-record,
 * equal/non-advancing, and erroring outcomes (rethrown after recording)
 * increment it with capped backoff until the row is marked done. Returns
 * null when the delivery is missing, not a Resend delivery, has no
 * providerMessageId, or the provider has no record. Used by the bounded
 * provider-status reconciliation sweep and the notify daily cron.
 */
export async function reconcileNotificationDeliveryProviderStatus(
  ctx: WriteDbCtx,
  args: ReconcileNotificationDeliveryStatusArgs,
  options: QueueProviderOptions = {},
): Promise<ReconcileNotificationDeliveryStatusResult | null> {
  const now = assertEpochMs(args.now ?? Date.now());
  const delivery = await ctx.db.get("notificationDeliveries", args.deliveryId);
  if (!delivery) return null;
  return await reconcileDeliveryWithProvider(
    ctx,
    delivery,
    resolveResendAdapter(ctx, options),
    now,
  );
}

/**
 * Reconcile every Resend delivery attempt for one notification (oldest-first,
 * bounded to 200 rows), reading provider truth via the adapter statusReader
 * and applying the same monotonic/audit rules as the single-delivery hook.
 * Returns one result per delivery where the provider had a record. Used by the
 * bounded provider-status reconciliation sweep and the notify daily cron.
 */
export async function reconcileNotificationProviderStatuses(
  ctx: WriteDbCtx,
  args: {
    notificationId: Id<"notifications">;
    now?: number;
  },
  options: QueueProviderOptions = {},
): Promise<ReconcileNotificationDeliveryStatusResult[]> {
  const now = assertEpochMs(args.now ?? Date.now());
  const rows = await ctx.db
    .query("notificationDeliveries")
    .withIndex("by_notification", (q) =>
      q.eq("notificationId", args.notificationId),
    )
    .order("asc")
    .take(200);
  const adapter = resolveResendAdapter(ctx, options);
  const results: ReconcileNotificationDeliveryStatusResult[] = [];
  for (const row of rows) {
    const result = await reconcileDeliveryWithProvider(ctx, row, adapter, now);
    if (result !== null) results.push(result);
  }
  return results;
}

/** Arguments for one bounded provider-status reconciliation sweep page. */
export interface ReconcileProviderNotificationStatusesArgs {
  /** Deterministic epoch-ms timestamp recorded on updated deliveries. */
  now?: number;
  /** Maximum delivery rows scanned in this page (default 50, max 200). */
  limit?: number;
  /** Continuation cursor from a previous sweep page. */
  cursor?: string | null;
}

/** Bounded result of one provider-status reconciliation sweep page. */
export interface ReconcileProviderNotificationStatusesResult {
  notificationsScanned: number;
  checked: number;
  updated: number;
  errors: number;
  truncated: boolean;
  hasMore: boolean;
  nextCursor: string | null;
}

function isProviderReconciliationCandidate(
  delivery: Doc<"notificationDeliveries">,
  now: number,
): boolean {
  if (delivery.provider !== EMAIL_PROVIDER) return false;
  if (
    delivery.providerMessageId === undefined ||
    delivery.providerMessageId.length === 0
  ) {
    return false;
  }
  if (delivery.providerReconcileDone === true) return false;
  if (hasTerminalProviderStatus(delivery.providerStatus)) return false;
  // Legacy rows (undefined nextProviderReconcileAt) are treated as due.
  if (
    delivery.nextProviderReconcileAt !== undefined &&
    delivery.nextProviderReconcileAt > now
  ) {
    return false;
  }
  return true;
}

/**
 * Rows that can never become reconciliation candidates (non-Resend provider,
 * no providerMessageId, already done, or terminal stored providerStatus).
 * The sweep parks these on encounter so historical ineligible rows do not
 * permanently occupy the head of the due index on every daily sweep.
 */
function isPermanentlyIneligibleForReconciliation(
  delivery: Doc<"notificationDeliveries">,
): boolean {
  return (
    delivery.provider !== EMAIL_PROVIDER ||
    delivery.providerMessageId === undefined ||
    delivery.providerMessageId.length === 0 ||
    delivery.providerReconcileDone === true ||
    hasTerminalProviderStatus(delivery.providerStatus)
  );
}

async function parkProviderReconciliationRow(
  ctx: WriteDbCtx,
  delivery: Doc<"notificationDeliveries">,
): Promise<void> {
  if (
    delivery.providerReconcileDone === true &&
    delivery.nextProviderReconcileAt === PROVIDER_RECONCILE_PARKED_AT
  ) {
    return;
  }
  await ctx.db.patch("notificationDeliveries", delivery._id, {
    providerReconcileDone: true,
    nextProviderReconcileAt: PROVIDER_RECONCILE_PARKED_AT,
  });
}

/**
 * Bounded, delivery-centric provider-status reconciliation sweep.
 * Paginates `notificationDeliveries` via `by_next_provider_reconcile`
 * (`nextProviderReconcileAt <= now`, oldest due first; legacy undefined
 * values sort first and are treated as due) with cursor pagination
 * (`limit` delivery rows per page, default 50/max 200), so fresh rows are
 * never starved behind aged rows whose next-check was backed off into the
 * future or that are done/parked. `notificationsScanned` is the number of
 * distinct notifications among the scanned delivery rows. Only Resend
 * deliveries with a non-empty providerMessageId, non-done/non-terminal
 * state, a due next-check, and a still-`sent` parent notification are
 * candidates (terminal bounced/failed/cancelled rows are never regressed);
 * permanently ineligible scanned rows are parked done. Outcomes age each
 * row (see `recordProviderReconcileMiss`): advancing statuses reset misses
 * and recheck in 7 days (terminal advances are done), while no-record,
 * equal/non-advancing, and erroring outcomes back off 1d/7d/30d and mark
 * the row done after 3 misses or when the delivery is over 90 days old, so
 * the daily sweep never polls the same historical row forever. Provider
 * errors are recorded (bounded/redacted audit on first failure or the done
 * transition only) before rethrowing, and the per-delivery try/catch keeps
 * one failure from aborting the page. Truncated pages write a
 * `notification.providerReconcileTruncated` audit. Returns explicit
 * `checked`/`updated`/`errors`/`truncated`/`hasMore`/`nextCursor` counters
 * for cron continuation.
 */
export async function reconcileProviderNotificationStatuses(
  ctx: WriteDbCtx,
  args: ReconcileProviderNotificationStatusesArgs = {},
  options: QueueProviderOptions = {},
): Promise<ReconcileProviderNotificationStatusesResult> {
  const limit = resolveScanLimit(
    args.limit,
    MAX_PROVIDER_RECONCILIATION_LIMIT,
    { defaultLimit: DEFAULT_PROVIDER_RECONCILIATION_LIMIT },
  );
  const now = assertEpochMs(args.now ?? Date.now());
  const page = await ctx.db
    .query("notificationDeliveries")
    .withIndex("by_next_provider_reconcile", (q) =>
      q.lte("nextProviderReconcileAt", now),
    )
    .order("asc")
    .paginate({ numItems: limit, cursor: args.cursor ?? null });
  const notificationsScanned = new Set(
    page.page.map((delivery) => delivery.notificationId),
  ).size;
  let checked = 0;
  let updated = 0;
  let errors = 0;
  for (const delivery of page.page) {
    if (isPermanentlyIneligibleForReconciliation(delivery)) {
      await parkProviderReconciliationRow(ctx, delivery);
      continue;
    }
    if (!isProviderReconciliationCandidate(delivery, now)) continue;
    const notification = await ctx.db.get(
      "notifications",
      delivery.notificationId,
    );
    if (!notification) {
      await parkProviderReconciliationRow(ctx, delivery);
      continue;
    }
    if (notification.status !== "sent") {
      // Parent notification is not sent (e.g. pending/cancelled/deadLetter):
      // cannot reconcile against provider truth yet. Age/backoff the delivery
      // like any other non-advancing outcome so it cannot occupy the head of
      // the due index and starve valid pending reconciliations.
      await recordProviderReconcileMiss(ctx, delivery, now);
      continue;
    }
    checked++;
    try {
      const result = await reconcileNotificationDeliveryProviderStatus(
        ctx,
        { deliveryId: delivery._id, now },
        options,
      );
      if (result?.updated) updated++;
    } catch {
      // The core hook already recorded the miss/backoff (and any bounded
      // first-failure/done-transition audit) before rethrowing; do not
      // write a fresh failure audit for the same row on every sweep.
      errors++;
    }
  }
  const hasMore = !page.isDone;
  const nextCursor = hasMore ? page.continueCursor : null;
  if (hasMore) {
    await writeAudit(ctx, {
      action: "notification.providerReconcileTruncated",
      targetType: "notificationBatch",
      targetId: "providerStatuses",
      details: `notificationsScanned=${notificationsScanned} checked=${checked} updated=${updated} errors=${errors} truncated=true`,
    });
  }
  return {
    notificationsScanned,
    checked,
    updated,
    errors,
    truncated: hasMore,
    hasMore,
    nextCursor,
  };
}

/** O(1) due probe used by the hourly recovery sweep (single-row index peek). */
export async function hasDueNotifications(
  ctx: ReadDbCtx,
  now: number,
): Promise<boolean> {
  assertEpochMs(now, "now");
  const rows = await ctx.db
    .query("notifications")
    .withIndex("by_status_next", (q) =>
      q.eq("status", "pending").lte("nextAttemptAt", now),
    )
    .take(1);
  return rows.length > 0;
}
