// Resend delivery-event service: notificationDeliveries status/error patches.
import type { EmailEvent, EmailId } from "@convex-dev/resend";
import type { MutationCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import {
  type NormalizedProviderEmailStatus,
  shouldAdvanceProviderStatus,
} from "../../lib/providers/resend";
import {
  applyProviderStatusUpdate,
  deliveryErrorForEvent,
} from "./providerStatus";

/** Fail-closed cap for delivery rows updated by one provider message event. */
const MAX_PROVIDER_MESSAGE_DELIVERIES = 500;

type EmailEventProviderStatus = Extract<
  NormalizedProviderEmailStatus,
  | "sent"
  | "delivery_delayed"
  | "delivered"
  | "complained"
  | "bounced"
  | "failed"
>;

const EVENT_STATUS: Readonly<Record<string, EmailEventProviderStatus>> = {
  "email.sent": "sent",
  "email.delivered": "delivered",
  "email.delivery_delayed": "delivery_delayed",
  "email.complained": "complained",
  "email.bounced": "bounced",
  "email.failed": "failed",
};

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

  // Fail closed when a providerMessageId is reused across tenants.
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
