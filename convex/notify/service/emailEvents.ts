// Resend delivery-event service: monotonic provider-status patches on notifications.
import type { EmailEvent, EmailId } from "@convex-dev/resend";
import type { MutationCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import { sanitizeProviderErrorMessage } from "../../lib/providers/errors";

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
