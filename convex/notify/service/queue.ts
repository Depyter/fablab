// Notify queue service: notifications + notificationDeliveries ownership.
import { ConvexError } from "convex/values";
import {
  idempotencyKey as buildSharedIdempotencyKey,
  retryBackoffSeconds,
} from "../../../shared/notifications";
import { MS_PER_DAY } from "../../../shared/primitives";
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
import {
  isPermanentProviderError,
  sanitizeProviderErrorMessage,
} from "../../lib/providers/errors";
import {
  createResendComponentAdapter,
  normalizeProviderEmailStatus,
  type ProviderEmailStatus,
  RESEND_TERMINAL_PROVIDER_STATUSES,
  shouldAdvanceProviderStatus,
} from "../../lib/providers/resend";
import {
  clampScheduledTimestamp,
  resolveFutureScheduleTime,
  resolveSafeWakeAt,
} from "../../lib/scheduling";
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
import {
  AGGREGATE_CANCEL_PAGE_SIZE,
  assertCancelReason,
  cancelBoundedAggregateRows,
  runAggregateCancellation,
} from "./aggregateCancellation";
import { getPreferencesFor } from "./preferences";
import {
  applyProviderStatusUpdate,
  MAX_PROVIDER_ERROR_LENGTH,
  providerFailureMessage,
} from "./providerStatus";
import { getNotificationSettingsForOrg } from "./settings";
import { type NotificationChannel, resolveTemplate } from "./templates";

export {
  assertCancelReason,
  buildNotificationEmailHtml,
  clampScheduledTimestamp,
  normalizeRecipientEmail,
  resolveFutureScheduleTime,
  resolveSafeWakeAt,
};

const MAX_DELIVERY_ATTEMPTS = 5;
const EMAIL_PROVIDER = "resend";
const INAPP_PROVIDER = "inApp";
const NOTIFICATION_FROM = "Iskolab <notifications@fablab.harleyvan.com>";
const MAX_IDEMPOTENCY_KEY_LENGTH = 200;
const DEFAULT_NOTIFICATION_FAILURE_SCAN_LIMIT = 100;
const MAX_NOTIFICATION_FAILURE_SCAN_LIMIT = 200;
const DEFAULT_NOTIFICATION_FAILURE_RECENT_LIMIT = 5;
const DEFAULT_NOTIFICATION_STATUS_SCAN_LIMIT = 2000;
export const MAX_NOTIFICATION_STATUS_SCAN_ROWS = 2000;
const DEFAULT_PROVIDER_RECONCILIATION_LIMIT = 50;
const MAX_PROVIDER_RECONCILIATION_LIMIT = 200;
const PROVIDER_RECONCILE_DAY_MS = MS_PER_DAY;
const PROVIDER_RECONCILE_MAX_MISSES = 3;
const PROVIDER_RECONCILE_MAX_AGE_MS = 90 * PROVIDER_RECONCILE_DAY_MS;
const PROVIDER_RECONCILE_ADVANCED_DELAY_MS = 7 * PROVIDER_RECONCILE_DAY_MS;
/** Done rows park here so the due-range index skips them forever. */
const PROVIDER_RECONCILE_PARKED_AT = Number.MAX_SAFE_INTEGER;
const TERMINAL_PROVIDER_STATUS_SET: ReadonlySet<string> = new Set(
  RESEND_TERMINAL_PROVIDER_STATUSES,
);
const MAX_PENDING_AGGREGATE_CANCEL_LIMIT = 500;
const CONTINUATION_DELAY_MS = 1_000;
const QUIET_RECOMPUTE_PAGE_SIZE = 100;
const QUIET_RECOMPUTE_MAX_BATCHES = 20;

type PayloadValue = string | number | boolean;
export type NotificationPayload = Record<string, PayloadValue>;
type ResendComponentAdapter = ReturnType<typeof createResendComponentAdapter>;
type QueueProviderOptions = { resend?: ResendComponentAdapter };

type NotificationStatus = Doc<"notifications">["status"];
type WriteDbCtx = {
  db: MutationCtx["db"];
  scheduler?: MutationCtx["scheduler"];
};
type ReadDbCtx = { db: QueryCtx["db"] };
type FullMutationCtx = WriteDbCtx & MutationCtx;

function readRequestedFireAt(row: {
  fireAt: number;
  requestedFireAt?: number;
}): number {
  const value = row.requestedFireAt;
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    Math.abs(value) <= MAX_DATE_MS
    ? value
    : row.fireAt;
}

function boundProviderError(message: string): string {
  return truncateUtf16Safe(message, MAX_PROVIDER_ERROR_LENGTH);
}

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

function sanitizeProviderFailure(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return sanitizeProviderErrorMessage(message, {
    fallback,
    maxLength: MAX_PROVIDER_ERROR_LENGTH,
  });
}

function boundNullableError(error: string | null | undefined): string | null {
  return error == null ? null : boundProviderError(error);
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

export function deferPastQuietHours(
  ts: number,
  settings: {
    quietHoursEnabled: boolean;
    quietHoursStartMinute: number;
    quietHoursEndMinute: number;
  },
  timeZone: string,
): number {
  if (!settings.quietHoursEnabled) return ts;
  return applyQuietHoursZoned(ts, {
    startMinuteOfDay: settings.quietHoursStartMinute,
    endMinuteOfDay: settings.quietHoursEndMinute,
    timeZone,
  });
}

export async function quietDeferredAt(
  ctx: ReadDbCtx,
  organizationId: Id<"organizations">,
  ts: number,
): Promise<number> {
  const settings = await getNotificationSettingsForOrg(ctx, organizationId);
  if (!settings.quietHoursEnabled) return ts;
  const org = await getOrganizationById(ctx, organizationId);
  if (!org) throw new ConvexError("Organization not found");
  return deferPastQuietHours(ts, settings, org.timeZone);
}

async function scheduleDeliverWake(
  ctx: WriteDbCtx,
  now: number,
  at: number,
): Promise<void> {
  if (!ctx.scheduler) return;
  const wakeAt = resolveSafeWakeAt(now, at);
  if (wakeAt !== null) {
    await ctx.scheduler.runAt(
      wakeAt,
      internal.notify.queue.deliverDueNotifications,
      {},
    );
  }
}

export interface RenderedNotification {
  subject: string;
  body: string;
  fireAt: number;
  requestedFireAt: number;
}

export async function renderNotificationContent(
  ctx: ReadDbCtx,
  args: {
    organizationId: Id<"organizations">;
    templateKey: string;
    channel: NotificationChannel;
    payload: NotificationPayload;
    now: number;
  },
): Promise<RenderedNotification> {
  const template = await resolveTemplate(
    ctx,
    args.organizationId,
    args.templateKey,
    args.channel,
  );
  const subject = renderNotificationSubject(
    template.subjectTemplate,
    args.payload,
  );
  const body = renderTemplate(template.bodyTemplate, args.payload);
  const fireAt = clampScheduledTimestamp(
    await quietDeferredAt(ctx, args.organizationId, args.now),
  );
  return { subject, body, fireAt, requestedFireAt: args.now };
}

export interface RecomputeQuietDeferredNotificationsForOrgResult {
  scanned: number;
  pulledEarlier: number;
  truncated: boolean;
  nextCursor?: string;
}

/** Recompute quiet-deferred pending rows after settings change (max 2000). */
export async function recomputeQuietDeferredNotificationsForOrg(
  ctx: WriteDbCtx,
  args: { organizationId: Id<"organizations">; cursor?: string },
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
      // Retry-backoff rows are never pulled earlier by quiet recompute.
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
    if (page.isDone) break;
    cursor = page.continueCursor;
    if (batch === QUIET_RECOMPUTE_MAX_BATCHES - 1) {
      truncated = true;
      nextCursor = page.continueCursor;
    }
  }
  if (earliestPulledAt !== null) {
    await scheduleDeliverWake(ctx, Date.now(), earliestPulledAt);
  }
  return {
    scanned,
    pulledEarlier,
    truncated,
    ...(truncated && nextCursor !== undefined ? { nextCursor } : {}),
  };
}

type AggregateArg = {
  organizationId: Id<"organizations">;
  aggregateType: string;
  aggregateId: string;
};
type CancelCtx = {
  db: MutationCtx["db"];
  scheduler?: Pick<MutationCtx["scheduler"], "runAfter">;
};

function notificationAggregatePage(
  ctx: { db: MutationCtx["db"] },
  args: AggregateArg,
  cursor: string | null,
) {
  return ctx.db
    .query("notifications")
    .withIndex("by_org_aggregate", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("aggregateType", args.aggregateType)
        .eq("aggregateId", args.aggregateId),
    )
    .paginate({ numItems: AGGREGATE_CANCEL_PAGE_SIZE, cursor });
}

async function runNotificationAggregateCancellation(
  ctx: CancelCtx,
  args: AggregateArg,
  reason: string,
  cursor?: string | null,
): Promise<number> {
  return await runAggregateCancellation({
    ctx,
    args,
    reason,
    cursor,
    fetchPage: (pageCursor) => notificationAggregatePage(ctx, args, pageCursor),
    shouldCancel: (row) => row.status === "pending",
    cancelRow: async (row, lastError) => {
      await ctx.db.patch("notifications", row._id, {
        status: "cancelled",
        lastError,
      });
    },
    auditAction: "notifications.cancelledForAggregate",
    auditTargetType: "notificationBatch",
    scheduleContinuation: async (nextCursor) => {
      if (!ctx.scheduler) return;
      await ctx.scheduler.runAfter(
        0,
        internal.notify.queue.cancelNotificationsForAggregateBatch,
        {
          organizationId: args.organizationId,
          aggregateType: args.aggregateType,
          aggregateId: args.aggregateId,
          reason,
          cursor: nextCursor,
        },
      );
    },
  });
}

export async function cancelNotificationsForAggregate(
  ctx: CancelCtx,
  args: AggregateArg & { reason?: string },
  options?: { reason?: string },
): Promise<number> {
  const reason = options?.reason ?? args.reason ?? "Aggregate cancelled";
  return await runNotificationAggregateCancellation(ctx, args, reason);
}

export async function cancelNotificationsForAggregateBatch(
  ctx: {
    db: MutationCtx["db"];
    scheduler: Pick<MutationCtx["scheduler"], "runAfter">;
  },
  args: AggregateArg & { reason: string; cursor?: string | null },
) {
  const cancelled = await runNotificationAggregateCancellation(
    ctx,
    args,
    args.reason,
    args.cursor ?? null,
  );
  return { cancelled };
}

/** Cap-bounded (500) collect-then-cancel of pending rows; never continues. */
export async function cancelPendingNotificationsForAggregate(
  ctx: WriteDbCtx,
  args: AggregateArg & {
    reason: string;
    templateKeys?: ReadonlyArray<string>;
    limit?: number;
  },
) {
  const limit = resolveScanLimit(
    args.limit,
    MAX_PENDING_AGGREGATE_CANCEL_LIMIT,
    { defaultLimit: MAX_PENDING_AGGREGATE_CANCEL_LIMIT },
  );
  const reason = assertCancelReason(args.reason);
  const templateFilter = normalizeTemplateFilter(args.templateKeys);
  return await cancelBoundedAggregateRows({
    ctx,
    args,
    reason,
    limit,
    overflowMessage: `Too many notifications for aggregate cancellation (max ${limit})`,
    fetchPage: (cursor) => notificationAggregatePage(ctx, args, cursor),
    shouldCancel: (row) =>
      row.status === "pending" &&
      (templateFilter === null || templateFilter.has(row.templateKey)),
    cancelRow: async (row, lastError) => {
      await ctx.db.patch("notifications", row._id, {
        status: "cancelled",
        lastError,
      });
    },
    auditAction: "notifications.cancelledForAggregate",
    auditTargetType: "notificationBatch",
  });
}

export async function enqueueNotification(
  ctx: WriteDbCtx,
  input: {
    organizationId: Id<"organizations">;
    recipientProfileId: Id<"userProfile">;
    channel: NotificationChannel;
    templateKey: string;
    eventType: string;
    aggregateType?: string;
    aggregateId?: string;
    payload: NotificationPayload;
    idempotencyKey: string;
    now?: number;
    /** `fireAt` is the effective quiet-deferred schedule. */
    preRendered?: {
      subject: string;
      body: string;
      fireAt: number;
      requestedFireAt?: number;
    };
    skipSchedule?: boolean;
  },
) {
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
    const rendered = await renderNotificationContent(ctx, {
      organizationId: input.organizationId,
      templateKey: input.templateKey,
      channel: input.channel,
      payload: input.payload,
      now,
    });
    subject = rendered.subject;
    body = rendered.body;
    requestedFireAt = rendered.requestedFireAt;
    fireAt = rendered.fireAt;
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
  if (!input.skipSchedule) {
    await scheduleDeliverWake(ctx, now, fireAt);
  }
  return { notificationId, deduplicated: false };
}

type DeliveryOutcome =
  "sent" | "retried" | "deadLettered" | "cancelled" | "deferred";
type DeliveryCounts = Record<DeliveryOutcome, number>;

function emptyDeliveryCounts(): DeliveryCounts {
  return { sent: 0, retried: 0, deadLettered: 0, cancelled: 0, deferred: 0 };
}

function isFullMutationCtx(ctx: WriteDbCtx): ctx is FullMutationCtx {
  return "scheduler" in ctx && ctx.scheduler !== undefined;
}

function resolveResendAdapter(
  ctx: WriteDbCtx,
  options: QueueProviderOptions,
): ResendComponentAdapter {
  if (options.resend !== undefined) return options.resend;
  if (!isFullMutationCtx(ctx)) {
    throw new ConvexError("Resend delivery requires a mutation context");
  }
  return createResendComponentAdapter(createResendClient(), ctx);
}

function hasTerminalProviderStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL_PROVIDER_STATUS_SET.has(status);
}

/** 1d, 7d, then 30d after the `misses`-th non-advancing outcome. */
function providerReconcileMissBackoffMs(misses: number): number {
  if (misses <= 1) return PROVIDER_RECONCILE_DAY_MS;
  if (misses === 2) return 7 * PROVIDER_RECONCILE_DAY_MS;
  return 30 * PROVIDER_RECONCILE_DAY_MS;
}

/** Increment misses (1d/7d/30d backoff); done at 3 misses or 90 days. */
async function recordProviderReconcileMiss(
  ctx: WriteDbCtx,
  delivery: Doc<"notificationDeliveries">,
  now: number,
  failureAuditDetails?: string,
): Promise<void> {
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
}

async function reconcileDeliveryWithProvider(
  ctx: WriteDbCtx,
  delivery: Doc<"notificationDeliveries">,
  adapter: ResendComponentAdapter,
  now: number,
) {
  if (
    isPermanentlyIneligibleForReconciliation(delivery) ||
    delivery.providerMessageId === undefined
  ) {
    return null;
  }
  const providerMessageId = delivery.providerMessageId;
  let rawStatus: unknown;
  try {
    rawStatus = await adapter.statusReader.status(providerMessageId);
  } catch (error) {
    await recordProviderReconcileMiss(
      ctx,
      delivery,
      now,
      `providerStatus reconciliation failed: ${sanitizeProviderFailure(error, "Provider reconciliation failed")}`,
    );
    throw error;
  }
  const providerStatus = normalizeProviderEmailStatus(
    providerMessageId,
    rawStatus,
  );
  if (providerStatus === null) {
    await recordProviderReconcileMiss(ctx, delivery, now);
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

async function evaluateNotificationDelivery(
  ctx: ReadDbCtx,
  notification: Doc<"notifications">,
  now: number,
) {
  const recipient = await getProfileById(ctx, notification.recipientProfileId);
  const org = await getOrganizationById(ctx, notification.organizationId);
  const activeMember = await hasActiveOrgMembership(
    ctx,
    notification.organizationId,
    notification.recipientProfileId,
  );
  const cancel = (cancelReason: string, organizationCancellation: boolean) => ({
    recipient,
    cancelReason,
    organizationCancellation,
  });
  if (!org) return cancel("Organization not found", true);
  if (org.status !== "active") return cancel("Organization archived", true);
  if (!recipient) return cancel("Recipient profile not found", false);
  if (isProfileSuspendedProfile(recipient, now)) {
    return cancel("Recipient account is suspended", false);
  }
  if (!activeMember) {
    return cancel(
      "Recipient is not an active member of this organization",
      false,
    );
  }
  return { recipient, cancelReason: null, organizationCancellation: false };
}

async function cancelNotification(
  ctx: WriteDbCtx,
  notification: Doc<"notifications">,
  now: number,
  reason: string,
  audit?: { action: string; details: string },
): Promise<void> {
  await ctx.db.patch("notifications", notification._id, {
    status: "cancelled",
    nextAttemptAt: now,
    lastError: reason,
  });
  if (audit !== undefined) {
    await writeAudit(ctx, {
      organizationId: notification.organizationId,
      action: audit.action,
      targetType: "notification",
      targetId: notification._id,
      details: audit.details,
    });
  }
}

async function deadLetterNotification(
  ctx: WriteDbCtx,
  notification: Doc<"notifications">,
  attemptNumber: number,
  failure: string,
  now: number,
): Promise<void> {
  await ctx.db.patch("notifications", notification._id, {
    status: "deadLetter",
    attempts: attemptNumber,
    nextAttemptAt: now,
    lastError: boundProviderError(
      `dead-lettered after ${attemptNumber} attempts: ${failure}`,
    ),
  });
}

/** Quiet hours rechecked at send time defer instead of sending. */
async function deferForQuietHours(
  ctx: WriteDbCtx,
  notification: Doc<"notifications">,
  now: number,
  attemptNumber: number,
) {
  let deferredTo: number;
  try {
    deferredTo = await quietDeferredAt(ctx, notification.organizationId, now);
  } catch (error) {
    await deadLetterNotification(
      ctx,
      notification,
      attemptNumber,
      sanitizeProviderFailure(error, "Delivery failed"),
      now,
    );
    return { status: "deadLettered" as const };
  }
  if (deferredTo <= now) return { status: "proceed" };
  const deferredTarget = resolveFutureScheduleTime(now, deferredTo);
  if (deferredTarget === null) {
    await deadLetterNotification(
      ctx,
      notification,
      attemptNumber,
      "Quiet-hours deferral exceeds maximum Date range",
      now,
    );
    return { status: "deadLettered" };
  }
  await ctx.db.patch("notifications", notification._id, {
    nextAttemptAt: deferredTarget,
  });
  return { status: "deferred" as const, nextWakeAt: deferredTarget };
}

async function attemptEmailDelivery(
  ctx: WriteDbCtx,
  notification: Doc<"notifications">,
  recipient: Doc<"userProfile"> | null,
  options: QueueProviderOptions,
) {
  if (notification.channel !== "email") {
    return { error: null, permanentFailure: false };
  }
  if (!recipient) {
    return { error: "Recipient profile not found", permanentFailure: true };
  }
  if (!recipient.email.trim()) {
    return { error: "Recipient email is missing", permanentFailure: true };
  }
  const toEmail = normalizeRecipientEmail(recipient.email);
  if (toEmail === null) {
    return { error: "Recipient email is invalid", permanentFailure: true };
  }
  // Resolve the adapter only for email so narrow `{ db }` contexts still work.
  const resendAdapter = resolveResendAdapter(ctx, options);
  try {
    const providerMessageId = await sendValidatedResendMessage(
      resendAdapter.sender,
      {
        from: NOTIFICATION_FROM,
        to: toEmail,
        subject: notification.subject,
        html: buildNotificationEmailHtml(notification.body),
        text: unescapeHtml(notification.body),
        idempotencyKey: buildResendProviderIdempotencyKey({
          organizationId: notification.organizationId,
          notificationId: notification._id,
          idempotencyKey: notification.idempotencyKey,
        }),
      },
    );
    return { error: null, permanentFailure: false, providerMessageId };
  } catch (error) {
    return {
      error: sanitizeProviderFailure(error, "Delivery failed"),
      permanentFailure: isPermanentProviderError(error),
    };
  }
}

async function processDueNotification(
  ctx: WriteDbCtx,
  notification: Doc<"notifications">,
  now: number,
  options: QueueProviderOptions,
): Promise<{ outcome: DeliveryOutcome; nextWakeAt?: number }> {
  const attemptNumber = notification.attempts + 1;
  const evaluated = await evaluateNotificationDelivery(ctx, notification, now);
  if (evaluated.cancelReason !== null) {
    await cancelNotification(
      ctx,
      notification,
      now,
      evaluated.cancelReason,
      evaluated.organizationCancellation
        ? {
            action: "notification.cancelledOrganization",
            details: evaluated.cancelReason,
          }
        : undefined,
    );
    return { outcome: "cancelled" };
  }

  // Opt-out cancels before quiet-hours deferral so opted-out rows terminate.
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
    await cancelNotification(ctx, notification, now, "Recipient opted out", {
      action: "notification.cancelledOptOut",
      details: `${notification.templateKey} (${notification.eventType})`,
    });
    return { outcome: "cancelled" };
  }

  // Quiet hours may have changed since enqueue; defer instead of sending.
  const quiet = await deferForQuietHours(ctx, notification, now, attemptNumber);
  if (quiet.status === "deadLettered") return { outcome: "deadLettered" };
  if (quiet.status === "deferred") {
    return { outcome: "deferred", nextWakeAt: quiet.nextWakeAt };
  }

  const provider =
    notification.channel === "email" ? EMAIL_PROVIDER : INAPP_PROVIDER;
  const attempt = await attemptEmailDelivery(
    ctx,
    notification,
    evaluated.recipient,
    options,
  );
  if (attempt.error === null) {
    await ctx.db.insert("notificationDeliveries", {
      organizationId: notification.organizationId,
      notificationId: notification._id,
      attempt: attemptNumber,
      provider,
      status: "sent",
      ...(attempt.providerMessageId !== undefined
        ? { providerMessageId: attempt.providerMessageId }
        : {}),
    });
    await ctx.db.patch("notifications", notification._id, {
      status: "sent",
      attempts: attemptNumber,
      sentAt: now,
      nextAttemptAt: now,
      lastError: undefined,
    });
    return { outcome: "sent" };
  }

  const failure = boundProviderError(attempt.error);
  await ctx.db.insert("notificationDeliveries", {
    organizationId: notification.organizationId,
    notificationId: notification._id,
    attempt: attemptNumber,
    provider,
    status: "failed",
    error: failure,
  });
  if (attempt.permanentFailure || attemptNumber >= MAX_DELIVERY_ATTEMPTS) {
    await deadLetterNotification(
      ctx,
      notification,
      attemptNumber,
      failure,
      now,
    );
    return { outcome: "deadLettered" };
  }
  const backoffMs = retryBackoffSeconds(notification.attempts) * 1000;
  const nextAttemptAt = resolveFutureScheduleTime(now, now + backoffMs);
  if (nextAttemptAt === null) {
    await deadLetterNotification(
      ctx,
      notification,
      attemptNumber,
      failure,
      now,
    );
    return { outcome: "deadLettered" };
  }
  await ctx.db.patch("notifications", notification._id, {
    attempts: attemptNumber,
    nextAttemptAt,
    lastError: failure,
  });
  return { outcome: "retried", nextWakeAt: nextAttemptAt };
}

/** Process due pending notifications (default 50, max 200); audits per org. */
export async function deliverDueNotifications(
  ctx: WriteDbCtx,
  args: { limit?: number; now?: number } = {},
  options: QueueProviderOptions = {},
) {
  const limit = resolveScanLimit(args.limit, 200, { defaultLimit: 50 });
  const now = assertEpochMs(args.now ?? Date.now());
  const due = await ctx.db
    .query("notifications")
    .withIndex("by_status_next", (q) =>
      q.eq("status", "pending").lte("nextAttemptAt", now),
    )
    .order("asc")
    .take(limit);
  const totals = emptyDeliveryCounts();
  let nextWakeAt: number | null = null;
  const byOrg = new Map<Id<"organizations">, DeliveryCounts>();
  for (const notification of due) {
    const result = await processDueNotification(
      ctx,
      notification,
      now,
      options,
    );
    totals[result.outcome] += 1;
    const entry =
      byOrg.get(notification.organizationId) ?? emptyDeliveryCounts();
    entry[result.outcome] += 1;
    byOrg.set(notification.organizationId, entry);
    if (result.nextWakeAt !== undefined) {
      nextWakeAt =
        nextWakeAt === null
          ? result.nextWakeAt
          : Math.min(nextWakeAt, result.nextWakeAt);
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
    if (nextWakeAt !== null) {
      await scheduleDeliverWake(ctx, now, nextWakeAt);
    }
    if (due.length === limit) {
      await ctx.scheduler.runAfter(
        CONTINUATION_DELAY_MS,
        internal.notify.queue.deliverDueNotifications,
        {},
      );
    }
  }
  return { processed: due.length, ...totals };
}

export async function listNotificationsForOrg(
  ctx: ReadDbCtx,
  args: {
    organizationId: Id<"organizations">;
    status?: NotificationStatus;
    limit?: number;
  },
) {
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

/** Bounded dead-letter projection via `by_org_status` (limit + 1 lookahead). */
export async function listNotificationFailureProjectionForOrg(
  ctx: ReadDbCtx,
  args: {
    organizationId: Id<"organizations">;
    limit?: number;
    recentLimit?: number;
    now?: number;
  },
) {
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

export async function getNotificationStatusCountsForOrg(
  ctx: ReadDbCtx,
  args: { organizationId: Id<"organizations">; limit?: number },
) {
  const limit = resolveScanLimit(
    args.limit,
    MAX_NOTIFICATION_STATUS_SCAN_ROWS,
    { defaultLimit: DEFAULT_NOTIFICATION_STATUS_SCAN_LIMIT },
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
  for (const row of sample) counts[row.status]++;
  return { counts, total: sample.length, truncated };
}

export async function listMyNotificationsForOrg(
  ctx: ReadDbCtx,
  args: {
    organizationId: Id<"organizations">;
    recipientProfileId: Id<"userProfile">;
    limit?: number;
  },
) {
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

export async function listNotificationDeliveriesForOrg(
  ctx: ReadDbCtx,
  args: {
    organizationId: Id<"organizations">;
    notificationId: Id<"notifications">;
  },
) {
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

type ReconcileResult = NonNullable<
  Awaited<ReturnType<typeof reconcileDeliveryWithProvider>>
>;

async function applyReconciledProviderStatus(
  ctx: WriteDbCtx,
  delivery: Doc<"notificationDeliveries">,
  providerMessageId: string,
  status: ProviderEmailStatus,
  shouldUpdate: boolean,
  now: number,
) {
  if (shouldUpdate) {
    // Advancing resets misses; terminal parks done, progress rechecks in 7d.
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
    await applyProviderStatusUpdate(
      ctx,
      delivery,
      {
        providerStatus: status.status,
        providerStatusUpdatedAt: now,
        failure: providerFailureMessage(status),
      },
      aging,
    );
  } else {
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

export async function reconcileNotificationDeliveryProviderStatus(
  ctx: WriteDbCtx,
  args: { deliveryId: Id<"notificationDeliveries">; now?: number },
  options: QueueProviderOptions = {},
) {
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

export async function reconcileNotificationProviderStatuses(
  ctx: WriteDbCtx,
  args: { notificationId: Id<"notifications">; now?: number },
  options: QueueProviderOptions = {},
) {
  const now = assertEpochMs(args.now ?? Date.now());
  const rows = await ctx.db
    .query("notificationDeliveries")
    .withIndex("by_notification", (q) =>
      q.eq("notificationId", args.notificationId),
    )
    .order("asc")
    .take(200);
  const adapter = resolveResendAdapter(ctx, options);
  const results: ReconcileResult[] = [];
  for (const row of rows) {
    const result = await reconcileDeliveryWithProvider(ctx, row, adapter, now);
    if (result !== null) results.push(result);
  }
  return results;
}

/** Non-Resend, no providerMessageId, already done, or terminal status. */
function isPermanentlyIneligibleForReconciliation(
  delivery: Doc<"notificationDeliveries">,
): boolean {
  return (
    delivery.provider !== EMAIL_PROVIDER ||
    !delivery.providerMessageId ||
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

/** Bounded cursor sweep over due rows (default 50, max 200); parks done. */
export async function reconcileProviderNotificationStatuses(
  ctx: WriteDbCtx,
  args: { now?: number; limit?: number; cursor?: string | null } = {},
  options: QueueProviderOptions = {},
) {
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
    // Legacy rows (undefined nextProviderReconcileAt) are treated as due.
    if (
      delivery.nextProviderReconcileAt !== undefined &&
      delivery.nextProviderReconcileAt > now
    ) {
      continue;
    }
    const notification = await ctx.db.get(
      "notifications",
      delivery.notificationId,
    );
    if (!notification) {
      await parkProviderReconciliationRow(ctx, delivery);
      continue;
    }
    if (notification.status !== "sent") {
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
