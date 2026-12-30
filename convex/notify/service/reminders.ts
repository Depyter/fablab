// Notify reminders service: reminders table ownership + due dispatch.
import { ConvexError } from "convex/values";
import {
  idempotencyKey as buildIdempotencyKey,
  computeReminderTimes,
  retryBackoffSeconds,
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
  compareStrings,
  MAX_DATE_MS,
  resolveScanLimit,
} from "../../lib/invariants";
import { sanitizeProviderErrorMessage } from "../../lib/providers/errors";
import {
  clampScheduledTimestamp,
  resolveFutureScheduleTime,
  resolveSafeWakeAt,
} from "../../lib/scheduling";
import { truncateUtf16Safe } from "../../lib/text";
import {
  AGGREGATE_CANCEL_PAGE_SIZE,
  assertCancelReason,
  cancelBoundedAggregateRows,
  runAggregateCancellation,
} from "./aggregateCancellation";
import { getPreferencesFor } from "./preferences";
import {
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
const DUE_PROBE_LIMIT = 100;
const TERMINAL_BOOKING_STATUSES = new Set([
  "cancelled",
  "rejected",
  "completed",
  "paid",
  "claimed",
]);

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
  const raw = error instanceof Error ? error.message : String(error);
  const sanitized = sanitizeReminderError(raw);
  const formatted =
    attempts >= MAX_REMINDER_ATTEMPTS
      ? `failed after ${attempts} attempts: ${sanitized}`
      : sanitized;
  return truncateUtf16Safe(formatted, MAX_REMINDER_ERROR_LENGTH);
}

/** Schedule idempotent reminders; cancelled/failed rows reactivate. */
export async function scheduleReminders(
  ctx: { db: MutationCtx["db"]; scheduler?: MutationCtx["scheduler"] },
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
  const wakeAts = new Set<number>();
  let scheduled = 0;
  const addWake = (fireAt: number) => {
    const wakeAt = resolveSafeWakeAt(now, fireAt);
    if (wakeAt !== null) wakeAts.add(wakeAt);
  };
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
    // Quiet hours deferring to/after the target time makes this reminder stale.
    const deferred = org
      ? deferPastQuietHours(fireAt, settings, org.timeZone)
      : fireAt;
    if (deferred > fireAt && deferred >= args.referenceTime) {
      if (existing && existing.status === "scheduled") {
        await ctx.db.patch("reminders", existing._id, {
          status: "cancelled",
          lastError: "Quiet-hours deferral passes reminder reference time",
        });
      }
      continue;
    }
    if (existing) {
      if (existing.status === "cancelled" || existing.status === "failed") {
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
        });
        reminderIds.push(existing._id);
        addWake(fireAt);
        scheduled++;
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
    addWake(fireAt);
    scheduled++;
  }
  if (ctx.scheduler) {
    for (const wakeAt of wakeAts) {
      await ctx.scheduler.runAt(
        wakeAt,
        internal.notify.reminders.dispatchDueReminders,
        {},
      );
    }
  }
  return { scheduled, reminderIds };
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

function reminderAggregatePage(
  ctx: { db: MutationCtx["db"] },
  args: AggregateArg,
  cursor: string | null,
) {
  return ctx.db
    .query("reminders")
    .withIndex("by_aggregate", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("aggregateType", args.aggregateType)
        .eq("aggregateId", args.aggregateId),
    )
    .paginate({ numItems: AGGREGATE_CANCEL_PAGE_SIZE, cursor });
}

async function runAggregateReminderCancellation(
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
    fetchPage: (pageCursor) => reminderAggregatePage(ctx, args, pageCursor),
    shouldCancel: (row) => row.status === "scheduled",
    cancelRow: async (row, lastError) => {
      await ctx.db.patch("reminders", row._id, {
        status: "cancelled",
        lastError,
      });
    },
    auditAction: "reminders.cancelledForAggregate",
    auditTargetType: "reminderBatch",
    scheduleContinuation: async (nextCursor) => {
      if (!ctx.scheduler) return;
      await ctx.scheduler.runAfter(
        0,
        internal.notify.reminders.cancelRemindersForAggregateBatch,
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

export async function cancelRemindersForAggregate(
  ctx: CancelCtx,
  args: AggregateArg & { reason?: string },
  options?: { reason?: string },
): Promise<number> {
  const reason = options?.reason ?? args.reason ?? "Aggregate cancelled";
  const cancelled = await runAggregateReminderCancellation(ctx, args, reason);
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
  return cancelled;
}

export async function cancelRemindersForAggregateBatch(
  ctx: {
    db: MutationCtx["db"];
    scheduler: Pick<MutationCtx["scheduler"], "runAfter">;
  },
  args: AggregateArg & { reason: string; cursor?: string | null },
) {
  const cancelled = await runAggregateReminderCancellation(
    ctx,
    args,
    args.reason,
    args.cursor ?? null,
  );
  return { cancelled };
}

/** Cap-bounded (500) scheduled-only cancel; throws before writes. */
export async function cancelScheduledRemindersForAggregate(
  ctx: { db: MutationCtx["db"] },
  args: AggregateArg & { reason: string; limit?: number },
) {
  const limit = resolveScanLimit(args.limit, MAX_SCHEDULED_CANCEL_LIMIT, {
    defaultLimit: DEFAULT_SCHEDULED_CANCEL_LIMIT,
  });
  const reason = assertCancelReason(args.reason);
  return await cancelBoundedAggregateRows({
    ctx,
    args,
    reason,
    limit,
    overflowMessage: `Too many reminders for aggregate cancellation (max ${limit})`,
    fetchPage: (cursor) => reminderAggregatePage(ctx, args, cursor),
    shouldCancel: (row) => row.status === "scheduled",
    cancelRow: async (row, lastError) => {
      await ctx.db.patch("reminders", row._id, {
        status: "cancelled",
        lastError,
      });
    },
    auditAction: "reminders.cancelledForAggregate",
    auditTargetType: "reminderBatch",
  });
}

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

async function cancelReminder(
  ctx: { db: MutationCtx["db"] },
  reminder: Doc<"reminders">,
  reason: string,
): Promise<void> {
  await ctx.db.patch("reminders", reminder._id, {
    status: "cancelled",
    lastError: reason,
  });
  await writeAudit(ctx, {
    organizationId: reminder.organizationId,
    action: "reminder.cancelled",
    targetType: "reminder",
    targetId: reminder._id,
    details: reason,
  });
}

type ParkFutureOutcome = "cancelled" | "parked" | "unchanged";

async function parkFutureFireReminder(
  ctx: { db: MutationCtx["db"] },
  row: Doc<"reminders">,
  now: number,
  parkedWakeAts: Set<number>,
): Promise<ParkFutureOutcome> {
  const parkedAt = resolveFutureScheduleTime(now, row.fireAt);
  if (parkedAt === null) {
    await cancelReminder(ctx, row, "Reminder fireAt is out of range");
    return "cancelled";
  }
  const nextAttemptAt = row.nextAttemptAt;
  if (nextAttemptAt === undefined || nextAttemptAt >= parkedAt) {
    return "unchanged";
  }
  await ctx.db.patch("reminders", row._id, { nextAttemptAt: parkedAt });
  const wakeAt = resolveSafeWakeAt(now, parkedAt);
  if (wakeAt !== null) parkedWakeAts.add(wakeAt);
  return "parked";
}

async function loadDueReminders(
  ctx: { db: MutationCtx["db"] },
  now: number,
  limit: number,
) {
  const byId = new Map<Id<"reminders">, Doc<"reminders">>();
  // Numeric schedule rows; legacy undefined nextAttemptAt sorts before numbers.
  const indexed = await ctx.db
    .query("reminders")
    .withIndex("by_status_next_fire", (q) =>
      q
        .eq("status", "scheduled")
        .gte("nextAttemptAt", -MAX_DATE_MS)
        .lte("nextAttemptAt", now),
    )
    .order("asc")
    .take(limit);
  let parked = 0;
  let cancelledMalformed = 0;
  const parkedWakeAts = new Set<number>();
  for (const row of indexed) {
    if (!Number.isFinite(row.fireAt)) {
      await cancelReminder(ctx, row, "Reminder fireAt is invalid");
      cancelledMalformed++;
      continue;
    }
    if (row.fireAt > now) {
      const outcome = await parkFutureFireReminder(
        ctx,
        row,
        now,
        parkedWakeAts,
      );
      if (outcome === "cancelled") cancelledMalformed++;
      else if (outcome === "parked") parked++;
      continue;
    }
    if ((row.nextAttemptAt ?? row.fireAt) > now) continue;
    byId.set(row._id, row);
  }
  // Legacy missing-nextAttemptAt rows are due by fireAt via composite index.
  const legacyDue = await ctx.db
    .query("reminders")
    .withIndex("by_status_next_fire", (q) =>
      q
        .eq("status", "scheduled")
        .eq("nextAttemptAt", undefined)
        .lte("fireAt", now),
    )
    .order("asc")
    .take(limit);
  for (const row of legacyDue) {
    if (row.nextAttemptAt !== undefined) continue;
    if (!Number.isFinite(row.fireAt)) {
      await cancelReminder(ctx, row, "Reminder fireAt is invalid");
      cancelledMalformed++;
      continue;
    }
    if (row.fireAt > now) continue;
    byId.set(row._id, row);
  }
  const dueAt = (row: Doc<"reminders">) => row.nextAttemptAt ?? row.fireAt;
  return {
    due: [...byId.values()]
      .sort(
        (a, b) =>
          dueAt(a) - dueAt(b) ||
          a.fireAt - b.fireAt ||
          compareStrings(a._id, b._id),
      )
      .slice(0, limit),
    parked,
    cancelledMalformed,
    parkedWakeAts,
    scanFull: indexed.length === limit || legacyDue.length === limit,
  };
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
    const context: NotificationPayload = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean"
      ) {
        throw new ConvexError(`Reminder context value is invalid: ${key}`);
      }
      context[key] = value;
    }
    return context;
  } catch {
    throw new ConvexError(`Reminder ${reminder._id} has invalid context`);
  }
}

async function recordReminderDispatchFailure(
  ctx: { db: MutationCtx["db"] },
  reminder: Doc<"reminders">,
  error: unknown,
  now: number,
  wakeAts: Set<number>,
): Promise<void> {
  const priorAttempts = reminder.attempts ?? 0;
  const attempts = priorAttempts + 1;
  const lastError = formatReminderDispatchError(error, attempts);
  const backoffMs = retryBackoffSeconds(priorAttempts) * 1000;
  const retryAt =
    attempts >= MAX_REMINDER_ATTEMPTS
      ? null
      : resolveFutureScheduleTime(now, now + backoffMs);
  const dead = attempts >= MAX_REMINDER_ATTEMPTS || retryAt === null;
  const nextAttemptAt = retryAt === null ? undefined : retryAt;
  await ctx.db.patch("reminders", reminder._id, {
    status: dead ? "failed" : "scheduled",
    attempts,
    lastError,
    nextAttemptAt,
  });
  if (!dead && nextAttemptAt !== undefined) {
    const wakeAt = resolveSafeWakeAt(now, nextAttemptAt);
    if (wakeAt !== null) wakeAts.add(wakeAt);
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

async function cancelReminderAndReport(
  ctx: { db: MutationCtx["db"] },
  reminder: Doc<"reminders">,
  reason: string,
): Promise<{ status: "cancelled" }> {
  await cancelReminder(ctx, reminder, reason);
  return { status: "cancelled" };
}

type ReminderDispatchOutcome =
  | { status: "dispatched"; notificationsCreated: boolean }
  | { status: "cancelled" }
  | { status: "failed" };

async function processDueReminder(
  ctx: { db: MutationCtx["db"] },
  reminder: Doc<"reminders">,
  now: number,
  wakeAts: Set<number>,
): Promise<ReminderDispatchOutcome> {
  try {
    const org = await getOrganizationById(ctx, reminder.organizationId);
    if (!org) {
      return await cancelReminderAndReport(
        ctx,
        reminder,
        "organization_not_found",
      );
    }
    if (org.status !== "active") {
      return await cancelReminderAndReport(
        ctx,
        reminder,
        "Organization archived",
      );
    }
    if (now >= reminder.referenceTime) {
      return await cancelReminderAndReport(
        ctx,
        reminder,
        "Reminder reference time has passed",
      );
    }
    const cancelReason = await reminderRecipientCancelReason(
      ctx,
      reminder,
      now,
    );
    if (cancelReason !== null) {
      return await cancelReminderAndReport(ctx, reminder, cancelReason);
    }
    // Quiet hours deferral to/past the reference time cancels instead.
    const settings = await getSettingsOrDefaults(ctx, reminder.organizationId);
    if (settings.quietHoursEnabled) {
      const deferred = deferPastQuietHours(now, settings, org.timeZone);
      if (deferred > now && deferred >= reminder.referenceTime) {
        return await cancelReminderAndReport(
          ctx,
          reminder,
          "Quiet-hours deferral passes reminder reference time",
        );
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
    await recordReminderDispatchFailure(ctx, reminder, error, now, wakeAts);
    return { status: "failed" };
  }
}

/** Dispatch due reminders (default 50, max 200); stale rows cancel, 5 retries. */
export async function dispatchDueReminders(
  ctx: { db: MutationCtx["db"]; scheduler?: MutationCtx["scheduler"] },
  args: { limit?: number; now?: number },
) {
  const limit = resolveScanLimit(args.limit, 200, { defaultLimit: 50 });
  const now = assertEpochMs(args.now ?? Date.now());
  const { due, parked, cancelledMalformed, parkedWakeAts, scanFull } =
    await loadDueReminders(ctx, now, limit);
  let dispatched = 0;
  let notificationsCreated = 0;
  let failed = 0;
  let cancelled = cancelledMalformed;
  const wakeAts = new Set<number>(parkedWakeAts);
  for (const reminder of due) {
    const outcome = await processDueReminder(ctx, reminder, now, wakeAts);
    if (outcome.status === "dispatched") {
      dispatched++;
      if (outcome.notificationsCreated) notificationsCreated++;
    } else if (outcome.status === "cancelled") {
      cancelled++;
    } else {
      failed++;
    }
  }
  if (ctx.scheduler) {
    for (const wakeAt of [...wakeAts].sort((a, b) => a - b)) {
      await ctx.scheduler.runAt(
        wakeAt,
        internal.notify.reminders.dispatchDueReminders,
        {},
      );
    }
    const processed = dispatched + cancelled + failed;
    if ((due.length === limit || scanFull) && (processed > 0 || parked > 0)) {
      await ctx.scheduler.runAfter(
        1_000,
        internal.notify.reminders.dispatchDueReminders,
        {},
      );
    }
  }
  return { dispatched, notificationsCreated, failed, cancelled };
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
    // Defense in depth for legacy rows stored before dispatch sanitization.
    lastError:
      row.lastError === undefined ? null : sanitizeReminderError(row.lastError),
    dispatchedAt: row.dispatchedAt ?? null,
  }));
}

/** Bounded due probe; conservatively true when the window may hide due rows. */
export async function hasDueReminders(
  ctx: { db: QueryCtx["db"] },
  now: number,
): Promise<boolean> {
  assertEpochMs(now, "now");
  const byNext = await ctx.db
    .query("reminders")
    .withIndex("by_status_next_fire", (q) =>
      q
        .eq("status", "scheduled")
        .gte("nextAttemptAt", -MAX_DATE_MS)
        .lte("nextAttemptAt", now),
    )
    .order("asc")
    .take(DUE_PROBE_LIMIT);
  if (byNext.some((row) => !Number.isFinite(row.fireAt) || row.fireAt <= now)) {
    return true;
  }
  if (byNext.length === DUE_PROBE_LIMIT) return true;
  const legacyDue = await ctx.db
    .query("reminders")
    .withIndex("by_status_next_fire", (q) =>
      q
        .eq("status", "scheduled")
        .eq("nextAttemptAt", undefined)
        .lte("fireAt", now),
    )
    .take(1);
  return legacyDue.length > 0;
}
