// Resend delivery-event service: monotonic provider-status patches.
import type { EmailEvent, EmailId } from "@convex-dev/resend";
import type { MutationCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import {
  applyProviderStatusUpdate,
  deliveryErrorForEvent,
} from "./providerStatus";

const MAX_PROVIDER_MESSAGE_DELIVERIES = 500;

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
  const deliveryError = deliveryErrorForEvent(args.event);
  const deliveries = assertBoundedRows(
    await ctx.db
      .query("notificationDeliveries")
      .withIndex("by_provider_message", (q) =>
        q.eq("providerMessageId", providerMessageId),
      )
      .take(MAX_PROVIDER_MESSAGE_DELIVERIES + 1),
    MAX_PROVIDER_MESSAGE_DELIVERIES,
    "Notification deliveries for provider message",
  );
  const organizationIds = new Set(deliveries.map((row) => row.organizationId));
  if (organizationIds.size > 1) {
    await writeAudit(ctx, {
      action: "notification.emailProviderMessageCollision",
      targetType: "notificationDelivery",
      targetId: providerMessageId,
      details: `providerStatus=${providerStatus} deliveries=${deliveries.length} organizations=${organizationIds.size}`,
    });
    return { updated: 0, providerStatus };
  }
  let updated = 0;
  for (const row of deliveries) {
    if (!shouldAdvanceProviderStatus(row.providerStatus, providerStatus)) {
      continue;
    }
    await applyProviderStatusUpdate(ctx, row, {
      providerStatus,
      providerStatusUpdatedAt: updatedAt,
      failure: deliveryError,
    });
    updated++;
  }
  return { updated, providerStatus };
}
