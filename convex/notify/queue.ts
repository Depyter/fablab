// Phase 4 notify: org-scoped notification queue/log, template rendering,
// quiet-hours deferral via the shared zoned kernel, idempotent enqueue, and
// a stub delivery worker with exponential backoff + dead-lettering.
import { ConvexError, v } from "convex/values";
import { retryBackoffSeconds } from "../../shared/notifications";
import { applyQuietHoursZoned } from "../../shared/zonedTime";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { writeAudit } from "../lib/audit";
import { authzQuery, requireOrganization, requirePolicy } from "../lib/authz";
import { isSuspendedProfile } from "../lib/profileHelpers";
import { getPreferencesFor } from "./preferences";
import { resend } from "./resend";
import { getSettingsOrDefaults } from "./settings";
import {
  buildNotificationEmailHtml,
  normalizeRecipientEmail,
  renderNotificationSubject,
  renderTemplate,
  unescapeHtml,
} from "./templateData";
import { type NotificationChannel, resolveTemplate } from "./templates";

export { buildNotificationEmailHtml, normalizeRecipientEmail };

const MAX_DELIVERY_ATTEMPTS = 5;
const EMAIL_PROVIDER = "resend";
const INAPP_PROVIDER = "inApp";
const NOTIFICATION_FROM = "Iskolab <notifications@fablab.harleyvan.com>";
const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

type PayloadValue = string | number | boolean;
export type NotificationPayload = Record<string, PayloadValue>;

const channelArg = v.union(v.literal("email"), v.literal("inApp"));
const payloadArg = v.record(
  v.string(),
  v.union(v.string(), v.number(), v.boolean()),
);
const notificationStatusArg = v.union(
  v.literal("pending"),
  v.literal("sent"),
  v.literal("deadLetter"),
  v.literal("cancelled"),
);

function isStaffTier(role: string | null): boolean {
  return role === "owner" || role === "admin" || role === "staff";
}

function assertLimit(limit: number, max: number, min = 1): void {
  if (!Number.isSafeInteger(limit) || limit < min || limit > max) {
    throw new ConvexError(`limit must be an integer in [${min}, ${max}]`);
  }
}

async function hasActiveOrgMembership(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
): Promise<boolean> {
  const org = await ctx.db.get("organizations", organizationId);
  if (org?.status !== "active") return false;
  const membership = await ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) =>
      q.eq("organizationId", organizationId).eq("userProfileId", userProfileId),
    )
    .first();
  return membership?.status === "active";
}

async function quietDeferredAt(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  ts: number,
): Promise<number> {
  const settings = await getSettingsOrDefaults(ctx, organizationId);
  if (!settings.quietHoursEnabled) return ts;
  const org = await ctx.db.get("organizations", organizationId);
  if (!org) throw new ConvexError("Organization not found");
  return applyQuietHoursZoned(ts, {
    startMinuteOfDay: settings.quietHoursStartMinute,
    endMinuteOfDay: settings.quietHoursEndMinute,
    timeZone: org.timeZone,
  });
}

const CANCEL_DRAIN_PAGE_SIZE = 100;
const CANCEL_DRAIN_INLINE_BATCHES = 20; // up to 2000 rows per mutation

interface CancelAggregateArgs {
  organizationId: Id<"organizations">;
  aggregateType: string;
  aggregateId: string;
}

async function drainPendingNotificationsForAggregate(
  ctx: { db: MutationCtx["db"] },
  args: CancelAggregateArgs,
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
  args: CancelAggregateArgs,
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

/** Cancels all pending notifications for a cancelled/rejected aggregate. */
export async function cancelNotificationsForAggregate(
  ctx: {
    db: MutationCtx["db"];
    scheduler?: Pick<MutationCtx["scheduler"], "runAfter">;
  },
  args: CancelAggregateArgs & { reason?: string },
  options?: { reason?: string },
): Promise<number> {
  const reason = options?.reason ?? args.reason ?? "Aggregate cancelled";
  const result = await drainPendingNotificationsForAggregate(ctx, args, reason);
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
      let cursor: string | null = result.nextCursor;
      while (cursor !== null) {
        const more = await drainPendingNotificationsForAggregate(
          ctx,
          args,
          reason,
          cursor,
        );
        total += more.cancelled;
        cursor = more.nextCursor;
      }
    }
  }
  await auditAggregateNotificationCancellation(ctx, args, total, reason);
  return total;
}

export const cancelNotificationsForAggregateBatch = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    aggregateType: v.string(),
    aggregateId: v.string(),
    reason: v.string(),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const result = await drainPendingNotificationsForAggregate(
      ctx,
      args,
      args.reason,
      args.cursor ?? null,
    );
    if (result.nextCursor !== null) {
      await ctx.scheduler.runAfter(
        0,
        internal.notify.queue.cancelNotificationsForAggregateBatch,
        {
          organizationId: args.organizationId,
          aggregateType: args.aggregateType,
          aggregateId: args.aggregateId,
          reason: args.reason,
          cursor: result.nextCursor,
        },
      );
    }
    await auditAggregateNotificationCancellation(
      ctx,
      args,
      result.cancelled,
      args.reason,
    );
    return { cancelled: result.cancelled };
  },
});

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
}

export async function enqueueNotification(
  ctx: { db: MutationCtx["db"] },
  input: EnqueueNotificationInput,
): Promise<{ notificationId: Id<"notifications">; deduplicated: boolean }> {
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(now)) {
    throw new ConvexError("now must be an epoch-ms safe integer");
  }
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
  const template = await resolveTemplate(
    ctx,
    input.organizationId,
    input.templateKey,
    input.channel,
  );
  const subject = renderNotificationSubject(
    template.subjectTemplate,
    input.payload,
  );
  const body = renderTemplate(template.bodyTemplate, input.payload);
  const fireAt = await quietDeferredAt(ctx, input.organizationId, now);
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
    nextAttemptAt: fireAt,
    attempts: 0,
  });
  return { notificationId, deduplicated: false };
}

export const enqueueNotificationInternal = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    recipientProfileId: v.id("userProfile"),
    channel: channelArg,
    templateKey: v.string(),
    eventType: v.string(),
    aggregateType: v.optional(v.string()),
    aggregateId: v.optional(v.string()),
    payload: payloadArg,
    idempotencyKey: v.string(),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return enqueueNotification(ctx, args);
  },
});

type OrgBatchCounts = {
  sent: number;
  retried: number;
  deadLettered: number;
  cancelled: number;
  deferred: number;
};

export const deliverDueNotifications = internalMutation({
  args: {
    limit: v.optional(v.number()),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 50;
    assertLimit(limit, 200);
    const now = args.now ?? Date.now();
    if (!Number.isSafeInteger(now)) {
      throw new ConvexError("now must be an epoch-ms safe integer");
    }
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

    for (const notification of due) {
      const attemptNumber = notification.attempts + 1;
      const recipient = await ctx.db.get(
        "userProfile",
        notification.recipientProfileId,
      );
      const org = await ctx.db.get(
        "organizations",
        notification.organizationId,
      );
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
      } else if (isSuspendedProfile(recipient, now)) {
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
        deferredTo = await quietDeferredAt(
          ctx,
          notification.organizationId,
          now,
        );
      } catch (e) {
        await ctx.db.patch("notifications", notification._id, {
          status: "deadLetter",
          attempts: attemptNumber,
          nextAttemptAt: now,
          lastError: `dead-lettered after ${attemptNumber} attempts: ${e instanceof Error ? e.message : String(e)}`,
        });
        deadLettered++;
        bump(notification.organizationId, "deadLettered");
        continue;
      }
      if (deferredTo > now) {
        await ctx.db.patch("notifications", notification._id, {
          nextAttemptAt: deferredTo,
        });
        deferred++;
        bump(notification.organizationId, "deferred");
        continue;
      }

      const provider =
        notification.channel === "email" ? EMAIL_PROVIDER : INAPP_PROVIDER;
      let error: string | null = null;
      let providerMessageId: string | undefined;
      let toEmail: string | null = null;
      if (notification.channel === "email") {
        if (!recipient) {
          error = "Recipient profile not found";
        } else if (!recipient.email.trim()) {
          error = "Recipient email is missing";
        } else {
          toEmail = normalizeRecipientEmail(recipient.email);
          if (toEmail === null) {
            error = "Recipient email is invalid";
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
          // this cutover).
          providerMessageId = await resend.sendEmail(ctx, {
            from: NOTIFICATION_FROM,
            to: toEmail,
            subject: notification.subject,
            html: buildNotificationEmailHtml(notification.body),
            text: unescapeHtml(notification.body),
            idempotencyKey: notification.idempotencyKey,
          });
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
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
        const failure = error ?? "Recipient unavailable";
        await ctx.db.insert("notificationDeliveries", {
          organizationId: notification.organizationId,
          notificationId: notification._id,
          attempt: attemptNumber,
          provider,
          status: "failed",
          error: failure,
        });
        if (attemptNumber >= MAX_DELIVERY_ATTEMPTS) {
          await ctx.db.patch("notifications", notification._id, {
            status: "deadLetter",
            attempts: attemptNumber,
            nextAttemptAt: now,
            lastError: `dead-lettered after ${attemptNumber} attempts: ${failure}`,
          });
          deadLettered++;
          bump(notification.organizationId, "deadLettered");
        } else {
          const backoffMs = retryBackoffSeconds(notification.attempts) * 1000;
          await ctx.db.patch("notifications", notification._id, {
            attempts: attemptNumber,
            nextAttemptAt: now + backoffMs,
            lastError: failure,
          });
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
    return {
      processed: due.length,
      sent,
      retried,
      deadLettered,
      cancelled,
      deferred,
    };
  },
});

export const listNotifications = authzQuery({
  args: {
    status: v.optional(notificationStatusArg),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    if (!isStaffTier(ctx.actor.orgRole)) {
      throw new ConvexError("Forbidden: insufficient-role");
    }
    const limit = args.limit ?? 100;
    assertLimit(limit, 200);
    const status = args.status;
    const rows =
      status === undefined
        ? await ctx.db
            .query("notifications")
            .withIndex("by_org_created", (q) => q.eq("organizationId", org._id))
            .order("desc")
            .take(limit)
        : await ctx.db
            .query("notifications")
            .withIndex("by_org_status", (q) =>
              q.eq("organizationId", org._id).eq("status", status),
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
      lastError: row.lastError ?? null,
      sentAt: row.sentAt ?? null,
    }));
  },
});

export const listMyNotifications = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const limit = args.limit ?? 50;
    assertLimit(limit, 100);
    const rows = await ctx.db
      .query("notifications")
      .withIndex("by_org_recipient", (q) =>
        q
          .eq("organizationId", org._id)
          .eq("recipientProfileId", ctx.actor.profile._id),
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
  },
});

export const listNotificationDeliveries = authzQuery({
  args: { notificationId: v.id("notifications") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    if (!isStaffTier(ctx.actor.orgRole)) {
      throw new ConvexError("Forbidden: insufficient-role");
    }
    const notification = await ctx.db.get("notifications", args.notificationId);
    if (!notification || notification.organizationId !== org._id) {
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
      error: row.error ?? null,
      providerMessageId: row.providerMessageId ?? null,
      providerStatus: row.providerStatus ?? null,
      providerStatusUpdatedAt: row.providerStatusUpdatedAt ?? null,
      createdAt: row._creationTime,
    }));
  },
});
