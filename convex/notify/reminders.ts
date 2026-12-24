// Phase 4 notify: reminder scheduling + dispatch helpers built on the pure
// shared notification kernel (computeReminderTimes / idempotencyKey). Reminder
// rows are idempotent per (aggregate, offset, referenceTime, recipient,
// channel) and dispatch into the notification queue with a stable
// per-reminder idempotency key.
import { ConvexError, v } from "convex/values";
import {
  idempotencyKey as buildIdempotencyKey,
  computeReminderTimes,
  retryBackoffSeconds,
} from "../../shared/notifications";
import { applyQuietHoursZoned } from "../../shared/zonedTime";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { writeAudit } from "../lib/audit";
import { authzQuery, requireOrganization, requirePolicy } from "../lib/authz";
import { isSuspendedProfile } from "../lib/profileHelpers";
import { getPreferencesFor } from "./preferences";
import {
  cancelNotificationsForAggregate,
  enqueueNotification,
  type NotificationPayload,
} from "./queue";
import { getSettingsOrDefaults } from "./settings";

type ReminderContext = NotificationPayload;

const MAX_REMINDER_ATTEMPTS = 5;

function isStaffTier(role: string | null): boolean {
  return role === "owner" || role === "admin" || role === "staff";
}

export async function scheduleReminders(
  ctx: { db: MutationCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    recipientProfileId: Id<"userProfile">;
    aggregateType: string;
    aggregateId: string;
    reminderKey: string;
    referenceTime: number;
    context: ReminderContext;
    channel?: "email" | "inApp";
    now?: number;
  },
): Promise<{ scheduled: number; reminderIds: Array<Id<"reminders">> }> {
  const now = args.now ?? Date.now();
  if (!Number.isSafeInteger(now)) {
    throw new ConvexError("now must be an epoch-ms safe integer");
  }
  if (!Number.isSafeInteger(args.referenceTime)) {
    throw new ConvexError("referenceTime must be a safe integer timestamp");
  }
  const channel = args.channel ?? "email";
  if (channel !== "email" && channel !== "inApp") {
    throw new ConvexError("channel must be email or inApp");
  }
  const settings = await getSettingsOrDefaults(ctx, args.organizationId);
  const org = settings.quietHoursEnabled
    ? await ctx.db.get("organizations", args.organizationId)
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
  let scheduled = 0;
  for (const reminder of scheduledTimes) {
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
    let stale = false;
    if (settings.quietHoursEnabled && org) {
      const deferred = applyQuietHoursZoned(reminder.fireAt, {
        startMinuteOfDay: settings.quietHoursStartMinute,
        endMinuteOfDay: settings.quietHoursEndMinute,
        timeZone: org.timeZone,
      });
      if (deferred > reminder.fireAt && deferred >= args.referenceTime) {
        stale = true;
      }
    }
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
          fireAt: reminder.fireAt,
          nextAttemptAt: reminder.fireAt,
          context: JSON.stringify(args.context),
          status: "scheduled",
          attempts: 0,
          lastError: undefined,
          dispatchedAt: undefined,
        });
        reminderIds.push(existing._id);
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
      fireAt: reminder.fireAt,
      channel,
      status: "scheduled",
      idempotencyKey: dedupKey,
      context: JSON.stringify(args.context),
      attempts: 0,
      nextAttemptAt: reminder.fireAt,
    });
    reminderIds.push(reminderId);
    scheduled++;
  }
  return { scheduled, reminderIds };
}

const CANCEL_DRAIN_PAGE_SIZE = 100;
const CANCEL_DRAIN_INLINE_BATCHES = 20; // up to 2000 rows per mutation

interface CancelRemindersArgs {
  organizationId: Id<"organizations">;
  aggregateType: string;
  aggregateId: string;
}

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

export async function cancelRemindersForAggregate(
  ctx: {
    db: MutationCtx["db"];
    scheduler?: Pick<MutationCtx["scheduler"], "runAfter">;
  },
  args: CancelRemindersArgs & { reason?: string },
  options?: { reason?: string },
): Promise<number> {
  const reason = options?.reason ?? args.reason ?? "Aggregate cancelled";
  const result = await drainScheduledRemindersForAggregate(ctx, args, reason);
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
      let cursor: string | null = result.nextCursor;
      while (cursor !== null) {
        const more = await drainScheduledRemindersForAggregate(
          ctx,
          args,
          reason,
          cursor,
        );
        cancelled += more.cancelled;
        cursor = more.nextCursor;
      }
    }
  }
  if (cancelled > 0) {
    await writeAudit(ctx, {
      organizationId: args.organizationId,
      action: "reminders.cancelledForAggregate",
      targetType: "reminderBatch",
      targetId: args.aggregateId,
      details: `cancelled=${cancelled} reason=${reason}`,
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
  return cancelled;
}

export const cancelRemindersForAggregateBatch = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    aggregateType: v.string(),
    aggregateId: v.string(),
    reason: v.string(),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const result = await drainScheduledRemindersForAggregate(
      ctx,
      args,
      args.reason,
      args.cursor ?? null,
    );
    if (result.nextCursor !== null) {
      await ctx.scheduler.runAfter(
        0,
        internal.notify.reminders.cancelRemindersForAggregateBatch,
        {
          organizationId: args.organizationId,
          aggregateType: args.aggregateType,
          aggregateId: args.aggregateId,
          reason: args.reason,
          cursor: result.nextCursor,
        },
      );
    }
    if (result.cancelled > 0) {
      await writeAudit(ctx, {
        organizationId: args.organizationId,
        action: "reminders.cancelledForAggregate",
        targetType: "reminderBatch",
        targetId: args.aggregateId,
        details: `cancelled=${result.cancelled} reason=${args.reason}`,
      });
    }
    return { cancelled: result.cancelled };
  },
});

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
    if (!bookingId) return null;
    const booking = await ctx.db.get("bookings", bookingId);
    if (!booking || booking.organizationId !== reminder.organizationId) {
      return "Booking not found";
    }
    if (TERMINAL_BOOKING_STATUSES.has(booking.status)) {
      return `Booking is ${booking.status}`;
    }
    let currentReference: number | null = null;
    if (booking.occurrenceId) {
      const occurrence = await ctx.db.get("occurrences", booking.occurrenceId);
      if (!occurrence || occurrence.organizationId !== booking.organizationId) {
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
      const lines = await ctx.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
        .collect();
      const starts = lines
        .filter((line) => line.organizationId === booking.organizationId)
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
    if (!occurrenceId) return null;
    const occurrence = await ctx.db.get("occurrences", occurrenceId);
    if (!occurrence || occurrence.organizationId !== reminder.organizationId) {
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

async function loadDueReminders(
  ctx: { db: MutationCtx["db"] },
  now: number,
  limit: number,
): Promise<Array<Doc<"reminders">>> {
  const byId = new Map<Id<"reminders">, Doc<"reminders">>();
  const indexed = await ctx.db
    .query("reminders")
    .withIndex("by_status_next_attempt", (q) =>
      q.eq("status", "scheduled").lte("nextAttemptAt", now),
    )
    .order("asc")
    .take(limit);
  for (const row of indexed) {
    if (row.fireAt > now) continue;
    if ((row.nextAttemptAt ?? row.fireAt) > now) continue;
    byId.set(row._id, row);
  }
  if (byId.size < limit) {
    const fallback = await ctx.db
      .query("reminders")
      .withIndex("by_status_fire", (q) =>
        q.eq("status", "scheduled").lte("fireAt", now),
      )
      .order("asc")
      .take(Math.min(limit * 4, 800));
    for (const row of fallback) {
      if (byId.has(row._id)) continue;
      if (row.fireAt > now) continue;
      if ((row.nextAttemptAt ?? row.fireAt) > now) continue;
      byId.set(row._id, row);
      if (byId.size >= limit) break;
    }
  }
  const dueAt = (row: Doc<"reminders">) => row.nextAttemptAt ?? row.fireAt;
  return [...byId.values()]
    .sort(
      (a, b) =>
        dueAt(a) - dueAt(b) ||
        a.fireAt - b.fireAt ||
        (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
    )
    .slice(0, limit);
}

export const dispatchDueReminders = internalMutation({
  args: {
    limit: v.optional(v.number()),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new ConvexError("limit must be an integer in [1, 200]");
    }
    const now = args.now ?? Date.now();
    if (!Number.isSafeInteger(now)) {
      throw new ConvexError("now must be an epoch-ms safe integer");
    }
    const due = await loadDueReminders(ctx, now, limit);
    let dispatched = 0;
    let notificationsCreated = 0;
    let failed = 0;
    let cancelled = 0;
    for (const reminder of due) {
      try {
        const org = await ctx.db.get("organizations", reminder.organizationId);
        if (org?.status !== "active") {
          await cancelReminder(
            ctx,
            reminder,
            org ? "Organization archived" : "Organization not found",
          );
          cancelled++;
          continue;
        }
        if (now >= reminder.referenceTime) {
          // Delayed worker: never dispatch at/after the reminder's target time.
          await cancelReminder(
            ctx,
            reminder,
            "Reminder reference time has passed",
          );
          cancelled++;
          continue;
        }
        const recipient = await ctx.db.get(
          "userProfile",
          reminder.recipientProfileId,
        );
        const membership = await ctx.db
          .query("memberships")
          .withIndex("by_org_user", (q) =>
            q
              .eq("organizationId", reminder.organizationId)
              .eq("userProfileId", reminder.recipientProfileId),
          )
          .first();
        let cancelReason: string | null = null;
        if (!recipient) {
          cancelReason = "Recipient profile not found";
        } else if (isSuspendedProfile(recipient, now)) {
          cancelReason = "Recipient account is suspended";
        } else if (membership?.status !== "active") {
          cancelReason =
            "Recipient is not an active member of this organization";
        } else {
          const preferences = await getPreferencesFor(
            ctx,
            reminder.organizationId,
            reminder.recipientProfileId,
          );
          if (preferences.remindersOptOut) {
            cancelReason = "Recipient opted out";
          }
        }
        if (cancelReason === null) {
          cancelReason = await reminderAggregateCancelReason(ctx, reminder);
        }
        if (cancelReason !== null) {
          await cancelReminder(ctx, reminder, cancelReason);
          cancelled++;
          continue;
        }

        // Do not enqueue a stale notification if quiet hours defer it to or
        // past the reminder's target reference time.
        const settings = await getSettingsOrDefaults(
          ctx,
          reminder.organizationId,
        );
        if (settings.quietHoursEnabled) {
          const org = await ctx.db.get(
            "organizations",
            reminder.organizationId,
          );
          if (!org) throw new Error("Organization not found");
          const deferred = applyQuietHoursZoned(now, {
            startMinuteOfDay: settings.quietHoursStartMinute,
            endMinuteOfDay: settings.quietHoursEndMinute,
            timeZone: org.timeZone,
          });
          if (deferred > now && deferred >= reminder.referenceTime) {
            await cancelReminder(
              ctx,
              reminder,
              "Quiet-hours deferral passes reminder reference time",
            );
            cancelled++;
            continue;
          }
        }

        let context: ReminderContext;
        try {
          const parsed = JSON.parse(reminder.context) as unknown;
          if (
            parsed === null ||
            typeof parsed !== "object" ||
            Array.isArray(parsed)
          ) {
            throw new Error("not an object");
          }
          context = parsed as ReminderContext;
        } catch {
          throw new Error(`Reminder ${reminder._id} has invalid context`);
        }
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
        dispatched++;
        if (!enqueued.deduplicated) notificationsCreated++;
      } catch (e) {
        failed++;
        const priorAttempts = reminder.attempts ?? 0;
        const attempts = priorAttempts + 1;
        const dead = attempts >= MAX_REMINDER_ATTEMPTS;
        const error = e instanceof Error ? e.message : String(e);
        const lastError = dead
          ? `failed after ${attempts} attempts: ${error}`
          : error;
        const backoffMs = retryBackoffSeconds(priorAttempts) * 1000;
        await ctx.db.patch("reminders", reminder._id, {
          status: dead ? "failed" : "scheduled",
          attempts,
          lastError,
          nextAttemptAt: dead ? undefined : now + backoffMs,
        });
        await writeAudit(ctx, {
          organizationId: reminder.organizationId,
          action: dead ? "reminder.failed" : "reminder.dispatchFailed",
          targetType: "reminder",
          targetId: reminder._id,
          details: lastError.slice(0, 500),
        });
        if (dead) {
          console.error(
            `Reminder ${reminder._id} failed after ${attempts} attempts: ${error}`,
          );
        }
      }
    }
    return { dispatched, notificationsCreated, failed, cancelled };
  },
});

function assertLimit(limit: number, max: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) {
    throw new ConvexError(`limit must be an integer in [1, ${max}]`);
  }
}

export const listReminders = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    if (!isStaffTier(ctx.actor.orgRole)) {
      throw new ConvexError("Forbidden: insufficient-role");
    }
    const limit = args.limit ?? 100;
    assertLimit(limit, 200);
    const rows = await ctx.db
      .query("reminders")
      .withIndex("by_org_created", (q) => q.eq("organizationId", org._id))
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
      lastError: row.lastError ?? null,
      dispatchedAt: row.dispatchedAt ?? null,
    }));
  },
});
