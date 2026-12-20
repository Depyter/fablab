// Phase 4 notify: reminder scheduling + dispatch helpers built on the pure
// shared notification kernel (computeReminderTimes / idempotencyKey). Reminder
// rows are idempotent per (aggregate, offset, referenceTime, recipient,
// channel) and dispatch into the notification queue with a stable
// per-reminder idempotency key.
import { ConvexError, v } from "convex/values";
import {
  idempotencyKey as buildIdempotencyKey,
  computeReminderTimes,
} from "../../shared/notifications";
import { applyQuietHoursZoned } from "../../shared/zonedTime";
import type { Id } from "../_generated/dataModel";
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
    });
    reminderIds.push(reminderId);
    scheduled++;
  }
  return { scheduled, reminderIds };
}

export async function cancelRemindersForAggregate(
  ctx: { db: MutationCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    aggregateType: string;
    aggregateId: string;
  },
): Promise<number> {
  const rows = await ctx.db
    .query("reminders")
    .withIndex("by_aggregate", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("aggregateType", args.aggregateType)
        .eq("aggregateId", args.aggregateId),
    )
    .take(500);
  let cancelled = 0;
  for (const row of rows) {
    if (row.status !== "scheduled") continue;
    await ctx.db.patch("reminders", row._id, {
      status: "cancelled",
      lastError: "Aggregate cancelled",
    });
    cancelled++;
  }
  await cancelNotificationsForAggregate(ctx, {
    organizationId: args.organizationId,
    aggregateType: args.aggregateType,
    aggregateId: args.aggregateId,
    reason: "Aggregate cancelled",
  });
  return cancelled;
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
    const due = await ctx.db
      .query("reminders")
      .withIndex("by_status_fire", (q) =>
        q.eq("status", "scheduled").lte("fireAt", now),
      )
      .order("asc")
      .take(limit);
    let dispatched = 0;
    let notificationsCreated = 0;
    let failed = 0;
    let cancelled = 0;
    for (const reminder of due) {
      try {
        if (now >= reminder.referenceTime) {
          // Delayed worker: never dispatch at/after the reminder's target time.
          const reason = "Reminder reference time has passed";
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
        if (cancelReason !== null) {
          await ctx.db.patch("reminders", reminder._id, {
            status: "cancelled",
            lastError: cancelReason,
          });
          await writeAudit(ctx, {
            organizationId: reminder.organizationId,
            action: "reminder.cancelled",
            targetType: "reminder",
            targetId: reminder._id,
            details: cancelReason,
          });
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
            const reason =
              "Quiet-hours deferral passes reminder reference time";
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
        const attempts = (reminder.attempts ?? 0) + 1;
        const dead = attempts >= MAX_REMINDER_ATTEMPTS;
        const error = e instanceof Error ? e.message : String(e);
        const lastError = dead
          ? `failed after ${attempts} attempts: ${error}`
          : error;
        await ctx.db.patch("reminders", reminder._id, {
          attempts,
          lastError,
          ...(dead ? { status: "failed" as const } : {}),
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
