import type { EmailEvent, EmailId } from "@convex-dev/resend";
import { ConvexError } from "convex/values";
import { applyQuietHoursZoned } from "../../shared/zonedTime";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { env } from "../_generated/server";
import { listBookingLinesByBooking } from "../bookings/bookingLines";
import { getBookingById } from "../bookings/bookingsManage";
import {
  getOccurrenceById,
  listRegistrationDocsByOccurrence,
} from "../events/helpers";
import {
  getMembershipForOrgUser,
  getOrganizationById,
  getProfileById,
  hasActiveOrgMembership,
  isActiveOrgMembership,
  isProfileSuspendedProfile,
} from "../identity/helpers";
import { writeAudit } from "../lib/audit";
import { assertBoundedRows } from "../lib/boundedRows";
import {
  assertEpochMs,
  assertNoControlChars,
  MAX_DATE_MS,
  resolveScanLimit,
} from "../lib/invariants";
import {
  idempotencyKey as buildIdempotencyKey,
  idempotencyKey as buildSharedIdempotencyKey,
  computeReminderTimes,
} from "../lib/notifications";
import { sanitizeProviderErrorMessage } from "../lib/providers/errors";
import {
  cancelScheduledJob,
  clampScheduledTimestamp,
  resolveFutureScheduleTime,
} from "../lib/scheduling";
import { truncateUtf16Safe } from "../lib/text";
import { sendNotificationEmail } from "./resend";
import type { NotificationTemplateData } from "./templateData";
import {
  buildNotificationEmailHtml,
  DEFAULT_NOTIFICATION_TEMPLATES,
  extractTemplatePlaceholders,
  normalizeRecipientEmail,
  renderNotificationSubject,
  renderTemplate,
  TEMPLATE_VARIABLES,
  unescapeHtml,
} from "./templateData";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

const DEFAULTS = {
  remindersOptOut: false,
  announcementsOptOut: false,
};

export async function getPreferencesFor(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
) {
  const row = await ctx.db
    .query("notificationPreferences")
    .withIndex("by_org_user", (q) =>
      q.eq("organizationId", organizationId).eq("userProfileId", userProfileId),
    )
    .first();
  if (!row) return { ...DEFAULTS };
  return {
    remindersOptOut: row.remindersOptOut,
    announcementsOptOut: row.announcementsOptOut,
  };
}

export async function setNotificationPreferencesForUser(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    userProfileId: Id<"userProfile">;
    remindersOptOut: boolean;
    announcementsOptOut: boolean;
  },
) {
  const existing = await ctx.db
    .query("notificationPreferences")
    .withIndex("by_org_user", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("userProfileId", args.userProfileId),
    )
    .first();
  const values = {
    remindersOptOut: args.remindersOptOut,
    announcementsOptOut: args.announcementsOptOut,
  };
  const preferenceId = existing
    ? existing._id
    : await ctx.db.insert("notificationPreferences", {
        organizationId: args.organizationId,
        userProfileId: args.userProfileId,
        ...values,
      });
  if (existing) {
    await ctx.db.patch("notificationPreferences", existing._id, values);
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.userProfileId,
    action: "notificationPreferences.updated",
    targetType: "notificationPreferences",
    targetId: preferenceId,
    details: `remindersOptOut=${args.remindersOptOut} announcementsOptOut=${args.announcementsOptOut}`,
  });
  return values;
}

type SettingsDbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

type SettingsWriteCtx = Pick<MutationCtx, "db">;

export const DEFAULT_NOTIFICATION_SETTINGS = {
  quietHoursEnabled: false,
  quietHoursStartMinute: 22 * 60,
  quietHoursEndMinute: 7 * 60,
  reminderOffsetsMinutes: [60],
};

function assertMinuteOfDay(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1439) {
    throw new ConvexError(`${field} must be an integer in [0, 1439]`);
  }
}

async function findSettingsRow(
  ctx: SettingsDbCtx,
  organizationId: Id<"organizations">,
) {
  return await ctx.db
    .query("notificationSettings")
    .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
    .first();
}

export async function getNotificationSettingsForOrg(
  ctx: SettingsDbCtx,
  organizationId: Id<"organizations">,
) {
  const row = await findSettingsRow(ctx, organizationId);
  if (!row) {
    return {
      ...DEFAULT_NOTIFICATION_SETTINGS,
      reminderOffsetsMinutes: [
        ...DEFAULT_NOTIFICATION_SETTINGS.reminderOffsetsMinutes,
      ],
    };
  }
  return {
    quietHoursEnabled: row.quietHoursEnabled,
    quietHoursStartMinute: row.quietHoursStartMinute,
    quietHoursEndMinute: row.quietHoursEndMinute,
    reminderOffsetsMinutes: row.reminderOffsetsMinutes,
  };
}

function normalizeReminderOffsets(offsets: ReadonlyArray<number>): number[] {
  if (offsets.length > 10) {
    throw new ConvexError("At most 10 reminder offsets are supported");
  }
  const seen = new Set<number>();
  for (const offset of offsets) {
    if (!Number.isSafeInteger(offset) || offset < 1 || offset > 7 * 24 * 60) {
      throw new ConvexError(
        "reminderOffsetsMinutes entries must be positive integers in [1, 10080]",
      );
    }
    if (seen.has(offset)) {
      throw new ConvexError("reminderOffsetsMinutes contains duplicates");
    }
    seen.add(offset);
  }
  return [...offsets].sort((a, b) => a - b);
}

export async function upsertNotificationSettingsForOrg(
  ctx: SettingsWriteCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    quietHoursEnabled: boolean;
    quietHoursStartMinute: number;
    quietHoursEndMinute: number;
    reminderOffsetsMinutes: number[];
  },
) {
  assertMinuteOfDay(args.quietHoursStartMinute, "quietHoursStartMinute");
  assertMinuteOfDay(args.quietHoursEndMinute, "quietHoursEndMinute");
  if (
    args.quietHoursEnabled &&
    args.quietHoursStartMinute === args.quietHoursEndMinute
  ) {
    throw new ConvexError("Quiet hours start and end must differ when enabled");
  }
  const reminderOffsetsMinutes = normalizeReminderOffsets(
    args.reminderOffsetsMinutes,
  );
  const existing = await findSettingsRow(ctx, args.organizationId);
  const values = {
    quietHoursEnabled: args.quietHoursEnabled,
    quietHoursStartMinute: args.quietHoursStartMinute,
    quietHoursEndMinute: args.quietHoursEndMinute,
    reminderOffsetsMinutes,
    updatedBy: args.actorProfileId,
  };
  if (existing) {
    await ctx.db.patch("notificationSettings", existing._id, values);
  } else {
    await ctx.db.insert("notificationSettings", {
      organizationId: args.organizationId,
      ...values,
    });
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "notificationSettings.updated",
    targetType: "notificationSettings",
    targetId: args.organizationId,
    details: `quiet=${args.quietHoursEnabled} offsets=${reminderOffsetsMinutes.join(",")}`,
  });
  return {
    quietHoursEnabled: args.quietHoursEnabled,
    quietHoursStartMinute: args.quietHoursStartMinute,
    quietHoursEndMinute: args.quietHoursEndMinute,
    reminderOffsetsMinutes,
  };
}

export type NotificationChannel = "email" | "inApp";

type MutationDbCtx = Pick<MutationCtx, "db">;

function assertTemplateField(value: string, field: string): string {
  if (!value.trim()) throw new ConvexError(`${field} must not be empty`);
  if (value.length > 5000) {
    throw new ConvexError(`${field} must be at most 5000 characters`);
  }
  return value;
}

function validateTemplatePlaceholders(
  template: string,
  field: string,
  allowed: ReadonlyArray<string>,
): void {
  let placeholders: string[];
  try {
    placeholders = extractTemplatePlaceholders(template);
  } catch (e) {
    throw new ConvexError(
      `${field}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const allowedSet = new Set(allowed);
  for (const key of placeholders) {
    if (!allowedSet.has(key)) {
      throw new ConvexError(
        `${field} uses unknown placeholder: ${key} (allowed: ${allowed.join(", ")})`,
      );
    }
  }
}

function findTemplateRow(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  key: string,
  channel: NotificationChannel,
) {
  return ctx.db
    .query("notificationTemplates")
    .withIndex("by_org_key_channel", (q) =>
      q
        .eq("organizationId", organizationId)
        .eq("key", key)
        .eq("channel", channel),
    )
    .first();
}

export async function resolveTemplate(
  ctx: { db: QueryCtx["db"] },
  organizationId: Id<"organizations">,
  key: string,
  channel: NotificationChannel,
): Promise<NotificationTemplateData> {
  const row = await findTemplateRow(ctx, organizationId, key, channel);
  if (row && row.status === "active") {
    return {
      subjectTemplate: row.subjectTemplate,
      bodyTemplate: row.bodyTemplate,
    };
  }
  const fallback = Object.hasOwn(DEFAULT_NOTIFICATION_TEMPLATES, key)
    ? DEFAULT_NOTIFICATION_TEMPLATES[key]
    : undefined;
  if (!fallback) {
    throw new ConvexError(`No notification template for key: ${key}`);
  }
  return { ...fallback };
}

export async function getNotificationTemplateById(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  templateId: Id<"notificationTemplates">,
): Promise<Doc<"notificationTemplates"> | null> {
  const template = await ctx.db.get("notificationTemplates", templateId);
  if (!template || template.organizationId !== organizationId) return null;
  return template;
}

export async function upsertNotificationTemplateForOrg(
  ctx: MutationDbCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    key: string;
    channel: NotificationChannel;
    subjectTemplate: string;
    bodyTemplate: string;
  },
) {
  const key = args.key.trim();
  if (!key || key.length > 100 || !/^[a-zA-Z0-9._-]+$/.test(key)) {
    throw new ConvexError(
      "Template key must be 1-100 chars of letters, digits, dot, underscore or dash",
    );
  }
  if (!Object.hasOwn(DEFAULT_NOTIFICATION_TEMPLATES, key)) {
    throw new ConvexError(`Unknown notification template key: ${key}`);
  }
  const allowed: readonly string[] = Object.hasOwn(TEMPLATE_VARIABLES, key)
    ? (TEMPLATE_VARIABLES[key] ?? [])
    : [];
  const subjectTemplate = assertTemplateField(
    args.subjectTemplate,
    "subjectTemplate",
  );
  const bodyTemplate = assertTemplateField(args.bodyTemplate, "bodyTemplate");
  validateTemplatePlaceholders(subjectTemplate, "subjectTemplate", allowed);
  validateTemplatePlaceholders(bodyTemplate, "bodyTemplate", allowed);
  const dummyVars = Object.fromEntries(allowed.map((k) => [k, "x"]));
  try {
    renderTemplate(subjectTemplate, dummyVars);
    renderTemplate(bodyTemplate, dummyVars);
  } catch (e) {
    throw new ConvexError(
      `Invalid notification template: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const existing = await findTemplateRow(
    ctx,
    args.organizationId,
    key,
    args.channel,
  );
  const values = {
    subjectTemplate,
    bodyTemplate,
    status: "active" as const,
    updatedBy: args.actorProfileId,
  };
  const templateId = existing
    ? existing._id
    : await ctx.db.insert("notificationTemplates", {
        organizationId: args.organizationId,
        key,
        channel: args.channel,
        ...values,
      });
  if (existing) {
    await ctx.db.patch("notificationTemplates", existing._id, values);
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "notificationTemplate.upserted",
    targetType: "notificationTemplate",
    targetId: templateId,
    details: `${key}:${args.channel}`,
  });
  return { templateId };
}

export async function archiveNotificationTemplateForOrg(
  ctx: MutationDbCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    templateId: Id<"notificationTemplates">;
  },
): Promise<void> {
  const template = await getNotificationTemplateById(
    ctx,
    args.organizationId,
    args.templateId,
  );
  if (!template) {
    throw new ConvexError("Notification template not found");
  }
  await ctx.db.patch("notificationTemplates", template._id, {
    status: "archived",
    updatedBy: args.actorProfileId,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "notificationTemplate.archived",
    targetType: "notificationTemplate",
    targetId: template._id,
    details: `${template.key}:${template.channel}`,
  });
}

export async function listNotificationTemplatesForOrg(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
): Promise<Array<Doc<"notificationTemplates">>> {
  return await ctx.db
    .query("notificationTemplates")
    .withIndex("by_org_created", (q) => q.eq("organizationId", organizationId))
    .order("desc")
    .take(200);
}

export {
  buildNotificationEmailHtml,
  normalizeRecipientEmail,
} from "./templateData";

const NOTIFICATION_FROM = "Iskolab <notifications@fablab.harleyvan.com>";

const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

const MAX_ERROR_LENGTH = 500;

const MAX_NOTIFICATION_FAILURE_SCAN_LIMIT = 200;

const DEFAULT_NOTIFICATION_FAILURE_SCAN_LIMIT = 100;

const DEFAULT_NOTIFICATION_FAILURE_RECENT_LIMIT = 5;

const MAX_NOTIFICATION_STATUS_SCAN_ROWS = 2000;

const DEFAULT_NOTIFICATION_STATUS_SCAN_LIMIT = 2000;

const MAX_PENDING_AGGREGATE_CANCEL_LIMIT = 500;

const AGGREGATE_CANCEL_BATCH_SIZE = 200;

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
  return sanitizeProviderErrorMessage(error, {
    fallback,
    maxLength: MAX_ERROR_LENGTH,
    extraSecrets: [
      env.RESEND_API_KEY?.trim(),
      env.RESEND_WEBHOOK_SECRET?.trim(),
    ].filter((secret): secret is string => Boolean(secret)),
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
  return { subject, body, fireAt };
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
  reason: string,
  audit?: { action: string; details: string },
): Promise<void> {
  await ctx.db.patch("notifications", notification._id, {
    status: "cancelled",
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
): Promise<void> {
  await ctx.db.patch("notifications", notification._id, {
    status: "deadLetter",
    attempts: attemptNumber,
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
    internal.notify.mutations.sendScheduledNotification,
    { notificationId },
  );
  await ctx.db.patch("notifications", notificationId, {
    scheduledFunctionId: jobId,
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
    await ctx.db.patch("notifications", notification._id, {
      status: "sent",
      attempts: attemptNumber,
      sentAt: now,
      lastError: undefined,
      scheduledFunctionId: undefined,
    });
    return "sent";
  }
  const failEmail = async (reason: string): Promise<"deadLettered"> => {
    await deadLetterNotification(
      ctx,
      notification,
      attemptNumber,
      boundProviderError(reason),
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
    await ctx.db.patch("notifications", notification._id, {
      status: "sent",
      attempts: attemptNumber,
      sentAt: now,
      lastError: undefined,
      scheduledFunctionId: undefined,
      providerMessageId,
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
  options: { skipQuietCheck?: boolean } = {},
): Promise<DeliveryOutcome> {
  const evaluated = await evaluateNotificationDelivery(ctx, notification, now);
  if (evaluated.cancelReason !== null) {
    await cancelNotification(
      ctx,
      notification,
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
    await cancelNotification(ctx, notification, "Recipient opted out", {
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
    );
    return "deadLettered";
  }
  if (!options.skipQuietCheck) {
    let deferredTo: number;
    try {
      deferredTo = await quietDeferredAt(ctx, notification.organizationId, now);
    } catch (error) {
      await deadLetterNotification(
        ctx,
        notification,
        notification.attempts + 1,
        sanitizeFailure(error),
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
        );
        return "deadLettered";
      }
      await ctx.db.patch("notifications", notification._id, {
        fireAt: deferredTarget,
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
        );
        return "deadLettered";
      }
      return "deferred";
    }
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
  let fireAt: number;
  if (input.preRendered !== undefined) {
    subject = input.preRendered.subject;
    body = input.preRendered.body;
    fireAt = clampScheduledTimestamp(
      assertEpochMs(input.preRendered.fireAt, "fireAt"),
    );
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
    status: "pending",
    idempotencyKey: dedupKey,
    fireAt,
    attempts: 0,
  });
  if (input.deferDelivery === true) {
    let jobId: Id<"_scheduled_functions">;
    if (fireAt > now) {
      jobId = await ctx.scheduler.runAt(
        fireAt,
        internal.notify.mutations.sendScheduledNotification,
        { notificationId },
      );
    } else {
      jobId = await ctx.scheduler.runAfter(
        0,
        internal.notify.mutations.sendScheduledNotification,
        { notificationId },
      );
    }
    await ctx.db.patch("notifications", notificationId, {
      scheduledFunctionId: jobId,
    });
    return { notificationId, deduplicated: false };
  }
  const notification = await ctx.db.get("notifications", notificationId);
  if (notification) {
    await prepareNotification(ctx, notification, now, {
      skipQuietCheck: input.preRendered === undefined && fireAt <= now,
    });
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

async function cancelNotificationBatch(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  args: AggregateArg & { reason: string },
): Promise<number> {
  const rows = await ctx.db
    .query("notifications")
    .withIndex("by_org_aggregate", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("aggregateType", args.aggregateType)
        .eq("aggregateId", args.aggregateId)
        .eq("status", "pending"),
    )
    .take(AGGREGATE_CANCEL_BATCH_SIZE + 1);
  const hasMore = rows.length > AGGREGATE_CANCEL_BATCH_SIZE;
  const batch = hasMore ? rows.slice(0, AGGREGATE_CANCEL_BATCH_SIZE) : rows;
  const cancelled = await cancelNotificationRows(
    ctx,
    batch,
    args.reason,
    args.organizationId,
    args.aggregateId,
  );
  if (hasMore) {
    await ctx.scheduler.runAfter(
      0,
      internal.notify.mutations.continueCancelNotificationsForAggregate,
      args,
    );
  }
  return cancelled;
}

export async function continueCancelNotificationsForAggregate(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  args: AggregateArg & { reason: string },
): Promise<number> {
  return await cancelNotificationBatch(ctx, {
    organizationId: args.organizationId,
    aggregateType: args.aggregateType,
    aggregateId: args.aggregateId,
    reason: assertCancelReason(args.reason),
  });
}

export async function cancelNotificationsForAggregate(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  args: AggregateArg & { reason?: string },
  options?: { reason?: string },
): Promise<number> {
  return await cancelNotificationBatch(ctx, {
    organizationId: args.organizationId,
    aggregateType: args.aggregateType,
    aggregateId: args.aggregateId,
    reason: assertCancelReason(
      options?.reason ?? args.reason ?? "Aggregate cancelled",
    ),
  });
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
  const rows = await ctx.db
    .query("notifications")
    .withIndex("by_org_aggregate", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("aggregateType", args.aggregateType)
        .eq("aggregateId", args.aggregateId)
        .eq("status", "pending"),
    )
    .take(limit + 1);
  if (rows.length > limit) {
    throw new ConvexError(
      `Too many notifications for aggregate cancellation (max ${limit})`,
    );
  }
  const cancellable =
    templateFilter === null
      ? rows
      : rows.filter((row) => templateFilter.has(row.templateKey));
  return await cancelNotificationRows(
    ctx,
    cancellable,
    reason,
    args.organizationId,
    args.aggregateId,
  );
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

export { MAX_NOTIFICATION_STATUS_SCAN_ROWS };

const MAX_TITLE_LENGTH = 200;

const MAX_MESSAGE_LENGTH = 4000;

const MAX_ANNOUNCEMENT_RECIPIENTS = 500;

const ANNOUNCEMENT_RECIPIENT_STATUSES = [
  "registered",
  "confirmed",
  "checkedIn",
  "attended",
] as const;

function normalizeAnnouncementField(
  raw: string,
  field: string,
  maxLength: number,
): string {
  const value = raw.trim();
  assertNoControlChars(value, field, { allowNewlinesAndTabs: true });
  if (value.length < 1 || value.length > maxLength) {
    throw new ConvexError(`${field} must be 1-${maxLength} characters`);
  }
  return value;
}

async function collectAnnouncementRecipients(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
): Promise<Array<Id<"userProfile">>> {
  const seen = new Set<Id<"userProfile">>();
  const recipientIds: Array<Id<"userProfile">> = [];
  for (const status of ANNOUNCEMENT_RECIPIENT_STATUSES) {
    const { rows, truncated } = await listRegistrationDocsByOccurrence(ctx, {
      occurrenceId,
      status,
      limit: MAX_ANNOUNCEMENT_RECIPIENTS,
    });
    if (truncated) {
      throw new ConvexError(
        "Occurrence has too many recipients for a single announcement",
      );
    }
    for (const registration of rows) {
      if (registration.organizationId !== organizationId) continue;
      const participantId = registration.participantProfileId;
      if (seen.has(participantId)) continue;
      if (seen.size >= MAX_ANNOUNCEMENT_RECIPIENTS) {
        throw new ConvexError(
          "Occurrence has too many recipients for a single announcement",
        );
      }
      seen.add(participantId);
      recipientIds.push(participantId);
    }
  }
  return recipientIds;
}

export async function sendAnnouncementForOrg(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    actorProfileId: Id<"userProfile">;
    title: string;
    message: string;
  },
) {
  const title = normalizeAnnouncementField(
    args.title,
    "title",
    MAX_TITLE_LENGTH,
  );
  const message = normalizeAnnouncementField(
    args.message,
    "message",
    MAX_MESSAGE_LENGTH,
  );
  const occurrence = await getOccurrenceById(ctx, {
    organizationId: args.organizationId,
    occurrenceId: args.occurrenceId,
  });
  if (!occurrence) {
    throw new ConvexError("Occurrence not found in this organization");
  }
  if (occurrence.status === "cancelled") {
    throw new ConvexError("Occurrence is cancelled");
  }
  const recipientIds = await collectAnnouncementRecipients(
    ctx,
    args.organizationId,
    occurrence._id,
  );

  const now = Date.now();
  const payload = { title, message };
  const preRendered: RenderedNotification | undefined =
    recipientIds.length > 0
      ? await renderNotificationContent(ctx, {
          organizationId: args.organizationId,
          templateKey: "announcement.generic",
          channel: "email",
          payload,
          now,
        })
      : undefined;
  const announcementId = await ctx.db.insert("commsAnnouncements", {
    organizationId: args.organizationId,
    occurrenceId: occurrence._id,
    sentBy: args.actorProfileId,
    title,
    message,
  });

  let recipientCount = 0;
  for (const participantId of recipientIds) {
    const profile = await getProfileById(ctx, participantId);
    if (!profile || isProfileSuspendedProfile(profile, now)) continue;
    const membership = await getMembershipForOrgUser(
      ctx,
      args.organizationId,
      participantId,
    );
    if (!isActiveOrgMembership(membership)) continue;
    const preferences = await getPreferencesFor(
      ctx,
      args.organizationId,
      participantId,
    );
    if (preferences.announcementsOptOut) continue;
    await enqueueNotification(ctx, {
      organizationId: args.organizationId,
      recipientProfileId: participantId,
      channel: "email",
      templateKey: "announcement.generic",
      eventType: "announcement",
      aggregateType: "occurrence",
      aggregateId: occurrence._id,
      payload,
      idempotencyKey: buildIdempotencyKey([
        "announcement",
        String(announcementId),
        String(participantId),
      ]),
      now,
      deferDelivery: true,
      preRendered,
    });
    recipientCount++;
  }

  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "announcement.sent",
    targetType: "commsAnnouncement",
    targetId: announcementId,
    details: `occurrence=${occurrence._id} recipients=${recipientCount}`,
  });
  return { announcementId, recipientCount };
}

const MAX_PROVIDER_MESSAGE_NOTIFICATIONS = 500;

const MAX_PROVIDER_ERROR_LENGTH = 500;

const EVENT_STATUS: Readonly<Record<string, string>> = {
  "email.sent": "sent",
  "email.delivered": "delivered",
  "email.delivery_delayed": "delivery_delayed",
  "email.complained": "complained",
  "email.bounced": "bounced",
  "email.failed": "failed",
};

const STATUS_RANK: Readonly<Record<string, number>> = {
  waiting: 0,
  queued: 1,
  sent: 2,
  delivery_delayed: 3,
  delivered: 4,
  complained: 5,
  bounced: 6,
  failed: 6,
  cancelled: 100,
};

const TERMINAL_STATUSES = new Set(["bounced", "failed", "cancelled"]);

function providerStatusAuditAction(status: string): string | undefined {
  switch (status) {
    case "failed":
      return "notification.emailFailed";
    case "bounced":
      return "notification.emailBounced";
    case "complained":
      return "notification.emailComplained";
    default:
      return undefined;
  }
}

function deliveryErrorForEvent(event: EmailEvent): string | null {
  if (event.type === "email.failed") {
    const data: { failed?: { reason?: unknown } } = event.data;
    return sanitizeProviderErrorMessage(data.failed?.reason, {
      fallback: "Email failed",
      maxLength: MAX_PROVIDER_ERROR_LENGTH,
    });
  }
  return event.type === "email.bounced" ? "Email bounced" : null;
}

export function shouldAdvanceProviderStatus(
  currentStatus: string | undefined,
  nextStatus: string,
): boolean {
  if (!Object.hasOwn(STATUS_RANK, nextStatus)) return false;
  if (currentStatus === undefined) return true;
  if (!Object.hasOwn(STATUS_RANK, currentStatus)) return false;
  if (TERMINAL_STATUSES.has(currentStatus)) return false;
  return (STATUS_RANK[nextStatus] ?? -1) > (STATUS_RANK[currentStatus] ?? -1);
}

/** Apply a verified Resend event; unknown types ignored, cross-org fails closed. */
export async function processEmailEvent(
  ctx: { db: MutationCtx["db"] },
  args: { id: EmailId; event: EmailEvent },
) {
  const providerStatus = Object.hasOwn(EVENT_STATUS, args.event.type)
    ? EVENT_STATUS[args.event.type]
    : undefined;
  if (providerStatus === undefined) {
    return { updated: 0, ignored: true };
  }
  const providerMessageId = String(args.id);
  const updatedAt = Date.now();
  const failure = deliveryErrorForEvent(args.event);
  const notifications = assertBoundedRows(
    await ctx.db
      .query("notifications")
      .withIndex("by_provider_message", (q) =>
        q.eq("providerMessageId", providerMessageId),
      )
      .take(MAX_PROVIDER_MESSAGE_NOTIFICATIONS + 1),
    MAX_PROVIDER_MESSAGE_NOTIFICATIONS,
    "Notifications for provider message",
  );
  const organizationIds = new Set(
    notifications.map((row) => row.organizationId),
  );
  if (organizationIds.size > 1) {
    await writeAudit(ctx, {
      action: "notification.emailProviderMessageCollision",
      targetType: "notification",
      targetId: providerMessageId,
      details: `providerStatus=${providerStatus} notifications=${notifications.length} organizations=${organizationIds.size}`,
    });
    return { updated: 0, providerStatus };
  }
  const auditAction = providerStatusAuditAction(providerStatus);
  let updated = 0;
  for (const row of notifications) {
    if (!shouldAdvanceProviderStatus(row.providerStatus, providerStatus)) {
      continue;
    }
    await ctx.db.patch("notifications", row._id, {
      providerStatus,
      providerStatusUpdatedAt: updatedAt,
      ...(failure !== null ? { lastError: failure } : {}),
    });
    if (auditAction !== undefined) {
      await writeAudit(ctx, {
        organizationId: row.organizationId,
        action: auditAction,
        targetType: "notification",
        targetId: String(row._id),
        details: `providerStatus=${providerStatus}`,
      });
    }
    updated++;
  }
  return { updated, providerStatus };
}

const MAX_REMINDER_ERROR_LENGTH = 500;

const DEFAULT_SCHEDULED_CANCEL_LIMIT = 500;

const MAX_SCHEDULED_CANCEL_LIMIT = 500;

const AGGREGATE_REMINDER_CANCEL_BATCH_SIZE = 200;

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
    internal.notify.mutations.fireReminder,
    { reminderId },
  );
  await ctx.db.patch("reminders", reminderId, {
    scheduledFunctionId: jobId,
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
  const settings = await getNotificationSettingsForOrg(
    ctx,
    args.organizationId,
  );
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
): Promise<void> {
  const attempts = (reminder.attempts ?? 0) + 1;
  const lastError = sanitizeReminderError(error);
  await ctx.db.patch("reminders", reminder._id, {
    status: "failed",
    attempts,
    lastError,
    scheduledFunctionId: undefined,
  });
  await writeAudit(ctx, {
    organizationId: reminder.organizationId,
    action: "reminder.failed",
    targetType: "reminder",
    targetId: reminder._id,
    details: lastError,
  });
  console.error(`Reminder ${reminder._id} failed: ${lastError}`);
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
    const settings = await getNotificationSettingsForOrg(
      ctx,
      reminder.organizationId,
    );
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
    await recordReminderFailure(ctx, reminder, error);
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

async function cancelReminderBatch(
  ctx: ReminderWriteCtx,
  args: AggregateArg & { reason: string },
): Promise<number> {
  const rows = await ctx.db
    .query("reminders")
    .withIndex("by_aggregate", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("aggregateType", args.aggregateType)
        .eq("aggregateId", args.aggregateId)
        .eq("status", "scheduled"),
    )
    .take(AGGREGATE_REMINDER_CANCEL_BATCH_SIZE + 1);
  const hasMore = rows.length > AGGREGATE_REMINDER_CANCEL_BATCH_SIZE;
  const batch = hasMore
    ? rows.slice(0, AGGREGATE_REMINDER_CANCEL_BATCH_SIZE)
    : rows;
  const cancelled = await cancelReminderRows(
    ctx,
    batch,
    args.reason,
    args.organizationId,
    args.aggregateId,
  );
  if (hasMore) {
    await ctx.scheduler.runAfter(
      0,
      internal.notify.mutations.continueCancelRemindersForAggregate,
      args,
    );
  }
  return cancelled;
}

export async function continueCancelRemindersForAggregate(
  ctx: ReminderWriteCtx,
  args: AggregateArg & { reason: string },
): Promise<number> {
  return await cancelReminderBatch(ctx, {
    organizationId: args.organizationId,
    aggregateType: args.aggregateType,
    aggregateId: args.aggregateId,
    reason: assertCancelReason(args.reason),
  });
}

export async function cancelRemindersForAggregate(
  ctx: ReminderWriteCtx,
  args: AggregateArg & { reason?: string },
  options?: { reason?: string },
): Promise<number> {
  const reason = assertCancelReason(
    options?.reason ?? args.reason ?? "Aggregate cancelled",
  );
  const cancelled = await cancelReminderBatch(ctx, {
    organizationId: args.organizationId,
    aggregateType: args.aggregateType,
    aggregateId: args.aggregateId,
    reason,
  });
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

/** Cap-bounded (500) scheduled-only cancel; throws before writes. */
export async function cancelScheduledRemindersForAggregate(
  ctx: ReminderWriteCtx,
  args: AggregateArg & { reason: string; limit?: number },
) {
  const limit = resolveScanLimit(args.limit, MAX_SCHEDULED_CANCEL_LIMIT, {
    defaultLimit: DEFAULT_SCHEDULED_CANCEL_LIMIT,
  });
  const reason = assertCancelReason(args.reason);
  const rows = await ctx.db
    .query("reminders")
    .withIndex("by_aggregate", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("aggregateType", args.aggregateType)
        .eq("aggregateId", args.aggregateId)
        .eq("status", "scheduled"),
    )
    .take(limit + 1);
  if (rows.length > limit) {
    throw new ConvexError(
      `Too many reminders for aggregate cancellation (max ${limit})`,
    );
  }
  return await cancelReminderRows(
    ctx,
    rows,
    reason,
    args.organizationId,
    args.aggregateId,
  );
}
