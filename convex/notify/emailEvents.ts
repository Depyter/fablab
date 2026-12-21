// Resend delivery-event webhook handler. The Resend component calls this
// internal mutation for every verified email webhook event; it mirrors the
// provider status onto notificationDeliveries and audits failure-class events.
import { type EmailEvent, vOnEmailEventArgs } from "@convex-dev/resend";
import { internalMutation } from "../_generated/server";
import { writeAudit } from "../lib/audit";

const MAX_ERROR_LENGTH = 500;

// Monotonic provider-status precedence: out-of-order or replayed events must
// not regress delivery state. Terminal failures (bounced/failed) are leaves.
const PROVIDER_STATUS_RANK: Record<string, number> = {
  sent: 1,
  delivery_delayed: 1,
  delivered: 2,
  complained: 3,
  bounced: 4,
  failed: 4,
};

function toProviderStatus(eventType: string): string | null {
  switch (eventType) {
    case "email.sent":
      return "sent";
    case "email.delivered":
      return "delivered";
    case "email.delivery_delayed":
      return "delivery_delayed";
    case "email.complained":
      return "complained";
    case "email.bounced":
      return "bounced";
    case "email.failed":
      return "failed";
    default:
      // Engagement events (opened/clicked) and unknown event types do not
      // change delivery status.
      return null;
  }
}

function shouldApplyProviderStatus(
  currentStatus: string | undefined,
  nextStatus: string,
): boolean {
  if (currentStatus === undefined) return true;
  const currentRank = PROVIDER_STATUS_RANK[currentStatus] ?? 0;
  const nextRank = PROVIDER_STATUS_RANK[nextStatus] ?? 0;
  return nextRank > currentRank;
}

function toAuditAction(providerStatus: string): string | undefined {
  switch (providerStatus) {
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
    const reason =
      typeof data.failed?.reason === "string" ? data.failed.reason.trim() : "";
    return (reason || "Email failed").slice(0, MAX_ERROR_LENGTH);
  }
  if (event.type === "email.bounced") {
    return "Email bounced";
  }
  return null;
}

export const handleEmailEvent = internalMutation({
  args: vOnEmailEventArgs,
  handler: async (ctx, args) => {
    const providerStatus = toProviderStatus(args.event.type);
    if (providerStatus === null) {
      return { updated: 0, ignored: true };
    }

    const providerMessageId = String(args.id);
    const updatedAt = Date.now();
    const deliveryError = deliveryErrorForEvent(args.event);
    const auditAction = toAuditAction(providerStatus);

    const deliveries = await ctx.db
      .query("notificationDeliveries")
      .withIndex("by_provider_message", (q) =>
        q.eq("providerMessageId", providerMessageId),
      )
      .collect();

    let updated = 0;
    for (const row of deliveries) {
      if (!shouldApplyProviderStatus(row.providerStatus, providerStatus)) {
        continue;
      }
      const patch = {
        providerStatus,
        providerStatusUpdatedAt: updatedAt,
        ...(deliveryError !== null
          ? { status: "failed" as const, error: deliveryError }
          : {}),
      };
      await ctx.db.patch("notificationDeliveries", row._id, patch);
      updated++;
      if (auditAction !== undefined) {
        await writeAudit(ctx, {
          organizationId: row.organizationId,
          action: auditAction,
          targetType: "notificationDelivery",
          targetId: String(row._id),
          details: `providerStatus=${providerStatus}`,
        });
      }
    }

    return { updated, providerStatus };
  },
});
