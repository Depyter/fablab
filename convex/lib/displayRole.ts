// Display-only legacy role compatibility mapping for UI DTOs.
//
// This is NOT an authorization decision. Legacy roles ("admin"/"maker"/"client")
// are derived solely so existing UI screens can keep rendering; never gate
// access, email visibility, or mutations on these values. Platform privileges
// and org roles must be evaluated through shared/policy.ts (evaluatePolicy /
// requirePolicy and convex/lib/authz.ts helpers) because e.g. `org.create`
// maps to "maker" for display without granting staff-tier authorization.
import { hasPlatformPrivilege, type OrgRole } from "../../shared/policy";

export type DisplayLegacyRole = "admin" | "maker" | "client";

/**
 * Equivalent to the legacy role helpers previously duplicated in
 * calendar/booking.ts, comms/chat.ts, and identity/profiles.ts:
 * platform.admin -> admin; org owner/admin -> admin; staff -> maker; else
 * org.create -> maker; otherwise client.
 */
export function displayLegacyRoleFor(
  orgRole: OrgRole | null,
  privileges?: ReadonlyArray<string>,
): DisplayLegacyRole {
  if (hasPlatformPrivilege(privileges, "platform.admin")) return "admin";
  if (orgRole === "owner" || orgRole === "admin") return "admin";
  if (orgRole === "staff") return "maker";
  if (hasPlatformPrivilege(privileges, "org.create")) return "maker";
  return "client";
}

/**
 * Actor-shaped display helper for getMyProfile/getMyRole compatibility.
 * Uses the actor's derived platformAdmin flag when present (matching
 * getMyProfile's deriveLegacyRole), otherwise falls back to profile privileges.
 */
export function displayLegacyRoleForActor(actor: {
  orgRole: OrgRole | null;
  platformAdmin?: boolean;
  profile: { privileges?: ReadonlyArray<string> };
}): DisplayLegacyRole {
  if (actor.platformAdmin === true) return "admin";
  return displayLegacyRoleFor(actor.orgRole, actor.profile.privileges);
}
