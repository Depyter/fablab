// Pure UI/domain helpers for the admin booking detail/actions UI.
// Kept framework-free so the predicates shared with backend policy and the
// outbox dead-letter rules can be unit tested directly.

import { isViewerPlatformAdmin } from "@/components/admin/shared/permissions";

export interface OutboxEventLike {
  consumedAt: number;
  attempts: number;
  lastError: string | null;
  deadLetteredAt?: number | null;
}

export type OutboxDeliveryState = "dead_letter" | "pending" | "processed";

const DEAD_LETTER_ATTEMPTS = 5;

/**
 * Mirrors the backend `isDeadLetteredDomainEvent` predicate (convex/outbox/
 * service/read.ts): a row is dead only once consumed (`consumedAt !== 0`,
 * which the dead-letter writer always sets together with the marker), using
 * the persisted `deadLetteredAt` marker or the legacy fallback where attempts
 * were exhausted with a recorded error. A marker-only row with
 * `consumedAt === 0` is still pending/due.
 */
export function isOutboxDeadLettered(event: OutboxEventLike): boolean {
  if (event.consumedAt === 0) return false;
  const hasDeadLetterMarker =
    event.deadLetteredAt !== undefined && event.deadLetteredAt !== null;
  const hasLegacyExhaustion =
    event.attempts >= DEAD_LETTER_ATTEMPTS && Boolean(event.lastError);
  return hasDeadLetterMarker || hasLegacyExhaustion;
}

/** Delivery badge state for a domain-event timeline row. */
export function getOutboxDeliveryState(
  event: OutboxEventLike,
): OutboxDeliveryState {
  if (isOutboxDeadLettered(event)) return "dead_letter";
  if (event.consumedAt !== 0) return "processed";
  return "pending";
}

export interface BookingViewerProfile {
  _id: string;
  orgRole?: string | null;
  platformAdmin?: boolean;
  privileges?: ReadonlyArray<string> | null;
}

const STAFF_ROLES: ReadonlySet<string> = new Set(["owner", "admin", "staff"]);
const ORG_ROLES: ReadonlySet<string> = new Set([
  "owner",
  "admin",
  "staff",
  "member",
]);

function hasActiveOrgRole(role: string | null | undefined): boolean {
  return typeof role === "string" && ORG_ROLES.has(role);
}

/**
 * True when the viewer holds deployment-wide platform admin status.
 * Mirrors backend `resolveActorPlatformAdmin` (convex/lib/authz.ts): prefers
 * explicit boolean `platformAdmin`, falling back to `privileges`.
 */
export function isPlatformAdmin(
  profile:
    | Pick<BookingViewerProfile, "platformAdmin" | "privileges">
    | null
    | undefined,
): boolean {
  if (typeof profile?.platformAdmin === "boolean") {
    return profile.platformAdmin;
  }
  return isViewerPlatformAdmin(profile);
}

/**
 * True when the viewer may act on bookings: non-participant staff-tier member,
 * or platform admin with an active org membership (no cross-org bypass;
 * mirrors convex/lib/authz.ts `actorIsStaffTier`).
 */
export function canStaffAct(
  profile: BookingViewerProfile | null | undefined,
  participantProfileId: string,
): boolean {
  if (!profile) return false;
  if (profile._id === participantProfileId) return false;
  if (!hasActiveOrgRole(profile.orgRole)) return false;
  return isPlatformAdmin(profile) || STAFF_ROLES.has(profile.orgRole ?? "");
}

/**
 * True when the viewer has org-admin powers: owner/admin role, or platform
 * admin with an active org membership (no cross-org bypass; mirrors
 * convex/lib/authz.ts `actorIsOrgAdmin`).
 */
export function viewerIsOrgAdmin(
  profile:
    | Pick<BookingViewerProfile, "orgRole" | "platformAdmin" | "privileges">
    | null
    | undefined,
): boolean {
  if (!profile) return false;
  if (!hasActiveOrgRole(profile.orgRole)) return false;
  return (
    isPlatformAdmin(profile) ||
    profile.orgRole === "owner" ||
    profile.orgRole === "admin"
  );
}
