// Display-only legacy role mapping for UI DTO compatibility. Never gate authz
// on these values; use shared/policy.ts and convex/lib/authz.ts helpers.
import { hasPlatformPrivilege, type OrgRole } from "../../shared/policy";

export type DisplayLegacyRole = "admin" | "maker" | "client";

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

export function displayLegacyRoleForActor(actor: {
  orgRole: OrgRole | null;
  platformAdmin?: boolean;
  profile: { privileges?: ReadonlyArray<string> };
}): DisplayLegacyRole {
  if (actor.platformAdmin === true) return "admin";
  return displayLegacyRoleFor(actor.orgRole, actor.profile.privileges);
}
