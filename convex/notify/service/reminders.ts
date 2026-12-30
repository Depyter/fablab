// Notify reminders domain service: owns reminders table access and
// business rules (reminder scheduling/idempotency/reactivation, quiet-hours
// stale cancellation, aggregate cancellation drain + pagination, due dispatch
// with recipient/membership/opt-out/aggregate revalidation, retry backoff +
// dead-lettering, and audit). Convex endpoints in ../reminders.ts stay thin
// authz/validator wrappers over these functions.
//
// Cross-domain reads route through the identity (organizations, userProfile,
// memberships), events (occurrences), and bookings (bookings, bookingLines)
// service APIs; reminder table access remains owned here.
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
import { getPreferencesFor } from "./preferences";
import {
  assertCancelReason,
  cancelNotificationsForAggregate,
  deferPastQuietHours,
  enqueueNotification,
  type NotificationPayload,
} from "./queue";
import { getNotificationSettingsForOrg as getSettingsOrDefaults } from "./settings";

/** Payload passed to reminder notifications (rendered into the reminder template). */
export type ReminderContext = NotificationPayload;

const MAX_REMINDER_ATTEMPTS = 5;
const MAX_REMINDER_ERROR_LENGTH = 500;

/**
 * Bound/redact a reminder dispatch failure before it is stored in
 * `lastError`, written to audit details, returned in list DTOs, or logged
 * with `console.error`. Reuses the shared provider sanitizer (credential /
 * email redaction, control-char stripping, whitespace collapse, max 500);
 * dead-lettered attempts keep the `failed after <n> attempts:` prefix and
 * the whole formatted string is re-bounded to 500 chars.
 */
export function formatReminderDispatchError(
  error: unknown,
  attempts: number,
): string {
  const raw = error instanceof Error ? error.message : String(error);
  const sanitized = sanitizeProviderErrorMessage(raw, {
    fallback: "Reminder dispatch failed",
    maxLength: MAX_REMINDER_ERROR_LENGTH,
  });
  const formatted =
    attempts >= MAX_REMINDER_ATTEMPTS
      ? `failed after ${attempts} attempts: ${sanitized}`
      : sanitized;
  return truncateUtf16Safe(formatted, MAX_REMINDER_ERROR_LENGTH);
}

function sanitizeReminderLastError(lastError: string): string {
  return sanitizeProviderErrorMessage(lastError, {
    fallback: "Reminder dispatch failed",
    maxLength: MAX_REMINDER_ERROR_LENGTH,
  });
}

/** Arguments for `scheduleReminders`. */
export interface ScheduleRemindersArgs {
  organizationId: Id<"organizations">;
  recipientProfileId: Id<"userProfile">;
  aggregateType: string;
  aggregateId: string;
  reminderKey: string;
  referenceTime: number;
  context: ReminderContext;
  channel?: "email" | "inApp";
  now?: number;
}

/** Result of `scheduleReminders` (rows created/reactivated + existing rows kept). */
export interface ScheduleRemindersResult {
  scheduled: number;
  reminderIds: Array<Id<"reminders">>;
}

/**
 * Schedule idempotent reminder rows for an aggregate's recipient/channel from
 * the organization's configured reminder offsets, returning the reminder ids
 * touched and how many rows were newly inserted or reactivated.
 *
 * Validates `now`/`referenceTime` as safe integers and `channel` as
 * email/inApp. Deduplicates per (organization, aggregateType, aggregateId,
 * reminderKey, offset, referenceTime, recipient, channel) via the shared
 * idempotency kernel; existing scheduled/dispatched rows are returned without
 * rescheduling, while cancelled/failed rows are reactivated (reset attempts
 * and dispatch/error state). Quiet hours deferring a reminder to/past its
 * reference time skip scheduling and cancel any existing scheduled row with
 * `lastError` "Quiet-hours deferral passes reminder reference time"; missing
 * organizations throw "Organization not found" when quiet hours are enabled.
 *
 * Cross-domain callers should use this helper instead of writing the
 * `reminders` table directly.
 */
export async function scheduleReminders(
  ctx: { db: MutationCtx["db"]; scheduler?: MutationCtx["scheduler"] },
  args: ScheduleRemindersArgs,
): Promise<ScheduleRemindersResult> {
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
  const specs = settings.reminderOffsetsMinutes.map((offsetMinutesBefore) => ({
    offsetMinutesBefore,
  }));
  const scheduledTimes = computeReminderTimes(args.referenceTime, specs, {
    now,
  });
  const reminderIds: Array<Id<"reminders">> = [];
  const wakeAts = new Set<number>();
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
    // If quiet hours would defer this reminder to/after the target time, do
    // not schedule a stale reminder (cancel an existing scheduled row).
    const deferred = org
      ? deferPastQuietHours(fireAt, settings, org.timeZone)
      : fireAt;
    const stale = deferred > fireAt && deferred >= args.referenceTime;
    if (stale) {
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
        // Reactivation: reuse the dedup key by moving the cancelled/failed
        // row back to scheduled with the new fire time (fresh attempt state).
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
        const wakeAt = resolveSafeWakeAt(now, fireAt);
        if (wakeAt !== null) wakeAts.add(wakeAt);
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
    const wakeAt = resolveSafeWakeAt(now, fireAt);
    if (wakeAt !== null) wakeAts.add(wakeAt);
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

/** Aggregate identity + reason cancellation inputs shared by reminder cancellation. */
export interface CancelRemindersArgs {
  organizationId: Id<"organizations">;
  aggregateType: string;
  aggregateId: string;
  reason?: string;
}

/** Arguments for one cancellable reminders cursor batch (`cancelRemindersForAggregateBatch`). */
export interface CancelRemindersBatchArgs {
  organizationId: Id<"organizations">;
  aggregateType: string;
  aggregateId: string;
  reason: string;
  cursor?: string | null;
}

const CANCEL_DRAIN_PAGE_SIZE = 100;
const CANCEL_DRAIN_INLINE_BATCHES = 20; // up to 2000 rows per mutation
const DEFAULT_SCHEDULED_CANCEL_LIMIT = 500;
const MAX_SCHEDULED_CANCEL_LIMIT = 500;

async function drainScheduledRemindersForAggregate(
  ctx: { db: MutationCtx["db"] },
  args: CancelRemindersArgs,
  reason: string,
  cursor?: string | null,
): Promise<{ cancelled: number; nextCursor: string | null }> {
  let cancelled = 0;
  let currentCursor: string | null = cursor ?? null;
  for (let batch = 0; batch < CANCEL_DRAIN_INLINE_BATCHES; batch++) {
    const page = await ctx.db
      .query("reminders")
      .withIndex("by_aggregate", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("aggregateType", args.aggregateType)
          .eq("aggregateId", args.aggregateId),
      )
      .paginate({ numItems: CANCEL_DRAIN_PAGE_SIZE, cursor: currentCursor });
    for (const row of page.page) {
      if (row.status !== "scheduled") continue;
      await ctx.db.patch("reminders", row._id, {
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

async function auditAggregateReminderCancellation(
  ctx: { db: MutationCtx["db"] },
  args: CancelRemindersArgs,
  cancelled: number,
  reason: string,
): Promise<void> {
  if (cancelled <= 0) return;
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    action: "reminders.cancelledForAggregate",
    targetType: "reminderBatch",
    targetId: args.aggregateId,
    details: `cancelled=${cancelled} reason=${reason}`,
  });
}

async function runAggregateReminderCancellation(
  ctx: {
    db: MutationCtx["db"];
    scheduler?: Pick<MutationCtx["scheduler"], "runAfter">;
  },
  args: CancelRemindersArgs,
  reason: string,
  cursor?: string | null,
): Promise<number> {
  const result = await drainScheduledRemindersForAggregate(
    ctx,
    args,
    reason,
    cursor,
  );
  let cancelled = result.cancelled;
  if (result.nextCursor !== null) {
    if (ctx.scheduler) {
      await ctx.scheduler.runAfter(
        0,
        internal.notify.reminders.cancelRemindersForAggregateBatch,
        {
          organizationId: args.organizationId,
          aggregateType: args.aggregateType,
          aggregateId: args.aggregateId,
          reason,
          cursor: result.nextCursor,
        },
      );
    } else {
      let nextCursor: string | null = result.nextCursor;
      while (nextCursor !== null) {
        const more = await drainScheduledRemindersForAggregate(
          ctx,
          args,
          reason,
          nextCursor,
        );
        cancelled += more.cancelled;
        nextCursor = more.nextCursor;
      }
    }
  }
  await auditAggregateReminderCancellation(ctx, args, cancelled, reason);
  return cancelled;
}

/**
 * Cancel every scheduled reminder row for an aggregate (booking/occurrence),
 * draining pages in batches of up to 2000 rows inline and scheduling the
 * continuation internal mutation for larger sets when a scheduler is
 * available (otherwise draining inline defensively). Writes the
 * `reminders.cancelledForAggregate` audit row when any row was cancelled,
 * then cancels pending notifications for the same aggregate with the same
 * reason. Returns the number of reminders cancelled in this call.
 *
 * Cross-domain callers should use this helper instead of reading or writing
 * the `reminders` table directly.
 */
export async function cancelRemindersForAggregate(
  ctx: {
    db: MutationCtx["db"];
    scheduler?: Pick<MutationCtx["scheduler"], "runAfter">;
  },
  args: CancelRemindersArgs,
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

/**
 * Process one cursor batch of aggregate reminder cancellation (up to 2000
 * rows), schedule the next batch continuation when more rows remain, write
 * the `reminders.cancelledForAggregate` audit row for rows cancelled in this
 * batch, and return `{ cancelled }` for the batch. Called by the internal
 * batch mutation; unlike `cancelRemindersForAggregate` it does not touch
 * pending notifications.
 */
export async function cancelRemindersForAggregateBatch(
  ctx: {
    db: MutationCtx["db"];
    scheduler: Pick<MutationCtx["scheduler"], "runAfter">;
  },
  args: CancelRemindersBatchArgs,
): Promise<{ cancelled: number }> {
  const cancelled = await runAggregateReminderCancellation(
    ctx,
    args,
    args.reason,
    args.cursor ?? null,
  );
  return { cancelled };
}

/** Arguments for bounded scheduled-only aggregate reminder cancellation. */
export interface CancelScheduledRemindersForAggregateArgs {
  organizationId: Id<"organizations">;
  aggregateType: string;
  aggregateId: string;
  reason: string;
  /** Scan cap (default/max 500 rows). */
  limit?: number;
}

/**
 * Cancel only scheduled reminders for an aggregate within an explicit
 * cancellable-row cap (default/max 500) without touching pending
 * notifications, used for terminal-state cleanup where payment/receipt
 * emails must still deliver. Streams keyset batches (100-row pages) over
 * `by_aggregate`, filtering status in-batch, and collects the `scheduled`
 * ids first; historical `dispatched`/`cancelled`/`failed` rows never count
 * toward `limit`, so an aggregate with >500 historical rows plus one
 * scheduled still cancels. Throws before writing only when cancellable
 * rows exceed `limit`, then patches each collected row to `cancelled` with
 * the trimmed reason and writes one `reminders.cancelledForAggregate`
 * audit row when any reminder changed. Unlike
 * `cancelRemindersForAggregate`, this helper does not schedule continuation
 * batches and does not cancel notifications.
 */
export async function cancelScheduledRemindersForAggregate(
  ctx: { db: MutationCtx["db"] },
  args: CancelScheduledRemindersForAggregateArgs,
): Promise<number> {
  const limit = resolveScanLimit(args.limit, MAX_SCHEDULED_CANCEL_LIMIT, {
    defaultLimit: DEFAULT_SCHEDULED_CANCEL_LIMIT,
  });
  const reason = assertCancelReason(args.reason);
  const cancellableIds: Array<Id<"reminders">> = [];
  let cursor: string | null = null;
  let isDone = false;
  while (!isDone) {
    const page = await ctx.db
      .query("reminders")
      .withIndex("by_aggregate", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("aggregateType", args.aggregateType)
          .eq("aggregateId", args.aggregateId),
      )
      .paginate({ numItems: CANCEL_DRAIN_PAGE_SIZE, cursor });
    for (const row of page.page) {
      if (row.status !== "scheduled") continue;
      cancellableIds.push(row._id);
      if (cancellableIds.length > limit) {
        throw new ConvexError(
          `Too many reminders for aggregate cancellation (max ${limit})`,
        );
      }
    }
    isDone = page.isDone;
    cursor = page.continueCursor;
  }
  let cancelled = 0;
  for (const reminderId of cancellableIds) {
    await ctx.db.patch("reminders", reminderId, {
      status: "cancelled",
      lastError: reason,
    });
    cancelled++;
  }
  await auditAggregateReminderCancellation(ctx, args, cancelled, reason);
  return cancelled;
}

const TERMINAL_BOOKING_STATUSES = new Set([
  "cancelled",
  "rejected",
  "completed",
  "paid",
  "claimed",
]);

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
    if (!booking) {
      return "Booking not found";
    }
    if (TERMINAL_BOOKING_STATUSES.has(booking.status)) {
      return `Booking is ${booking.status}`;
    }
    let currentReference: number | null = null;
    if (booking.occurrenceId) {
      const occurrence = await getOccurrenceById(ctx, {
        organizationId: booking.organizationId,
        occurrenceId: booking.occurrenceId,
      });
      if (!occurrence) {
        return "Occurrence not found";
      }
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
    if (!occurrence) {
      return "Occurrence not found";
    }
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
  // Stale/legacy due pointer ahead of a future fire time (e.g.
  // nextAttemptAt=0): advance it to a bounded future fire time so it leaves
  // the due index range and cannot fill the scan window ahead of truly due
  // reminders.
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

interface IndexedDueReminderScan {
  byId: Map<Id<"reminders">, Doc<"reminders">>;
  parked: number;
  cancelledMalformed: number;
  parkedWakeAts: Set<number>;
  scanFull: boolean;
}

async function loadIndexedDueReminders(
  ctx: { db: MutationCtx["db"] },
  now: number,
  limit: number,
): Promise<IndexedDueReminderScan> {
  const byId = new Map<Id<"reminders">, Doc<"reminders">>();
  // Numeric retry/initial schedule rows: explicitly exclude legacy rows whose
  // optional nextAttemptAt is missing (undefined sorts before numbers).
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
  return {
    byId,
    parked,
    cancelledMalformed,
    parkedWakeAts,
    scanFull: indexed.length === limit,
  };
}

async function loadLegacyDueReminders(
  ctx: { db: MutationCtx["db"] },
  now: number,
  limit: number,
  into: Map<Id<"reminders">, Doc<"reminders">>,
): Promise<{ cancelledMalformed: number; scanFull: boolean }> {
  // Legacy scheduled rows missing nextAttemptAt are due by fireAt. The
  // composite index filters their fireAt in-index so future legacy rows (and
  // retry-backoff rows) cannot fill a scan window and starve due reminders.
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
  let cancelledMalformed = 0;
  for (const row of legacyDue) {
    if (row.nextAttemptAt !== undefined) continue;
    if (!Number.isFinite(row.fireAt)) {
      await cancelReminder(ctx, row, "Reminder fireAt is invalid");
      cancelledMalformed++;
      continue;
    }
    if (row.fireAt > now) continue;
    into.set(row._id, row);
  }
  return { cancelledMalformed, scanFull: legacyDue.length === limit };
}

async function loadDueReminders(
  ctx: { db: MutationCtx["db"] },
  now: number,
  limit: number,
): Promise<{
  due: Array<Doc<"reminders">>;
  parked: number;
  cancelledMalformed: number;
  parkedWakeAts: Set<number>;
  scanFull: boolean;
}> {
  const indexed = await loadIndexedDueReminders(ctx, now, limit);
  const legacy = await loadLegacyDueReminders(ctx, now, limit, indexed.byId);
  const dueAt = (row: Doc<"reminders">) => row.nextAttemptAt ?? row.fireAt;
  return {
    due: [...indexed.byId.values()]
      .sort(
        (a, b) =>
          dueAt(a) - dueAt(b) ||
          a.fireAt - b.fireAt ||
          compareStrings(a._id, b._id),
      )
      .slice(0, limit),
    parked: indexed.parked,
    cancelledMalformed: indexed.cancelledMalformed + legacy.cancelledMalformed,
    parkedWakeAts: indexed.parkedWakeAts,
    scanFull: indexed.scanFull || legacy.scanFull,
  };
}

/** Arguments for `dispatchDueReminders`. */
export interface DispatchDueRemindersArgs {
  limit?: number;
  now?: number;
}

/** Summary counts returned by `dispatchDueReminders`. */
export interface DispatchDueRemindersResult {
  dispatched: number;
  notificationsCreated: number;
  failed: number;
  cancelled: number;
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

function parseReminderContext(reminder: Doc<"reminders">): ReminderContext {
  try {
    const parsed: unknown = JSON.parse(reminder.context);
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw new ConvexError("Reminder context is not an object");
    }
    const context: ReminderContext = {};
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
  // Bound/redact before any persistence, audit, DTO, or log use: raw dispatch
  // errors may embed long template values/secrets/PII.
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
  if (dead) {
    console.error(`Reminder ${reminder._id} ${lastError}`);
  }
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
      // Delayed worker: never dispatch at/after the reminder's target time.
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

    // Do not enqueue a stale notification if quiet hours defer it to or past
    // the reminder's target reference time.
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

/**
 * Dispatch due scheduled reminders for a validated `limit` in `[1, 200]`
 * (default 50) at the injected `now` (default current clock): revalidates the
 * organization is active/not archived, reference time has not passed, the
 * recipient profile exists and is not suspended, active org membership,
 * reminder opt-out preference, terminal booking/occurrence state and current
 * reference schedule, and quiet-hours deferral; invalid/stale reminders are
 * cancelled with audit, otherwise the reminder context is enqueued as a
 * `reminder.upcoming` notification with a per-reminder idempotent key and
 * marked dispatched. Any failure retries with backoff (incremented attempts,
 * `nextAttemptAt = now + retryBackoffSeconds(priorAttempts) * 1000`) and
 * dead-letters at 5 attempts with audit/error logging. Scheduled rows with a
 * stale `nextAttemptAt <= now` ahead of a future `fireAt` are parked forward
 * to `fireAt` so they leave the due range and cannot starve truly due rows.
 */
export async function dispatchDueReminders(
  ctx: { db: MutationCtx["db"]; scheduler?: MutationCtx["scheduler"] },
  args: DispatchDueRemindersArgs,
): Promise<DispatchDueRemindersResult> {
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

/** Privacy-safe reminder row returned by `listRemindersForOrg` (never context). */
export interface ReminderListEntry {
  _id: Id<"reminders">;
  recipientProfileId: Id<"userProfile">;
  aggregateType: string;
  aggregateId: string;
  reminderKey: string;
  referenceTime: number;
  offsetMinutesBefore: number;
  fireAt: number;
  channel: "email" | "inApp";
  status: Doc<"reminders">["status"];
  attempts: number;
  lastError: string | null;
  dispatchedAt: number | null;
}

/** Arguments for `listRemindersForOrg`. */
export interface ListRemindersForOrgArgs {
  organizationId: Id<"organizations">;
  limit?: number;
}

/**
 * List an organization's reminder rows newest-first by creation order, with
 * `limit` validated in `[1, 200]` (default 100), projecting a privacy-safe DTO
 * that omits internal `context`, `idempotencyKey`, and organization fields.
 * Cross-domain callers should use this helper instead of reading the
 * `reminders` table directly.
 */
export async function listRemindersForOrg(
  ctx: { db: QueryCtx["db"] },
  args: ListRemindersForOrgArgs,
): Promise<ReminderListEntry[]> {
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
    // Defense in depth for legacy rows stored before dispatch sanitization:
    // never return an unbounded/unredacted lastError in the DTO.
    lastError:
      row.lastError === undefined
        ? null
        : sanitizeReminderLastError(row.lastError),
    dispatchedAt: row.dispatchedAt ?? null,
  }));
}

const DUE_PROBE_LIMIT = 100;

/**
 * Bounded due probe used by the hourly recovery sweep. Scans up to
 * `DUE_PROBE_LIMIT` scheduled rows with numeric `nextAttemptAt <= now` for a
 * direct `fireAt <= now` match; if the probe window is saturated by future-fire
 * rows carrying a stale `nextAttemptAt` (a head-of-line backlog that hides any
 * truly due rows behind them), returns true conservatively so
 * `dispatchDueReminders` wakes up, parks those rows forward to `fireAt`, and
 * reaches the due rows. Legacy rows missing `nextAttemptAt` are probed
 * separately with `fireAt <= now` in-index.
 */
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
