// Resend delivery-event webhook domain service: owns `notificationDeliveries`
// status/error patches and failure-class audit writes for verified Resend
// email events. The internal mutation in ../emailEvents.ts stays a thin
// validator wrapper over `processEmailEvent`.
import type { EmailEvent, EmailId } from "@convex-dev/resend";
import type { MutationCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import {
  type NormalizedProviderEmailStatus,
  shouldAdvanceProviderStatus,
} from "../../lib/providers/resend";

const MAX_ERROR_LENGTH = 500;
/**
 * Fail-closed cap for delivery rows updated by one provider message event:
 * status advancement and failure audits must cover every matching row.
 */
const MAX_PROVIDER_MESSAGE_DELIVERIES = 500;

/** Provider statuses this webhook maps from Resend email event types. */
type EmailEventProviderStatus = Extract<
  NormalizedProviderEmailStatus,
  | "sent"
  | "delivery_delayed"
  | "delivered"
  | "complained"
  | "bounced"
  | "failed"
>;

function toProviderStatus(eventType: string): EmailEventProviderStatus | null {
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

/** Input for processing one verified Resend email webhook event. */
export interface ProcessEmailEventArgs {
  id: EmailId;
  event: EmailEvent;
}

/** Outcome of applying a Resend webhook event to matching delivery rows. */
export interface ProcessEmailEventResult {
  updated: number;
  ignored?: boolean;
  providerStatus?: string;
}

/**
 * Apply one verified Resend email event to every `notificationDeliveries` row
 * whose `providerMessageId` equals the event's email id (bounded by the
 * `by_provider_message` index):
 * - Engagement/unknown event types are ignored: returns
 *   `{ updated: 0, ignored: true }` and writes nothing.
 * - Mapped events resolve the provider status and advance each row only when
 *   the provider adapter's fail-closed monotonic rule allows it: undefined
 *   current always advances; unknown stored statuses fail closed (never
 *   overwritten); terminal statuses (`bounced`/`failed`/`cancelled`) are never
 *   superseded; otherwise the next status must outrank the stored status
 *   (complained upgrades delivered but not bounced/failed). Patch sets
 *   `providerStatus`, `providerStatusUpdatedAt`
 *   (single `Date.now()` for the whole event), and for bounced/failed also
 *   `status: "failed"` with a bounded PII-free error ("Email bounced" or the
 *   trimmed failed reason defaulting to "Email failed", max 500 chars).
 * - Only rows actually advanced are counted and, for failed/bounced/complained,
 *   audited once per row as `notification.emailFailed`/`Bounced`/`Complained`
 *   with `details: "providerStatus=<status>"` and no PII.
 * Returns `{ updated, providerStatus }` (updated may be 0 when no matching
 * rows or no rows advanced).
 */
export async function processEmailEvent(
  ctx: { db: MutationCtx["db"] },
  args: ProcessEmailEventArgs,
): Promise<ProcessEmailEventResult> {
  const providerStatus = toProviderStatus(args.event.type);
  if (providerStatus === null) {
    return { updated: 0, ignored: true };
  }

  const providerMessageId = String(args.id);
  const updatedAt = Date.now();
  const deliveryError = deliveryErrorForEvent(args.event);
  const auditAction = toAuditAction(providerStatus);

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

  let updated = 0;
  for (const row of deliveries) {
    if (!shouldAdvanceProviderStatus(row.providerStatus, providerStatus)) {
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
}
