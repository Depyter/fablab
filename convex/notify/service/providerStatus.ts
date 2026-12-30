// Shared provider-status helpers for notification deliveries: monotonic status
// patches, failure-message normalization, and audit action classification used
// by both the delivery reconciliation sweep and the Resend webhook handler.
import type { EmailEvent } from "@convex-dev/resend";
import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import { sanitizeProviderErrorMessage } from "../../lib/providers/errors";
import type { ProviderEmailStatus } from "../../lib/providers/resend";

export const MAX_PROVIDER_ERROR_LENGTH = 500;

/** Audit action for provider statuses that need staff-visible failure records. */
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

/** Normalize a provider failure status into a bounded, redacted error message. */
export function providerFailureMessage(
  status: ProviderEmailStatus,
): string | null {
  if (status.status === "bounced") return "Email bounced";
  if (status.status === "failed") {
    const reason = status.errorMessage?.trim() ?? "";
    return sanitizeProviderErrorMessage(reason, {
      fallback: "Email failed",
      maxLength: MAX_PROVIDER_ERROR_LENGTH,
    });
  }
  return null;
}

/** Failure message for a verified Resend webhook event, or null otherwise. */
export function deliveryErrorForEvent(event: EmailEvent): string | null {
  if (event.type === "email.failed") {
    const data: { failed?: { reason?: unknown } } = event.data;
    return sanitizeProviderErrorMessage(data.failed?.reason, {
      fallback: "Email failed",
      maxLength: MAX_PROVIDER_ERROR_LENGTH,
    });
  }
  if (event.type === "email.bounced") {
    return "Email bounced";
  }
  return null;
}

interface ProviderStatusUpdate {
  providerStatus: string;
  providerStatusUpdatedAt: number;
  failure: string | null;
}

type DeliveryAgingExtras = Partial<
  Pick<
    Doc<"notificationDeliveries">,
    | "providerReconcileMisses"
    | "providerReconcileDone"
    | "nextProviderReconcileAt"
  >
>;

/**
 * Apply a monotonic provider-status patch to one delivery row and write the
 * matching failure audit when the new status warrants one.
 */
export async function applyProviderStatusUpdate(
  ctx: { db: MutationCtx["db"] },
  delivery: Pick<Doc<"notificationDeliveries">, "_id" | "organizationId">,
  update: ProviderStatusUpdate,
  extras: DeliveryAgingExtras = {},
): Promise<void> {
  await ctx.db.patch("notificationDeliveries", delivery._id, {
    providerStatus: update.providerStatus,
    providerStatusUpdatedAt: update.providerStatusUpdatedAt,
    ...(update.failure !== null
      ? { status: "failed" as const, error: update.failure }
      : {}),
    ...extras,
  });
  const auditAction = providerStatusAuditAction(update.providerStatus);
  if (auditAction !== undefined) {
    await writeAudit(ctx, {
      organizationId: delivery.organizationId,
      action: auditAction,
      targetType: "notificationDelivery",
      targetId: String(delivery._id),
      details: `providerStatus=${update.providerStatus}`,
    });
  }
}
