// Notify reminders service: reminders table ownership and scheduler-driven
// per-reminder firing with native job cancellation.
import { ConvexError } from "convex/values";
import {
  idempotencyKey as buildIdempotencyKey,
  computeReminderTimes,
} from "../../../shared/notifications";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import {
  getBookingById,
  listBookingLinesByBooking,
} from "../../bookings/service";
import { getOccurrenceById } from "../../events/service";
import {
  getMembershipForOrgUser,
  getOrganizationById,
  getProfileById,
  isProfileSuspendedProfile,
} from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import {
  assertEpochMs,
  MAX_DATE_MS,
  resolveScanLimit,
} from "../../lib/invariants";
import { sanitizeProviderErrorMessage } from "../../lib/providers/errors";
import {
  cancelScheduledJob,
  clampScheduledTimestamp,
  resolveFutureScheduleTime,
} from "../../lib/scheduling";
import { truncateUtf16Safe } from "../../lib/text";
import { getPreferencesFor } from "./preferences";
import {
  assertCancelReason,
  cancelNotificationsForAggregate,
  deferPastQuietHours,
  enqueueNotification,
  type NotificationPayload,
} from "./queue";
import { getNotificationSettingsForOrg as getSettingsOrDefaults } from "./settings";

const MAX_REMINDER_ATTEMPTS = 5;
const MAX_REMINDER_ERROR_LENGTH = 500;
const DEFAULT_SCHEDULED_CANCEL_LIMIT = 500;
const MAX_SCHEDULED_CANCEL_LIMIT = 500;
const AGGREGATE_REMINDER_CANCEL_PAGE_SIZE = 200;
const AGGREGATE_REMINDER_CANCEL_MAX_SCAN_PAGES = 5;
const TERMINAL_BOOKING_STATUSES = new Set([
  "cancelled",
  "rejected",
  "completed",
  "paid",
  "claimed",
]);

type ReminderWriteCtx = Pick<MutationCtx, "db" | "scheduler">;

function sanitizeReminderError(
  raw: unknown,
  fallback = "Reminder dispatch failed",
): string {
  return sanitizeProviderErrorMessage(raw, {
    fallback,
    maxLength: MAX_REMINDER_ERROR_LENGTH,
  });
}

export function formatReminderDispatchError(
  error: unknown,
  attempts: number,
): string {
  const sanitized = sanitizeReminderError(error);
  const formatted =
    attempts >= MAX_REMINDER_ATTEMPTS
      ? `failed after ${attempts} attempts: ${sanitized}`
      : sanitized;
  return truncateUtf16Safe(formatted, MAX_REMINDER_ERROR_LENGTH);
}

async function scheduleReminderJob(
  ctx: ReminderWriteCtx,
  reminderId: Id<"reminders">,
  fireAt: number,
  now: number,
): Promise<boolean> {
  const target = resolveFutureScheduleTime(now, fireAt);
  if (target === null) return false;
  const jobId = await ctx.scheduler.runAt(
    target,
    internal.notify.reminders.fireReminder,
    { reminderId },
  );
  await ctx.db.patch("reminders", reminderId, {
    scheduledFunctionId: jobId,
    nextAttemptAt: target,
  });
  return true;
}

function unschedulableReminderError(fireAt: number, now: number): string {
  if (!Number.isFinite(fireAt) || fireAt > MAX_DATE_MS || now >= MAX_DATE_MS) {
    return "Reminder fire time exceeds maximum Date range";
  }
  return "Reminder fire time is not in the future";
}

async function failUnschedulableReminder(
  ctx: ReminderWriteCtx,
  reminderId: Id<"reminders">,
  fireAt: number,
  now: number,
): Promise<void> {
  await ctx.db.patch("reminders", reminderId, {
    status: "failed",
    lastError: unschedulableReminderError(fireAt, now),
    nextAttemptAt: undefined,
    scheduledFunctionId: undefined,
  });
}

/** Schedule idempotent reminders; cancelled/failed rows reactivate. */
export async function scheduleReminders(
  ctx: ReminderWriteCtx,
  args: {
    organizationId: Id<"organizations">;
    recipientProfileId: Id<"userProfile">;
    aggregateType: string;
    aggregateId: string;
    reminderKey: string;
    referenceTime: number;
    context: NotificationPayload;
    channel?: "email" | "inApp";
    now?: number;
  },
) {
  const now = assertEpochMs(args.now ?? Date.now());
  if (!Number.isSafeInteger(args.referenceTime)) {
    throw new ConvexError("referenceTime must be a safe integer timestamp");
  }
  const channel: unknown = args.channel ?? "email";
  if (channel !== "email" && channel !== "inApp") {
    throw new ConvexError("channel must be email or inApp");
  }
  const settings = await getSettingsOrDefaults(ctx, args.organizationId);
  const org = settings.quietHoursEnabled
    ? await getOrganizationById(ctx, args.organizationId)
    : null;
  if (settings.quietHoursEnabled && !org) {
    throw new ConvexError("Organization not found");
  }
  const scheduledTimes = computeReminderTimes(
    args.referenceTime,
    settings.reminderOffsetsMinutes.map((offsetMinutesBefore) => ({
      offsetMinutesBefore,
    })),
    { now },
  );
  const reminderIds: Array<Id<"reminders">> = [];
  let scheduled = 0;
  for (const reminder of scheduledTimes) {
    const fireAt = clampScheduledTimestamp(reminder.fireAt);
    const dedupKey = buildIdempotencyKey([
      "reminder",
      args.organizationId,
      args.aggregateType,
      args.aggregateId,
      args.reminderKey,
      String(reminder.offsetMinutesBefore),
      String(args.referenceTime),
      args.recipientProfileId,
      channel,
    ]);
    const existing = await ctx.db
      .query("reminders")
      .withIndex("by_org_idempotency", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("idempotencyKey", dedupKey),
      )
      .first();
    const deferred = org
      ? deferPastQuietHours(fireAt, settings, org.timeZone)
      : fireAt;
    if (deferred > fireAt && deferred >= args.referenceTime) {
      if (existing && existing.status === "scheduled") {
        await cancelScheduledJob(ctx, existing.scheduledFunctionId);
        await ctx.db.patch("reminders", existing._id, {
          status: "cancelled",
          lastError: "Quiet-hours deferral passes reminder reference time",
          scheduledFunctionId: undefined,
        });
      }
      continue;
    }
    if (existing) {
      if (existing.status === "cancelled" || existing.status === "failed") {
        await cancelScheduledJob(ctx, existing.scheduledFunctionId);
        await ctx.db.patch("reminders", existing._id, {
          recipientProfileId: args.recipientProfileId,
          channel,
          fireAt,
          nextAttemptAt: fireAt,
          context: JSON.stringify(args.context),
          status: "scheduled",
          attempts: 0,
          lastError: undefined,
          dispatchedAt: undefined,
          scheduledFunctionId: undefined,
        });
        reminderIds.push(existing._id);
        if (await scheduleReminderJob(ctx, existing._id, fireAt, now)) {
          scheduled++;
        } else {
          await failUnschedulableReminder(ctx, existing._id, fireAt, now);
        }
        continue;
      }
      reminderIds.push(existing._id);
      continue;
    }
    const reminderId = await ctx.db.insert("reminders", {
      organizationId: args.organizationId,
      recipientProfileId: args.recipientProfileId,
      aggregateType: args.aggregateType,
      aggregateId: args.aggregateId,
      reminderKey: args.reminderKey,
      referenceTime: args.referenceTime,
      offsetMinutesBefore: reminder.offsetMinutesBefore,
      fireAt,
      channel,
      status: "scheduled",
      idempotencyKey: dedupKey,
      context: JSON.stringify(args.context),
      attempts: 0,
      nextAttemptAt: fireAt,
    });
    reminderIds.push(reminderId);
    if (await scheduleReminderJob(ctx, reminderId, fireAt, now)) {
      scheduled++;
    } else {
      await failUnschedulableReminder(ctx, reminderId, fireAt, now);
    }
  }
  return { scheduled, reminderIds };
}

type AggregateArg = {
  organizationId: Id<"organizations">;
  aggregateType: string;
  aggregateId: string;
};

async function reminderAggregateCancelReason(
  ctx: { db: MutationCtx["db"] },
  reminder: Doc<"reminders">,
): Promise<string | null> {
  if (reminder.aggregateType === "booking") {
    const bookingId = ctx.db.normalizeId("bookings", reminder.aggregateId);
    if (!bookingId) return "Reminder aggregate id is invalid";
    const booking = await getBookingById(
      ctx,
      bookingId,
      reminder.organizationId,
    );
    if (!booking) return "Booking not found";
    if (TERMINAL_BOOKING_STATUSES.has(booking.status)) {
      return `Booking is ${booking.status}`;
    }
    let currentReference: number | null = null;
    if (booking.occurrenceId) {
      const occurrence = await getOccurrenceById(ctx, {
        organizationId: booking.organizationId,
        occurrenceId: booking.occurrenceId,
      });
      if (!occurrence) return "Occurrence not found";
      if (
        occurrence.status === "cancelled" ||
        occurrence.status === "completed"
      ) {
        return `Occurrence is ${occurrence.status}`;
      }
      currentReference = occurrence.startsAt;
    } else {
      const lines = await listBookingLinesByBooking(ctx, {
        organizationId: booking.organizationId,
        bookingId: booking._id,
      });
      const starts = lines
        .map((line) => line.startsAt)
        .filter((value) => Number.isSafeInteger(value))
        .sort((a, b) => a - b);
      currentReference = starts[0] ?? null;
    }
    if (
      currentReference !== null &&
      currentReference !== reminder.referenceTime
    ) {
      return "Reminder reference time no longer matches the current schedule";
    }
    return null;
  }
  if (reminder.aggregateType === "occurrence") {
    const occurrenceId = ctx.db.normalizeId(
      "occurrences",
      reminder.aggregateId,
    );
    if (!occurrenceId) return "Reminder aggregate id is invalid";
    const occurrence = await getOccurrenceById(ctx, {
      organizationId: reminder.organizationId,
      occurrenceId,
    });
    if (!occurrence) return "Occurrence not found";
    if (
      occurrence.status === "cancelled" ||
      occurrence.status === "completed"
    ) {
      return `Occurrence is ${occurrence.status}`;
    }
    if (occurrence.startsAt !== reminder.referenceTime) {
      return "Reminder reference time no longer matches the current schedule";
    }
    return null;
  }
  return null;
}

async function reminderRecipientCancelReason(
  ctx: { db: MutationCtx["db"] },
  reminder: Doc<"reminders">,
  now: number,
): Promise<string | null> {
  const recipient = await getProfileById(ctx, reminder.recipientProfileId);
  const membership = await getMembershipForOrgUser(
    ctx,
    reminder.organizationId,
    reminder.recipientProfileId,
  );
  if (!recipient) return "Recipient profile not found";
  if (isProfileSuspendedProfile(recipient, now)) {
    return "Recipient account is suspended";
  }
  if (membership?.status !== "active") {
    return "Recipient is not an active member of this organization";
  }
  const preferences = await getPreferencesFor(
    ctx,
    reminder.organizationId,
    reminder.recipientProfileId,
  );
  if (preferences.remindersOptOut) return "Recipient opted out";
  return await reminderAggregateCancelReason(ctx, reminder);
}

function parseReminderContext(reminder: Doc<"reminders">): NotificationPayload {
  try {
    const parsed: unknown = JSON.parse(reminder.context);
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw new ConvexError("Reminder context is not an object");
    }
    return parsed as NotificationPayload;
  } catch {
    throw new ConvexError(`Reminder ${reminder._id} has invalid context`);
  }
}

async function cancelReminder(
  ctx: { db: MutationCtx["db"] },
  reminder: Pick<Doc<"reminders">, "_id" | "organizationId">,
  reason: string,
): Promise<void> {
  await ctx.db.patch("reminders", reminder._id, {
    status: "cancelled",
    lastError: reason,
    scheduledFunctionId: undefined,
  });
  await writeAudit(ctx, {
    organizationId: reminder.organizationId,
    action: "reminder.cancelled",
    targetType: "reminder",
    targetId: reminder._id,
    details: reason,
  });
}

async function recordReminderFailure(
  ctx: ReminderWriteCtx,
  reminder: Doc<"reminders">,
  error: unknown,
  now: number,
): Promise<void> {
  const priorAttempts = reminder.attempts ?? 0;
  const attempts = priorAttempts + 1;
  const lastError = formatReminderDispatchError(error, attempts);
  const backoffMs = 30_000 * 2 ** priorAttempts;
  const retryAt =
    attempts >= MAX_REMINDER_ATTEMPTS
      ? null
      : resolveFutureScheduleTime(now, now + backoffMs);
  let dead = retryAt === null;
  await ctx.db.patch("reminders", reminder._id, {
    status: dead ? "failed" : "scheduled",
    attempts,
    lastError,
    nextAttemptAt: retryAt ?? undefined,
    scheduledFunctionId: undefined,
  });
  if (!dead && retryAt !== null) {
    if (await scheduleReminderJob(ctx, reminder._id, retryAt, now)) {
      // Status/attempts/error already persisted; the retry job is scheduled.
    } else {
      dead = true;
      await ctx.db.patch("reminders", reminder._id, {
        status: "failed",
        nextAttemptAt: undefined,
        scheduledFunctionId: undefined,
      });
    }
  }
  await writeAudit(ctx, {
    organizationId: reminder.organizationId,
    action: dead ? "reminder.failed" : "reminder.dispatchFailed",
    targetType: "reminder",
    targetId: reminder._id,
    details: lastError,
  });
  if (dead) console.error(`Reminder ${reminder._id} ${lastError}`);
}

export async function fireReminder(
  ctx: MutationCtx,
  args: { reminderId: Id<"reminders">; now?: number },
): Promise<{
  status: "dispatched" | "cancelled" | "failed" | "skipped";
  notificationsCreated?: boolean;
}> {
  const reminder = await ctx.db.get("reminders", args.reminderId);
  if (reminder?.status !== "scheduled") {
    return { status: "skipped" };
  }
  const now = assertEpochMs(args.now ?? Date.now());
  try {
    const org = await getOrganizationById(ctx, reminder.organizationId);
    if (!org) {
      await cancelReminder(ctx, reminder, "organization_not_found");
      return { status: "cancelled" };
    }
    if (org.status !== "active") {
      await cancelReminder(ctx, reminder, "Organization archived");
      return { status: "cancelled" };
    }
    if (now >= reminder.referenceTime) {
      await cancelReminder(ctx, reminder, "Reminder reference time has passed");
      return { status: "cancelled" };
    }
    const cancelReason = await reminderRecipientCancelReason(
      ctx,
      reminder,
      now,
    );
    if (cancelReason !== null) {
      await cancelReminder(ctx, reminder, cancelReason);
      return { status: "cancelled" };
    }
    const settings = await getSettingsOrDefaults(ctx, reminder.organizationId);
    if (settings.quietHoursEnabled) {
      const deferred = deferPastQuietHours(now, settings, org.timeZone);
      if (deferred > now && deferred >= reminder.referenceTime) {
        await cancelReminder(
          ctx,
          reminder,
          "Quiet-hours deferral passes reminder reference time",
        );
        return { status: "cancelled" };
      }
    }
    const context = parseReminderContext(reminder);
    const enqueued = await enqueueNotification(ctx, {
      organizationId: reminder.organizationId,
      recipientProfileId: reminder.recipientProfileId,
      channel: reminder.channel,
      templateKey: "reminder.upcoming",
      eventType: "reminder.due",
      aggregateType: reminder.aggregateType,
      aggregateId: reminder.aggregateId,
      payload: context,
      idempotencyKey: buildIdempotencyKey([
        "reminder-notification",
        String(reminder._id),
      ]),
      now,
    });
    await ctx.db.patch("reminders", reminder._id, {
      status: "dispatched",
      dispatchedAt: now,
      lastError: undefined,
      scheduledFunctionId: undefined,
    });
    await writeAudit(ctx, {
      organizationId: reminder.organizationId,
      action: "reminder.dispatched",
      targetType: "reminder",
      targetId: reminder._id,
      details: `notification=${enqueued.notificationId} deduplicated=${enqueued.deduplicated}`,
    });
    return {
      status: "dispatched",
      notificationsCreated: !enqueued.deduplicated,
    };
  } catch (error) {
    await recordReminderFailure(ctx, reminder, error, now);
    return { status: "failed" };
  }
}

async function cancelReminderRows(
  ctx: ReminderWriteCtx,
  rows: ReadonlyArray<Doc<"reminders">>,
  reason: string,
  organizationId: Id<"organizations">,
  aggregateId: string,
): Promise<number> {
  for (const row of rows) {
    await ctx.db.patch("reminders", row._id, {
      status: "cancelled",
      lastError: reason,
      scheduledFunctionId: undefined,
    });
    await cancelScheduledJob(ctx, row.scheduledFunctionId);
  }
  if (rows.length > 0) {
    await writeAudit(ctx, {
      organizationId,
      action: "reminders.cancelledForAggregate",
      targetType: "reminderBatch",
      targetId: aggregateId,
      details: `cancelled=${rows.length} reason=${reason}`,
    });
  }
  return rows.length;
}

async function processReminderCancelPage(
  ctx: ReminderWriteCtx,
  args: AggregateArg & { reason: string; cursor: string | null },
): Promise<{ cancelled: number; nextCursor: string | null }> {
  let cursor = args.cursor;
  for (
    let pageIndex = 0;
    pageIndex < AGGREGATE_REMINDER_CANCEL_MAX_SCAN_PAGES;
    pageIndex += 1
  ) {
    const page = await ctx.db
      .query("reminders")
      .withIndex("by_aggregate", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("aggregateType", args.aggregateType)
          .eq("aggregateId", args.aggregateId),
      )
      .paginate({ numItems: AGGREGATE_REMINDER_CANCEL_PAGE_SIZE, cursor });
    const cancellable = page.page.filter((row) => row.status === "scheduled");
    if (cancellable.length > 0) {
      const cancelled = await cancelReminderRows(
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

async function scheduleReminderCancelContinuation(
  ctx: Pick<MutationCtx, "scheduler">,
  args: AggregateArg & { reason: string; cursor: string },
): Promise<void> {
  await ctx.scheduler.runAfter(
    0,
    internal.notify.reminders.continueCancelRemindersForAggregate,
    args,
  );
}

export async function continueCancelRemindersForAggregate(
  ctx: ReminderWriteCtx,
  args: AggregateArg & { reason: string; cursor: string },
): Promise<number> {
  const reason = assertCancelReason(args.reason);
  const result = await processReminderCancelPage(ctx, {
    organizationId: args.organizationId,
    aggregateType: args.aggregateType,
    aggregateId: args.aggregateId,
    reason,
    cursor: args.cursor,
  });
  if (result.nextCursor !== null) {
    await scheduleReminderCancelContinuation(ctx, {
      organizationId: args.organizationId,
      aggregateType: args.aggregateType,
      aggregateId: args.aggregateId,
      reason,
      cursor: result.nextCursor,
    });
  }
  return result.cancelled;
}

export async function cancelRemindersForAggregate(
  ctx: ReminderWriteCtx,
  args: AggregateArg & { reason?: string },
  options?: { reason?: string },
): Promise<number> {
  const reason = assertCancelReason(
    options?.reason ?? args.reason ?? "Aggregate cancelled",
  );
  const result = await processReminderCancelPage(ctx, {
    organizationId: args.organizationId,
    aggregateType: args.aggregateType,
    aggregateId: args.aggregateId,
    reason,
    cursor: null,
  });
  if (result.nextCursor !== null) {
    await scheduleReminderCancelContinuation(ctx, {
      organizationId: args.organizationId,
      aggregateType: args.aggregateType,
      aggregateId: args.aggregateId,
      reason,
      cursor: result.nextCursor,
    });
  }
  await cancelNotificationsForAggregate(
    ctx,
    {
      organizationId: args.organizationId,
      aggregateType: args.aggregateType,
      aggregateId: args.aggregateId,
      reason,
    },
    { reason },
  );
  return result.cancelled;
}

/** Cap-bounded (500) scheduled-only cancel; throws before writes. */
export async function cancelScheduledRemindersForAggregate(
  ctx: ReminderWriteCtx,
  args: AggregateArg & { reason: string; limit?: number },
) {
  const limit = resolveScanLimit(args.limit, MAX_SCHEDULED_CANCEL_LIMIT, {
    defaultLimit: DEFAULT_SCHEDULED_CANCEL_LIMIT,
  });
  const reason = assertCancelReason(args.reason);
  const cancellable: Array<Doc<"reminders">> = [];
  for await (const row of ctx.db
    .query("reminders")
    .withIndex("by_aggregate", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("aggregateType", args.aggregateType)
        .eq("aggregateId", args.aggregateId),
    )) {
    if (row.status !== "scheduled") continue;
    cancellable.push(row);
    if (cancellable.length > limit) {
      throw new ConvexError(
        `Too many reminders for aggregate cancellation (max ${limit})`,
      );
    }
  }
  return await cancelReminderRows(
    ctx,
    cancellable,
    reason,
    args.organizationId,
    args.aggregateId,
  );
}

/** List org reminders newest-first as privacy-safe DTOs (never context). */
export async function listRemindersForOrg(
  ctx: { db: QueryCtx["db"] },
  args: { organizationId: Id<"organizations">; limit?: number },
) {
  const limit = resolveScanLimit(args.limit, 200, { defaultLimit: 100 });
  const rows = await ctx.db
    .query("reminders")
    .withIndex("by_org_created", (q) =>
      q.eq("organizationId", args.organizationId),
    )
    .order("desc")
    .take(limit);
  return rows.map((row) => ({
    _id: row._id,
    recipientProfileId: row.recipientProfileId,
    aggregateType: row.aggregateType,
    aggregateId: row.aggregateId,
    reminderKey: row.reminderKey,
    referenceTime: row.referenceTime,
    offsetMinutesBefore: row.offsetMinutesBefore,
    fireAt: row.fireAt,
    channel: row.channel,
    status: row.status,
    attempts: row.attempts ?? 0,
    lastError:
      row.lastError === undefined ? null : sanitizeReminderError(row.lastError),
    dispatchedAt: row.dispatchedAt ?? null,
  }));
}
