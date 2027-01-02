// Notify queue service: notifications + notificationDeliveries ownership,
// direct Resend enqueue, and scheduler-driven deferred delivery.
import { ConvexError } from "convex/values";
import { idempotencyKey as buildSharedIdempotencyKey } from "../../../shared/notifications";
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
import { getResendConfig } from "../../lib/config";
import { assertEpochMs, resolveScanLimit } from "../../lib/invariants";
import { sanitizeProviderErrorMessage } from "../../lib/providers/errors";
import {
  cancelScheduledJob,
  clampScheduledTimestamp,
  resolveFutureScheduleTime,
} from "../../lib/scheduling";
import { truncateUtf16Safe } from "../../lib/text";
import { sendNotificationEmail } from "../resend";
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

export {
  buildNotificationEmailHtml,
  normalizeRecipientEmail,
} from "../templateData";

const NOTIFICATION_FROM = "Iskolab <notifications@fablab.harleyvan.com>";
const MAX_IDEMPOTENCY_KEY_LENGTH = 200;
const MAX_ERROR_LENGTH = 500;
const MAX_NOTIFICATION_FAILURE_SCAN_LIMIT = 200;
const DEFAULT_NOTIFICATION_FAILURE_SCAN_LIMIT = 100;
const DEFAULT_NOTIFICATION_FAILURE_RECENT_LIMIT = 5;
const MAX_NOTIFICATION_STATUS_SCAN_ROWS = 2000;
const DEFAULT_NOTIFICATION_STATUS_SCAN_LIMIT = 2000;
const MAX_PENDING_AGGREGATE_CANCEL_LIMIT = 500;
const AGGREGATE_CANCEL_PAGE_SIZE = 200;
const AGGREGATE_CANCEL_MAX_SCAN_PAGES = 5;
const MAX_CANCEL_REASON_LENGTH = 500;

type PayloadValue = string | number | boolean;
export type NotificationPayload = Record<string, PayloadValue>;
type NotificationStatus = Doc<"notifications">["status"];

export function assertCancelReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) throw new ConvexError("reason must not be empty");
  if (trimmed.length > MAX_CANCEL_REASON_LENGTH) {
    throw new ConvexError(
      `reason must be at most ${MAX_CANCEL_REASON_LENGTH} characters`,
    );
  }
  return trimmed;
}

export { clampScheduledTimestamp, resolveFutureScheduleTime };

function boundProviderError(message: string): string {
  return truncateUtf16Safe(message, MAX_ERROR_LENGTH);
}

function boundNullableError(error: string | null | undefined): string | null {
  return error == null ? null : boundProviderError(error);
}

export function sanitizeFailure(
  error: unknown,
  fallback = "Delivery failed",
): string {
  const config = getResendConfig();
  return sanitizeProviderErrorMessage(error, {
    fallback,
    maxLength: MAX_ERROR_LENGTH,
    extraSecrets: [config.apiKey, config.webhookSecret].filter(
      (secret): secret is string =>
        typeof secret === "string" && secret.length > 0,
    ),
  });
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
  ctx: { db: QueryCtx["db"] },
  organizationId: Id<"organizations">,
  ts: number,
): Promise<number> {
  const settings = await getNotificationSettingsForOrg(ctx, organizationId);
  if (!settings.quietHoursEnabled) return ts;
  const org = await getOrganizationById(ctx, organizationId);
  if (!org) throw new ConvexError("Organization not found");
  return deferPastQuietHours(ts, settings, org.timeZone);
}

export interface RenderedNotification {
  subject: string;
  body: string;
  fireAt: number;
  requestedFireAt: number;
}

export async function renderNotificationContent(
  ctx: { db: QueryCtx["db"] },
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

type EligibleResult =
  | {
      cancelReason: null;
      organizationCancellation: false;
      recipient: Doc<"userProfile">;
    }
  | {
      cancelReason: string;
      organizationCancellation: boolean;
      recipient: Doc<"userProfile"> | null;
    };

async function evaluateNotificationDelivery(
  ctx: { db: QueryCtx["db"] },
  notification: Pick<
    Doc<"notifications">,
    "organizationId" | "recipientProfileId"
  >,
  now: number,
): Promise<EligibleResult> {
  const recipient = await getProfileById(ctx, notification.recipientProfileId);
  const org = await getOrganizationById(ctx, notification.organizationId);
  const activeMember = await hasActiveOrgMembership(
    ctx,
    notification.organizationId,
    notification.recipientProfileId,
  );
  if (!org) {
    return {
      recipient,
      cancelReason: "Organization not found",
      organizationCancellation: true,
    };
  }
  if (org.status !== "active") {
    return {
      recipient,
      cancelReason: "Organization archived",
      organizationCancellation: true,
    };
  }
  if (!recipient) {
    return {
      recipient,
      cancelReason: "Recipient profile not found",
      organizationCancellation: false,
    };
  }
  if (isProfileSuspendedProfile(recipient, now)) {
    return {
      recipient,
      cancelReason: "Recipient account is suspended",
      organizationCancellation: false,
    };
  }
  if (!activeMember) {
    return {
      recipient,
      cancelReason: "Recipient is not an active member of this organization",
      organizationCancellation: false,
    };
  }
  return {
    recipient,
    cancelReason: null,
    organizationCancellation: false,
  };
}

async function cancelNotification(
  ctx: { db: MutationCtx["db"] },
  notification: Pick<
    Doc<"notifications">,
    "_id" | "organizationId" | "templateKey" | "eventType"
  >,
  now: number,
  reason: string,
  audit?: { action: string; details: string },
): Promise<void> {
  await ctx.db.patch("notifications", notification._id, {
    status: "cancelled",
    nextAttemptAt: now,
    lastError: reason,
    scheduledFunctionId: undefined,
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
  ctx: { db: MutationCtx["db"] },
  notification: Pick<Doc<"notifications">, "_id">,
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
    scheduledFunctionId: undefined,
  });
}

async function scheduleNotificationJob(
  ctx: MutationCtx,
  notificationId: Id<"notifications">,
  at: number,
  now: number,
  previousScheduledFunctionId?: Id<"_scheduled_functions">,
): Promise<boolean> {
  const target = clampScheduledTimestamp(Math.trunc(at));
  if (target <= now) return false;
  await cancelScheduledJob(ctx, previousScheduledFunctionId);
  const jobId = await ctx.scheduler.runAt(
    target,
    internal.notify.queue.sendScheduledNotification,
    { notificationId },
  );
  await ctx.db.patch("notifications", notificationId, {
    scheduledFunctionId: jobId,
    nextAttemptAt: target,
  });
  return true;
}

type DeliveryOutcome =
  "sent" | "deadLettered" | "cancelled" | "scheduled" | "deferred" | "skipped";

async function deliverPreparedNotification(
  ctx: MutationCtx,
  notification: Doc<"notifications">,
  recipient: Doc<"userProfile"> | null,
  now: number,
): Promise<"sent" | "deadLettered"> {
  const attemptNumber = notification.attempts + 1;
  if (notification.channel === "inApp") {
    await ctx.db.insert("notificationDeliveries", {
      organizationId: notification.organizationId,
      notificationId: notification._id,
      attempt: attemptNumber,
      provider: "inApp",
      status: "sent",
    });
    await ctx.db.patch("notifications", notification._id, {
      status: "sent",
      attempts: attemptNumber,
      sentAt: now,
      nextAttemptAt: now,
      lastError: undefined,
      scheduledFunctionId: undefined,
    });
    return "sent";
  }
  const failEmail = async (reason: string): Promise<"deadLettered"> => {
    const failure = boundProviderError(reason);
    await ctx.db.insert("notificationDeliveries", {
      organizationId: notification.organizationId,
      notificationId: notification._id,
      attempt: attemptNumber,
      provider: "resend",
      status: "failed",
      error: failure,
    });
    await deadLetterNotification(
      ctx,
      notification,
      attemptNumber,
      failure,
      now,
    );
    return "deadLettered";
  };
  if (!recipient) return await failEmail("Recipient profile not found");
  if (!recipient.email.trim())
    return await failEmail("Recipient email is missing");
  const toEmail = normalizeRecipientEmail(recipient.email);
  if (toEmail === null) return await failEmail("Recipient email is invalid");
  try {
    const providerMessageId = await sendNotificationEmail(ctx, {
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
    });
    await ctx.db.insert("notificationDeliveries", {
      organizationId: notification.organizationId,
      notificationId: notification._id,
      attempt: attemptNumber,
      provider: "resend",
      status: "sent",
      providerMessageId,
    });
    await ctx.db.patch("notifications", notification._id, {
      status: "sent",
      attempts: attemptNumber,
      sentAt: now,
      nextAttemptAt: now,
      lastError: undefined,
      scheduledFunctionId: undefined,
    });
    return "sent";
  } catch (error) {
    return await failEmail(sanitizeFailure(error));
  }
}

async function prepareNotification(
  ctx: MutationCtx,
  notification: Doc<"notifications">,
  now: number,
): Promise<DeliveryOutcome> {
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
    return "cancelled";
  }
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
    return "cancelled";
  }
  if (notification.fireAt > now) {
    if (
      await scheduleNotificationJob(
        ctx,
        notification._id,
        notification.fireAt,
        now,
        notification.scheduledFunctionId,
      )
    ) {
      return "scheduled";
    }
    await deadLetterNotification(
      ctx,
      notification,
      notification.attempts + 1,
      "Scheduled fire time is out of range",
      now,
    );
    return "deadLettered";
  }
  let deferredTo: number;
  try {
    deferredTo = await quietDeferredAt(ctx, notification.organizationId, now);
  } catch (error) {
    await deadLetterNotification(
      ctx,
      notification,
      notification.attempts + 1,
      sanitizeFailure(error),
      now,
    );
    return "deadLettered";
  }
  if (deferredTo > now) {
    const deferredTarget = resolveFutureScheduleTime(now, deferredTo);
    if (deferredTarget === null) {
      await deadLetterNotification(
        ctx,
        notification,
        notification.attempts + 1,
        "Quiet-hours deferral exceeds maximum Date range",
        now,
      );
      return "deadLettered";
    }
    await ctx.db.patch("notifications", notification._id, {
      fireAt: deferredTarget,
      nextAttemptAt: deferredTarget,
    });
    if (
      !(await scheduleNotificationJob(
        ctx,
        notification._id,
        deferredTarget,
        now,
        notification.scheduledFunctionId,
      ))
    ) {
      await deadLetterNotification(
        ctx,
        notification,
        notification.attempts + 1,
        "Quiet-hours deferral exceeds maximum Date range",
        now,
      );
      return "deadLettered";
    }
    return "deferred";
  }
  return await deliverPreparedNotification(
    ctx,
    notification,
    evaluated.recipient,
    now,
  );
}

export async function enqueueNotification(
  ctx: MutationCtx,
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
    deferDelivery?: boolean;
    preRendered?: {
      subject: string;
      body: string;
      fireAt: number;
      requestedFireAt?: number;
    };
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
  if (input.deferDelivery === true) {
    let jobId: Id<"_scheduled_functions">;
    if (fireAt > now) {
      jobId = await ctx.scheduler.runAt(
        fireAt,
        internal.notify.queue.sendScheduledNotification,
        { notificationId },
      );
    } else {
      jobId = await ctx.scheduler.runAfter(
        0,
        internal.notify.queue.sendScheduledNotification,
        { notificationId },
      );
    }
    await ctx.db.patch("notifications", notificationId, {
      scheduledFunctionId: jobId,
      nextAttemptAt: Math.max(fireAt, now),
    });
    return { notificationId, deduplicated: false };
  }
  const notification = await ctx.db.get("notifications", notificationId);
  if (notification) {
    await prepareNotification(ctx, notification, now);
  }
  return { notificationId, deduplicated: false };
}

export async function sendScheduledNotification(
  ctx: MutationCtx,
  args: { notificationId: Id<"notifications">; now?: number },
): Promise<{ status: DeliveryOutcome }> {
  const now = assertEpochMs(args.now ?? Date.now());
  const notification = await ctx.db.get("notifications", args.notificationId);
  if (notification?.status !== "pending") {
    return { status: "skipped" };
  }
  const outcome = await prepareNotification(ctx, notification, now);
  return { status: outcome };
}

type AggregateArg = {
  organizationId: Id<"organizations">;
  aggregateType: string;
  aggregateId: string;
};

async function cancelNotificationRows(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  rows: ReadonlyArray<Doc<"notifications">>,
  reason: string,
  organizationId: Id<"organizations">,
  aggregateId: string,
): Promise<number> {
  for (const row of rows) {
    await ctx.db.patch("notifications", row._id, {
      status: "cancelled",
      lastError: reason,
      scheduledFunctionId: undefined,
    });
    await cancelScheduledJob(ctx, row.scheduledFunctionId);
  }
  if (rows.length > 0) {
    await writeAudit(ctx, {
      organizationId,
      action: "notifications.cancelledForAggregate",
      targetType: "notificationBatch",
      targetId: aggregateId,
      details: `cancelled=${rows.length} reason=${reason}`,
    });
  }
  return rows.length;
}

async function processNotificationCancelPage(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  args: AggregateArg & { reason: string; cursor: string | null },
): Promise<{ cancelled: number; nextCursor: string | null }> {
  let cursor = args.cursor;
  for (
    let pageIndex = 0;
    pageIndex < AGGREGATE_CANCEL_MAX_SCAN_PAGES;
    pageIndex += 1
  ) {
    const page = await ctx.db
      .query("notifications")
      .withIndex("by_org_aggregate", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("aggregateType", args.aggregateType)
          .eq("aggregateId", args.aggregateId),
      )
      .paginate({ numItems: AGGREGATE_CANCEL_PAGE_SIZE, cursor });
    const cancellable = page.page.filter((row) => row.status === "pending");
    if (cancellable.length > 0) {
      const cancelled = await cancelNotificationRows(
        ctx,
        cancellable,
        args.reason,
        args.organizationId,
        args.aggregateId,
      );
      return {
        cancelled,
        nextCursor: page.isDone ? null : page.continueCursor,
      };
    }
    if (page.isDone) return { cancelled: 0, nextCursor: null };
    cursor = page.continueCursor;
  }
  return { cancelled: 0, nextCursor: cursor };
}

async function scheduleNotificationCancelContinuation(
  ctx: Pick<MutationCtx, "scheduler">,
  args: AggregateArg & { reason: string; cursor: string },
): Promise<void> {
  await ctx.scheduler.runAfter(
    0,
    internal.notify.queue.continueCancelNotificationsForAggregate,
    args,
  );
}

export async function continueCancelNotificationsForAggregate(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  args: AggregateArg & { reason: string; cursor: string },
): Promise<number> {
  const reason = assertCancelReason(args.reason);
  const result = await processNotificationCancelPage(ctx, {
    organizationId: args.organizationId,
    aggregateType: args.aggregateType,
    aggregateId: args.aggregateId,
    reason,
    cursor: args.cursor,
  });
  if (result.nextCursor !== null) {
    await scheduleNotificationCancelContinuation(ctx, {
      organizationId: args.organizationId,
      aggregateType: args.aggregateType,
      aggregateId: args.aggregateId,
      reason,
      cursor: result.nextCursor,
    });
  }
  return result.cancelled;
}

export async function cancelNotificationsForAggregate(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  args: AggregateArg & { reason?: string },
  options?: { reason?: string },
): Promise<number> {
  const reason = assertCancelReason(
    options?.reason ?? args.reason ?? "Aggregate cancelled",
  );
  const result = await processNotificationCancelPage(ctx, {
    organizationId: args.organizationId,
    aggregateType: args.aggregateType,
    aggregateId: args.aggregateId,
    reason,
    cursor: null,
  });
  if (result.nextCursor !== null) {
    await scheduleNotificationCancelContinuation(ctx, {
      organizationId: args.organizationId,
      aggregateType: args.aggregateType,
      aggregateId: args.aggregateId,
      reason,
      cursor: result.nextCursor,
    });
  }
  return result.cancelled;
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

/** Cap-bounded collect-then-cancel of pending rows; never continues. */
export async function cancelPendingNotificationsForAggregate(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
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
  const cancellable: Array<Doc<"notifications">> = [];
  for await (const row of ctx.db
    .query("notifications")
    .withIndex("by_org_aggregate", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("aggregateType", args.aggregateType)
        .eq("aggregateId", args.aggregateId),
    )) {
    if (
      row.status !== "pending" ||
      (templateFilter !== null && !templateFilter.has(row.templateKey))
    ) {
      continue;
    }
    cancellable.push(row);
    if (cancellable.length > limit) {
      throw new ConvexError(
        `Too many notifications for aggregate cancellation (max ${limit})`,
      );
    }
  }
  return await cancelNotificationRows(
    ctx,
    cancellable,
    reason,
    args.organizationId,
    args.aggregateId,
  );
}

export async function listNotificationsForOrg(
  ctx: { db: QueryCtx["db"] },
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
  ctx: { db: QueryCtx["db"] },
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
  ctx: { db: QueryCtx["db"] },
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
  ctx: { db: QueryCtx["db"] },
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
  ctx: { db: QueryCtx["db"] },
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

export { MAX_NOTIFICATION_STATUS_SCAN_ROWS };
